-- Apply after building-self-assignment.sql, before deploying the updated job queue.
begin;

drop index public.one_active_job;
drop index public.one_active_patrol_job;
create unique index one_active_job on public.jobs ((coalesce(driver_session,driver)))
  where kind='activity' and status='In progress' and driver_finished_at is null;
create unique index one_active_patrol_job on public.jobs (patrol_session)
  where kind='activity' and status='In progress' and patrol_finished_at is null;

create or replace function public.update_dispatch_slot(
  p_id bigint,p_role text,p_operation text,p_body text default null,p_private boolean default false
) returns void language plpgsql security definer set search_path='' as $$
declare
  job public.jobs;
  sid uuid := tracker_private.session_id();
  actor_name text;
  changed_at timestamptz;
begin
  if p_role is null or p_role not in ('driver','patrol') or not tracker_private.has_dispatch_role(p_role) then
    raise exception 'Access to this dispatch role is required.';
  end if;
  select display_name into actor_name from tracker_private.sessions where id=sid for share;
  -- Read the latest slot state after any competing claim or completion commits.
  select * into job from public.jobs where id=p_id for update;
  if not found or job.status='Complete' or (p_role='patrol' and job.dispatch_role <> 'patrol')
    or (p_role='driver' and job.dispatch_role <> 'driver' and job.assistance_requested_at is null) then
    raise exception 'This dispatch slot is unavailable.';
  end if;
  changed_at := clock_timestamp();

  if p_operation='claim' then
    if p_role='patrol' and not tracker_private.patrol_can_cover(job.origin_post_id) then
      raise exception 'Choose this request''s building before claiming it.';
    end if;
    if job.kind <> 'request' or (p_role='driver' and job.driver is not null)
      or (p_role='patrol' and job.patrol is not null) then
      raise exception 'This request is no longer available.';
    end if;
    if p_role='driver' then
      update public.jobs set status='In progress',driver=auth.uid(),driver_session=sid,driver_name=actor_name,
        claimed_at=changed_at where id=p_id;
    else
      update public.jobs set status='In progress',patrol=auth.uid(),patrol_session=sid,patrol_name=actor_name,
        patrol_claimed_at=changed_at where id=p_id;
    end if;
  elsif p_operation='drop' then
    if job.kind <> 'request'
      or (p_role='driver' and (job.driver_finished_at is not null
        or not tracker_private.owns_slot(job.driver,job.driver_session)))
      or (p_role='patrol' and (job.patrol_finished_at is not null
        or not tracker_private.owns_slot(job.patrol,job.patrol_session))) then
      raise exception 'Only the current assignee can drop an active request.';
    end if;
    if p_role='driver' then
      update public.jobs set driver=null,driver_session=null,driver_name=null,claimed_at=null,
        status=case when job.patrol is null then 'Pending' else 'In progress' end where id=p_id;
    else
      update public.jobs set patrol=null,patrol_session=null,patrol_name=null,patrol_claimed_at=null,
        status=case when job.driver is null then 'Pending' else 'In progress' end where id=p_id;
    end if;
  elsif p_operation='finish' then
    if (p_role='driver' and (job.driver_finished_at is not null
        or not tracker_private.owns_slot(job.driver,job.driver_session)))
      or (p_role='patrol' and (job.patrol_finished_at is not null
        or not tracker_private.owns_slot(job.patrol,job.patrol_session))) then
      raise exception 'This item is no longer active for your account.';
    end if;
    if nullif(trim(p_body),'') is not null then
      perform public.comment_on_job(p_id,p_body,p_private);
    end if;
    if p_role='driver' then job.driver_finished_at := changed_at;
    else job.patrol_finished_at := changed_at;
    end if;
    if (job.dispatch_role <> 'patrol' or job.patrol_finished_at is not null)
      and ((job.dispatch_role='patrol' and job.assistance_requested_at is null) or job.driver_finished_at is not null) then
      job.status := 'Complete';
      job.completed_at := changed_at;
    end if;
    update public.jobs set driver_finished_at=job.driver_finished_at,patrol_finished_at=job.patrol_finished_at,
      status=job.status,completed_at=job.completed_at where id=p_id;
  else raise exception 'Unknown dispatch operation.';
  end if;
  insert into public.tracker_audit(action,role,display_name,session_id,ip,job_id,detail)
    values (case p_operation when 'claim' then 'Claimed dispatch slot' when 'drop' then 'Dropped dispatch slot'
      else 'Finished dispatch slot' end,
      public.staff_role(),actor_name,sid,tracker_private.request_ip(),p_id,p_role);
end $$;

commit;
