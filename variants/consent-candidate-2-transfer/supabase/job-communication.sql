-- Apply after profile-and-current-jobs.sql.
begin;

create table tracker_private.job_message_reads (
  job_id bigint not null references public.jobs(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  through_id bigint not null,
  primary key (job_id,user_id)
);
alter table tracker_private.job_message_reads enable row level security;
create index on tracker_private.job_message_reads(user_id);

create function tracker_private.is_job_participant(j public.jobs) returns boolean
language sql stable set search_path='' as $$
  select coalesce(j.driver_session=public.tracker_session_id()
    or j.creator_session=public.tracker_session_id()
    or (j.driver_session is null and j.driver=auth.uid())
    or (j.creator_session is null and j.creator=auth.uid()),false)
$$;

drop function public.job_comments(bigint);
create function public.job_comments(p_id bigint)
returns table(author text, body text, private boolean, created_at timestamptz,
  author_profile jsonb, message_id text, mine boolean)
language sql stable security definer set search_path='' as $$
  select c.author,c.body,c.private,c.created_at,tracker_private.registered_name(c.author_id),
    c.id::text,coalesce(c.author_id=auth.uid(),false)
  from tracker_private.job_comments c
  join public.jobs j on j.id=c.job_id
  cross join (select public.staff_role() as role) viewer
  where j.id=p_id and (viewer.role in ('supervisor','admin') or
    (viewer.role is not null and tracker_private.is_job_participant(j)
      and (not c.private or c.author_id=auth.uid())))
  order by c.id
$$;

create function public.unread_job_messages(public.jobs) returns bigint
language sql stable security definer set search_path='' as $$
  select count(*) from tracker_private.job_comments c
  where public.staff_role() is not null and tracker_private.is_job_participant($1)
    and c.job_id=$1.id and c.author_id is distinct from auth.uid()
    and (not c.private or public.staff_role() in ('supervisor','admin'))
    and c.id>coalesce((select r.through_id from tracker_private.job_message_reads r
      where r.job_id=$1.id and r.user_id=auth.uid()),0)
$$;

create function public.read_job_messages(p_id bigint,p_through bigint) returns void
language plpgsql security definer set search_path='' as $$
declare
  viewer text := public.staff_role();
  seen bigint;
begin
  if viewer is null or not exists (select from public.jobs j
    where j.id=p_id and tracker_private.is_job_participant(j)) then return; end if;
  select max(c.id) into seen from tracker_private.job_comments c where c.job_id=p_id and c.id<=p_through
    and (not c.private or c.author_id=auth.uid() or viewer in ('supervisor','admin'));
  if seen is null then return; end if;
  insert into tracker_private.job_message_reads as r(job_id,user_id,through_id) values(p_id,auth.uid(),seen)
  on conflict (job_id,user_id) do update set through_id=excluded.through_id
    where r.through_id<excluded.through_id;
end $$;

revoke execute on function public.job_comments(bigint),public.unread_job_messages(public.jobs),
  public.read_job_messages(bigint,bigint) from public,anon;
grant execute on function public.job_comments(bigint),public.unread_job_messages(public.jobs),
  public.read_job_messages(bigint,bigint) to authenticated;
notify pgrst,'reload schema';
commit;
