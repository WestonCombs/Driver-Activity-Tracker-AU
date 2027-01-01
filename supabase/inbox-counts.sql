-- Use the same participant list as Messenger and the same read markers as Communicate.
begin;
create or replace function tracker_private.inbox_counts()
returns table(job_id bigint, unread bigint)
language sql stable set search_path='' as $$
  select j.id, count(*)
  from public.jobs j
  join tracker_private.job_comments c on c.job_id=j.id
  left join tracker_private.job_message_reads r on r.job_id=j.id and r.user_id=auth.uid()
  where auth.uid() in (j.creator,j.driver,j.patrol,j.supervisor)
    and (j.revoked_at is null or public.staff_role() in ('admin','supervisor'))
    and tracker_private.can_use_job_chat(j,public.staff_role())
    and c.author_id is distinct from auth.uid()
    and (not c.private or public.staff_role() in ('supervisor','admin'))
    and c.id>coalesce(r.through_id,0)
  group by j.id
$$;
revoke all on function tracker_private.inbox_counts() from public,anon,authenticated;
create or replace function public.dispatch_communicate_unread() returns bigint
language plpgsql stable security definer set search_path='' as $$
begin
  perform public.account_status();
  if public.staff_role() is null then return 0; end if;
  return (select coalesce(sum(unread),0)::bigint from tracker_private.inbox_counts());
end $$;
do $patch$
declare
  src text:=pg_get_functiondef('public.dispatch_messenger(text,text,text,jsonb,boolean,boolean)'::regprocedure);
  marker text:=$m$if p_action='jobs' then$m$;
  added text:=$a$if p_action='unread_jobs' then
    perform public.account_status();
    return (select coalesce(jsonb_object_agg(job_id,unread),'{}'::jsonb) from tracker_private.inbox_counts());
  end if;
  $a$;
begin
  if strpos(src,'unread_jobs')=0 then
    if strpos(src,marker)=0 then raise exception 'Unexpected messenger version'; end if;
    execute replace(src,marker,added||marker);
  end if;
end $patch$;
commit;
select 'Inbox counts updated' as result;
