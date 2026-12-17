-- Apply after dispatch-hub-1.1.sql.
begin;

alter table public.job_options add column building_number integer;
update public.job_options
set building_number = case when upper(label) in ('ADC2 POST','ADC2 BUILDING') then 2 else 3 end
where classification='building'
  and upper(label) in ('ADC2 POST','ADC2 BUILDING','ADC3 POST','ADC3 BUILDING')
  and id in (
    select min(id) from public.job_options
    where classification='building'
      and upper(label) in ('ADC2 POST','ADC2 BUILDING','ADC3 POST','ADC3 BUILDING')
    group by left(upper(label),4)
  );
with unnumbered as (
  select id,row_number() over (order by id) as n from public.job_options
  where classification='building' and building_number is null
), available as (
  select number,row_number() over (order by number) as n
  from generate_series(0,999) as numbers(number)
  where not exists (select from public.job_options where building_number=number)
)
update public.job_options o set building_number=a.number
from unnumbered u join available a using(n) where o.id=u.id;

alter table public.job_options add constraint valid_building_number check (
  case when classification='building' then building_number is not null and building_number between 0 and 999
    else building_number is null end);
create unique index unique_building_number on public.job_options(building_number)
  where classification='building';
grant update(building_number) on public.job_options to authenticated;

alter table tracker_private.sessions
  add column officer_post_id bigint references public.job_options(id) on delete set null,
  add column patrol_post_id bigint references public.job_options(id) on delete set null;
create index sessions_officer_post on tracker_private.sessions(officer_post_id) where officer_post_id is not null;
create index sessions_patrol_post on tracker_private.sessions(patrol_post_id) where patrol_post_id is not null;

create function public.select_dispatch_post(p_role text,p_post_id bigint) returns void
language plpgsql security definer set search_path='' as $$
declare sid uuid := tracker_private.session_id();
begin
  if p_role is null or p_role not in ('post','patrol') or not tracker_private.has_dispatch_role(p_role) then
    raise exception 'Access to this profile is required.';
  end if;
  -- Serialize assignment changes with job creation and claiming in this session.
  perform 1 from tracker_private.sessions where id=sid and user_id=auth.uid() for update;
  if not found then raise exception 'Sign in again.'; end if;
  if p_post_id is not null then
    perform 1 from public.job_options where id=p_post_id and category='location'
      and (p_role='post' or classification='building') for share;
    if not found then raise exception 'Choose an available post for this profile.'; end if;
  end if;
  if p_role='post' then
    update tracker_private.sessions set officer_post_id=p_post_id where id=sid;
  else
    update tracker_private.sessions set patrol_post_id=p_post_id where id=sid;
  end if;
end $$;
revoke execute on function public.select_dispatch_post(text,bigint) from public,anon;
grant execute on function public.select_dispatch_post(text,bigint) to authenticated;

create function tracker_private.patrol_post() returns bigint
language sql stable security definer set search_path='' as $$
  select o.id from tracker_private.sessions s
  join public.job_options o on o.id=s.patrol_post_id and o.classification='building'
  where s.id=tracker_private.session_id() and s.user_id=auth.uid()
$$;

create function tracker_private.patrol_can_cover(p_origin bigint) returns boolean
language sql stable set search_path='' as $$
  select tracker_private.patrol_post() is not null and (
    p_origin=tracker_private.patrol_post() or not exists (
      select from public.job_options where id=p_origin and classification='building'
    )
  )
$$;

create function public.patrol_queue_job(j public.jobs) returns boolean
language sql stable security definer set search_path='' as $$
  select coalesce(tracker_private.has_dispatch_role('patrol') and j.dispatch_role='patrol' and
    (tracker_private.owns_slot(j.patrol,j.patrol_session) or
      (j.status <> 'Complete' and tracker_private.patrol_can_cover(j.origin_post_id))),false)
$$;
revoke execute on function public.patrol_queue_job(public.jobs) from public,anon;
grant execute on function public.patrol_queue_job(public.jobs) to authenticated;

drop function public.assign_officer_post(uuid,integer,bigint);
update public.staff set assigned_post_id=null where assigned_post_id is not null;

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
    'officer_post_id',officer_post,'patrol_post_id',tracker_private.patrol_post());
end $$;
create or replace function public.can_view_dispatch_job(j public.jobs) returns boolean
language sql stable security definer set search_path='' as $$
  select coalesce(public.staff_role() in ('supervisor','admin')
    or (tracker_private.has_dispatch_role('post') and tracker_private.owns_slot(j.creator,j.creator_session))
    or (tracker_private.has_dispatch_role('driver') and
      (j.dispatch_role='driver' or j.assistance_requested_at is not null)
      and (j.status <> 'Complete' or tracker_private.owns_slot(j.driver,j.driver_session)))
    or public.patrol_queue_job(j),false)
$$;
create or replace function public.create_job(
  p_title text,p_location text,p_building text,p_notes text,p_view text default null
) returns void language plpgsql security definer set search_path='' as $$
declare
  person public.staff;
  action public.job_options;
  destination public.job_options;
  origin public.job_options;
  sid uuid := tracker_private.session_id();
  job_role text;
  officer_post bigint;
  patrol_post bigint;
begin
  select * into person from public.staff where id=auth.uid() for share;
  job_role := coalesce(p_view,person.role);
  if not tracker_private.has_dispatch_role(job_role) then raise exception 'This account cannot create work in this dashboard.'; end if;
  select display_name,officer_post_id into person.name,officer_post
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
    select * into origin from public.job_options where id=officer_post and category='location' for share;
    if not found then raise exception 'Choose your officer post before submitting requests.'; end if;
    insert into public.jobs(kind,title,location,building,notes,creator,requester,status,creator_session,origin_post_id,dispatch_role)
    values ('request',p_title,p_location,p_building,p_notes,person.id,person.name,'Pending',sid,origin.id,
      case when origin.classification='building' then 'patrol' else 'driver' end);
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
    values (case p_operation when 'claim' then 'Claimed dispatch slot' else 'Finished dispatch slot' end,
      public.staff_role(),actor_name,sid,tracker_private.request_ip(),p_id,p_role);
exception when unique_violation then raise exception 'Finish your active item first.';
end $$;
create or replace function public.staff_directory(p_accounts boolean) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare actor text := public.staff_role();
begin
  if actor is null or actor not in ('admin','supervisor') or (p_accounts and actor <> 'admin')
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
  if actor='admin' and p_action='approve_with_roles' and not target."AdminConfirmed"
    and cardinality(p_roles)>0 and p_roles <@ array['driver','patrol','post','supervisor'] then
    update public.staff set "AdminConfirmed"=true,blocked=false,revoked_before=null,
      role=case when 'supervisor'=any(p_roles) then 'supervisor'
        when 'driver'=any(p_roles) then 'driver' when 'post'=any(p_roles) then 'post' else 'patrol' end,
      also_officer=p_roles @> array['driver','post'],
      also_patrol='patrol'=any(p_roles),
      revision=revision+1 where id=p_id;
  elsif actor='admin' and (p_action='approve' or (p_action='block' and target."AdminConfirmed")) then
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
alter table public.staff drop column assigned_post_id;

notify pgrst,'reload schema';
commit;
