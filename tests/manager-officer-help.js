import {PGlite} from 'npm:@electric-sql/pglite@0.3.14';
import assert from 'node:assert/strict';
const db=new PGlite();
const read=name=>Deno.readTextFile('supabase/'+name+'.sql');
const who='11111111-1111-1111-1111-111111111111',sid='22222222-2222-2222-2222-222222222222';
await db.exec(`
create schema auth; create schema tracker_private;
create function auth.uid() returns uuid language sql as 'select ''${who}''::uuid';
create function tracker_private.session_id() returns uuid language sql as 'select ''${sid}''::uuid';
create table staff(id uuid,selected_profile text,role text,enabled boolean);
insert into staff values(auth.uid(),'post','supervisor',true);
create function staff_role() returns text language sql as 'select role from public.staff';
create function operator_controls_enabled() returns boolean language sql as 'select enabled from public.staff';
create function tracker_private.has_dispatch_role(text) returns boolean language sql as 'select public.staff_role()=''post'' or public.operator_controls_enabled()';
create function tracker_private.owns_slot(uuid,uuid) returns boolean language sql as 'select $2=tracker_private.session_id() or $2 is null';
create function tracker_private.request_ip() returns inet language sql as 'select null::inet';
create table tracker_private.sessions(id uuid,user_id uuid,display_name text);
insert into tracker_private.sessions values(tracker_private.session_id(),auth.uid(),'Test');
create table job_options(id bigint,classification text);
create table tracker_audit(action text,role text,display_name text,session_id uuid,ip inet,job_id bigint,detail text,occurred_at timestamptz);
create table jobs(id bigint,creator uuid,creator_session uuid,kind text,title text,status text,dispatch_role text,
driver uuid,driver_name text,claimed_at timestamptz,driver_finished_at timestamptz,driver_response_confirmed_at timestamptz,
completed_at timestamptz,revoked_at timestamptz,supervisor_requested_at timestamptz,supervisor_building_request boolean,
created_at timestamptz,origin_post_id bigint,patrol_requested_at timestamptz,assistance_requested_at timestamptz,assistance_requested_by uuid);
insert into jobs(id,creator,creator_session,kind,title,status,dispatch_role,driver,claimed_at) values(1,auth.uid(),tracker_private.session_id(),'request','Supply','In progress','driver','33333333-3333-3333-3333-333333333333','2026-01-01');
`);
for(const file of ['officer-request-actions','confirm-response']){
 const s=await read(file);
 const start=s.indexOf('create function public.');
 await db.exec(s.slice(start,s.indexOf('end $$;',start)+7));
}
const patch=await read('manager-officer-help');
await db.exec(patch);await db.exec(patch);
const actions=["select confirm_officer_response(1,'driver','2026-01-01')","select officer_request_action(1,'supervisor')","select officer_request_action(1,'revoke')"];
for(const role of ['supervisor','admin']){
 await db.exec("update staff set role='"+role+"'");
 for(const modify of ["update staff set enabled=false","update staff set selected_profile='driver'","update jobs set creator=driver","update jobs set creator_session=null","update jobs set creator_session=driver"]){
  await db.exec(modify);
  for(const query of actions) await assert.rejects(db.exec(query),e=>e.code==='42501');
  await db.exec("update staff set enabled=true,selected_profile='post';update jobs set creator=auth.uid(),creator_session=tracker_private.session_id()");
 }
 await assert.rejects(db.exec("select confirm_officer_response(1,'driver','2025-01-01')"),/claim changed/);
 for(const query of actions)await db.exec(query);
 assert.equal((await db.query("select count(*)::int n from tracker_audit where role=$1",[role])).rows[0].n,3);
 await db.exec("update jobs set status='In progress',dispatch_role='driver',driver_response_confirmed_at=null,revoked_at=null");
}
await db.exec("update staff set role='post',enabled=false;update jobs set creator_session=null");
await db.exec(actions[1]);
console.log('PASS all three actions, denied cases, repeat install and regular officer');
