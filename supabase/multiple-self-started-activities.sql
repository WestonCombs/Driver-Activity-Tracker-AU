-- Apply after multi-job-dispatch.sql, before deploying the additional activity confirmation.
-- Keep the lookup indexes but allow multiple unfinished Driver and Foot Patrol / Firewatch activities.
-- The separate one_active_supervisor_activity index is intentionally unchanged.
begin;

drop index if exists public.one_active_job;
drop index if exists public.one_active_patrol_job;

create index if not exists active_driver_activities on public.jobs ((coalesce(driver_session,driver)))
  where kind='activity' and status='In progress' and driver_finished_at is null;
create index if not exists active_patrol_activities on public.jobs (patrol_session)
  where kind='activity' and status='In progress' and patrol_finished_at is null;

commit;
