\set ON_ERROR_STOP on
begin;

create function fixture.expect(ok boolean, label text) returns void language plpgsql as $$
begin
  if ok is distinct from true then raise exception 'FAIL: %', label; end if;
end $$;

create function fixture.be(n integer) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims',fixture.claims(n)::text,true);
  perform set_config('request.headers','{"x-tracker-gateway":"fixture-gateway-local-only","x-tracker-ip":"192.0.2.17"}',true);
end $$;

create function fixture.queue(expected bigint[]) returns boolean language sql as $$
  select coalesce(array_agg(split_part(event_id,':',1)::bigint order by split_part(event_id,':',1)::bigint),
    array[]::bigint[]) = expected from public.dispatch_request_alerts()
$$;

select fixture.expect((select count(*) = 1 and bool_and(not sent_from_communicate)
  from tracker_private.job_comments), 'legacy comment preserved and unmarked');
select fixture.expect((select count(*)=14 from public.jobs),'jobs preserved');
select fixture.expect(to_regclass('tracker_private.job_comments_communicate_recent') is not null,'index exists');
select fixture.expect(bool_and(not has_function_privilege('anon', f, 'EXECUTE')
  and has_function_privilege('authenticated', f, 'EXECUTE')), 'RPC grants')
from unnest(array['public.dispatch_request_alerts()', 'public.dispatch_message_alerts()',
 'public.send_dispatch_message(bigint,text,boolean)']) as signatures(f);
select fixture.expect(not has_table_privilege('authenticated','tracker_private.job_comments','SELECT'),
  'no direct comment table grant');
select fixture.expect(not has_schema_privilege('authenticated','tracker_private','USAGE'),
  'no private schema grant');

set local role anon;
do $$
begin
  begin perform public.dispatch_request_alerts(); raise exception 'anon could read request alerts';
  exception when insufficient_privilege then null; end;
  begin perform public.dispatch_message_alerts(); raise exception 'anon could read message alerts';
  exception when insufficient_privilege then null; end;
  begin perform public.send_dispatch_message(108,'anonymous fixture',false); raise exception 'anon could send';
  exception when insufficient_privilege then null; end;
end $$;
reset role;

set local role authenticated;
select fixture.be(1);
select fixture.expect(fixture.queue(array[]::bigint[]),'officer cannot read request alerts');
select fixture.be(2);
select fixture.expect(fixture.queue(array[101,107]::bigint[]),'driver route and assistance; terminal, claimed, activity and time exclusions');
select fixture.expect((select count(*)=0 from public.jobs),'fixture jobs RLS still denies raw reads');
select fixture.be(3);
select fixture.expect(fixture.queue(array[102,104,105,107]::bigint[]),'Patrol A can cover A and standard posts; supervisor support strictly scoped');
select fixture.be(4);
select fixture.expect(fixture.queue(array[103,104]::bigint[]),'Patrol B cannot see A requests');
select fixture.be(5);
select fixture.expect(fixture.queue(array[]::bigint[]),'unassigned Patrol cannot see request alerts');
select fixture.be(9);
select fixture.expect(fixture.queue(array[]::bigint[]),'Supervisor preview cannot see request alerts');
select fixture.be(6);
select fixture.expect(fixture.queue(array[]::bigint[]),'Admin preview cannot see request alerts');
reset role;
update public.app_settings set "operatorMultiUserControls"=true;
set local role authenticated;
select fixture.expect(fixture.queue(array[101,107]::bigint[]),'operator controls enable Driver scope for Admin');
reset role;
update public.app_settings set "operatorMultiUserControls"=false;
update tracker_private.sessions set patrol_post_id=20 where id=fixture.session(3);
set local role authenticated;
select fixture.be(3);
select fixture.expect(fixture.queue(array[103,104]::bigint[]),'changing the building changes eligibility');
reset role;
update public.staff set also_patrol=true where id=fixture.actor(2);
update tracker_private.sessions set patrol_post_id=10 where id=fixture.session(2);
set local role authenticated;
select fixture.be(2);
select fixture.expect(fixture.queue(array[101,102,104,105,107]::bigint[]),'same request time deduplicates a dual-role route');
reset role;
update public.jobs set created_at=created_at-interval '1 second' where id=107;
set local role authenticated;
select fixture.expect((select count(*)=2 from public.dispatch_request_alerts()
  where split_part(event_id,':',1)='107'),'later support remains a distinct event');
reset role;
update public.staff set also_patrol=false where id=fixture.actor(2);
update tracker_private.sessions set patrol_post_id=null where id=fixture.session(2);
update public.jobs set created_at=assistance_requested_at where id=107;
set local role authenticated;
select fixture.be(7);
do $$
declare denied boolean := false;
begin
  begin perform public.dispatch_request_alerts(); exception when raise_exception then denied:=true; end;
  perform fixture.expect(denied,'blocked Driver is denied');
end $$;

select fixture.be(1);
select public.send_dispatch_message(108,'Synthetic public conversation',false);
select public.send_dispatch_message(108,'Synthetic private conversation',true);
select public.comment_on_job(108,'Synthetic legacy-route note',false);
select fixture.expect((select count(*)=0 from public.dispatch_message_alerts()),'sender excluded');
select fixture.be(2);
select fixture.expect((select array_agg(event_id)=array['2'] from public.dispatch_message_alerts()),
 'assigned driver sees only public Communicate event');
select fixture.be(3);
select fixture.expect((select array_agg(event_id)=array['2'] from public.dispatch_message_alerts()),
 'assigned Patrol sees conversation independently of current building');
select fixture.be(4);
select fixture.expect((select count(*)=0 from public.dispatch_message_alerts()),'outside Patrol is excluded');
select fixture.be(8);
select fixture.expect((select count(*)=0 from public.dispatch_message_alerts()),'unassigned Driver is excluded');
do $$
begin
  begin perform public.send_dispatch_message(108,'Unauthorized fixture',false);
    raise exception 'nonparticipant could send';
  exception when insufficient_privilege then null; end;
end $$;
select fixture.be(6);
select fixture.expect((select count(*)=0 from public.dispatch_message_alerts()),'Admin monitoring does not confer alert membership');
select fixture.be(2);
select public.read_job_messages(108,2);
select fixture.expect((select count(*)=0 from public.dispatch_message_alerts()),'read receipt suppresses alert');
select public.send_dispatch_message(108,'Synthetic driver reply',false);
select fixture.be(1);
select fixture.expect((select count(*)=1 from public.dispatch_message_alerts()),'officer receives driver reply');

reset role;
select fixture.expect((select count(*)=2 from tracker_private.job_comments where sent_from_communicate and not private),
  'only Communicate public inserts are marked and public');
select fixture.expect((select count(*)=1 from tracker_private.job_comments where sent_from_communicate and private),
  'private flag preserved');
update public.jobs set revoked_at=now() where id=108;
set local role authenticated;
select fixture.expect((select count(*)=0 from public.dispatch_message_alerts()),'revoked job excluded from conversation alerts');
reset role;
update public.jobs set revoked_at=null,deleted_at=now() where id=108;
set local role authenticated;
select fixture.expect((select count(*)=0 from public.dispatch_message_alerts()),'deleted job excluded from conversation alerts');
rollback;
\echo SQL notification assertions passed.
