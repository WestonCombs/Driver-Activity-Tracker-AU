-- Apply after supervisor-and-background-alerts.sql and glance-reports-and-job-chat.sql.
begin;

alter table public.jobs add column if not exists assistance_roles text[];

insert into public.job_options(category,label,eligibility) values
  ('service','Other',null), ('action','Other','shared'),
  ('service','Request Driver Assistance',null), ('action','Request Driver Assistance','shared')
on conflict (category,label) do update set eligibility=excluded.eligibility, is_statement=false;

create or replace function public.create_job(
  p_title text,p_location text,p_building text,p_notes text,p_view text,p_assistance text[]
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
  if p_title='Request Driver Assistance' then
    if coalesce(p_notes,'') !~ '[^[:space:]]' then
      raise exception 'Explain why driver assistance is needed.';
    end if;
    p_assistance := array['driver'];
  elsif p_title <> 'Other' or coalesce(cardinality(p_assistance),0)=0 then
    raise exception 'Choose an assistance request.';
  end if;
  if not (p_assistance <@ array['driver','patrol','supervisor']) or array_position(p_assistance,null) is not null then
    raise exception 'Choose valid assistance roles.';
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

  if job_role='patrol' then
    patrol_post := tracker_private.patrol_post();
    if patrol_post is null then raise exception 'Choose your building first.'; end if;
  end if;
  insert into public.jobs(kind,title,location,building,notes,creator,requester,status,creator_session,
    origin_post_id,dispatch_role,assistance_roles,assistance_requested_at,patrol_requested_at,supervisor_building_request)
  values ('request',p_title,p_location,p_building,p_notes,person.id,person.name,'Pending',sid,
    coalesce(destination.id,patrol_post),
    case when 'supervisor'=any(p_assistance) then 'supervisor'
      when 'patrol'=any(p_assistance) then 'patrol' else 'driver' end,
    p_assistance,
    case when 'driver'=any(p_assistance) and p_assistance && array['patrol','supervisor'] then now() end,
    case when 'patrol'=any(p_assistance) and 'supervisor'=any(p_assistance) then now() end,
    'supervisor'=any(p_assistance) and coalesce(destination.classification='building',patrol_post is not null));
  perform tracker_private.add_shift_presence(job_role,'job',destination.id,p_building);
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
  if p_title='Request Driver Assistance' then
    perform public.create_job(p_title,p_location,p_building,p_notes,p_view,array['driver']);
    return;
  end if;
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
  if action.is_statement then
    if nullif(btrim(p_notes), '') is null or p_notes !~ '[^[:space:]]' then
      raise exception 'Enter notes before submitting the report.';
    end if;
    if coalesce(p_location, '') <> '' or coalesce(p_building, '') <> '' then
      raise exception 'Include the location in the report notes.';
    end if;
    insert into public.jobs(kind,title,notes,creator,requester,status,creator_session,
      dispatch_role,completed_at,is_statement)
    values ('activity',p_title,btrim(p_notes),person.id,person.name,'Complete',sid,
      case when job_role='patrol' then 'patrol' else 'driver' end,now(),true);
    perform tracker_private.add_shift_presence(job_role,'job',null,'');
    return;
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

create or replace function public.patrol_queue_job(j public.jobs) returns boolean
language sql stable security definer set search_path='' as $$
  select coalesce(tracker_private.has_dispatch_role('patrol')
    and (j.dispatch_role='patrol' or j.patrol_requested_at is not null)
    and (tracker_private.owns_slot(j.patrol,j.patrol_session)
      or (j.status <> 'Complete' and case when j.dispatch_role='supervisor' and j.assistance_roles is null
        then j.origin_post_id=tracker_private.patrol_post()
        else tracker_private.patrol_can_cover(j.origin_post_id) end)),false)
$$;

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
    if job.assistance_roles is not null and job.creator=auth.uid() then
      raise exception 'Another person must claim your assistance request.';
    end if;
    if p_role='patrol' and not coalesce(case when job.dispatch_role='supervisor' and job.assistance_roles is null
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

create or replace function tracker_private.dispatch_alert_events(p_user uuid,p_session uuid,p_type text,p_after timestamptz)
returns table(event_id text,occurred_at timestamptz)
language sql stable set search_path='' as $$
  with actor as (
    select s.role,tracker_private.staff_views(s) roles,t.patrol_post_id
    from public.staff s join tracker_private.sessions t on t.user_id=s.id
    where s.id=p_user and t.id=p_session
  ), permissions as (
    select role,patrol_post_id,
      case when role='supervisor' then false when role='admin' then
        coalesce((select "operatorMultiUserControls" from public.app_settings where singleton),false)
        else 'driver'=any(roles) end as driver_allowed,
      case when role='supervisor' then false when role='admin' then
        coalesce((select "operatorMultiUserControls" from public.app_settings where singleton),false)
        else 'patrol'=any(roles) end as patrol_allowed
    from actor
  )
  select distinct j.id::text || ':' || extract(epoch from route.requested_at)::text,route.requested_at
    from public.jobs j cross join permissions a
    cross join lateral (values
      (a.driver_allowed and j.driver is null,
        case when j.dispatch_role='driver' then j.created_at else j.assistance_requested_at end),
      (a.patrol_allowed and j.patrol is null and a.patrol_post_id is not null
        and exists(select from public.job_options o where o.id=a.patrol_post_id and o.classification='building')
        and (j.dispatch_role='patrol' or j.patrol_requested_at is not null)
        and (j.origin_post_id=a.patrol_post_id or ((j.dispatch_role<>'supervisor' or j.assistance_roles is not null) and not exists(
          select from public.job_options o where o.id=j.origin_post_id and o.classification='building'))),
        case when j.dispatch_role='patrol' then j.created_at else j.patrol_requested_at end),
      (a.role='supervisor' and j.dispatch_role='supervisor' and j.supervisor is null,
        coalesce(j.supervisor_requested_at,j.created_at))
    ) route(eligible,requested_at)
    where p_type='requests' and j.kind='request' and j.status<>'Complete'
      and j.revoked_at is null and j.deleted_at is null and route.eligible
      and (j.assistance_roles is null or j.creator is distinct from p_user)
      and route.requested_at between p_after and now()
  union all
  select c.id::text,c.created_at from tracker_private.job_comments c
    join public.jobs j on j.id=c.job_id cross join actor a
    left join tracker_private.job_message_reads r on r.job_id=j.id and r.user_id=p_user
    where p_type='messages' and c.sent_from_communicate and not c.private
      and c.author_id is distinct from p_user and c.id>coalesce(r.through_id,0)
      and j.revoked_at is null and j.deleted_at is null
      and (p_user in (j.creator,j.driver,j.patrol) or (a.role in ('supervisor','admin') and p_user=j.supervisor))
      and c.created_at between p_after and now()
$$;

revoke execute on function public.create_job(text,text,text,text,text,text[]) from public,anon;
grant execute on function public.create_job(text,text,text,text,text,text[]) to authenticated;
notify pgrst,'reload schema';
commit;
