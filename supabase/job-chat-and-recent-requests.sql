begin;

-- Completed history follows the participant's account across sign-ins.
alter table public.jobs add column history_at timestamptz
  generated always as (coalesce(completed_at, created_at)) stored;

create index jobs_completed_history_idx on public.jobs(history_at desc,id desc)
  where status='Complete';

create policy completed_job_participant_history on public.jobs for select to authenticated
  using (status='Complete' and public.staff_role() is not null
    and (select auth.uid()) in (creator,driver,patrol));

-- Private configuration. Change these flags through the SQL Editor.
update tracker_private.messenger_flags set direct=false,files=false where singleton;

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
          from (values (1,j.creator,j.requester), (2,j.driver,j.driver_name), (3,j.patrol,j.patrol_name))
            as v(slot,id,saved_name)
          cross join lateral (select tracker_private.registered_name(v.id) as profile) n
          where v.id is not null or nullif(v.saved_name,'') is not null
          order by coalesce(v.id::text, v.slot::text), v.slot
        ) person
        where person.label is not null
      )) order by coalesce(j.completed_at,j.created_at) desc, j.id desc)
      from public.jobs j where j.creator=actor or j.driver=actor or j.patrol=actor),'[]');
  end if;
  if p_action in ('job_files','job_send','job_log') then
    select * into job from public.jobs j where j.id=p_target::bigint
      and (j.creator=actor or j.driver=actor or j.patrol=actor);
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
