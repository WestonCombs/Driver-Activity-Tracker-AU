-- Apply after building-self-assignment.sql.
begin;

alter table public.staff
  add column display_dark boolean not null default false,
  add column display_color text not null default 'purple'
    check (display_color ~ '^(purple|green|red|blue|orange|pink|yellow)(-dark|-light)?$');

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
    'display_color',s.display_color,'display_dark',s.display_dark);
end $$;

create function public.update_dispatch_display(p_color text, p_dark boolean) returns void
language plpgsql security definer set search_path='' as $$
begin
  perform public.account_status();
  if public.staff_role() is null then raise exception 'Staff access required.'; end if;
  if p_color is null or p_color !~ '^(purple|green|red|blue|orange|pink|yellow)(-dark|-light)?$' or p_dark is null then
    raise exception 'Choose a valid color and display mode.';
  end if;
  update public.staff set display_color=p_color,display_dark=p_dark where id=auth.uid();
end $$;
revoke execute on function public.update_dispatch_display(text,boolean) from public,anon;
grant execute on function public.update_dispatch_display(text,boolean) to authenticated;

notify pgrst,'reload schema';
commit;
