-- Apply after dispatch-request-alerts.sql, officer-request-actions.sql and all existing migrations.
begin;

-- Shared eligibility for authenticated polling and server-side push. No public access to
-- these explicit-account helpers. Manager previews do not make a supervisor a queue responder.
create function tracker_private.dispatch_alert_events(p_user uuid,p_session uuid,p_type text,p_after timestamptz)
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
        and (j.origin_post_id=a.patrol_post_id or (j.dispatch_role<>'supervisor' and not exists(
          select from public.job_options o where o.id=j.origin_post_id and o.classification='building'))),
        case when j.dispatch_role='patrol' then j.created_at else j.patrol_requested_at end),
      (a.role='supervisor' and j.dispatch_role='supervisor' and j.supervisor is null,
        coalesce(j.supervisor_requested_at,j.created_at))
    ) route(eligible,requested_at)
    where p_type='requests' and j.kind='request' and j.status<>'Complete'
      and j.revoked_at is null and j.deleted_at is null and route.eligible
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
revoke all on function tracker_private.dispatch_alert_events(uuid,uuid,text,timestamptz) from public,anon,authenticated;

create or replace function public.dispatch_request_alerts()
returns table(event_id text,occurred_at timestamptz)
language plpgsql stable security definer set search_path='' as $$
begin
  perform public.account_status();
  if public.staff_role() is null then return; end if;
  return query select e.* from tracker_private.dispatch_alert_events(auth.uid(),tracker_private.session_id(),'requests',now()-interval '10 minutes') e
    order by e.occurred_at desc,e.event_id desc limit 100;
end $$;

create or replace function public.dispatch_message_alerts()
returns table(event_id text,occurred_at timestamptz)
language plpgsql stable security definer set search_path='' as $$
begin
  perform public.account_status();
  if public.staff_role() is null then return; end if;
  return query select e.* from tracker_private.dispatch_alert_events(auth.uid(),tracker_private.session_id(),'messages',now()-interval '10 minutes') e
    order by e.occurred_at desc,e.event_id desc limit 100;
end $$;

-- Actual unread Communicate messages, not deliveries or the recent-alert window.
create function public.dispatch_communicate_unread() returns bigint
language plpgsql stable security definer set search_path='' as $$
begin
  perform public.account_status();
  if public.staff_role() is null then return 0; end if;
  return (select count(*) from tracker_private.dispatch_alert_events(auth.uid(),tracker_private.session_id(),'messages','-infinity'::timestamptz));
end $$;
revoke all on function public.dispatch_communicate_unread() from public,anon;
grant execute on function public.dispatch_communicate_unread() to authenticated;

-- Per-session/device opt-in. A subscription is a capability: never expose its endpoint or keys
-- to other users. Expired sessions cascade-delete subscriptions and delivery records.
create table tracker_private.dispatch_push_subscriptions (
  shift_end timestamptz not null,
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  session_id uuid not null references auth.sessions(id) on delete cascade,
  endpoint text not null unique,
  p256dh text not null, auth_key text not null,
  enrollment_ip inet not null,
  requests_since timestamptz, messages_since timestamptz,
  check (requests_since is not null or messages_since is not null)
);
create table tracker_private.dispatch_push_claims (
  subscription_id bigint not null references tracker_private.dispatch_push_subscriptions(id) on delete cascade,
  kind text not null check(kind in ('requests','messages')),
  event_id text not null,
  claimed_at timestamptz not null default now(),
  primary key(subscription_id,kind,event_id)
);
alter table tracker_private.dispatch_push_subscriptions enable row level security;
alter table tracker_private.dispatch_push_claims enable row level security;
revoke all on tracker_private.dispatch_push_subscriptions,tracker_private.dispatch_push_claims from public,anon,authenticated;

create function public.dispatch_push_preferences(p_endpoint text) returns jsonb
language plpgsql stable security definer set search_path='' as $$
begin
  perform public.account_status();
  return (select jsonb_build_object('requests',s.requests_since is not null,'messages',s.messages_since is not null)
    from tracker_private.dispatch_push_subscriptions s where s.endpoint=p_endpoint and s.user_id=auth.uid()
      and s.session_id=tracker_private.session_id());
end $$;

create function public.save_dispatch_push(p_subscription jsonb,p_session uuid,p_requests boolean,p_messages boolean,p_end timestamptz) returns void
language plpgsql security definer set search_path='' as $$
declare endpoint_value text := p_subscription->>'endpoint';
  public_key text := p_subscription->'keys'->>'p256dh';
  auth_value text := p_subscription->'keys'->>'auth';
  actor text;
begin
  perform public.account_status();
  actor := public.staff_role();
  if actor is null or p_session is distinct from tracker_private.session_id()
    or not (coalesce(p_requests,false) or coalesce(p_messages,false))
    or (p_requests and actor<>'supervisor' and not (tracker_private.has_dispatch_role('driver') or tracker_private.has_dispatch_role('patrol')))
    then raise exception 'Invalid background notification settings'; end if;
  -- Validate site-local boundaries, including overnight DST transitions.
  if p_end is null or p_end<=clock_timestamp()
    or (p_end at time zone 'America/Indiana/Indianapolis')::time not in (time '06:00',time '14:00',time '22:00')
    or clock_timestamp()<(((p_end at time zone 'America/Indiana/Indianapolis')-interval '8 hours')
      at time zone 'America/Indiana/Indianapolis')-interval '1 hour'
    then raise exception 'Outside shift registration window'; end if;
  -- Explicit provider allowlist; sender repeats URL validation before networking.
  if endpoint_value is null or length(endpoint_value)>2048 or endpoint_value !~
    '^https://(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|([A-Za-z0-9-]+\.)*notify\.windows\.com|([A-Za-z0-9-]+\.)*push\.apple\.com)/[!-~]+$'
    or public_key is null or public_key !~ '^[A-Za-z0-9_-]{87}=?$'
    or auth_value is null or auth_value !~ '^[A-Za-z0-9_-]{22}={0,2}$'
    then raise exception 'Unsupported push subscription'; end if;
  -- Never transfer an active endpoint between accounts/sessions silently.
  insert into tracker_private.dispatch_push_subscriptions as s(shift_end,user_id,session_id,endpoint,p256dh,auth_key,enrollment_ip,requests_since,messages_since)
    values(p_end,auth.uid(),p_session,endpoint_value,public_key,auth_value,tracker_private.request_ip(),
      case when p_requests then now() end,case when p_messages then now() end)
    on conflict(endpoint) do update set shift_end=p_end,p256dh=excluded.p256dh,auth_key=excluded.auth_key,enrollment_ip=excluded.enrollment_ip,
      requests_since=case when p_requests then case when s.shift_end=p_end then coalesce(s.requests_since,now()) else now() end end,
      messages_since=case when p_messages then case when s.shift_end=p_end then coalesce(s.messages_since,now()) else now() end end
    where s.user_id=auth.uid() and s.session_id=p_session;
  if not found then raise exception 'This device has an existing subscription. Turn it off before enabling again.'; end if;
end $$;

create function public.remove_dispatch_push(p_endpoint text,p_session uuid) returns boolean
language plpgsql security definer set search_path='' as $$
begin
  if p_session is distinct from tracker_private.session_id() or not tracker_private.allowed() then
    raise exception 'Sign in again'; end if;
  delete from tracker_private.dispatch_push_subscriptions s where s.endpoint=p_endpoint
    and s.user_id=auth.uid() and s.session_id=p_session;
  return found;
end $$;
revoke all on function public.dispatch_push_preferences(text),public.save_dispatch_push(jsonb,uuid,boolean,boolean,timestamptz),public.remove_dispatch_push(text,uuid) from public,anon;
grant execute on function public.dispatch_push_preferences(text),public.save_dispatch_push(jsonb,uuid,boolean,boolean,timestamptz),public.remove_dispatch_push(text,uuid) to authenticated;

-- The sender cannot rely on old entitlement, an expired session, or a blocked account/IP.
create function tracker_private.dispatch_push_allowed(s tracker_private.dispatch_push_subscriptions) returns boolean
language sql stable set search_path='' as $$
  select s.shift_end>now() and exists(select from auth.sessions a join public.staff p on p.id=a.user_id
    join tracker_private.sessions t on t.id=a.id and t.user_id=p.id
    where a.id=s.session_id and a.user_id=s.user_id and p.role is not null
      and (a.not_after is null or a.not_after>now())
      and (p.role='admin' or (not p.blocked and p."EmailConfirmed" and p."AdminConfirmed"
        and (p.revoked_before is null or a.created_at>p.revoked_before)))
      and (p.role in ('supervisor','admin') or t.display_name is not null)
      and not exists(select from public.tracker_blocks b where b.lifted_at is null
        and (b.expires_at is null or b.expires_at>now())
        and (b.session_id=s.session_id or b.ip=s.enrollment_ip or b.ip=t.login_ip)))
$$;
revoke all on function tracker_private.dispatch_push_allowed(tracker_private.dispatch_push_subscriptions) from public,anon,authenticated;

-- Atomic reservation prevents two sender runs from delivering the same event. A failed or
-- crashed delivery is intentionally not replayed; subsequent new messages remain eligible.
create function public.claim_dispatch_push() returns table(subscription_id bigint,kind text,event_id text)
language plpgsql security definer set search_path='' as $$
begin
  delete from tracker_private.dispatch_push_claims c where c.claimed_at<now()-interval '1 day';
  return query with candidates as (
    select s.id as sid,v.kind,e.event_id from tracker_private.dispatch_push_subscriptions s
      cross join lateral (values('requests',s.requests_since),('messages',s.messages_since)) v(kind,since)
      cross join lateral tracker_private.dispatch_alert_events(s.user_id,s.session_id,v.kind,
        greatest(v.since,now()-interval '10 minutes')) e
      where v.since is not null and tracker_private.dispatch_push_allowed(s)
        and not exists(select from tracker_private.dispatch_push_claims c
          where c.subscription_id=s.id and c.kind=v.kind and c.event_id=e.event_id)
      order by e.occurred_at,s.id limit 100
  ) insert into tracker_private.dispatch_push_claims as c(subscription_id,kind,event_id)
      select sid,candidates.kind,candidates.event_id from candidates on conflict do nothing
      returning c.subscription_id,c.kind,c.event_id;
end $$;

-- Recheck each claimed event immediately before any network delivery.
create function public.dispatch_push_delivery(p_subscription bigint,p_kind text,p_event text) returns jsonb
language sql stable security definer set search_path='' as $$
  select jsonb_build_object('endpoint',s.endpoint,'keys',jsonb_build_object('p256dh',s.p256dh,'auth',s.auth_key),'user_id',s.user_id,'expires',extract(epoch from s.shift_end)*1000)
  from tracker_private.dispatch_push_subscriptions s
  join tracker_private.dispatch_push_claims c on c.subscription_id=s.id and c.kind=p_kind and c.event_id=p_event
  cross join lateral (select case p_kind when 'requests' then s.requests_since when 'messages' then s.messages_since end since) v
  where s.id=p_subscription and v.since is not null and tracker_private.dispatch_push_allowed(s)
    and c.claimed_at>=now()-interval '10 minutes'
    and exists(select from tracker_private.dispatch_alert_events(s.user_id,s.session_id,p_kind,
      greatest(v.since,now()-interval '10 minutes')) e where e.event_id=p_event)
$$;

create function public.expire_dispatch_push(p_subscription bigint,p_endpoint text) returns void
language sql security definer set search_path='' as $$
  delete from tracker_private.dispatch_push_subscriptions s where s.id=p_subscription and s.endpoint=p_endpoint
$$;
revoke all on function public.claim_dispatch_push(),public.dispatch_push_delivery(bigint,text,text),public.expire_dispatch_push(bigint,text) from public,anon,authenticated;
grant execute on function public.claim_dispatch_push(),public.dispatch_push_delivery(bigint,text,text),public.expire_dispatch_push(bigint,text) to service_role;

-- Return comment IDs with the Messenger job log so the UI acknowledges only loaded messages.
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
        'created_at',c.created_at,'mine',c.author_id=actor,'comment_id',c.id) order by c.id)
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

