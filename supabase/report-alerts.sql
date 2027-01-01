-- Apply after job-assistance.sql. Both foreground polling and push use this function.
begin;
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
$$;

commit;
