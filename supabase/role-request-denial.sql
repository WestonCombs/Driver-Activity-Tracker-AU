-- Apply after role-requests.sql.
begin;

create or replace function public.deny_tracker_role(
  p_user_id uuid,p_role text,p_requested_at timestamptz
) returns void
language plpgsql security definer set search_path='' as $$
declare actor text;
begin
  -- Serialize with request submission and approval.
  perform 1 from public.staff where id in (auth.uid(),p_user_id) order by id for update;
  actor := public.staff_role();
  if coalesce(actor,'') not in ('admin','supervisor') then
    raise exception 'Manager access required.' using errcode='42501';
  end if;

  -- Match the listed request so a stale button cannot deny a fresh submission.
  delete from tracker_private.role_requests
    where user_id=p_user_id and role=p_role and requested_at=p_requested_at;
  if not found then
    raise exception 'This request is no longer available. Refresh and try again.';
  end if;

  insert into public.tracker_audit(action,role,display_name,session_id,ip,detail)
    select 'Deny role request',actor,name,tracker_private.session_id(),tracker_private.request_ip(),
      concat(p_user_id,' ',p_role) from public.staff where id=auth.uid();
end $$;

revoke execute on function public.deny_tracker_role(uuid,text,timestamptz) from public,anon;
grant execute on function public.deny_tracker_role(uuid,text,timestamptz) to authenticated;
notify pgrst,'reload schema';
commit;
