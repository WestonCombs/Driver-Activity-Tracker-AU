-- Apply after confirm-response.sql.
begin;

alter table public.jobs
  add column deleted_at timestamptz,
  add column deleted_by uuid,
  add column deleted_by_role text,
  add column deleted_by_name text,
  add column is_statement boolean not null default false,
  add constraint valid_job_deletion check (
    (deleted_at is null and deleted_by is null and deleted_by_role is null and deleted_by_name is null)
    or (deleted_at is not null and deleted_by is not null and deleted_by_role is not null
      and deleted_by_role in ('supervisor','admin') and deleted_by_name is not null
      and status='Complete' and completed_at is not null and completed_at=deleted_at and revoked_at is null)
  ),
  add constraint statement_is_logged check (
    not is_statement or (kind='activity' and status='Complete' and completed_at is not null
      and claimed_at is null and patrol_claimed_at is null and supervisor_claimed_at is null
      and notes ~ '[^[:space:]]')
  );

create index jobs_open_glance_idx on public.jobs(id desc) where status <> 'Complete';
create index jobs_deleted_by_idx on public.jobs(deleted_by) where deleted_by is not null;

-- Terminal history follows accounts across sign-ins.
drop policy completed_job_participant_history on public.jobs;
create policy completed_job_participant_history on public.jobs for select to authenticated
  using (status='Complete' and (select public.staff_role()) is not null
    and (select auth.uid()) in (creator,driver,patrol,supervisor,deleted_by));

alter table public.job_options add column is_statement boolean not null default false;

-- Retain the position of existing mobile report options when renaming them.
update public.job_options as legacy
set label=names.current_label
from (values ('Reporting an incident','Report an Incident'),
  ('Reporting an observation','Report an Observation')) as names(legacy_label,current_label)
where legacy.category in ('action','service') and legacy.label=names.legacy_label
  and not exists (select from public.job_options as current_option
    where current_option.category=legacy.category and current_option.label=names.current_label);

-- Existing entries with these names become untimed reports.
insert into public.job_options(category,label,eligibility,requires_location,is_statement)
values ('service','Report an Incident',null,false,true),
  ('service','Report an Observation',null,false,true),
  ('action','Report an Incident','shared',false,true),
  ('action','Report an Observation','shared',false,true)
on conflict (category,label) do update set eligibility=excluded.eligibility,
  requires_location=false,is_statement=true;

create function public.delete_unfinished_job(p_id bigint) returns void
language plpgsql security definer set search_path='' as $$
declare
  actor uuid := auth.uid();
  actor_role text := public.staff_role();
  sid uuid := tracker_private.session_id();
  actor_profile jsonb;
  actor_name text;
  job public.jobs;
  changed_at timestamptz;
begin
  if actor_role is null or actor_role not in ('supervisor','admin') then
    raise exception 'Supervisor or admin access is required.' using errcode='42501';
  end if;
  actor_profile := tracker_private.registered_name(actor);
  select coalesce(nullif(actor_profile->>'nickname',''),actor_profile->>'full',s.display_name)
    into actor_name from tracker_private.sessions s where s.id=sid and s.user_id=actor;
  if not found then raise exception 'Sign in again.'; end if;

  select * into job from public.jobs where id=p_id for update;
  if not found then raise exception 'Job unavailable.'; end if;
  if job.deleted_at is not null then return; end if;
  if job.status='Complete' then raise exception 'This job is already closed.'; end if;
  changed_at := clock_timestamp();

  update public.jobs set status='Complete',completed_at=changed_at,
    deleted_at=changed_at,deleted_by=actor,deleted_by_role=actor_role,deleted_by_name=actor_name
    where id=p_id;
  insert into public.tracker_audit(action,role,display_name,session_id,ip,job_id,detail,occurred_at)
    values ('Deleted unfinished job',actor_role,actor_name,sid,tracker_private.request_ip(),p_id,job.title,changed_at);
end $$;

revoke execute on function public.delete_unfinished_job(bigint) from public,anon;
grant execute on function public.delete_unfinished_job(bigint) to authenticated;

-- Keep chat access separate from dispatch-slot ownership, which is session-based.
create function tracker_private.can_use_job_chat(j public.jobs, viewer text) returns boolean
language sql stable set search_path='' as $$
  select viewer is not null and (viewer in ('supervisor','admin') or
    (j.revoked_at is null and coalesce(auth.uid() in (j.creator,j.driver,j.patrol,j.supervisor,j.deleted_by),false)))
$$;

create or replace function public.comment_on_job(p_id bigint,p_body text,p_private boolean)
returns void language plpgsql security definer set search_path='' as $$
declare
  viewer text := public.staff_role();
begin
  if not exists (select from public.jobs j where j.id=p_id and tracker_private.can_use_job_chat(j,viewer))
    then raise exception 'Job conversation unavailable.' using errcode='42501'; end if;
  if p_body is null or p_body !~ '[^[:space:]]' then raise exception 'Enter a message.'; end if;
  insert into tracker_private.job_comments(job_id,author,author_id,body,private)
    select p_id,s.display_name,s.user_id,btrim(p_body),coalesce(p_private,false)
      from tracker_private.sessions s where s.id=tracker_private.session_id() and s.user_id=auth.uid();
  if not found then raise exception 'Sign in again.'; end if;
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

create or replace function tracker_private.audit_job() returns trigger language plpgsql
security definer set search_path='' as $$
declare
  sid uuid := tracker_private.session_id();
  event text;
begin
  if tg_op='INSERT' then event := case when new.is_statement then 'Submitted report' else 'Created job' end;
  elsif old.status=new.status or new.revoked_at is not null or new.deleted_at is not null then return new;
  elsif new.status='In progress' then event := 'Claimed job';
  elsif new.status='Complete' then event := 'Finished job';
  else return new;
  end if;
  insert into public.tracker_audit(action,role,display_name,session_id,ip,job_id)
    select event,public.staff_role(),t.display_name,sid,tracker_private.request_ip(),new.id
      from tracker_private.sessions t where t.id=sid;
  return new;
end $$;

create or replace function public.job_comments(p_id bigint)
returns table(author text, body text, private boolean, created_at timestamptz,
  author_profile jsonb, message_id text, mine boolean)
language sql stable security definer set search_path='' as $$
  select c.author,c.body,c.private,c.created_at,tracker_private.registered_name(c.author_id),
    c.id::text,coalesce(c.author_id=auth.uid(),false)
  from tracker_private.job_comments c join public.jobs j on j.id=c.job_id
  cross join (select public.staff_role() as role) viewer
  where j.id=p_id and tracker_private.can_use_job_chat(j,viewer.role)
    and (not c.private or c.author_id=auth.uid() or viewer.role in ('supervisor','admin'))
  order by c.id
$$;

create or replace function public.unread_job_messages(public.jobs) returns bigint
language sql stable security definer set search_path='' as $$
  select count(*) from tracker_private.job_comments c
  where tracker_private.can_use_job_chat($1,public.staff_role())
    and c.job_id=$1.id and c.author_id is distinct from auth.uid()
    and (not c.private or public.staff_role() in ('supervisor','admin'))
    and c.id>coalesce((select r.through_id from tracker_private.job_message_reads r
      where r.job_id=$1.id and r.user_id=auth.uid()),0)
$$;

create or replace function public.read_job_messages(p_id bigint,p_through bigint) returns void
language plpgsql security definer set search_path='' as $$
declare
  viewer text := public.staff_role();
  seen bigint;
begin
  if viewer is null or not exists (select from public.jobs j
    where j.id=p_id and tracker_private.can_use_job_chat(j,viewer)) then return; end if;
  select max(c.id) into seen from tracker_private.job_comments c where c.job_id=p_id and c.id<=p_through
    and (not c.private or c.author_id=auth.uid() or viewer in ('supervisor','admin'));
  if seen is null then return; end if;
  insert into tracker_private.job_message_reads as r(job_id,user_id,through_id) values(p_id,auth.uid(),seen)
  on conflict (job_id,user_id) do update set through_id=excluded.through_id
    where r.through_id<excluded.through_id;
end $$;

create or replace function public.dispatch_messenger(p_action text,p_target text default null,p_body text default '',
  p_attachment jsonb default null,p_direct boolean default null,p_files boolean default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  actor uuid := auth.uid();
  actor_role text := public.staff_role();
  flags tracker_private.messenger_flags;
  target uuid;
  job public.jobs;
begin
  if actor_role is null then raise exception 'Staff access required'; end if;
  select * into flags from tracker_private.messenger_flags;
  if p_action='flags' then return to_jsonb(flags)-'singleton'; end if;
  if p_action='settings' then raise exception 'Messaging settings are managed in the database'; end if;
  if p_action='jobs' then
    return coalesce((select jsonb_agg(
      to_jsonb(j) || jsonb_build_object('in_recent_requests',
        coalesce(actor in (j.creator,j.driver,j.patrol,j.supervisor,j.deleted_by),false),
        'participants', (
        select coalesce(jsonb_agg(person.label order by person.slot), '[]')
        from (
          select distinct on (coalesce(v.id::text, v.slot::text))
            v.slot, coalesce(nullif(n.profile->>'nickname',''), v.saved_name, n.profile->>'full') label
          from (values (1,j.creator,j.requester), (2,j.driver,j.driver_name), (3,j.patrol,j.patrol_name), (4,j.supervisor,j.supervisor_name))
            as v(slot,id,saved_name)
          cross join lateral (select tracker_private.registered_name(v.id) as profile) n
          where v.id is not null or nullif(v.saved_name,'') is not null
          order by coalesce(v.id::text, v.slot::text), v.slot
        ) person
        where person.label is not null
      )) order by coalesce(j.completed_at,j.created_at) desc, j.id desc)
      from public.jobs j where tracker_private.can_use_job_chat(j,actor_role)
        and (actor in (j.creator,j.driver,j.patrol,j.supervisor,j.deleted_by)
          or exists (select from tracker_private.job_comments c where c.job_id=j.id and c.author_id=actor)
          or exists (select from tracker_private.messages m where m.job_id=j.id and m.sender=actor))),'[]');
  end if;
  if p_action in ('job_files','job_send','job_log') then
    select * into job from public.jobs j where j.id=p_target::bigint
      and tracker_private.can_use_job_chat(j,actor_role);
    if not found then raise exception 'Job conversation unavailable'; end if;
    if p_action='job_log' then
      return coalesce((select jsonb_agg(jsonb_build_object('author',c.author,'body',c.body,
        'created_at',c.created_at,'mine',c.author_id=actor) order by c.id)
        from tracker_private.job_comments c where c.job_id=job.id
          and (not c.private or c.author_id=actor or actor_role in ('admin','supervisor'))),'[]');
    end if;
    if p_action='job_files' then
      return coalesce((select jsonb_agg(to_jsonb(m) order by m.id) from tracker_private.messages m where m.job_id=job.id),'[]');
    end if;
    if p_attachment is null then
      perform public.comment_on_job(job.id,p_body,false);
      return '{}'::jsonb;
    end if;
  else
    if not flags.direct then raise exception 'Direct messages are disabled'; end if;
    if p_action='people' then
      return coalesce((select jsonb_agg(jsonb_build_object('id',s.id,'name',s.name,
        'profile',tracker_private.registered_name(s.id)) order by s.name) from public.staff s
        where s.id<>actor and s.role is not null and not s.blocked and
          (s.role='admin' or (s."EmailConfirmed" and s."AdminConfirmed"))),'[]');
    end if;
    if p_action='inbox' then
      return coalesce((select jsonb_agg(to_jsonb(t) order by t.id desc) from (
        select distinct on (peer) m.id,m.body,m.created_at,
          case when m.sender=actor then m.recipient else m.sender end peer
        from tracker_private.messages m where m.job_id is null and actor in (m.sender,m.recipient)
        order by peer,m.id desc) t),'[]');
    end if;
    target := p_target::uuid;
    if p_action='thread' then
      return coalesce((select jsonb_agg(to_jsonb(m) order by m.id) from tracker_private.messages m
        where (m.sender=actor and m.recipient=target) or (m.sender=target and m.recipient=actor)),'[]');
    end if;
    if p_action <> 'send' or target is null or target=actor or not exists (
      select from public.staff s where s.id=target and s.role is not null and not s.blocked and
        (s.role='admin' or (s."EmailConfirmed" and s."AdminConfirmed"))) then
      raise exception 'Recipient unavailable';
    end if;
  end if;
  if p_attachment is not null and (not flags.files or
      coalesce(length(p_attachment->>'name'),0) not between 1 and 255 or
      coalesce(length(p_attachment->>'data'),0) not between 1 and 699052 or
      (p_attachment->>'data') !~ '^[A-Za-z0-9+/]+={0,2}$' or
      octet_length(decode(p_attachment->>'data','base64')) > 524288) then
    raise exception 'File sharing is disabled or the attachment exceeds 512 KB';
  end if;
  if nullif(trim(p_body),'') is null and p_attachment is null then raise exception 'Enter a message'; end if;
  insert into tracker_private.messages(sender,recipient,job_id,body,attachment)
    values(actor,target,job.id,trim(p_body),p_attachment);
  return '{}'::jsonb;
end $$;

notify pgrst,'reload schema';
commit;
