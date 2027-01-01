import {PGlite} from 'npm:@electric-sql/pglite@0.3.14';
import assert from 'node:assert/strict';
const db=new PGlite();
const sql=await Deno.readTextFile('supabase/inbox-counts.sql');
await db.exec(`
create schema auth;create schema tracker_private;create role anon;create role authenticated;
create function auth.uid() returns int language sql as 'select 1';
create function public.account_status() returns int language sql as 'select 1';
create function public.staff_role() returns text language sql as 'select ''post''::text';
create table jobs(id bigint,creator int,driver int,patrol int,supervisor int,revoked_at timestamptz);
create function tracker_private.can_use_job_chat(public.jobs,text) returns boolean language sql as 'select true';
create table tracker_private.job_comments(id bigint,job_id bigint,author_id int,private boolean);
create table tracker_private.job_message_reads(user_id int,job_id bigint,through_id bigint);
create function public.dispatch_messenger(p_action text,text,text,jsonb,boolean,boolean) returns jsonb language plpgsql security definer set search_path='' as $$
begin if p_action='jobs' then return '[]'; end if; return null;end $$;
insert into jobs values (10,1,2),(20,3,1),(30,3,4);
insert into tracker_private.job_comments values(1,10,2,false),(2,10,2,false),(3,10,2,false),(4,10,1,false),(5,20,3,false),(6,30,3,false),(7,20,3,true);
insert into tracker_private.job_message_reads values(1,10,1),(2,10,5);
`);
await db.exec(sql);await db.exec(sql);
const get=async()=> (await db.query("select dispatch_messenger('unread_jobs',null,null,null,null,null) as jobs,dispatch_communicate_unread()::int as total")).rows[0];
assert.deepEqual(await get(),{jobs:{10:2,20:1},total:3});
await db.exec('update tracker_private.job_message_reads set through_id=3 where user_id=1');
assert.deepEqual(await get(),{jobs:{20:1},total:1});
await db.exec('insert into tracker_private.job_message_reads values (1,20,7)');
assert.deepEqual(await get(),{jobs:{},total:0});
console.log('PASS inbox per-job counts, total, read reset and access filters');
