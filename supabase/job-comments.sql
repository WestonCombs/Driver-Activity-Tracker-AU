begin;
create table tracker_private.job_comments (
  id bigint generated always as identity primary key,
  job_id bigint not null references public.jobs(id) on delete cascade,
  author text not null,
  body text not null check (length(trim(body)) between 1 and 1000),
  private boolean not null,
  created_at timestamptz not null default now()
);
alter table tracker_private.job_comments enable row level security;
create index on tracker_private.job_comments(job_id,id);

create function public.job_comments(p_id bigint)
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

create function public.comment_on_job(p_id bigint,p_body text,p_private boolean)
returns void language plpgsql security definer set search_path='' as $$
declare staff text := public.staff_role();
begin
  if staff is null or (staff in ('admin','supervisor') and not public.operator_controls_enabled()) then
    raise exception 'Commenting is unavailable.';
  end if;
  perform 1 from public.jobs j where j.id=p_id and j.status in ('Pending','In progress')
    and (j.driver_session=public.tracker_session_id() or j.creator_session=public.tracker_session_id()
      or (j.driver_session is null and j.driver=auth.uid())
      or (j.creator_session is null and j.creator=auth.uid())) for update;
  if not found then raise exception 'This job is no longer available for comments.'; end if;
  insert into tracker_private.job_comments(job_id,author,body,private)
    select p_id,s.display_name,trim(p_body),p_private from tracker_private.sessions s where s.id=public.tracker_session_id();
end $$;

create function public.finish_job_with_comment(p_id bigint,p_body text,p_private boolean)
returns void language plpgsql security invoker set search_path='' as $$
begin
  if nullif(trim(p_body),'') is not null then perform public.comment_on_job(p_id,p_body,p_private); end if;
  perform public.finish_job(p_id);
end $$;
revoke all on function public.job_comments(bigint),public.comment_on_job(bigint,text,boolean),public.finish_job_with_comment(bigint,text,boolean) from public,anon;
grant execute on function public.job_comments(bigint),public.comment_on_job(bigint,text,boolean),public.finish_job_with_comment(bigint,text,boolean) to authenticated;
notify pgrst,'reload schema';
commit;
