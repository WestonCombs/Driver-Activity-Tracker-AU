-- Apply after glance-reports-and-job-chat.sql.
begin;

alter table tracker_private.job_comments
  add column sent_from_communicate boolean not null default false;

create function tracker_private.mark_communicate_message()
returns trigger language plpgsql set search_path='' as $$
begin
  new.sent_from_communicate :=
    coalesce(current_setting('dispatch.message_source',true)='communicate',false);
  return new;
end $$;

create trigger job_comments_communicate_source
  before insert on tracker_private.job_comments
  for each row execute function tracker_private.mark_communicate_message();

create function public.send_dispatch_message(p_id bigint,p_body text,p_private boolean)
returns void language plpgsql security invoker set search_path='' as $$
begin
  perform set_config('dispatch.message_source','communicate',true);
  perform public.comment_on_job(p_id,p_body,p_private);
  perform set_config('dispatch.message_source','',true);
end $$;

revoke all on function public.send_dispatch_message(bigint,text,boolean) from public,anon;
grant execute on function public.send_dispatch_message(bigint,text,boolean) to authenticated;

create index job_comments_communicate_recent
  on tracker_private.job_comments(created_at desc) where sent_from_communicate and not private;

create function public.dispatch_message_alerts()
returns table(event_id text, occurred_at timestamptz)
language plpgsql stable security definer set search_path='' as $$
declare
  viewer text;
  recipient uuid := auth.uid();
begin
  perform public.account_status();
  viewer := public.staff_role();

  return query
    select c.id::text, c.created_at
    from tracker_private.job_comments c
    join public.jobs j on j.id=c.job_id
    left join tracker_private.job_message_reads r on r.job_id=j.id and r.user_id=recipient
    where c.created_at>=now()-interval '10 minutes'
      and c.sent_from_communicate
      and c.author_id is distinct from recipient
      and not c.private
      and c.id>coalesce(r.through_id,0)
      and j.revoked_at is null and j.deleted_at is null
      and recipient in (j.creator,j.driver,j.patrol)
      and tracker_private.can_use_job_chat(j,viewer)
    order by c.id desc
    limit 100;
end $$;

revoke all on function public.dispatch_message_alerts() from public,anon;
grant execute on function public.dispatch_message_alerts() to authenticated;

commit;
