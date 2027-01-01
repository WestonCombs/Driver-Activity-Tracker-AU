-- After event-push and dispatch-radio. Uses the job message preference for requester updates.
begin;
set local lock_timeout='4s';
create index if not exists dispatch_prior_unread on tracker_private.job_comments(job_id,id)
 where sent_from_communicate and not private;
create index if not exists dispatch_driver_events on public.tracker_audit(occurred_at,job_id)
 where detail='driver' and action in ('Claimed dispatch slot','Dropped dispatch slot');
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
  select 'report:' || j.id::text,j.created_at
    from public.jobs j cross join actor a
    where p_type='requests' and a.role='supervisor' and j.is_statement
      and j.revoked_at is null and j.deleted_at is null
      and j.created_at between p_after and now()
  union all
  select c.id::text,c.created_at from tracker_private.job_comments c
    join public.jobs j on j.id=c.job_id cross join actor a
    left join tracker_private.job_message_reads r on r.job_id=j.id and r.user_id=p_user
    where p_type='messages' and c.sent_from_communicate and not c.private
      and c.author_id is distinct from p_user and c.id>coalesce(r.through_id,0)
      and j.revoked_at is null and j.deleted_at is null
      and (p_user in (j.creator,j.driver,j.patrol) or (a.role in ('supervisor','admin') and p_user=j.supervisor))
      and c.created_at between p_after and now()
      -- Only the earliest unread incoming message is an event. Do not limit the
      -- earlier-message check to the delivery window or a stale chat will alert again.
      and not exists (
        select from tracker_private.job_comments prior
        where prior.job_id=c.job_id and prior.sent_from_communicate and not prior.private
          and prior.author_id is distinct from p_user
          and prior.id>coalesce(r.through_id,0) and prior.id<c.id
      )
  union all
  -- Each real driver transition has a stable audit ID across retries and reclaims.
  select 'driver:'||a.id::text,a.occurred_at
    from public.tracker_audit a join public.jobs j on j.id=a.job_id cross join actor
    where p_type='messages' and j.creator=p_user and j.kind='request'
      and j.revoked_at is null and j.deleted_at is null
      and a.detail='driver' and a.action in ('Claimed dispatch slot','Dropped dispatch slot')
      and a.occurred_at between p_after and now()
$$;

create or replace function tracker_private.dispatch_radio(k text,ev text)
returns jsonb language sql stable set search_path='' as $$
 with target as (
    select c.job_id,c.author,null::text as transition from tracker_private.job_comments c
    where k='messages' and c.id=case when k='messages' and ev ~ '^[0-9]+$' then ev::bigint end
      and not c.private and c.sent_from_communicate
    union all
    select case when k='requests' then split_part(replace(ev,'report:',''),':',1)::bigint end,null::text,null::text
    where k='requests'
    union all
    select a.job_id,a.display_name,case a.action when 'Claimed dispatch slot' then 'JOB CLAIMED' else 'JOB DROPPED' end
    from public.tracker_audit a where k='messages' and a.detail='driver'
      and a.id=case when ev ~ '^driver:[0-9]+$' then split_part(ev,':',2)::bigint end
      and a.action in ('Claimed dispatch slot','Dropped dispatch slot')
 ), details as (
   select j.id,coalesce(o.notification_emoji,'') emoji,
     case when t.transition is not null then t.transition when k='messages' then 'UNREAD JOB MESSAGES'
       when ev like 'report:%' then 'NEW REPORT'
       when j.dispatch_role='supervisor' and split_part(ev,':',2)=extract(epoch from coalesce(j.supervisor_requested_at,j.created_at))::text then 'SUPERVISOR REQUEST'
       when split_part(ev,':',2)=extract(epoch from j.patrol_requested_at)::text then 'PATROL REQUEST'
       when split_part(ev,':',2)=extract(epoch from j.assistance_requested_at)::text then 'DRIVER REQUEST'
       when j.dispatch_role='patrol' then 'PATROL REQUEST'
       when j.dispatch_role='supervisor' then 'SUPERVISOR REQUEST'
       else 'DRIVER REQUEST' end heading,
     upper(regexp_replace(concat_ws(' | ',nullif(j.title,''),nullif(j.location,''),nullif(j.building,'')),'[[:space:]]+',' ','g')) summary,
     trim(regexp_replace(case when k='messages' then t.author else j.requester end,'[[:space:]]+',' ','g')) person
   from target t join public.jobs j on j.id=t.job_id
   left join public.job_options o on o.id=j.notification_option_id
   where j.deleted_at is null and j.revoked_at is null
 )
 select jsonb_build_object('job',id::text,'title',concat_ws(' ',nullif(emoji,''),heading),
 'body',left(summary,220)||chr(10)||concat_ws(' • ',case when person like '% %' then
    upper(left(person,1)||'. '||left(split_part(person,' ',-1),40))
    else upper(nullif(left(person,40),'')) end,'#'||id::text))
 from details
$$;
revoke all on function tracker_private.dispatch_radio(text,text) from public,anon,authenticated;

drop trigger if exists dispatch_driver_transition on public.tracker_audit;
create trigger dispatch_driver_transition after insert on public.tracker_audit for each row
 when (new.detail='driver' and new.action in ('Claimed dispatch slot','Dropped dispatch slot'))
 execute function tracker_private.wake_dispatch_push();
notify pgrst,'reload schema';
commit;
