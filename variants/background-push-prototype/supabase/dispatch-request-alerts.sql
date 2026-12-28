-- Apply after dispatch-notifications.sql.
begin;

create function public.dispatch_request_alerts()
returns table(event_id text, occurred_at timestamptz)
language plpgsql stable security definer set search_path='' as $$
declare
  driver_allowed boolean;
  patrol_allowed boolean;
begin
  perform public.account_status();
  driver_allowed := tracker_private.has_dispatch_role('driver');
  patrol_allowed := tracker_private.has_dispatch_role('patrol')
    and tracker_private.patrol_post() is not null;
  if not driver_allowed and not patrol_allowed then return; end if;

  return query
    select distinct j.id::text || ':' || extract(epoch from route.requested_at)::text,
      route.requested_at
    from public.jobs j
    cross join lateral (values
      (driver_allowed and j.driver is null,
        case when j.dispatch_role='driver' then j.created_at else j.assistance_requested_at end),
      (patrol_allowed and j.patrol is null and public.patrol_queue_job(j),
        case when j.dispatch_role='patrol' then j.created_at else j.patrol_requested_at end)
    ) as route(eligible, requested_at)
    where j.kind='request' and j.status <> 'Complete'
      and j.revoked_at is null and j.deleted_at is null
      and route.eligible
      and route.requested_at between now()-interval '10 minutes' and now()
    order by 2 desc, 1 desc
    limit 100;
end $$;

revoke all on function public.dispatch_request_alerts() from public,anon;
grant execute on function public.dispatch_request_alerts() to authenticated;

notify pgrst, 'reload schema';
commit;
