-- Apply after supervisor-assistance.sql and job-chat-and-recent-requests.sql.
begin;

alter table public.jobs
  add column revoked_at timestamptz,
  add column supervisor_requested_at timestamptz,
  add constraint revoked_request_is_closed check (
    revoked_at is null or (kind='request' and status='Complete' and completed_at is not null)
  );

-- Keep the existing terminal status for all dispatch/communication functions,
-- but hide revoked records from every ordinary participant's history and queue.
create policy revoked_jobs_management_only on public.jobs as restrictive
  for select to authenticated using (
    revoked_at is null or (select public.staff_role()) in ('supervisor','admin')
  );

create function public.officer_request_action(p_id bigint,p_action text) returns void
language plpgsql security definer set search_path='' as $$
declare
  job public.jobs;
  sid uuid := tracker_private.session_id();
  actor_role text := public.staff_role();
  actor_name text;
  changed_at timestamptz;
begin
  if actor_role is null or actor_role in ('supervisor','admin')
    or not tracker_private.has_dispatch_role('post') then
    raise exception 'Officer access is required.' using errcode='42501';
  end if;
  if p_action is null or p_action not in ('revoke','supervisor') then
    raise exception 'Choose a valid request action.';
  end if;
  select display_name into actor_name from tracker_private.sessions
    where id=sid and user_id=auth.uid() for share;
  if not found then raise exception 'Sign in again.'; end if;

  -- Serialize this action with claim/drop/finish and other escalation calls.
  select * into job from public.jobs where id=p_id for update;
  if not found or job.kind <> 'request' or job.creator is distinct from auth.uid()
    or not tracker_private.owns_slot(job.creator,job.creator_session) then
    raise exception 'Only the officer who created this request can change it.' using errcode='42501';
  end if;
  if job.status='Complete' then raise exception 'This request is already closed.'; end if;
  changed_at := clock_timestamp();

  if p_action='revoke' then
    -- Preserve all original responder assignments, timestamps and comments.
    update public.jobs set status='Complete',completed_at=changed_at,revoked_at=changed_at where id=p_id;
  else
    if job.dispatch_role='supervisor' then return; end if;
    -- Reuse the supervisor queue and keep the original route as support. An
    -- existing responder stays assigned; a waiting responder can still claim.
    update public.jobs set dispatch_role='supervisor',supervisor_requested_at=changed_at,
      supervisor_building_request=exists(select from public.job_options
        where id=job.origin_post_id and classification='building'),
      patrol_requested_at=case when job.dispatch_role='patrol'
        then coalesce(job.patrol_requested_at,job.created_at) else job.patrol_requested_at end,
      assistance_requested_at=case when job.dispatch_role='driver'
        then coalesce(job.assistance_requested_at,job.created_at) else job.assistance_requested_at end,
      assistance_requested_by=case when job.dispatch_role='driver'
        then coalesce(job.assistance_requested_by,job.creator) else job.assistance_requested_by end
      where id=p_id;
  end if;

  insert into public.tracker_audit(action,role,display_name,session_id,ip,job_id,detail)
    values (case p_action when 'revoke' then 'Revoked request' else 'Requested supervisor' end,
      actor_role,actor_name,sid,tracker_private.request_ip(),p_id,job.title);
end $$;

revoke execute on function public.officer_request_action(bigint,text) from public,anon;
grant execute on function public.officer_request_action(bigint,text) to authenticated;

-- Revocation is logged explicitly above, rather than as a completed service.
create or replace function tracker_private.audit_job() returns trigger language plpgsql
security definer set search_path='' as $$
declare
  sid uuid := tracker_private.session_id();
  event text;
begin
  if tg_op='INSERT' then event := 'Created job';
  elsif old.status=new.status or new.revoked_at is not null then return new;
  elsif new.status='In progress' then event := 'Claimed job';
  elsif new.status='Complete' then event := 'Finished job';
  else return new;
  end if;
  insert into public.tracker_audit(action,role,display_name,session_id,ip,job_id)
    select event,public.staff_role(),t.display_name,sid,tracker_private.request_ip(),new.id
      from tracker_private.sessions t where t.id=sid;
  return new;
end $$;

-- The conversation endpoint is security-definer, so enforce the same revoked
-- visibility explicitly while preserving management access to the audit record.
create or replace function public.job_comments(p_id bigint)
returns table(author text, body text, private boolean, created_at timestamptz,
  author_profile jsonb, message_id text, mine boolean)
language sql stable security definer set search_path='' as $$
  select c.author,c.body,c.private,c.created_at,tracker_private.registered_name(c.author_id),
    c.id::text,coalesce(c.author_id=auth.uid(),false)
  from tracker_private.job_comments c join public.jobs j on j.id=c.job_id
  cross join (select public.staff_role() as role) viewer
  where j.id=p_id and (viewer.role in ('supervisor','admin') or
    (j.revoked_at is null and viewer.role is not null and tracker_private.is_job_participant(j)
      and (not c.private or c.author_id=auth.uid())))
  order by c.id
$$;

-- The messenger also bypasses table RLS; filter revoked conversations and
-- include the supervisor in the participants of the same escalated job.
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
      to_jsonb(j) || jsonb_build_object('participants', (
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
      from public.jobs j where (j.creator=actor or j.driver=actor or j.patrol=actor or j.supervisor=actor)
        and (j.revoked_at is null or actor_role in ('admin','supervisor'))),'[]');
  end if;
  if p_action in ('job_files','job_send','job_log') then
    select * into job from public.jobs j where j.id=p_target::bigint
      and (j.creator=actor or j.driver=actor or j.patrol=actor or j.supervisor=actor)
      and (j.revoked_at is null or actor_role in ('admin','supervisor'));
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
    if job.status='Complete' then raise exception 'This job is complete'; end if;
    if p_attachment is null then
      insert into tracker_private.job_comments(job_id,author,author_id,body,private)
        select job.id,s.display_name,actor,trim(p_body),false from tracker_private.sessions s
          where s.id=tracker_private.session_id() and nullif(trim(p_body),'') is not null;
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
