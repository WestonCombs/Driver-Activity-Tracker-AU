-- Apply after display-settings.sql.
begin;

alter table public.staff add column selected_profile text
  check (selected_profile in ('admin','supervisor','driver','post','patrol'));

create or replace function public.account_status() returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare s public.staff;
  officer_post bigint;
begin
  if not tracker_private.allowed() then raise exception 'This session or network cannot access the app.'; end if;
  select * into s from public.staff where id=auth.uid();
  if not found then raise exception 'Contact management to set up staff access.'; end if;
  if s.role is distinct from 'admin' then
    if s.blocked then raise exception 'An admin has blocked your account. Contact management to get unblocked.'; end if;
    if not s."EmailConfirmed" then raise exception 'Confirm your email before signing in.'; end if;
    if not s."AdminConfirmed" then raise exception 'Email confirmed. Waiting for admin approval.'; end if;
    if s.role is null then raise exception 'No roles assigned. Contact management.'; end if;
    if exists(select from auth.sessions where id=tracker_private.session_id() and created_at <= s.revoked_before)
      then raise exception 'Access changed. Please sign in again.'; end if;
  end if;
  select officer_post_id into officer_post from tracker_private.sessions
    where id=tracker_private.session_id() and user_id=s.id;
  return jsonb_build_object('roles',tracker_private.staff_views(s),'personal',s.first_name is not null,
    'officer_post_id',officer_post,'patrol_post_id',tracker_private.patrol_post(),
    'display_color',s.display_color,'display_dark',s.display_dark,'selected_profile',s.selected_profile);
end $$;

create function public.save_dispatch_profile(p_role text, p_post_id bigint default null) returns void
language plpgsql security definer set search_path='' as $$
begin
  perform public.account_status();
  if p_role is null or (p_post_id is not null and p_role <> 'patrol') then
    raise exception 'Choose an available profile.';
  end if;
  if p_post_id is not null and tracker_private.has_dispatch_role('patrol') then
    perform public.select_dispatch_post('patrol',p_post_id);
  end if;
  update public.staff s set selected_profile=p_role
    where s.id=auth.uid() and p_role=any(tracker_private.staff_views(s));
  if not found then raise exception 'Access to this profile is required.'; end if;
end $$;
revoke execute on function public.save_dispatch_profile(text,bigint) from public,anon;
grant execute on function public.save_dispatch_profile(text,bigint) to authenticated;

notify pgrst,'reload schema';
commit;
