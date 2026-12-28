-- Run after operator-controls.sql. Configure the gateway before enabling the new frontend.
begin;
create schema tracker_private;
revoke all on schema tracker_private from public, anon, authenticated;

alter table public.staff drop constraint staff_role_check;
update public.staff set role = 'supervisor' where role = 'operations';
alter table public.staff add constraint staff_role_check check (role in ('post','driver','supervisor','admin'));

create table tracker_private.gateway (
  singleton boolean primary key default true check (singleton),
  secret_hash bytea not null check (octet_length(secret_hash) = 32)
);
create table tracker_private.sessions (
  id uuid primary key,
  user_id uuid not null,
  display_name text,
  login_ip inet,
  started_at timestamptz not null
);
alter table tracker_private.gateway enable row level security;
alter table tracker_private.sessions enable row level security;
create table public.tracker_audit (
  id bigint generated always as identity primary key,
  occurred_at timestamptz not null default now(),
  action text not null,
  role text not null,
  display_name text,
  session_id uuid not null,
  ip inet,
  job_id bigint,
  detail text
);
create table public.tracker_blocks (
  id bigint generated always as identity primary key,
  session_id uuid,
  ip inet,
  reason text not null check (length(trim(reason)) between 1 and 500),
  created_at timestamptz not null default now(),
  expires_at timestamptz,
  lifted_at timestamptz,
  check (num_nonnulls(session_id, ip) = 1)
);
create index tracker_blocks_session on public.tracker_blocks(session_id) where lifted_at is null;
create index tracker_blocks_ip on public.tracker_blocks(ip) where lifted_at is null;
alter table public.tracker_audit enable row level security;
alter table public.tracker_blocks enable row level security;
revoke all on public.tracker_audit, public.tracker_blocks from public, anon, authenticated;
grant select on public.tracker_audit, public.tracker_blocks to authenticated;

alter table public.jobs add column creator_session uuid, add column driver_session uuid;
drop index public.one_active_job;
create unique index one_active_job on public.jobs ((coalesce(driver_session, driver))) where status = 'In progress';

create function tracker_private.session_id() returns uuid
language sql stable set search_path = '' as $$
  select (auth.jwt()->>'session_id')::uuid
$$;

create function tracker_private.request_ip() returns inet
language plpgsql stable set search_path = '' as $$
declare
  headers jsonb := nullif(current_setting('request.headers', true), '')::jsonb;
  ip inet;
begin
  if not exists (select 1 from tracker_private.gateway
    where secret_hash = sha256(convert_to(headers->>'x-tracker-gateway', 'UTF8'))) then
    return null;
  end if;
  ip := (headers->>'x-tracker-ip')::inet;
  return host(ip)::inet;
exception when invalid_text_representation then return null;
end $$;

create function tracker_private.allowed() returns boolean
language sql stable set search_path = '' as $$
  select tracker_private.request_ip() is not null
    and exists (select 1 from auth.sessions where id = tracker_private.session_id() and user_id = auth.uid())
    and not exists (select 1 from public.tracker_blocks b
      where b.lifted_at is null and (b.expires_at is null or b.expires_at > now())
      and (b.session_id = tracker_private.session_id() or b.ip = tracker_private.request_ip()))
$$;

create or replace function public.staff_role() returns text
language sql stable security definer set search_path = '' as $$
  select s.role from public.staff s join tracker_private.sessions t on t.user_id = s.id
    where s.id = auth.uid() and t.id = tracker_private.session_id()
    and (s.role in ('supervisor','admin') or t.display_name is not null)
    and tracker_private.allowed()
$$;

create or replace function public.operator_controls_enabled() returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce((select "operatorMultiUserControls" from public.app_settings
    where singleton and public.staff_role() in ('supervisor','admin')), false)
$$;

create function public.tracker_session_id() returns uuid
language sql stable security definer set search_path = '' as $$
  select tracker_private.session_id() where public.staff_role() is not null
$$;
revoke execute on function public.tracker_session_id() from public, anon;
grant execute on function public.tracker_session_id() to authenticated;

create function public.tracker_session(p_name text default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  person public.staff%rowtype;
  sid uuid := tracker_private.session_id();
  auth_session auth.sessions%rowtype;
  display text;
  entered text := nullif(trim(p_name), '');
begin
  if not tracker_private.allowed() then
    raise exception 'This session or network cannot access the tracker.' using errcode = '42501';
  end if;
  select * into person from public.staff where id = auth.uid();
  if not found then raise exception 'Ask your administrator to assign this account a staff role.'; end if;
  select * into auth_session from auth.sessions where id = sid and user_id = person.id;
  if not found then raise exception 'Sign in again.'; end if;
  if entered is not null and (length(entered) > 80 or entered ~ '[[:cntrl:]]') then
    raise exception 'Enter a display name of up to 80 characters.';
  end if;
  if person.role in ('supervisor','admin') then entered := person.name; end if;

  insert into tracker_private.sessions(id, user_id, display_name, login_ip, started_at)
    values (sid, person.id, entered, coalesce(host(auth_session.ip)::inet, tracker_private.request_ip()), auth_session.created_at)
    on conflict (id) do nothing;
  if found then
    insert into public.tracker_audit(occurred_at, action, role, display_name, session_id, ip)
    values (auth_session.created_at, 'Sign-in', person.role, entered, sid,
      coalesce(host(auth_session.ip)::inet, tracker_private.request_ip()));
  end if;
  select t.display_name into display from tracker_private.sessions t where t.id = sid for update;
  if entered is not null and entered is distinct from display then
    update tracker_private.sessions set display_name = entered where id = sid;
    insert into public.tracker_audit(action, role, display_name, session_id, ip, detail)
      values (case when display is null then 'Set display name' else 'Changed display name' end,
        person.role, entered, sid, tracker_private.request_ip(), display);
    display := entered;
  end if;
  return jsonb_build_object('id',person.id,'role',person.role,'name',display,'session_id',sid);
end $$;

drop policy own_profile on public.staff;
create policy own_profile on public.staff for select to authenticated
  using (id = auth.uid() and (select public.staff_role()) is not null);
drop policy visible_jobs on public.jobs;
create policy visible_jobs on public.jobs for select to authenticated using (
  (select public.staff_role()) in ('supervisor','admin')
  or ((select public.staff_role()) = 'post' and (creator_session = (select public.tracker_session_id())
      or (creator_session is null and creator = (select auth.uid()))))
  or ((select public.staff_role()) = 'driver' and (driver_session = (select public.tracker_session_id())
      or (driver_session is null and driver = (select auth.uid())) or status = 'Pending'))
);
drop policy operator_manage_options on public.job_options;
create policy manage_options on public.job_options for all to authenticated
  using ((select public.staff_role()) in ('supervisor','admin'))
  with check ((select public.staff_role()) in ('supervisor','admin'));

create policy admin_audit on public.tracker_audit for select to authenticated
  using ((select public.staff_role()) = 'admin');
create policy admin_blocks on public.tracker_blocks for select to authenticated
  using ((select public.staff_role()) = 'admin');

create function tracker_private.audit_job() returns trigger language plpgsql
security definer set search_path = '' as $$
declare
  sid uuid := tracker_private.session_id();
  event text;
begin
  if tg_op = 'INSERT' then event := 'Created job';
  elsif old.status = new.status then return new;
  elsif new.status = 'In progress' then event := 'Claimed job';
  elsif new.status = 'Complete' then event := 'Finished job';
  else return new;
  end if;
  insert into public.tracker_audit(action, role, display_name, session_id, ip, job_id)
    select event, public.staff_role(), t.display_name, sid, tracker_private.request_ip(), new.id
    from tracker_private.sessions t where t.id = sid;
  return new;
end $$;
create trigger tracker_audit_job after insert or update of status on public.jobs
  for each row execute function tracker_private.audit_job();

create function public.tracker_add_block(p_event bigint, p_kind text, p_reason text, p_expires timestamptz default null)
returns void language plpgsql security definer set search_path = '' as $$
declare
  target public.tracker_audit%rowtype;
  sid uuid := tracker_private.session_id();
  block_id bigint;
begin
  if public.staff_role() is distinct from 'admin' then raise exception 'Admin access required.' using errcode = '42501'; end if;
  select * into target from public.tracker_audit where id = p_event;
  if not found or p_kind is null or p_kind not in ('session','ip') or (p_kind = 'ip' and target.ip is null)
    then raise exception 'Choose a valid audit event and block type.'; end if;
  if (p_kind = 'session' and target.session_id = sid) or
    (p_kind = 'ip' and target.ip = tracker_private.request_ip())
    then raise exception 'This would block your current session or network.'; end if;
  if p_expires <= now() then raise exception 'Choose an expiration in the future.'; end if;
  insert into public.tracker_blocks(session_id,ip,reason,expires_at)
    values (case when p_kind = 'session' then target.session_id end, case when p_kind = 'ip' then target.ip end,
      trim(p_reason), p_expires) returning id into block_id;
  insert into public.tracker_audit(action,role,display_name,session_id,ip,detail)
    select case when p_kind = 'ip' then 'Banned IP' else 'Blocked session' end, 'admin', t.display_name, sid,
      tracker_private.request_ip(), format('Block #%s from audit event #%s: %s', block_id, p_event, trim(p_reason))
    from tracker_private.sessions t where t.id = sid;
end $$;

create function public.tracker_lift_block(p_id bigint) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if public.staff_role() is distinct from 'admin' then raise exception 'Admin access required.' using errcode = '42501'; end if;
  update public.tracker_blocks set lifted_at = now() where id = p_id and lifted_at is null;
  if not found then raise exception 'This block is already lifted or does not exist.'; end if;
  insert into public.tracker_audit(action,role,display_name,session_id,ip,detail)
    select 'Lifted block', 'admin', t.display_name, t.id, tracker_private.request_ip(), format('Block #%s', p_id)
    from tracker_private.sessions t where t.id = tracker_private.session_id();
end $$;

revoke execute on function public.tracker_session(text), public.tracker_add_block(bigint,text,text,timestamptz),
  public.tracker_lift_block(bigint) from public, anon;
grant execute on function public.tracker_session(text), public.tracker_add_block(bigint,text,text,timestamptz),
  public.tracker_lift_block(bigint) to authenticated;

create or replace function public.create_job(
  p_title text, p_location text, p_building text, p_notes text, p_view text default null
) returns void language plpgsql security definer set search_path = '' as $$
declare
  person public.staff%rowtype;
  job_role text;
  selected_option public.job_options%rowtype;
  allowed_buildings text[];
begin
  select * into person from public.staff where id = auth.uid() and public.staff_role() is not null;
  select display_name into person.name from tracker_private.sessions where id = tracker_private.session_id() for share;
  job_role := person.role;
  if job_role in ('supervisor','admin') and public.operator_controls_enabled() then
    job_role := p_view;
  end if;
  if job_role is null or job_role not in ('post', 'driver') then
    raise exception 'This account cannot create work.';
  end if;

  select * into selected_option from public.job_options
  where label = p_title and category = case job_role when 'post' then 'service' else 'action' end;
  if not found then raise exception 'Choose a valid service or action.'; end if;

  if job_role = 'post' or selected_option.requires_location then
    select buildings into allowed_buildings from public.job_options
    where category = 'location' and label = p_location;
    if not found then raise exception 'Choose a valid location.'; end if;
  elsif p_location is distinct from '' then
    raise exception 'This action does not use a location.';
  end if;

  if coalesce(cardinality(allowed_buildings), 0) > 0 then
    if not coalesce(p_building = any(allowed_buildings), false) then
      raise exception 'Choose a valid building location.';
    end if;
  elsif p_building is distinct from '' then
    raise exception 'This location does not use a building.';
  end if;

  if job_role = 'post' then
    insert into public.jobs(kind,title,location,building,notes,creator,requester,status,creator_session)
    values ('request',p_title,p_location,p_building,p_notes,person.id,person.name,'Pending',tracker_private.session_id());
  else
    insert into public.jobs(kind,title,location,building,notes,creator,requester,driver,driver_name,status,claimed_at,creator_session,driver_session)
    values ('activity',p_title,p_location,p_building,p_notes,person.id,person.name,person.id,person.name,'In progress',now(),tracker_private.session_id(),tracker_private.session_id());
  end if;
exception when unique_violation then raise exception 'Finish your active item first.';
end $$;

create or replace function public.claim_job(p_id bigint) returns void language plpgsql security definer
set search_path = '' as $$
declare person public.staff%rowtype;
begin
  select * into person from public.staff where id = auth.uid() and public.staff_role() is not null;
  select display_name into person.name from tracker_private.sessions where id = tracker_private.session_id() for share;
  if person.role is distinct from 'driver'
    and not (coalesce(person.role in ('supervisor','admin'), false) and public.operator_controls_enabled()) then
    raise exception 'Driver access required.';
  end if;
  update public.jobs set status='In progress', driver=person.id, driver_session=tracker_private.session_id(), driver_name=person.name, claimed_at=now()
  where id=p_id and kind='request' and status='Pending';
  if not found then raise exception 'This request is no longer available.'; end if;
exception when unique_violation then raise exception 'Finish your active item first.';
end $$;

create or replace function public.finish_job(p_id bigint) returns void language plpgsql security definer
set search_path = '' as $$
declare role text := public.staff_role();
begin
  if role is distinct from 'driver'
    and not (coalesce(role in ('supervisor','admin'), false) and public.operator_controls_enabled()) then
    raise exception 'Driver access required.';
  end if;
  perform 1 from tracker_private.sessions where id = tracker_private.session_id() for share;
  update public.jobs set status='Complete', completed_at=now()
  where id=p_id and status='In progress'
    and (driver_session = tracker_private.session_id() or (driver_session is null and driver = auth.uid()));
  if not found then raise exception 'This item is no longer active for your account.'; end if;
end $$;

notify pgrst, 'reload schema';
commit;
