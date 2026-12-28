\set ON_ERROR_STOP on
\ir fixture.sql
\ir predecessor-functions.sql

revoke execute on function public.comment_on_job(bigint,text,boolean),
  public.read_job_messages(bigint,bigint) from public, anon;
grant execute on function public.comment_on_job(bigint,text,boolean),
  public.read_job_messages(bigint,bigint) to authenticated;

\ir dispatch-notifications.sql
\ir dispatch-request-alerts.sql
