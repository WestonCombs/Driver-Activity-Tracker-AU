-- Apply after building-self-assignment.sql.
begin;

create or replace function public.staff_directory(p_accounts boolean) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare actor text := public.staff_role();
begin
  if actor is null or actor not in ('admin','supervisor')
    then raise exception 'Manager access required'; end if;
  return (select coalesce(jsonb_agg(jsonb_build_object(
    'id',s.id,'full',coalesce(nullif(concat_ws(' ',s.first_name,s.last_name),''),s.name),'nickname',s.nickname,
    'display',coalesce(s.nickname,nullif(concat_ws(' ',s.first_name,s.last_name),''),s.name),'email',case when p_accounts then u.email end,
    'roles',tracker_private.staff_views(s),'verified',s."EmailConfirmed",'approved',s."AdminConfirmed",
    'email_change_pending', p_accounts and s."EmailConfirmed"
      and u.email_change_sent_at is not null and nullif(u.email_change,'') is not null,
    'blocked',s.blocked,'revision',s.revision)), '[]'::jsonb)
    from public.staff s join auth.users u on u.id=s.id
    where s.role is distinct from 'admin'
      and (p_accounts or (s."EmailConfirmed" and s."AdminConfirmed")));
end $$;

create or replace function public.manage_staff(p_id uuid,p_revision integer,p_action text,p_roles text[] default null)
returns void language plpgsql security definer set search_path='' as $$
declare actor text; target public.staff;
begin
  perform 1 from public.staff where id in (auth.uid(),p_id) order by id for update;
  actor := public.staff_role();
  select * into target from public.staff where id=p_id and revision=p_revision
    and "EmailConfirmed" and role is distinct from 'admin';
  if not found or actor is null then raise exception 'Account changed or unavailable. Refresh and retry.'; end if;
  if actor in ('admin','supervisor') and p_action='approve_with_roles' and not target."AdminConfirmed"
    and cardinality(p_roles)>0 and p_roles <@ array['driver','patrol','post','supervisor'] then
    update public.staff set "AdminConfirmed"=true,blocked=false,revoked_before=null,
      role=case when 'supervisor'=any(p_roles) then 'supervisor'
        when 'driver'=any(p_roles) then 'driver' when 'post'=any(p_roles) then 'post' else 'patrol' end,
      also_officer=p_roles @> array['driver','post'],
      also_patrol='patrol'=any(p_roles),
      revision=revision+1 where id=p_id;
  elsif actor in ('admin','supervisor') and (p_action='approve' or (p_action='block' and target."AdminConfirmed")) then
    update public.staff set "AdminConfirmed"=true,blocked=p_action='block',
      revoked_before=case when p_action='block' then clock_timestamp() else revoked_before end,
      revision=revision+1 where id=p_id;
  elsif actor in ('admin','supervisor') and p_action='roles' and target."AdminConfirmed"
    and p_roles <@ array['driver','patrol','post','supervisor'] then
    update public.staff set role=case when 'supervisor'=any(p_roles) then 'supervisor'
      when 'driver'=any(p_roles) then 'driver' when 'post'=any(p_roles) then 'post' when 'patrol'=any(p_roles) then 'patrol' end,
      also_officer=p_roles @> array['driver','post'],
      also_patrol='patrol'=any(p_roles),
      revision=revision+1 where id=p_id;
  else raise exception 'This account change is not allowed.'; end if;
  insert into public.tracker_audit(action,role,display_name,session_id,ip,detail)
    select case when p_action='approve_with_roles' then 'approve' else p_action end,actor,name,tracker_private.session_id(),tracker_private.request_ip(),
      concat(p_id,' ',array_to_string(p_roles,', ')) from public.staff where id=auth.uid();
end $$;

create or replace function public.delete_tracker_account(p_id uuid,p_revision integer,p_email text)
returns void language plpgsql security definer set search_path='' as $$
declare target_email text; actor text := public.staff_role();
begin
  if actor is null or actor not in ('admin','supervisor') then
    raise exception 'Manager access required' using errcode = '42501';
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

commit;
