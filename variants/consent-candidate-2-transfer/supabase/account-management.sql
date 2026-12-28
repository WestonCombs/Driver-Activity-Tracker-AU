-- Apply after accounts.sql.
begin;

create or replace function public.staff_directory(p_accounts boolean) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare actor text := public.staff_role();
begin
  if actor is null or actor not in ('admin','supervisor') or (p_accounts and actor <> 'admin')
    then raise exception 'Manager access required'; end if;
  return (select coalesce(jsonb_agg(jsonb_build_object(
    'id',s.id,'full',coalesce(s.first_name||' '||s.last_name,s.name),'nickname',s.nickname,
    'display',s.name,'email',case when p_accounts then u.email end,
    'roles',tracker_private.staff_views(s),'verified',s."EmailConfirmed",'approved',s."AdminConfirmed",
    'email_change_pending', p_accounts and s."EmailConfirmed"
      and u.email_change_sent_at is not null and nullif(u.email_change,'') is not null,
    'blocked',s.blocked,'revision',s.revision)), '[]'::jsonb)
    from public.staff s join auth.users u on u.id=s.id
    where s.role is distinct from 'admin'
      and (p_accounts or (s."EmailConfirmed" and s."AdminConfirmed")));
end $$;

create function public.delete_tracker_account(p_id uuid,p_revision integer,p_email text)
returns void language plpgsql security definer set search_path='' as $$
declare target_email text;
begin
  if public.staff_role() is distinct from 'admin' then
    raise exception 'Admin access required' using errcode = '42501';
  end if;
  -- Auth updates acquire the user row before the staff row in the signup trigger.
  select u.email into target_email from auth.users u where u.id=p_id for update;
  if not found or target_email is distinct from p_email then
    raise exception 'Account changed or unavailable. Refresh and retry.';
  end if;
  perform 1 from public.staff where id=p_id and revision=p_revision and role is distinct from 'admin' for update;
  if not found then
    raise exception 'Account changed or unavailable. Refresh and retry.';
  end if;
  insert into public.tracker_audit(action,role,display_name,session_id,ip,detail)
    select 'Delete account',role,name,tracker_private.session_id(),tracker_private.request_ip(),
      concat(target_email, ' (', p_id, ')') from public.staff where id=auth.uid();
  delete from auth.users where id=p_id;
end $$;

create function public.tracker_profile() returns jsonb
language plpgsql stable security definer set search_path='' as $$
begin
  perform public.account_status();
  return (select jsonb_build_object('first_name',s.first_name,'last_name',s.last_name,
    'nickname',s.nickname,'email',u.email,
    'pending_email',case when u.email_change_sent_at is not null then nullif(u.email_change,'') end)
    from public.staff s join auth.users u on u.id=s.id where s.id=auth.uid());
end $$;

create function public.update_tracker_profile(p_first_name text,p_last_name text,p_nickname text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  first_part text := nullif(trim(p_first_name),'');
  last_part text := nullif(trim(p_last_name),'');
  nick text := nullif(trim(p_nickname),'');
begin
  perform public.account_status();
  if first_part is null or last_part is null or length(first_part)>39 or length(last_part)>39
    or length(nick)>80 or concat(first_part,last_part,nick) ~ '[[:cntrl:]]' then
    raise exception 'Enter a valid first and last name and an optional nickname.';
  end if;
  update public.staff set first_name=first_part,last_name=last_part,nickname=nick,
    name=coalesce(nick,first_part||' '||last_part),revision=revision+1 where id=auth.uid();
  return public.tracker_session();
end $$;

revoke execute on function public.delete_tracker_account(uuid,integer,text), public.tracker_profile(),
  public.update_tracker_profile(text,text,text) from public,anon;
grant execute on function public.delete_tracker_account(uuid,integer,text), public.tracker_profile(),
  public.update_tracker_profile(text,text,text) to authenticated;
notify pgrst,'reload schema';
commit;
