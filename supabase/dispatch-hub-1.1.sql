-- Apply after job-communication.sql, account-role-review.sql and role-request-denial.sql.
begin;

alter table public.job_options
  add column classification text,
  add column eligibility text;
update public.job_options set classification = 'standard' where category = 'location';
update public.job_options set classification = 'building'
where id in (select id from public.job_options where category = 'location' and label in ('ADC2 POST','ADC3 POST'));
update public.job_options set eligibility = 'driver' where category = 'action';
alter table public.job_options
  add column "isBuildingPost" boolean generated always as (coalesce(classification = 'building', false)) stored,
  add constraint location_classification check (
    case when category = 'location' then classification is not null and classification in ('building','standard','offsite')
      else classification is null end),
  add constraint action_eligibility check (
    case when category = 'action' then eligibility is not null and eligibility in ('driver','patrol','shared')
      else eligibility is null end);

alter table public.staff
  drop constraint staff_role_check,
  add constraint staff_role_check check (role in ('post','driver','patrol','supervisor','admin')),
  add column also_patrol boolean not null default false,
  add column assigned_post_id bigint references public.job_options(id) on delete restrict;

alter table public.jobs
  add column dispatch_role text not null default 'driver' check (dispatch_role in ('driver','patrol')),
  add column origin_post_id bigint,
  add column patrol uuid,
  add column patrol_session uuid,
  add column patrol_name text,
  add column patrol_claimed_at timestamptz,
  add column patrol_finished_at timestamptz,
  add column driver_finished_at timestamptz,
  add column assistance_requested_at timestamptz,
  add column assistance_requested_by uuid,
  add column assistance_message_id bigint;

drop index public.one_active_job;
create unique index one_active_job on public.jobs ((coalesce(driver_session,driver)))
  where status = 'In progress' and driver_finished_at is null;
create unique index one_active_patrol_job on public.jobs (patrol_session)
  where status = 'In progress' and patrol_finished_at is null;

create or replace function tracker_private.staff_views(s public.staff) returns text[]
language sql immutable set search_path='' as $$
  select case s.role
    when 'admin' then array['admin','supervisor','driver','patrol','post']
    when 'supervisor' then array['supervisor','driver','patrol','post']
    else array_remove(array[s.role,
      case when s.also_patrol and s.role in ('driver','post') then 'patrol' end,
      case when s.role='driver' and s.also_officer then 'post' end],null)
  end
$$;

create or replace function public.account_status() returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare s public.staff;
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
  return jsonb_build_object('roles',tracker_private.staff_views(s),'personal',s.first_name is not null,
    'assigned_post_id',s.assigned_post_id);
end $$;

create function tracker_private.has_dispatch_role(p_role text) returns boolean
language sql stable security definer set search_path='' as $$
  select coalesce((select
    case when s.role in ('supervisor','admin') then
      p_role in ('post','driver','patrol') and public.operator_controls_enabled()
    else p_role=any(tracker_private.staff_views(s)) end
    from public.staff s where s.id=auth.uid() and public.staff_role() is not null),false)
$$;

create function tracker_private.owns_slot(p_user uuid,p_session uuid) returns boolean
language sql stable set search_path='' as $$
  select coalesce(case when p_session is null then p_user=auth.uid()
    else p_session=tracker_private.session_id() end,false)
$$;

create or replace function tracker_private.is_job_participant(j public.jobs) returns boolean
language sql stable set search_path='' as $$
  select tracker_private.owns_slot(j.creator,j.creator_session)
    or tracker_private.owns_slot(j.driver,j.driver_session)
    or tracker_private.owns_slot(j.patrol,j.patrol_session)
$$;

-- Keep queue visibility scoped even for clients querying the table directly.
create function public.can_view_dispatch_job(j public.jobs) returns boolean
language sql stable security definer set search_path='' as $$
  select coalesce(public.staff_role() in ('supervisor','admin')
    or (tracker_private.has_dispatch_role('post') and tracker_private.owns_slot(j.creator,j.creator_session))
    or (tracker_private.has_dispatch_role('driver') and
      (j.dispatch_role='driver' or j.assistance_requested_at is not null)
      and (j.status <> 'Complete' or tracker_private.owns_slot(j.driver,j.driver_session)))
    or (tracker_private.has_dispatch_role('patrol') and j.dispatch_role='patrol'
      and (j.status <> 'Complete' or tracker_private.owns_slot(j.patrol,j.patrol_session))),false)
$$;
drop policy visible_jobs on public.jobs;
create policy visible_jobs on public.jobs for select to authenticated
  using (public.can_view_dispatch_job(jobs));

create function public.assign_officer_post(p_id uuid,p_revision integer,p_post_id bigint) returns void
language plpgsql security definer set search_path='' as $$
declare actor text;
begin
  perform 1 from public.staff where id in (auth.uid(),p_id) order by id for update;
  actor := public.staff_role();
  if coalesce(actor,'') not in ('admin','supervisor') then raise exception 'Manager access required.'; end if;
  if p_post_id is not null then
    perform 1 from public.job_options where id=p_post_id and category='location' for share;
    if not found then raise exception 'Choose a valid post location.'; end if;
  end if;
  update public.staff s set assigned_post_id=p_post_id,revision=revision+1
    where s.id=p_id and s.revision=p_revision and s."AdminConfirmed"
      and s.role is distinct from 'admin' and 'post'=any(tracker_private.staff_views(s));
  if not found then raise exception 'Account changed or unavailable. Refresh and retry.'; end if;
  insert into public.tracker_audit(action,role,display_name,session_id,ip,detail)
    select 'Changed officer post',actor,s.name,tracker_private.session_id(),tracker_private.request_ip(),
      concat(p_id,' · ',coalesce(p_post_id::text,'unassigned')) from public.staff s where s.id=auth.uid();
end $$;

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
begin
  select * into person from public.staff where id=auth.uid() for share;
  job_role := coalesce(p_view,person.role);
  if not tracker_private.has_dispatch_role(job_role) then raise exception 'This account cannot create work in this dashboard.'; end if;
  select display_name into person.name from tracker_private.sessions where id=sid for share;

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
    if person.role in ('supervisor','admin') and person.assigned_post_id is null then
      origin := destination;
    else
      select * into origin from public.job_options where id=person.assigned_post_id and category='location' for share;
      if not found then raise exception 'Ask a manager to assign your officer post before submitting requests.'; end if;
    end if;
    insert into public.jobs(kind,title,location,building,notes,creator,requester,status,creator_session,origin_post_id,dispatch_role)
    values ('request',p_title,p_location,p_building,p_notes,person.id,person.name,'Pending',sid,origin.id,
      case when origin.classification='building' then 'patrol' else 'driver' end);
  elsif job_role='patrol' then
    insert into public.jobs(kind,title,location,building,notes,creator,requester,status,creator_session,
      dispatch_role,patrol,patrol_session,patrol_name,patrol_claimed_at)
    values ('activity',p_title,p_location,p_building,p_notes,person.id,person.name,'In progress',sid,
      'patrol',person.id,sid,person.name,now());
  else
    insert into public.jobs(kind,title,location,building,notes,creator,requester,status,creator_session,
      driver,driver_session,driver_name,claimed_at)
    values ('activity',p_title,p_location,p_building,p_notes,person.id,person.name,'In progress',sid,
      person.id,sid,person.name,now());
  end if;
exception when unique_violation then raise exception 'Finish your active item first.';
end $$;

create or replace function public.comment_on_job(p_id bigint,p_body text,p_private boolean)
returns void language plpgsql security definer set search_path='' as $$
declare staff text := public.staff_role();
begin
  if staff is null or (staff in ('admin','supervisor') and not public.operator_controls_enabled()) then
    raise exception 'Commenting is unavailable.';
  end if;
  perform 1 from public.jobs j where j.id=p_id and j.status <> 'Complete'
    and tracker_private.is_job_participant(j) for update;
  if not found then raise exception 'This job is no longer available for comments.'; end if;
  insert into tracker_private.job_comments(job_id,author,body,private)
    select p_id,s.display_name,trim(p_body),p_private from tracker_private.sessions s where s.id=tracker_private.session_id();
end $$;

create function public.request_driver_assistance(p_id bigint,p_body text default null) returns void
language plpgsql security definer set search_path='' as $$
declare
  job public.jobs;
  message_id bigint;
  sid uuid := tracker_private.session_id();
  message text := nullif(trim(p_body),'');
begin
  -- Assistance and completion serialize on the same job row.
  select * into job from public.jobs where id=p_id for update;
  if not found or job.dispatch_role <> 'patrol' or job.kind <> 'request'
    or not ((tracker_private.has_dispatch_role('post') and tracker_private.owns_slot(job.creator,job.creator_session))
      or (tracker_private.has_dispatch_role('patrol') and tracker_private.owns_slot(job.patrol,job.patrol_session))) then
    raise exception 'Driver assistance is unavailable for this request.';
  end if;
  if job.assistance_requested_at is not null then return; end if;
  if job.status='Complete' then raise exception 'This request is already closed.'; end if;
  if message is not null then
    insert into tracker_private.job_comments(job_id,author,body,private)
      select p_id,s.display_name,message,false from tracker_private.sessions s where s.id=sid
      returning id into message_id;
  end if;
  update public.jobs set assistance_requested_at=clock_timestamp(),assistance_requested_by=auth.uid(),
    assistance_message_id=message_id where id=p_id;
  insert into public.tracker_audit(action,role,display_name,session_id,ip,job_id)
    select 'Requested driver assistance',public.staff_role(),s.display_name,sid,tracker_private.request_ip(),p_id
    from tracker_private.sessions s where s.id=sid;
end $$;

create function public.driver_assistance_note(public.jobs) returns jsonb
language sql stable security definer set search_path='' as $$
  select jsonb_build_object('body',c.body,'author',c.author,'created_at',c.created_at)
  from public.jobs j join tracker_private.job_comments c on c.id=j.assistance_message_id and c.job_id=j.id
  where j.id=$1.id and public.staff_role() is not null and
    (tracker_private.is_job_participant(j) or public.staff_role() in ('admin','supervisor')
      or (tracker_private.has_dispatch_role('driver') and j.status <> 'Complete' and j.driver is null))
$$;

create function public.update_dispatch_slot(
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

create or replace function public.claim_job(p_id bigint) returns void
language sql security invoker set search_path='' as $$
  select public.update_dispatch_slot(p_id,'driver','claim')
$$;
create or replace function public.finish_job(p_id bigint) returns void
language sql security invoker set search_path='' as $$
  select public.update_dispatch_slot(p_id,'driver','finish')
$$;
create or replace function public.finish_job_with_comment(p_id bigint,p_body text,p_private boolean) returns void
language sql security invoker set search_path='' as $$
  select public.update_dispatch_slot(p_id,'driver','finish',p_body,p_private)
$$;

revoke execute on function public.assign_officer_post(uuid,integer,bigint),
  public.can_view_dispatch_job(public.jobs),public.driver_assistance_note(public.jobs),
  public.request_driver_assistance(bigint,text),public.update_dispatch_slot(bigint,text,text,text,boolean)
  from public,anon;
grant execute on function public.assign_officer_post(uuid,integer,bigint),
  public.can_view_dispatch_job(public.jobs),public.driver_assistance_note(public.jobs),
  public.request_driver_assistance(bigint,text),public.update_dispatch_slot(bigint,text,text,text,boolean)
  to authenticated;

create or replace function tracker_private.register_staff() returns trigger
language plpgsql security definer set search_path='' as $$
declare
  meta jsonb := new.raw_user_meta_data;
  first_part text := nullif(trim(meta->>'first_name'),'');
  last_part text := nullif(trim(meta->>'last_name'),'');
  nick text := nullif(trim(meta->>'nickname'),'');
  requested jsonb := meta->'roles';
begin
  if tg_op = 'UPDATE' then
    update public.staff set "EmailConfirmed" = new.email_confirmed_at is not null,
      revision = revision + 1 where id = new.id;
  elsif meta ? 'roles' then
    if first_part is null or last_part is null or length(first_part)>39 or length(last_part)>39
       or length(nick)>80 or concat(first_part,last_part,nick) ~ '[[:cntrl:]]'
       or jsonb_typeof(requested) <> 'array' or jsonb_array_length(requested)=0
       or not (requested <@ '["driver","patrol","post","supervisor"]'::jsonb) then
      raise exception 'Invalid name or requested roles';
    end if;
    insert into public.staff(id,name,first_name,last_name,nickname,role,also_officer,also_patrol,"EmailConfirmed")
    values(new.id,coalesce(nick,first_part||' '||last_part),first_part,last_part,nick,
      case when requested ? 'supervisor' then 'supervisor'
           when requested ? 'driver' then 'driver' when requested ? 'post' then 'post' else 'patrol' end,
      requested ? 'driver' and requested ? 'post',requested ? 'patrol',new.email_confirmed_at is not null);
  end if;
  return new;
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
      assigned_post_id=case when p_roles && array['post','supervisor'] then assigned_post_id end,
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
      assigned_post_id=case when p_roles && array['post','supervisor'] then assigned_post_id end,
      revision=revision+1 where id=p_id;
  else raise exception 'This account change is not allowed.'; end if;
  insert into public.tracker_audit(action,role,display_name,session_id,ip,detail)
    select case when p_action='approve_with_roles' then 'approve' else p_action end,actor,name,tracker_private.session_id(),tracker_private.request_ip(),
      concat(p_id,' ',array_to_string(p_roles,', ')) from public.staff where id=auth.uid();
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
    'assigned_post_id',s.assigned_post_id,'blocked',s.blocked,'revision',s.revision)), '[]'::jsonb)
    from public.staff s join auth.users u on u.id=s.id
    where s.role is distinct from 'admin'
      and (p_accounts or (s."EmailConfirmed" and s."AdminConfirmed")));
end $$;


alter table tracker_private.role_requests drop constraint role_requests_role_check,
  add constraint role_requests_role_check check (role in ('driver','patrol','post'));

drop trigger staff_clear_granted_role_requests on public.staff;
create trigger staff_clear_granted_role_requests
after update of role,also_officer,also_patrol on public.staff
for each row when (old.role is distinct from new.role or old.also_officer is distinct from new.also_officer
  or old.also_patrol is distinct from new.also_patrol)
execute function tracker_private.clear_granted_role_requests();

create or replace function public.request_tracker_role(p_role text) returns void
language plpgsql security definer set search_path='' as $$
declare person public.staff;
begin
  if p_role is null or p_role not in ('driver','patrol','post') then
    raise exception 'Choose Driver or Officer.';
  end if;
  select * into person from public.staff where id=auth.uid() for update;
  perform public.account_status();
  if p_role=any(tracker_private.staff_views(person)) then
    raise exception 'You already have access to this profile.';
  end if;
  insert into tracker_private.role_requests(user_id,role) values (person.id,p_role)
  on conflict (user_id,role) do nothing;
end $$;


create or replace function public.approve_tracker_role(p_user_id uuid,p_role text) returns void
language plpgsql security definer set search_path='' as $$
declare
  actor text;
  person public.staff;
  roles text[];
begin
  -- Match manage_staff's lock order and serialize changes to a staff member's roles.
  perform 1 from public.staff where id in (auth.uid(),p_user_id) order by id for update;
  actor := public.staff_role();
  if coalesce(actor,'') not in ('admin','supervisor') then
    raise exception 'Manager access required.' using errcode='42501';
  end if;
  select * into person from public.staff where id=p_user_id
    and "EmailConfirmed" and "AdminConfirmed" and not blocked;
  if not found or not exists (
    select 1 from tracker_private.role_requests where user_id=p_user_id and role=p_role
  ) then
    raise exception 'This request is no longer available. Refresh and try again.';
  end if;
  if not (p_role=any(tracker_private.staff_views(person))) then
    roles := array_append(tracker_private.staff_views(person),p_role);
    update public.staff set
      role=case when 'driver'=any(roles) then 'driver'
        when 'post'=any(roles) then 'post' else 'patrol' end,
      also_officer=roles @> array['driver','post'],
      also_patrol='patrol'=any(roles),revision=revision+1
    where id=p_user_id;
    insert into public.tracker_audit(action,role,display_name,session_id,ip,detail)
      select 'Approve role request',actor,name,tracker_private.session_id(),tracker_private.request_ip(),
        concat(p_user_id,' ',p_role) from public.staff where id=auth.uid();
  end if;
  delete from tracker_private.role_requests where user_id=p_user_id and role=p_role;
end $$;


revoke update on public.job_options from authenticated;
grant update(label,requires_location,buildings,classification,eligibility) on public.job_options to authenticated;

notify pgrst,'reload schema';
commit;
