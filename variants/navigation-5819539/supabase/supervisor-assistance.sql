-- Apply after shift-roster.sql, supervisor-activity.sql and job-chat-and-recent-requests.sql.
begin;

alter table public.job_options add column supervisor_assistance boolean not null default false;
insert into public.job_options (category,label,supervisor_assistance)
  values ('service','Supervisor assistance',true)
  on conflict (category,label) do update set supervisor_assistance=true;

alter table public.jobs
  add column supervisor uuid,
  add column supervisor_session uuid,
  add column supervisor_name text,
  add column supervisor_claimed_at timestamptz,
  add column supervisor_finished_at timestamptz,
  add column supervisor_building_request boolean not null default false,
  add column patrol_requested_at timestamptz;

drop index public.one_active_supervisor_activity;
create unique index one_active_supervisor_activity on public.jobs(creator_session)
  where dispatch_role='supervisor' and kind='activity' and status='In progress';

create index supervisor_request_queue on public.jobs(created_at,id)
  where dispatch_role='supervisor' and kind='request' and status <> 'Complete';

create or replace function public.patrol_queue_job(j public.jobs) returns boolean
language sql stable security definer set search_path='' as $$
  select coalesce(tracker_private.has_dispatch_role('patrol')
    and (j.dispatch_role='patrol' or j.patrol_requested_at is not null)
    and (tracker_private.owns_slot(j.patrol,j.patrol_session)
      or (j.status <> 'Complete' and case when j.dispatch_role='supervisor'
        then j.origin_post_id=tracker_private.patrol_post()
        else tracker_private.patrol_can_cover(j.origin_post_id) end)),false)
$$;

create or replace function tracker_private.is_job_participant(j public.jobs) returns boolean
language sql stable set search_path='' as $$
  select tracker_private.owns_slot(j.creator,j.creator_session)
    or tracker_private.owns_slot(j.driver,j.driver_session)
    or tracker_private.owns_slot(j.patrol,j.patrol_session)
    or tracker_private.owns_slot(j.supervisor,j.supervisor_session)
$$;

create or replace function public.comment_on_job(p_id bigint,p_body text,p_private boolean)
returns void language plpgsql security definer set search_path='' as $$
declare staff text := public.staff_role();
begin
  if staff is null then
    raise exception 'Commenting is unavailable.';
  end if;
  perform 1 from public.jobs j where j.id=p_id and j.status <> 'Complete'
    and tracker_private.is_job_participant(j)
    and (staff not in ('admin','supervisor') or public.operator_controls_enabled()
      or (staff='supervisor' and tracker_private.owns_slot(j.supervisor,j.supervisor_session)))
    for update;
  if not found then raise exception 'This job is no longer available for comments.'; end if;
  insert into tracker_private.job_comments(job_id,author,body,private)
    select p_id,s.display_name,trim(p_body),p_private from tracker_private.sessions s where s.id=tracker_private.session_id();
end $$;

create or replace function public.create_job(
  p_title text,p_location text,p_building text,p_notes text,p_view text default null
) returns void language plpgsql security definer set search_path='' as $$
declare
  person public.staff;
  action public.job_options;
  destination public.job_options;
  sid uuid := tracker_private.session_id();
  job_role text;
  patrol_post bigint;
begin
  select * into person from public.staff where id=auth.uid() for share;
  job_role := coalesce(p_view,person.role);
  if not tracker_private.has_dispatch_role(job_role) then raise exception 'This account cannot create work in this dashboard.'; end if;
  select display_name into person.name
    from tracker_private.sessions where id=sid for share;

  select * into action from public.job_options where label=p_title
    and category=case job_role when 'post' then 'service' else 'action' end for share;
  if not found or (job_role <> 'post' and action.eligibility not in (job_role,'shared')) then
    raise exception 'Choose a valid service or action for this dashboard.';
  end if;
  if job_role='post' or action.requires_location then
    select * into destination from public.job_options where category='location' and label=p_location for share;
    if not found then raise exception 'Choose a valid location.'; end if;
  elsif p_location is distinct from '' then raise exception 'This action does not use a location.';
  end if;
  if coalesce(cardinality(destination.buildings),0)>0 then
    if not coalesce(p_building=any(destination.buildings),false) then raise exception 'Choose a valid building location.'; end if;
  elsif p_building is distinct from '' then raise exception 'This location does not use a building.';
  end if;

  if job_role='post' then
    insert into public.jobs(kind,title,location,building,notes,creator,requester,status,creator_session,origin_post_id,dispatch_role,supervisor_building_request)
    values ('request',p_title,p_location,p_building,p_notes,person.id,person.name,'Pending',sid,destination.id,
      case when action.supervisor_assistance then 'supervisor'
        when destination.classification='building' then 'patrol' else 'driver' end,
      action.supervisor_assistance and destination.classification='building');
  elsif job_role='patrol' then
    patrol_post := tracker_private.patrol_post();
    if patrol_post is null then raise exception 'Choose your building before starting patrol activity.'; end if;
    insert into public.jobs(kind,title,location,building,notes,creator,requester,status,creator_session,
      dispatch_role,patrol,patrol_session,patrol_name,patrol_claimed_at,origin_post_id)
    values ('activity',p_title,p_location,p_building,p_notes,person.id,person.name,'In progress',sid,
      'patrol',person.id,sid,person.name,now(),patrol_post);
  else
    insert into public.jobs(kind,title,location,building,notes,creator,requester,status,creator_session,
      driver,driver_session,driver_name,claimed_at)
    values ('activity',p_title,p_location,p_building,p_notes,person.id,person.name,'In progress',sid,
      person.id,sid,person.name,now());
  end if;
  perform tracker_private.add_shift_presence(job_role,'job',destination.id,p_building);
exception when unique_violation then raise exception 'Finish your active item first.';
end $$;

create or replace function public.update_dispatch_slot(
  p_id bigint,p_role text,p_operation text,p_body text default null,p_private boolean default false
) returns void language plpgsql security definer set search_path='' as $$
declare
  job public.jobs;
  sid uuid := tracker_private.session_id();
  actor_name text;
  changed_at timestamptz;
begin
  if not (case when p_role='supervisor' then coalesce(public.staff_role()='supervisor',false)
    when p_role in ('driver','patrol') then tracker_private.has_dispatch_role(p_role)
    else false end) then
    raise exception 'Access to this dispatch role is required.';
  end if;
  select display_name into actor_name from tracker_private.sessions where id=sid and user_id=auth.uid() for share;
  if not found then raise exception 'Sign in again.'; end if;
  -- Read the latest slot state after any competing claim or completion commits.
  select * into job from public.jobs where id=p_id for update;
  if not found or job.status='Complete' or (p_role='patrol' and job.dispatch_role <> 'patrol' and job.patrol_requested_at is null)
    or (p_role='supervisor' and (job.dispatch_role <> 'supervisor' or job.kind <> 'request'))
    or (p_role='driver' and job.dispatch_role <> 'driver' and job.assistance_requested_at is null) then
    raise exception 'This dispatch slot is unavailable.';
  end if;
  changed_at := clock_timestamp();

  if p_operation='claim' then
    if p_role='patrol' and not coalesce(case when job.dispatch_role='supervisor'
      then job.origin_post_id=tracker_private.patrol_post()
      else tracker_private.patrol_can_cover(job.origin_post_id) end,false) then
      raise exception 'Choose this request''s building before claiming it.';
    end if;
    if job.kind <> 'request' or (p_role='driver' and job.driver is not null)
      or (p_role='patrol' and job.patrol is not null)
      or (p_role='supervisor' and job.supervisor_session is not null) then
      raise exception 'This request is no longer available.';
    end if;
    if p_role='driver' then
      update public.jobs set status='In progress',driver=auth.uid(),driver_session=sid,driver_name=actor_name,
        claimed_at=changed_at where id=p_id;
    elsif p_role='supervisor' then
      update public.jobs set status='In progress',supervisor=auth.uid(),supervisor_session=sid,
        supervisor_name=actor_name,supervisor_claimed_at=changed_at where id=p_id;
    else
      update public.jobs set status='In progress',patrol=auth.uid(),patrol_session=sid,patrol_name=actor_name,
        patrol_claimed_at=changed_at where id=p_id;
    end if;
  elsif p_operation='drop' then
    if job.kind <> 'request'
      or (p_role='driver' and (job.driver_finished_at is not null
        or not tracker_private.owns_slot(job.driver,job.driver_session)))
      or (p_role='patrol' and (job.patrol_finished_at is not null
        or not tracker_private.owns_slot(job.patrol,job.patrol_session)))
      or (p_role='supervisor' and (job.supervisor_finished_at is not null
        or not tracker_private.owns_slot(job.supervisor,job.supervisor_session))) then
      raise exception 'Only the current assignee can drop an active request.';
    end if;
    if p_role='driver' then
      update public.jobs set driver=null,driver_session=null,driver_name=null,claimed_at=null,
        status=case when job.patrol is null and job.supervisor_session is null then 'Pending' else 'In progress' end where id=p_id;
    elsif p_role='supervisor' then
      update public.jobs set supervisor=null,supervisor_session=null,supervisor_name=null,supervisor_claimed_at=null,
        status=case when job.driver is null and job.patrol is null then 'Pending' else 'In progress' end where id=p_id;
    else
      update public.jobs set patrol=null,patrol_session=null,patrol_name=null,patrol_claimed_at=null,
        status=case when job.driver is null and job.supervisor_session is null then 'Pending' else 'In progress' end where id=p_id;
    end if;
  elsif p_operation='finish' then
    if (p_role='driver' and (job.driver_finished_at is not null
        or not tracker_private.owns_slot(job.driver,job.driver_session)))
      or (p_role='patrol' and (job.patrol_finished_at is not null
        or not tracker_private.owns_slot(job.patrol,job.patrol_session)))
      or (p_role='supervisor' and (job.supervisor_finished_at is not null
        or not tracker_private.owns_slot(job.supervisor,job.supervisor_session))) then
      raise exception 'This item is no longer active for your account.';
    end if;
    if nullif(trim(p_body),'') is not null then
      perform public.comment_on_job(p_id,p_body,p_private);
    end if;
    if p_role='driver' then job.driver_finished_at := changed_at;
    elsif p_role='supervisor' then job.supervisor_finished_at := changed_at;
    else job.patrol_finished_at := changed_at;
    end if;
    if (job.dispatch_role <> 'supervisor' or job.supervisor_finished_at is not null)
      and ((job.dispatch_role <> 'patrol' and job.patrol_requested_at is null) or job.patrol_finished_at is not null)
      and ((job.dispatch_role <> 'driver' and job.assistance_requested_at is null) or job.driver_finished_at is not null) then
      job.status := 'Complete';
      job.completed_at := changed_at;
    end if;
    update public.jobs set driver_finished_at=job.driver_finished_at,patrol_finished_at=job.patrol_finished_at,
      supervisor_finished_at=job.supervisor_finished_at,status=job.status,completed_at=job.completed_at where id=p_id;
  else raise exception 'Unknown dispatch operation.';
  end if;
  insert into public.tracker_audit(action,role,display_name,session_id,ip,job_id,detail)
    values (case p_operation when 'claim' then 'Claimed dispatch slot' when 'drop' then 'Dropped dispatch slot'
      else 'Finished dispatch slot' end,
      public.staff_role(),actor_name,sid,tracker_private.request_ip(),p_id,p_role);
end $$;

create or replace function public.finish_supervisor_activity(
  p_id bigint, p_body text default null, p_private boolean default false
) returns void language plpgsql security definer set search_path = '' as $$
declare
  sid uuid := tracker_private.session_id();
begin
  perform 1 from public.staff where id = auth.uid() for share;
  if public.staff_role() is distinct from 'supervisor' then
    raise exception 'Supervisor access is required.' using errcode = '42501';
  end if;
  update public.jobs set status = 'Complete', completed_at = now()
    where id = p_id and dispatch_role = 'supervisor' and kind = 'activity' and status = 'In progress'
      and creator = auth.uid() and creator_session = sid;
  if not found then raise exception 'This item is no longer active for your session.'; end if;
  if nullif(trim(p_body), '') is not null then
    insert into tracker_private.job_comments (job_id, author, body, private)
      select p_id, display_name, trim(p_body), p_private
        from tracker_private.sessions where id = sid;
  end if;
end;
$$;

create function public.request_supervisor_support(p_id bigint,p_role text) returns void
language plpgsql security definer set search_path='' as $$
declare
  job public.jobs;
  sid uuid := tracker_private.session_id();
  actor_name text;
begin
  if public.staff_role() is distinct from 'supervisor' then raise exception 'Supervisor access is required.'; end if;
  if p_role is null or p_role not in ('driver','patrol') then raise exception 'Choose a responder role.'; end if;
  select display_name into actor_name from tracker_private.sessions where id=sid and user_id=auth.uid() for share;
  if not found then raise exception 'Sign in again.'; end if;
  select * into job from public.jobs where id=p_id for update;
  if not found or job.dispatch_role <> 'supervisor' or job.kind <> 'request'
    or job.status='Complete' or job.supervisor_finished_at is not null
    or not tracker_private.owns_slot(job.supervisor,job.supervisor_session) then
    raise exception 'Only the current supervisor can request support for this job.';
  end if;

  if p_role='patrol' then
    if not job.supervisor_building_request or not exists (
      select from public.job_options where id=job.origin_post_id and classification='building'
    ) then raise exception 'Foot Patrol is available for building requests only.'; end if;
    if job.patrol_requested_at is not null then return; end if;
    update public.jobs set patrol_requested_at=clock_timestamp() where id=p_id;
  else
    if job.assistance_requested_at is not null then return; end if;
    update public.jobs set assistance_requested_at=clock_timestamp(),assistance_requested_by=auth.uid() where id=p_id;
  end if;

  insert into public.tracker_audit(action,role,display_name,session_id,ip,job_id,detail)
    values ('Requested dispatch support','supervisor',actor_name,sid,tracker_private.request_ip(),p_id,p_role);
end $$;

revoke execute on function public.request_supervisor_support(bigint,text) from public,anon;
grant execute on function public.request_supervisor_support(bigint,text) to authenticated;

notify pgrst,'reload schema';
commit;
