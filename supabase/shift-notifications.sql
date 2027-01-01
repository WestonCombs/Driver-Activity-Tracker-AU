-- After report-alerts.sql. All times are site wall-clock boundaries.
begin;
alter table tracker_private.shift_presence add column shift_start timestamptz;
create unique index duty_once on tracker_private.shift_presence(staff_id,role,shift_start) where shift_start is not null;

create or replace function tracker_private.add_shift_presence(p_role text,p_kind text,p_post bigint,p_building text)
returns void language plpgsql security definer set search_path='' as $$
declare
  worker uuid := auth.uid();
  assignment text;
begin
  if p_role='patrol' then
    select 'Building ' || building_number into assignment
    from public.job_options where id=tracker_private.patrol_post();
  elsif p_role='post' then
    select label || case when p_building=any(buildings) then ' · ' || p_building else '' end
      into assignment from public.job_options where id=p_post and category='location';
  end if;
  if p_kind='duty' and p_role in ('post','patrol') and assignment is null then
    raise exception 'Choose your current work location before checking in.';
  end if;
  -- A reload during the same minute is one visit. A new assignment is a new visit.
  if p_kind='visit' and exists (
    select 1 from tracker_private.shift_presence
    where staff_id=worker and role=p_role and kind='visit' and post is not distinct from assignment
      and observed_at >= date_trunc('minute',clock_timestamp())
  ) then return; end if;
  insert into tracker_private.shift_presence(staff_id,role,kind,post)
    values (worker,p_role,p_kind,assignment);
end $$;

create function tracker_private.shift_offset(t timestamptz,n integer) returns timestamptz
language sql immutable set search_path='' as $$
 select ((t at time zone 'America/Indiana/Indianapolis')+n*interval '8 hours') at time zone 'America/Indiana/Indianapolis'
$$;
create function tracker_private.shift_end(t timestamptz) returns timestamptz
language plpgsql stable set search_path='' as $$
declare e timestamptz:=tracker_private.shift_offset(t,1);
begin
 if t is null or (t at time zone 'America/Indiana/Indianapolis')::time not in ('06:00','14:00','22:00')
    or now()<t-interval '1 hour' or now()>=e then raise exception 'Outside shift window'; end if;
 return e;
end $$;

create function public.check_in_shift(p_role text,p_post bigint,p_building text,p_start timestamptz) returns jsonb
language plpgsql security definer set search_path='' as $$
declare old_time timestamptz; entry tracker_private.shift_presence;
begin
 perform public.account_status();
 perform tracker_private.shift_end(p_start);
 perform 1 from public.staff where id=auth.uid() for update;
 -- Reuse role, assignment and session validation. Merge the new row under the staff lock.
 perform public.record_shift_presence(p_role,'duty',p_post,p_building);
 select * into strict entry from tracker_private.shift_presence where staff_id=auth.uid()
   and id=currval(pg_get_serial_sequence('tracker_private.shift_presence','id'));
 select observed_at into old_time from tracker_private.shift_presence
   where staff_id=auth.uid() and role=p_role and shift_start=p_start;
 if found then
   update tracker_private.shift_presence set post=entry.post where staff_id=auth.uid() and role=p_role and shift_start=p_start;
   delete from tracker_private.shift_presence where id=entry.id;
 else
   update tracker_private.shift_presence set shift_start=p_start where id=entry.id;
 end if;
 return jsonb_build_object('checked_in_at',coalesce(old_time,entry.observed_at),'already',old_time is not null,'post',entry.post);
end $$;

-- Keep an existing check-in in sync with an assignment change, without creating attendance.
create function tracker_private.update_checked_in_patrol() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if new.patrol_post_id is distinct from old.patrol_post_id and new.patrol_post_id is not null then
   update tracker_private.shift_presence e set post='Building '||o.building_number
   from public.job_options o where o.id=new.patrol_post_id and o.building_number is not null
     and e.staff_id=new.user_id and e.role='patrol' and e.shift_start is not null
     and now()>=e.shift_start-interval '1 hour' and now()<tracker_private.shift_offset(e.shift_start,1);
 end if;
 return new;
end $$;
revoke all on function tracker_private.update_checked_in_patrol() from public,anon,authenticated;
create trigger update_checked_in_patrol after update of patrol_post_id on tracker_private.sessions
 for each row execute function tracker_private.update_checked_in_patrol();

create table tracker_private.shift_alert_status(
 id uuid primary key default gen_random_uuid(), staff_id uuid not null references public.staff(id) on delete cascade,
 session_id uuid not null, shift_start timestamptz not null, shift_end timestamptz not null,
 requests_on boolean not null, messages_on boolean not null, sound_on boolean not null,
 os_permission text not null check(os_permission in ('default','denied','granted','unsupported')),
 device_kind text not null check(device_kind in ('iPhone app','Apple browser','Android phone','Windows browser','Computer')),
 opened_at timestamptz not null, checked_at timestamptz not null, consent_at timestamptz,
 stopped_at timestamptz, signed_out_at timestamptz, unique(staff_id,shift_start,session_id)
);
create table tracker_private.shift_stops(
 staff_id uuid references public.staff(id) on delete cascade, shift_start timestamptz, stopped_at timestamptz not null,
 primary key(staff_id,shift_start)
);
alter table tracker_private.shift_alert_status enable row level security;
alter table tracker_private.shift_stops enable row level security;
revoke all on tracker_private.shift_alert_status,tracker_private.shift_stops from public,anon,authenticated;

create function public.report_shift_alerts(p_start timestamptz,p_requests boolean,p_messages boolean,p_sound boolean,
 p_permission text,p_kind text,p_consent timestamptz,p_signed_out boolean default false) returns jsonb
language plpgsql security definer set search_path='' as $$
declare u uuid:=auth.uid(); sid uuid:=tracker_private.session_id(); e timestamptz:=tracker_private.shift_end(p_start);
 stopped timestamptz; d tracker_private.shift_alert_status;
begin
 perform public.account_status();
 if public.staff_role() is null or sid is null then raise exception 'Sign in again'; end if;
 perform 1 from public.staff where id=u for update;
 delete from tracker_private.shift_alert_status where shift_end<=now()-interval '48 hours';
 delete from tracker_private.shift_stops where tracker_private.shift_offset(shift_start,1)<=now()-interval '48 hours';
 select greatest((select stopped_at from tracker_private.shift_stops where staff_id=u and shift_start=p_start),
 (select stopped_at from tracker_private.shift_alert_status where staff_id=u and shift_start=p_start and session_id=sid)) into stopped;
 if p_consent>now()+interval '1 minute' or p_consent<p_start-interval '1 hour' then raise exception 'Invalid consent'; end if;
 if p_consent>stopped then stopped:=null; end if;
 insert into tracker_private.shift_alert_status as a
 (staff_id,session_id,shift_start,shift_end,requests_on,messages_on,sound_on,os_permission,device_kind,opened_at,checked_at,consent_at,stopped_at,signed_out_at)
 values(u,sid,p_start,e,p_requests,p_messages,p_sound,p_permission,p_kind,now(),now(),p_consent,stopped,case when p_signed_out then now() end)
 on conflict(staff_id,shift_start,session_id) do update set
 requests_on=excluded.requests_on,messages_on=excluded.messages_on,sound_on=excluded.sound_on,
 os_permission=excluded.os_permission,device_kind=excluded.device_kind,opened_at=now(),checked_at=now(),
 consent_at=p_consent,stopped_at=excluded.stopped_at,signed_out_at=excluded.signed_out_at
 where (a.signed_out_at is null and (a.consent_at is null or a.consent_at<=p_consent)) or p_signed_out returning * into d;
 if not found then select * into d from tracker_private.shift_alert_status where staff_id=u and session_id=sid and shift_start=p_start; end if;
 if p_signed_out then
   update tracker_private.shift_alert_status set signed_out_at=now() where session_id=sid and staff_id=u;
   delete from tracker_private.dispatch_push_subscriptions where session_id=sid and user_id=u;
 elsif d.stopped_at is not null or not(d.requests_on or d.messages_on) then
   delete from tracker_private.dispatch_push_subscriptions where session_id=sid and user_id=u and shift_end=e;
 end if;
 return jsonb_build_object('id',d.id,'stopped_at',d.stopped_at);
end $$;

create function public.stop_shift_alerts(p_start timestamptz,p_device uuid) returns void
language plpgsql security definer set search_path='' as $$
declare u uuid:=auth.uid(); e timestamptz:=tracker_private.shift_end(p_start);
begin
 perform public.account_status();
 if public.staff_role() is null then raise exception 'Sign in again'; end if;
 perform 1 from public.staff where id=u for update;
 if p_device is null then
   insert into tracker_private.shift_stops values(u,p_start,clock_timestamp())
   on conflict(staff_id,shift_start) do update set stopped_at=excluded.stopped_at;
 end if;
 update tracker_private.shift_alert_status set stopped_at=clock_timestamp()
 where staff_id=u and shift_start=p_start and (p_device is null or id=p_device);
 if p_device is not null and not found then raise exception 'Device unavailable'; end if;
 delete from tracker_private.dispatch_push_subscriptions s where s.user_id=u and s.shift_end=e
 and (p_device is null or exists(select 1 from tracker_private.shift_alert_status d where d.id=p_device and d.staff_id=u and d.session_id=s.session_id));
end $$;


-- Compute one score per device. Never union capabilities across devices.
create function tracker_private.alert_summary(u uuid,t timestamptz,own boolean) returns jsonb
language sql stable set search_path='' as $$
with devices as (
 select d.*,s.role,
 case when s.role='admin' then coalesce((select "operatorMultiUserControls" from public.app_settings where singleton),false)
 when s.role='post' then 'patrol'=any(tracker_private.staff_views(s)) and x.patrol_post_id is not null
 else true end as applies,
 s.role='patrol' and x.patrol_post_id is null as missing,
 d.opened_at>now()-interval '10 minutes' as recent,
 d.checked_at>now()-interval '2 hours' and d.os_permission='granted' as fresh
 from tracker_private.shift_alert_status d join public.staff s on s.id=d.staff_id
 left join tracker_private.sessions x on x.id=d.session_id and x.user_id=u
 where d.staff_id=u and d.shift_start=t
), flags as (
 select d.*, r.full_cover,r.partial_cover from devices d
 cross join lateral (
 select coalesce(bool_or((not d.applies or (d.requests_on and p.requests_since is not null))
   and d.messages_on and p.messages_since is not null),false) full_cover,
 coalesce(bool_or((d.applies and d.requests_on and p.requests_since is not null)
   or (d.messages_on and p.messages_since is not null)),false) partial_cover
 from tracker_private.dispatch_push_subscriptions p where p.user_id=u and p.session_id=d.session_id
 and p.shift_end>=d.shift_end and tracker_private.dispatch_push_allowed(p)
 ) r
), ranked as (
 select f.*,case
 when stopped_at is not null or not(messages_on or (applies and requests_on)) then 'off'
 when signed_out_at is not null then 'unsure'
 when fresh and full_cover and not missing then 'all'
 when recent or (fresh and partial_cover) then 'some'
 when os_permission='denied' then 'blocked' else 'unsure' end as code
 from flags f
), payload as (
 select code,checked_at,id,case when signed_out_at is not null and code='unsure' then 'signed_out'
 when missing and code='some' then 'building' else code end reason,
 jsonb_build_object('status',code,'kind',device_kind,'checked_at',checked_at,'permission',os_permission,
 'requests',case when applies then requests_on and code<>'off' end,'messages',messages_on and code<>'off',
 'sound',sound_on,'ready',recent and code in ('some','all'),'registered',partial_cover and code in ('some','all','unsure'),
 'signed_out',signed_out_at is not null) ||
 case when own then jsonb_build_object('id',id,'here',session_id=tracker_private.session_id()) else '{}'::jsonb end item
 from ranked
), best as (
 select * from payload order by array_position(array['all','some','unsure','blocked','off'],code),checked_at desc,id limit 1
), result as (
 select coalesce((select code from best),case when exists(select 1 from tracker_private.shift_alert_status
 where staff_id=u and shift_end=t and (requests_on or messages_on) and stopped_at is null) then 'ended' else 'none' end) code
)
select jsonb_build_object('alert_status',code,'reason',coalesce((select reason from best),code),
 'devices',coalesce((select jsonb_agg(item order by checked_at desc,id) from payload),'[]'::jsonb)) from result
$$;

create function public.my_shift_status(p_start timestamptz) returns jsonb
language plpgsql stable security definer set search_path='' as $$
begin
 if public.staff_role() is null then raise exception 'Sign in again'; end if;
 perform tracker_private.shift_end(p_start);
 return tracker_private.alert_summary(auth.uid(),p_start,true) || jsonb_build_object('attendance',
 coalesce((select jsonb_object_agg(role,jsonb_build_object('checked_in_at',observed_at,'post',post))
 from tracker_private.shift_presence where staff_id=auth.uid() and shift_start=p_start),'{}'::jsonb));
end $$;

create or replace function public.current_shift_roster(p_start timestamptz,p_previous timestamptz,p_end timestamptz)
returns jsonb language plpgsql stable security definer set search_path='' as $$
begin
 if public.staff_role() is null or public.staff_role() not in ('admin','supervisor') then raise exception 'Manager access required'; end if;
 if p_start>now() or p_end is distinct from tracker_private.shift_end(p_start)
 or p_previous is distinct from tracker_private.shift_offset(p_start,-1) then raise exception 'Choose the current shift'; end if;
 return (
 with events as (
 select e.* from tracker_private.shift_presence e join public.staff s on s.id=e.staff_id
 where e.observed_at>=p_previous-interval '1 hour' and e.observed_at<=statement_timestamp()
 and (e.shift_start is null and e.observed_at>=p_previous or e.shift_start=p_start)
 and not s.blocked and s."EmailConfirmed" and s."AdminConfirmed" and e.role=any(tracker_private.staff_views(s))
 ), summary as (
 select staff_id,count(*) filter(where observed_at<p_start-interval '1 hour')>=2 established,
 bool_or(observed_at>=p_start) current_activity,
 bool_or(observed_at>=p_start+interval '2 hours' or (kind='duty' and (observed_at>=p_start or coalesce(shift_start=p_start,false)))) confirmed,
 min(observed_at) filter(where observed_at>=p_start-interval '1 hour') listed_since,
 min(observed_at) filter(where shift_start=p_start or (shift_start is null and kind='duty' and observed_at>=p_start)) checked_in_at,
 bool_and(observed_at>=p_end-interval '1 hour') filter(where observed_at>=p_start-interval '1 hour') only_late_visits
 from events group by staff_id
 ), latest as (
 select distinct on (staff_id) staff_id,role from events where observed_at>=p_start-interval '1 hour'
 order by staff_id,observed_at desc,id desc
 ), assignment as (
 select distinct on (staff_id,role) staff_id,role,post from events where observed_at>=p_start-interval '1 hour' and post is not null
 order by staff_id,role,(shift_start is not null) desc,observed_at desc,id desc
 ), roster as (
 select l.staff_id,l.role,a.post,r.checked_in_at,r.listed_since,
 coalesce(nullif(trim(concat_ws(' ',s.first_name,s.last_name)),''),s.name) as name,
 r.established and not r.confirmed as overtime,
 tracker_private.alert_summary(l.staff_id,p_start,false)->>'alert_status' alert_status
 from latest l join summary r using(staff_id) join public.staff s on s.id=l.staff_id
 left join assignment a on a.staff_id=l.staff_id and a.role=l.role
 where (coalesce(r.confirmed,false) or not r.established or (r.current_activity and now()<p_start+interval '2 hours'))
 and not (r.checked_in_at is null and r.only_late_visits and exists(select 1 from tracker_private.shift_presence z where z.staff_id=l.staff_id and z.shift_start=p_end))
 )
 select coalesce(jsonb_agg(to_jsonb(roster) order by role,post nulls last,overtime,name,staff_id),'[]'::jsonb) from roster);
end $$;

create function public.shift_alert_summary(p_staff uuid,p_start timestamptz) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare person jsonb;
begin
 select value into person from jsonb_array_elements(public.current_shift_roster(p_start,
 tracker_private.shift_offset(p_start,-1),tracker_private.shift_end(p_start))) where value->>'staff_id'=p_staff::text;
 if person is null then raise exception 'No longer listed'; end if;
 return (person-'staff_id') || tracker_private.alert_summary(p_staff,p_start,false);
end $$;

revoke all on function tracker_private.alert_summary(uuid,timestamptz,boolean),
 tracker_private.shift_offset(timestamptz,integer),tracker_private.shift_end(timestamptz) from public,anon,authenticated;

revoke all on function public.check_in_shift(text,bigint,text,timestamptz), public.my_shift_status(timestamptz), public.report_shift_alerts(timestamptz,boolean,boolean,boolean,text,text,timestamptz,boolean), public.stop_shift_alerts(timestamptz,uuid), public.shift_alert_summary(uuid,timestamptz) from public,anon;
grant execute on function public.check_in_shift(text,bigint,text,timestamptz), public.my_shift_status(timestamptz), public.report_shift_alerts(timestamptz,boolean,boolean,boolean,text,text,timestamptz,boolean), public.stop_shift_alerts(timestamptz,uuid), public.shift_alert_summary(uuid,timestamptz) to authenticated;

-- A late enrollment reply must not recreate a stopped registration.
create function tracker_private.guard_shift_push() returns trigger
language plpgsql security definer set search_path='' as $$
declare t timestamptz:=tracker_private.shift_offset(new.shift_end,-1);
 d tracker_private.shift_alert_status;
begin
 perform 1 from public.staff where id=new.user_id for update;
 select * into d from tracker_private.shift_alert_status
 where staff_id=new.user_id and session_id=new.session_id and shift_start=t;
 if d.stopped_at is not null or d.signed_out_at is not null or exists(
   select 1 from tracker_private.shift_stops where staff_id=new.user_id and shift_start=t
   and (d.consent_at is null or stopped_at>=d.consent_at)
 ) then raise exception 'Shift alerts have stopped'; end if;
 return new;
end $$;
revoke all on function tracker_private.guard_shift_push() from public,anon,authenticated;
create trigger guard_shift_push before insert or update on tracker_private.dispatch_push_subscriptions
 for each row execute function tracker_private.guard_shift_push();

create or replace function public.dispatch_push_preferences(p_endpoint text) returns jsonb
language plpgsql stable security definer set search_path='' as $$
begin
 perform public.account_status();
 return (select jsonb_build_object('requests',s.requests_since is not null,'messages',s.messages_since is not null,'ends',s.shift_end)
 from tracker_private.dispatch_push_subscriptions s where s.endpoint=p_endpoint and s.user_id=auth.uid()
 and s.session_id=tracker_private.session_id() and tracker_private.dispatch_push_allowed(s));
end $$;
revoke all on function public.dispatch_push_preferences(text) from public,anon;
grant execute on function public.dispatch_push_preferences(text) to authenticated;

-- Report writes also prune records on installations without pg_cron.
do $cleanup$
begin
 if exists(select 1 from pg_extension where extname='pg_cron') then
   perform cron.schedule('dispatch-shift-retention','*/5 * * * *',
    $job$delete from tracker_private.shift_alert_status where shift_end<=now()-interval '48 hours';
         delete from tracker_private.shift_stops where tracker_private.shift_offset(shift_start,1)<=now()-interval '48 hours';$job$);
 end if;
end $cleanup$;
notify pgrst,'reload schema';
commit;
