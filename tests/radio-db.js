import {PGlite} from 'npm:@electric-sql/pglite@0.3.14';
import assert from 'node:assert/strict';
const db=new PGlite();
const sql=await Deno.readTextFile('supabase/dispatch-radio.sql');
const get=async (k,id)=>(await db.query('select tracker_private.dispatch_radio($1,$2) r',[k,id])).rows[0].r;
const job=await Deno.readTextFile('supabase/job-assistance.sql');
try {
await db.exec(`
create schema tracker_private; create role anon; create role authenticated;
create table job_options(id bigint,category text,label text);
create table staff(id uuid,name text,role text);
create table jobs(id bigint,title text,location text,building text,requester text,deleted_at timestamptz,revoked_at timestamptz,dispatch_role text,created_at timestamptz,supervisor_requested_at timestamptz,patrol_requested_at timestamptz,assistance_requested_at timestamptz);
create table tracker_private.job_comments(id bigint,job_id bigint,author text,private boolean,sent_from_communicate boolean);
create table tracker_private.dispatch_push_subscriptions(id bigint,endpoint text,user_id uuid,session_id uuid,p256dh text,auth_key text,shift_end timestamptz,requests_since timestamptz,messages_since timestamptz);
create table tracker_private.dispatch_push_claims(subscription_id bigint,kind text,event_id text,claimed_at timestamptz);
create function tracker_private.dispatch_push_allowed(tracker_private.dispatch_push_subscriptions) returns boolean language sql as 'select true';
create function tracker_private.dispatch_alert_events(uuid,uuid,text,timestamptz) returns table(event_id text, occurred_at timestamptz) language sql as 'select null::text,now()';
create function public.dispatch_request_alerts() returns int language sql as 'select 1';
create function public.dispatch_message_alerts() returns int language sql as 'select 1';
`+job.slice(job.indexOf('create or replace function public.create_job'),job.indexOf('create or replace function public.patrol_queue_job')));
await db.exec(sql);await db.exec(sql);
await db.exec(`insert into job_options values(1,'service','Other','🚗'),(2,'action','Other','⭐'),(3,'service','Break relief',default);
insert into jobs(id,title,location,requester,dispatch_role,notification_option_id) values (9,'Other','North Gate','John Smith','driver',1),(10,'Other','','A Lee','patrol',2),(11,'Break relief','','Sam','driver',3);
insert into tracker_private.job_comments values(66,10,'Jane Doe',false,true),(67,9,'Private',true,true);`);

assert.deepEqual(await get('requests','9:123'),{job:'9',title:'🚗 DRIVER REQUEST',body:'OTHER | NORTH GATE\nJ. SMITH • #9'});
assert.equal((await get('requests','report:10')).title,'⭐ NEW REPORT');
assert.equal((await get('requests','11:123')).title,'DRIVER REQUEST');
assert.equal((await get('messages','66')).body,'OTHER\nJ. DOE • #10');
assert.equal(await get('messages','67'),null);
console.log('Radio migration applied twice and verified');
}catch(e){console.error(e.message,e.position,e.where);Deno.exit(1)}
const updates=await Deno.readTextFile('supabase/message-events.sql');
const user='11111111-1111-1111-1111-111111111111',sid='22222222-2222-2222-2222-222222222222';
try {
await db.exec(`
alter table staff add column roles text[];
insert into staff values('${user}','User','post','{post}');
create table tracker_private.sessions(id uuid,user_id uuid,patrol_post_id bigint);
insert into tracker_private.sessions values('${sid}','${user}',null);
create function tracker_private.staff_views(staff) returns text[] language sql as 'select $1.roles';
create table public.app_settings(singleton boolean,"operatorMultiUserControls" boolean);
alter table job_options add column classification text;
alter table jobs add column driver uuid,add column patrol uuid,add column supervisor uuid,
 add column creator uuid,add column assistance_roles text[],add column origin_post_id bigint,
 add column kind text,add column status text,add column is_statement boolean;
update jobs set creator='${user}',kind='request',status=case when id=10 then 'Complete' else 'Pending' end;
alter table tracker_private.job_comments add column author_id uuid,add column created_at timestamptz default now();
create table tracker_private.job_message_reads(job_id bigint,user_id uuid,through_id bigint);
create table tracker_audit(id bigint,job_id bigint,detail text,action text,display_name text,occurred_at timestamptz default now());
create function tracker_private.wake_dispatch_push() returns trigger language plpgsql as 'begin return null; end';
drop function tracker_private.dispatch_alert_events(uuid,uuid,text,timestamptz) cascade;
`);
await db.exec(updates);await db.exec(updates);
const events=async()=> (await db.query("select event_id from tracker_private.dispatch_alert_events($1,$2,'messages',now()-interval '10 minutes') order by event_id",[user,sid])).rows.map(x=>x.event_id);
await db.exec(`insert into tracker_private.job_comments(id,job_id,author,private,sent_from_communicate) values
(68,10,'M Smith',false,true),(69,9,'M Smith',false,true),(70,9,'M Smith',false,true);`);
assert.deepEqual(await events(),['66','69']);
await db.exec("update tracker_private.job_comments set created_at=now()-interval '1 day' where id=66");
assert.deepEqual(await events(),['69']);
await db.exec(`insert into tracker_private.job_message_reads values(10,'${user}',68),(9,'${user}',70);
insert into tracker_private.job_comments(id,job_id,author,private,sent_from_communicate) values(71,10,'M Smith',false,true);
insert into tracker_audit(id,job_id,detail,action,display_name) values
(1,9,'driver','Claimed dispatch slot','Sam Lee'),(2,9,'driver','Dropped dispatch slot','Sam Lee'),
(3,9,'driver','Claimed dispatch slot','Al Park'),(4,9,'driver','Dropped dispatch slot','Al Park'),
(5,9,'patrol','Dropped dispatch slot','Al Park');`);
assert.deepEqual(await events(),['71','driver:1','driver:2','driver:3','driver:4']);
assert.equal((await get('messages','driver:2')).title,'🚗 JOB DROPPED');
assert.equal((await get('messages','driver:3')).body,'OTHER | NORTH GATE\nA. PARK • #9');
assert.equal((await get('messages','71')).title,'⭐ UNREAD JOB MESSAGES');
await db.exec("update jobs set creator=null");
assert.deepEqual(await events(),[]);
console.log('PASS first unread per job, no delayed repeats, read reset, completed job, driver claims and drops, recipient isolation');
}catch(e){console.error(e.message,e.position,e.where);Deno.exit(1)}
