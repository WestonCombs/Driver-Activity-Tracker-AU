begin;
set local lock_timeout='5s';
alter table public.job_options add column if not exists notification_emoji text not null default ''
  check (char_length(notification_emoji)<=32 and notification_emoji !~ '[[:cntrl:][:space:]a-zA-Z]');
grant insert(notification_emoji),update(notification_emoji),select(notification_emoji) on public.job_options to authenticated;
-- Existing manage_options RLS limits writes to supervisors and administrators.
alter table public.jobs add column if not exists notification_option_id bigint;

-- Keep the choice selected by create_job even when a service and action share a name.
-- Preserve installed function logic and abort if the insert shape is unfamiliar.
do $link$
declare f regprocedure; src text; patched text;
begin
 foreach f in array array['public.create_job(text,text,text,text,text)'::regprocedure,
                           'public.create_job(text,text,text,text,text,text[])'::regprocedure] loop
   src:=pg_get_functiondef(f);
   if position('notification_option_id' in src)>0 then continue; end if;
   if src not ilike '%action public.job_options%' then raise exception 'Unexpected option lookup in %',f; end if;
   patched:=regexp_replace(src,'insert into public.jobs\(kind,title,','insert into public.jobs(notification_option_id,kind,title,','gi');
   patched:=regexp_replace(patched,'values \((''request''|''activity''),p_title,','values (action.id,\1,p_title,','gi');
   if patched=src or position('values (action.id,' in patched)=0 or
      regexp_count(lower(patched),'insert into public.jobs')<>regexp_count(patched,'values \(action.id,')
   then raise exception 'Unexpected job insert in %',f; end if;
   execute patched;
 end loop;
end $link$;

-- Only call after the existing per-recipient eligibility check. Never select notes or message text.
create or replace function tracker_private.dispatch_radio(k text,ev text)
returns jsonb language sql stable set search_path='' as $$
 with target as (
    select c.job_id,c.author from tracker_private.job_comments c
    where k='messages' and c.id=case when k='messages' then ev::bigint end
      and not c.private and c.sent_from_communicate
    union all
    select case when k='requests' then split_part(replace(ev,'report:',''),':',1)::bigint end,null::text
    where k='requests'
 ), details as (
   select j.id,coalesce(o.notification_emoji,'') emoji,
     case when k='messages' then 'JOB MESSAGE'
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
drop function public.dispatch_request_alerts();
create function public.dispatch_request_alerts()
returns table(event_id text,occurred_at timestamptz,radio jsonb)
language plpgsql stable security definer set search_path='' as $$
begin
  perform public.account_status();
  if public.staff_role() is null then return; end if;
  return query select e.*,tracker_private.dispatch_radio('requests',e.event_id) from tracker_private.dispatch_alert_events(auth.uid(),tracker_private.session_id(),'requests',now()-interval '10 minutes') e
    order by e.occurred_at desc,e.event_id desc limit 100;
end $$;
revoke all on function public.dispatch_request_alerts() from public,anon;
grant execute on function public.dispatch_request_alerts() to authenticated;
drop function public.dispatch_message_alerts();
create function public.dispatch_message_alerts()
returns table(event_id text,occurred_at timestamptz,radio jsonb)
language plpgsql stable security definer set search_path='' as $$
begin
  perform public.account_status();
  if public.staff_role() is null then return; end if;
  return query select e.*,tracker_private.dispatch_radio('messages',e.event_id) from tracker_private.dispatch_alert_events(auth.uid(),tracker_private.session_id(),'messages',now()-interval '10 minutes') e
    order by e.occurred_at desc,e.event_id desc limit 100;
end $$;
revoke all on function public.dispatch_message_alerts() from public,anon;
grant execute on function public.dispatch_message_alerts() to authenticated;
create or replace function public.dispatch_push_delivery(p_subscription bigint,p_kind text,p_event text) returns jsonb
language sql stable security definer set search_path='' as $$
  select jsonb_build_object('radio',tracker_private.dispatch_radio(p_kind,p_event),'endpoint',s.endpoint,'keys',jsonb_build_object('p256dh',s.p256dh,'auth',s.auth_key),'user_id',s.user_id,'expires',extract(epoch from s.shift_end)*1000)
  from tracker_private.dispatch_push_subscriptions s
  join tracker_private.dispatch_push_claims c on c.subscription_id=s.id and c.kind=p_kind and c.event_id=p_event
  cross join lateral (select case p_kind when 'requests' then s.requests_since when 'messages' then s.messages_since end since) v
  where s.id=p_subscription and v.since is not null and tracker_private.dispatch_push_allowed(s)
    and c.claimed_at>=now()-interval '10 minutes'
    and exists(select from tracker_private.dispatch_alert_events(s.user_id,s.session_id,p_kind,
      greatest(v.since,now()-interval '10 minutes')) e where e.event_id=p_event)
$$;

notify pgrst,'reload schema';
commit;
