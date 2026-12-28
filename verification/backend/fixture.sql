-- Disposable cluster only. These are synthetic schema shapes, not production schema.
begin;
create role anon nologin;
create role authenticated nologin;
create role fixture_rest login noinherit;
grant anon, authenticated to fixture_rest;
create schema auth;
create schema tracker_private;
create schema fixture;
create function auth.jwt() returns jsonb language sql stable as
  'select coalesce(nullif(current_setting(''request.jwt.claims'',true), '''')::jsonb, ''{}''::jsonb)';
create function auth.uid() returns uuid language sql stable as
  'select (auth.jwt()->>''sub'')::uuid';

create table auth.sessions(id uuid primary key, user_id uuid not null, created_at timestamptz not null default now());
create table tracker_private.sessions(
  id uuid primary key, user_id uuid not null, started_at timestamptz not null default now(),
  display_name text, patrol_post_id bigint, officer_post_id bigint
);
create table tracker_private.gateway(secret_hash bytea not null);
create table public.tracker_blocks(session_id uuid, ip inet, expires_at timestamptz, lifted_at timestamptz);
create table public.app_settings(singleton boolean primary key, "operatorMultiUserControls" boolean not null);
create table public.staff(
  id uuid primary key, role text, also_patrol boolean default false, also_officer boolean default false,
  blocked boolean default false, "EmailConfirmed" boolean default true, "AdminConfirmed" boolean default true,
  revoked_before timestamptz, first_name text, display_color text, display_dark boolean, selected_profile text
);
create table public.job_options(id bigint primary key, classification text);
create table public.jobs(
  id bigint primary key, created_at timestamptz default now(), kind text default 'request',
  status text default 'Pending', dispatch_role text not null, origin_post_id bigint,
  creator uuid, driver uuid, patrol uuid, supervisor uuid, deleted_by uuid,
  patrol_session uuid, assistance_requested_at timestamptz, patrol_requested_at timestamptz,
  revoked_at timestamptz, deleted_at timestamptz
);
create table tracker_private.job_comments(
  id bigint generated always as identity primary key, job_id bigint not null references public.jobs,
  author text, author_id uuid, body text, private boolean, created_at timestamptz not null default now()
);
create table tracker_private.job_message_reads(
  job_id bigint not null, user_id uuid not null, through_id bigint not null, primary key(job_id,user_id)
);
alter table public.jobs enable row level security;
grant select on public.jobs to authenticated;
grant usage on schema auth, fixture to anon, authenticated;

create function fixture.actor(n integer) returns uuid language sql immutable as
  'select (''10000000-0000-4000-8000-'' || lpad(n::text,12,''0''))::uuid';
create function fixture.session(n integer) returns uuid language sql immutable as
  'select (''20000000-0000-4000-8000-'' || lpad(n::text,12,''0''))::uuid';
create function fixture.claims(n integer) returns jsonb language sql immutable as
  'select jsonb_build_object(''sub'',fixture.actor(n),''session_id'',fixture.session(n),''role'',''authenticated'')';

-- Used by the local Worker adapter only. It is deliberately public synthetic fixture data.
insert into tracker_private.gateway values (sha256(convert_to('fixture-gateway-local-only','UTF8')));
insert into public.app_settings values (true,false);
insert into public.job_options values (10,'building'),(20,'building'),(30,'standard');
insert into public.staff(id,role,blocked) values
  (fixture.actor(1),'post',false),(fixture.actor(2),'driver',false),(fixture.actor(3),'patrol',false),
  (fixture.actor(4),'patrol',false),(fixture.actor(5),'patrol',false),(fixture.actor(6),'admin',false),
  (fixture.actor(7),'driver',true),(fixture.actor(8),'driver',false),(fixture.actor(9),'supervisor',false);
insert into auth.sessions(id,user_id)
  select fixture.session(n),fixture.actor(n) from generate_series(1,9) as g(n);
insert into tracker_private.sessions(id,user_id,display_name,patrol_post_id)
  select fixture.session(n),fixture.actor(n),'Synthetic staff '||n,case n when 3 then 10 when 4 then 20 end
  from generate_series(1,9) as g(n);
insert into public.jobs(id,dispatch_role,origin_post_id,creator) values
  (101,'driver',10,fixture.actor(1)),(102,'patrol',10,fixture.actor(1)),
  (103,'patrol',20,fixture.actor(1)),(104,'patrol',30,fixture.actor(1)),
  (105,'supervisor',10,fixture.actor(1)),(106,'supervisor',30,fixture.actor(1)),
  (107,'patrol',10,fixture.actor(1)),(108,'driver',10,fixture.actor(1)),
  (109,'driver',10,fixture.actor(1)),(110,'driver',10,fixture.actor(1)),
  (111,'driver',10,fixture.actor(1)),(112,'driver',10,fixture.actor(1)),
  (113,'driver',10,fixture.actor(1)),(114,'driver',10,fixture.actor(1));
update public.jobs set patrol_requested_at=now() where id in (105,106);
update public.jobs set assistance_requested_at=now() where id=107;
update public.jobs set driver=fixture.actor(2),patrol=fixture.actor(3),status='In progress' where id=108;
update public.jobs set status='Complete' where id=109;
update public.jobs set revoked_at=now() where id=110;
update public.jobs set deleted_at=now() where id=111;
update public.jobs set kind='activity' where id=112;
update public.jobs set created_at=now()-interval '11 minutes' where id=113;
update public.jobs set created_at=now()+interval '1 minute' where id=114;
insert into tracker_private.job_comments(job_id,author,author_id,body,private)
  values (108,'Synthetic officer',fixture.actor(1),'Legacy fixture',false);
commit;
