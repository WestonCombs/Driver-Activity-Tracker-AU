import {PGlite} from 'npm:@electric-sql/pglite@0.3.14';
import assert from 'node:assert/strict';
const db=new PGlite();
const sql=await Deno.readTextFile('supabase/dispatch-radio.sql');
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
const get=async (k,id)=>(await db.query('select tracker_private.dispatch_radio($1,$2) r',[k,id])).rows[0].r;
assert.deepEqual(await get('requests','9:123'),{job:'9',title:'🚗 DRIVER REQUEST',body:'OTHER | NORTH GATE\nJ. SMITH • #9'});
assert.equal((await get('requests','report:10')).title,'⭐ NEW REPORT');
assert.equal((await get('requests','11:123')).title,'DRIVER REQUEST');
assert.equal((await get('messages','66')).body,'OTHER\nJ. DOE • #10');
assert.equal(await get('messages','67'),null);
console.log('Radio migration applied twice and verified');
}catch(e){console.error(e.message,e.position,e.where);Deno.exit(1)}
