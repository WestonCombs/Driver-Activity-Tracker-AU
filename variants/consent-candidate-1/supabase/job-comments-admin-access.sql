begin;
create or replace function public.job_comments(p_id bigint)
returns table(author text, body text, private boolean, created_at timestamptz)
language sql stable security definer set search_path='' as $$
  select c.author,c.body,c.private,c.created_at from tracker_private.job_comments c
  join public.jobs j on j.id=c.job_id where j.id=p_id and
    (public.staff_role() in ('supervisor','admin') or (not c.private and public.staff_role() is not null and
      (j.driver_session=public.tracker_session_id()
       or j.creator_session=public.tracker_session_id()
       or (j.driver_session is null and j.driver=auth.uid())
       or (j.creator_session is null and j.creator=auth.uid()))))
  order by c.id
$$;
notify pgrst,'reload schema';
commit;
