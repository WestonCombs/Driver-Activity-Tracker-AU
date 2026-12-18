-- Apply after officer-request-location.sql and multi-job-dispatch.sql.
begin;

create table tracker_private.shift_presence (
  id bigint generated always as identity primary key,
  staff_id uuid not null references public.staff(id) on delete cascade,
  role text not null check (role in ('post','driver','patrol')),
  kind text not null check (kind in ('visit','duty','job','claim')),
  post text,
  observed_at timestamptz not null default clock_timestamp()
);
alter table tracker_private.shift_presence enable row level security;
create index shift_presence_time on tracker_private.shift_presence(observed_at);
create index shift_presence_staff_role on tracker_private.shift_presence(staff_id,role,observed_at desc);

create function tracker_private.add_shift_presence(p_role text,p_kind text,p_post bigint,p_building text)
returns void language plpgsql security definer set search_path='' as $$
declare
  worker uuid := auth.uid();
  assignment text;
begin
  if p_role='patrol' then
    select 'Building ' || building_number into assignment
    from public.job_options where id=tracker_private.patrol_post();
  elsif p_role='post' then
    select label || case when p_building=any(buildings) then ' · ' || p_building else '' end
      into assignment from public.job_options where id=p_post and category='location';
  end if;
  if p_kind='duty' and p_role in ('post','patrol') and assignment is null then
    raise exception 'Choose your current work location before reporting for duty.';
  end if;
  -- A reload during the same minute is one visit. A new assignment is a new visit.
  if p_kind='visit' and exists (
    select 1 from tracker_private.shift_presence
    where staff_id=worker and role=p_role and kind='visit' and post is not distinct from assignment
      and observed_at >= date_trunc('minute',clock_timestamp())
  ) then return; end if;
  insert into tracker_private.shift_presence(staff_id,role,kind,post)
    values (worker,p_role,p_kind,assignment);
end $$;
revoke execute on function tracker_private.add_shift_presence(text,text,bigint,text) from public,anon,authenticated;

create function public.record_shift_presence(p_role text,p_kind text,p_post bigint,p_building text)
returns void language plpgsql security definer set search_path='' as $$
begin
  if p_kind is null or p_kind not in ('visit','duty') or p_role is null
    or p_role not in ('post','driver','patrol') or not tracker_private.has_dispatch_role(p_role) then
    raise exception 'Access to this dispatch role is required.';
  end if;
  if p_kind='duty' and p_role='post' and not exists (
    select 1 from public.job_options where id=p_post and category='location'
      and (coalesce(cardinality(buildings),0)=0 or p_building=any(buildings))
  ) then raise exception 'Choose a valid work location and any required building location.'; end if;
  -- Serialize visits from multiple tabs sharing this session.
  perform 1 from tracker_private.sessions where id=tracker_private.session_id() and user_id=auth.uid() for update;
  if not found then raise exception 'Sign in again.'; end if;
  perform tracker_private.add_shift_presence(p_role,p_kind,p_post,p_building);
end $$;
revoke execute on function public.record_shift_presence(text,text,bigint,text) from public,anon;
grant execute on function public.record_shift_presence(text,text,bigint,text) to authenticated;

create function tracker_private.record_claim_presence() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if new.driver_session is distinct from old.driver_session
    and new.driver_session=tracker_private.session_id() and new.driver=auth.uid() then
    perform tracker_private.add_shift_presence('driver','claim',null,null);
  end if;
  if new.patrol_session is distinct from old.patrol_session
    and new.patrol_session=tracker_private.session_id() and new.patrol=auth.uid() then
    perform tracker_private.add_shift_presence('patrol','claim',null,null);
  end if;
  return new;
end $$;
revoke execute on function tracker_private.record_claim_presence() from public,anon,authenticated;
create trigger record_claim_presence after update of driver_session,patrol_session on public.jobs
  for each row execute function tracker_private.record_claim_presence();

create function public.current_shift_roster(p_start timestamptz,p_previous timestamptz,p_end timestamptz)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare current_time_at timestamptz := statement_timestamp();
begin
  if public.staff_role() is null or public.staff_role() not in ('supervisor','admin') then
    raise exception 'Manager access required.';
  end if;
  if p_start is null or p_end is null or p_previous is null
    or current_time_at < p_start or current_time_at >= p_end
    or p_end-p_start not between interval '7 hours' and interval '9 hours'
    or p_start-p_previous not between interval '7 hours' and interval '9 hours' then
    raise exception 'Choose the current shift.';
  end if;
  return (
    with events as (
      select e.*
      from tracker_private.shift_presence e
      join public.staff s on s.id=e.staff_id
      where e.observed_at >= p_previous and e.observed_at <= current_time_at
        and not s.blocked and s."EmailConfirmed" and s."AdminConfirmed"
        and e.role=any(tracker_private.staff_views(s))
    ), summary as (
      select staff_id,
        count(*) filter (where observed_at < p_start-interval '1 hour') >= 2 as established,
        bool_or(observed_at >= p_start) as current_activity,
        bool_or(observed_at >= p_start+interval '2 hours' or (kind='duty' and observed_at >= p_start)) as confirmed
      from events group by staff_id
    ), latest as (
      select distinct on (staff_id) staff_id,role
      from events where observed_at >= p_start-interval '1 hour'
      order by staff_id,observed_at desc,id desc
    ), assignment as (
      select distinct on (staff_id,role) staff_id,role,post
      from events where observed_at >= p_start-interval '1 hour' and post is not null
      order by staff_id,role,observed_at desc,id desc
    ), roster as (
      select l.role,a.post,
        coalesce(nullif(trim(concat_ws(' ',s.first_name,s.last_name)),''),s.name) as name,
        r.established and not r.confirmed as overtime
      from latest l
      join summary r using (staff_id)
      join public.staff s on s.id=l.staff_id
      left join assignment a on a.staff_id=l.staff_id and a.role=l.role
      where r.confirmed or not r.established
        or (r.current_activity and current_time_at < p_start+interval '2 hours')
    )
    select coalesce(jsonb_agg(to_jsonb(roster) order by role,post nulls last,overtime,name),'[]'::jsonb)
    from roster
  );
end $$;
revoke execute on function public.current_shift_roster(timestamptz,timestamptz,timestamptz) from public,anon;
grant execute on function public.current_shift_roster(timestamptz,timestamptz,timestamptz) to authenticated;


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
    insert into public.jobs(kind,title,location,building,notes,creator,requester,status,creator_session,origin_post_id,dispatch_role)
    values ('request',p_title,p_location,p_building,p_notes,person.id,person.name,'Pending',sid,destination.id,
      case when destination.classification='building' then 'patrol' else 'driver' end);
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

commit;
