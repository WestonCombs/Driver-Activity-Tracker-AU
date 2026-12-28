begin;

alter table public.job_options add column transport boolean not null default false;
alter table public.job_options add column transport_options jsonb not null default '{"driver":true,"patrol":true,"coverage":true}';
insert into public.job_options(category,label,transport)
values ('supervisor_action','Transport individual to office',true)
on conflict (category,label) do update set transport=true;

create table tracker_private.transport_messages (
  job_id bigint references public.jobs on delete cascade,
  audience text not null check (audience in ('driver','patrol','coverage')),
  body text not null check (length(body) between 1 and 1200),
  created_at timestamptz not null default now(),
  primary key(job_id,audience)
);

create function public.start_transport(
  p_option bigint,p_post bigint,p_building text,p_notes text,p_driver boolean,p_patrol boolean,
  p_cover boolean,p_rest boolean,p_driver_note text,p_patrol_note text,p_cover_note text
) returns bigint language plpgsql security definer set search_path='' as $$
declare
  sid uuid := tracker_private.session_id();
  actor text;
  action public.job_options;
  post public.job_options;
  job_id bigint;
begin
  if public.staff_role() is distinct from 'supervisor' then raise exception 'Supervisor access required'; end if;
  select display_name into strict actor from tracker_private.sessions where id=sid and user_id=auth.uid();
  select * into strict action from public.job_options where id=p_option and category='supervisor_action' and transport for share;
  if p_post is not null then
    select * into strict post from public.job_options where id=p_post and category='location' for share;
  end if;
  if post.classification='building' then
    if nullif(trim(p_building),'') is null or
       (cardinality(post.buildings)>0 and not (p_building=any(post.buildings))) then
      raise exception 'Choose the exact building location';
    end if;
  elsif coalesce(p_building,'')<>'' then raise exception 'Choose a building post first';
  end if;
  if (p_driver and action.transport_options->>'driver' is distinct from 'true') or
     (p_patrol and action.transport_options->>'patrol' is distinct from 'true') or
     (p_cover and action.transport_options->>'coverage' is distinct from 'true') then
    raise exception 'That assistance option is disabled';
  end if;
  insert into public.jobs(kind,title,location,building,notes,creator,requester,status,creator_session,
    dispatch_role,origin_post_id,assistance_requested_at)
  values(case when p_driver or p_patrol then 'request' else 'activity' end,action.label,
    coalesce(post.label,''),coalesce(p_building,''),coalesce(p_notes,''),auth.uid(),actor,
    case when p_driver or p_patrol then 'Pending' else 'In progress' end,sid,
    case when p_patrol then 'patrol' when p_driver then 'driver' else 'supervisor' end,
    case when post.classification='building' then post.id end,
    case when p_driver and p_patrol then now() end) returning id into job_id;
  insert into tracker_private.transport_messages(job_id,audience,body)
    select job_id,audience,body from (values
      ('driver',case when p_driver then nullif(trim(p_driver_note),'') end),
      ('patrol',case when p_patrol then nullif(trim(p_patrol_note),'') end),
      ('coverage',case when p_cover then
        (case when p_rest then 'Someone must cover the post for the rest of the shift.'
          else 'A security officer must cover the post until they get back.' end)
        || coalesce(' '||nullif(trim(p_cover_note),''),'') end)
    ) as notes(audience,body) where body is not null;
  return job_id;
end $$;

create function public.transport_notes(p_id bigint) returns table(audience text,body text,created_at timestamptz)
language sql stable security definer set search_path='' as $$
  select m.audience,m.body,m.created_at
  from tracker_private.transport_messages m join public.jobs j on j.id=m.job_id
  where m.job_id=p_id and (
    (m.audience in ('driver','coverage') and tracker_private.has_dispatch_role('driver')
      and (j.dispatch_role='driver' or j.assistance_requested_at is not null)
      and (tracker_private.owns_slot(j.driver,j.driver_session) or
        (public.staff_role() not in ('supervisor','admin') and j.driver is null and j.status<>'Complete')))
    or (m.audience in ('patrol','coverage') and public.patrol_queue_job(j)
      and (public.staff_role() not in ('supervisor','admin') or tracker_private.owns_slot(j.patrol,j.patrol_session))))
  order by m.created_at,m.audience
$$;

create table tracker_private.messenger_flags (
  singleton boolean primary key default true check(singleton),
  direct boolean not null default false,
  files boolean not null default false
);

create function public.transport_job_notes(j public.jobs) returns jsonb
language sql stable security definer set search_path='' as $$
  select coalesce(jsonb_agg(to_jsonb(n)), '[]') from public.transport_notes(j.id) n
$$;
insert into tracker_private.messenger_flags default values;

create table tracker_private.messages (
  id bigint generated always as identity primary key,
  sender uuid not null references auth.users on delete cascade,
  recipient uuid references auth.users on delete cascade,
  job_id bigint references public.jobs on delete cascade,
  body text not null check(length(body)<=4000),
  attachment jsonb,
  created_at timestamptz not null default now(),
  check ((recipient is null) <> (job_id is null))
);
create index on tracker_private.messages(sender,recipient,id);
create index on tracker_private.messages(recipient,sender,id);
create index on tracker_private.messages(job_id,id);

create function public.dispatch_messenger(p_action text,p_target text default null,p_body text default '',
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
  if p_action='settings' then
    if actor_role <> 'admin' then raise exception 'Admin access required'; end if;
    update tracker_private.messenger_flags set direct=coalesce(p_direct,direct),files=coalesce(p_files,files)
      returning * into flags;
  end if;
  if p_action in ('flags','settings') then return to_jsonb(flags)-'singleton'; end if;
  if p_action='jobs' then
    return coalesce((select jsonb_agg(to_jsonb(j) order by coalesce(j.completed_at,j.created_at) desc)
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

grant update(transport_options) on public.job_options to authenticated;
revoke execute on function public.start_transport(bigint,bigint,text,text,boolean,boolean,boolean,boolean,text,text,text),
  public.transport_notes(bigint), public.transport_job_notes(public.jobs),
  public.dispatch_messenger(text,text,text,jsonb,boolean,boolean) from public,anon;
grant execute on function public.start_transport(bigint,bigint,text,text,boolean,boolean,boolean,boolean,text,text,text),
  public.transport_notes(bigint), public.transport_job_notes(public.jobs),
  public.dispatch_messenger(text,text,text,jsonb,boolean,boolean) to authenticated;
notify pgrst,'reload schema';
commit;
