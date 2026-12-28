-- Apply after accounts.sql.
begin;

create or replace function public.manage_staff(p_id uuid,p_revision integer,p_action text,p_roles text[] default null)
returns void language plpgsql security definer set search_path='' as $$
declare actor text; target public.staff;
begin
  perform 1 from public.staff where id in (auth.uid(),p_id) order by id for update;
  actor := public.staff_role();
  select * into target from public.staff where id=p_id and revision=p_revision
    and "EmailConfirmed" and role is distinct from 'admin';
  if not found or actor is null then raise exception 'Account changed or unavailable. Refresh and retry.'; end if;
  if actor='admin' and p_action='approve_with_roles' and not target."AdminConfirmed"
    and cardinality(p_roles)>0 and p_roles <@ array['driver','post','supervisor'] then
    update public.staff set "AdminConfirmed"=true,blocked=false,revoked_before=null,
      role=case when 'supervisor'=any(p_roles) then 'supervisor'
        when 'driver'=any(p_roles) then 'driver' else 'post' end,
      also_officer=p_roles @> array['driver','post'],revision=revision+1 where id=p_id;
  elsif actor='admin' and (p_action='approve' or (p_action='block' and target."AdminConfirmed")) then
    update public.staff set "AdminConfirmed"=true,blocked=p_action='block',
      revoked_before=case when p_action='block' then clock_timestamp() else revoked_before end,
      revision=revision+1 where id=p_id;
  elsif actor in ('admin','supervisor') and p_action='roles' and target."AdminConfirmed"
    and p_roles <@ array['driver','post','supervisor'] then
    update public.staff set role=case when 'supervisor'=any(p_roles) then 'supervisor'
      when 'driver'=any(p_roles) then 'driver' when 'post'=any(p_roles) then 'post' end,
      also_officer=p_roles @> array['driver','post'],revision=revision+1 where id=p_id;
  else raise exception 'This account change is not allowed.'; end if;
  insert into public.tracker_audit(action,role,display_name,session_id,ip,detail)
    select case when p_action='approve_with_roles' then 'approve' else p_action end,actor,name,tracker_private.session_id(),tracker_private.request_ip(),
      concat(p_id,' ',array_to_string(p_roles,', ')) from public.staff where id=auth.uid();
end $$;

notify pgrst,'reload schema';
commit;
