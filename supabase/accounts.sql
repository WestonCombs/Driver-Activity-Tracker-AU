-- Apply once after supervisor-admin and both job-comments migrations.
begin;
alter table public.staff
  add column first_name text,
  add column last_name text,
  add column nickname text,
  add column "EmailConfirmed" boolean not null default true,
  add column "AdminConfirmed" boolean not null default true,
  add column blocked boolean not null default false,
  add column revoked_before timestamptz,
  add column also_officer boolean not null default false,
  add column revision integer not null default 0,
  alter column role drop not null;
alter table public.staff alter column "EmailConfirmed" set default false,
  alter column "AdminConfirmed" set default false;
revoke insert, update, delete on public.staff from public, anon, authenticated;

-- Auth owns email uniqueness and verification. Only consume role requests on insert.
create function tracker_private.register_staff() returns trigger
language plpgsql security definer set search_path='' as $$
declare
  meta jsonb := new.raw_user_meta_data;
  first_part text := nullif(trim(meta->>'first_name'),'');
  last_part text := nullif(trim(meta->>'last_name'),'');
  nick text := nullif(trim(meta->>'nickname'),'');
  requested jsonb := meta->'roles';
begin
  if tg_op = 'UPDATE' then
    update public.staff set "EmailConfirmed" = new.email_confirmed_at is not null,
      revision = revision + 1 where id = new.id;
  elsif meta ? 'roles' then
    if first_part is null or last_part is null or length(first_part)>39 or length(last_part)>39
       or length(nick)>80 or concat(first_part,last_part,nick) ~ '[[:cntrl:]]'
       or jsonb_typeof(requested) <> 'array' or jsonb_array_length(requested)=0
       or not (requested <@ '["driver","post","supervisor"]'::jsonb) then
      raise exception 'Invalid name or requested roles';
    end if;
    insert into public.staff(id,name,first_name,last_name,nickname,role,also_officer,"EmailConfirmed")
    values(new.id,coalesce(nick,first_part||' '||last_part),first_part,last_part,nick,
      case when requested ? 'supervisor' then 'supervisor'
           when requested ? 'driver' then 'driver' else 'post' end,
      requested ? 'driver' and requested ? 'post',new.email_confirmed_at is not null);
  end if;
  return new;
end $$;
create trigger staff_signup after insert or update of email_confirmed_at,email on auth.users
for each row execute function tracker_private.register_staff();

create function tracker_private.staff_views(s public.staff) returns text[]
language sql immutable set search_path='' as $$
  select case when s.role='admin' then array['admin','supervisor','driver','post']
    when s.role='supervisor' then array['supervisor','driver','post']
    when s.role='driver' and s.also_officer then array['driver','post']
    when s.role is null then array[]::text[] else array[s.role] end
$$;

create function public.account_status() returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare s public.staff;
begin
  if not tracker_private.allowed() then raise exception 'This session or network cannot access the app.'; end if;
  select * into s from public.staff where id=auth.uid();
  if not found then raise exception 'Contact management to set up staff access.'; end if;
  if s.role is distinct from 'admin' then
    if s.blocked then raise exception 'An admin has blocked your account. Contact management to get unblocked.'; end if;
    if not s."EmailConfirmed" then raise exception 'Confirm your email before signing in.'; end if;
    if not s."AdminConfirmed" then raise exception 'Email confirmed. Waiting for admin approval.'; end if;
    if s.role is null then raise exception 'No roles assigned. Contact management.'; end if;
    if exists(select from auth.sessions where id=tracker_private.session_id() and created_at <= s.revoked_before)
      then raise exception 'Access changed. Please sign in again.'; end if;
  end if;
  return jsonb_build_object('roles',tracker_private.staff_views(s),'personal',s.first_name is not null);
end $$;

create or replace function public.staff_role() returns text
language sql stable security definer set search_path = '' as $$
  select s.role from public.staff s join tracker_private.sessions t on t.user_id = s.id
    where s.id = auth.uid() and t.id = tracker_private.session_id()
    and (s.role in ('supervisor','admin') or t.display_name is not null)
    and tracker_private.allowed()
    and (s.role='admin' or (s."EmailConfirmed" and s."AdminConfirmed" and not s.blocked
      and (s.revoked_before is null or t.started_at > s.revoked_before)))
$$;

create or replace function public.tracker_session(p_name text default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  person public.staff%rowtype;
  sid uuid := tracker_private.session_id();
  auth_session auth.sessions%rowtype;
  display text;
  entered text := nullif(trim(p_name), '');
begin
  perform public.account_status();
  if not tracker_private.allowed() then
    raise exception 'This session or network cannot access the app.' using errcode = '42501';
  end if;
  select * into person from public.staff where id = auth.uid();
  if not found then raise exception 'Ask your administrator to assign this account a staff role.'; end if;
  select * into auth_session from auth.sessions where id = sid and user_id = person.id;
  if not found then raise exception 'Sign in again.'; end if;
  if entered is not null and (length(entered) > 80 or entered ~ '[[:cntrl:]]') then
    raise exception 'Enter a display name of up to 80 characters.';
  end if;
  if person.first_name is not null or person.role in ('supervisor','admin') then entered := person.name; end if;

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
  return public.account_status() || jsonb_build_object('id',person.id,'role',person.role,'name',display,'session_id',sid);
end $$;

drop policy visible_jobs on public.jobs;
create policy visible_jobs on public.jobs for select to authenticated using (
  (select public.staff_role()) in ('supervisor','admin')
  or (((select public.staff_role()) = 'post' or exists
      (select from public.staff where id=auth.uid() and role='driver' and also_officer)) and (creator_session = (select public.tracker_session_id())
      or (creator_session is null and creator = (select auth.uid()))))
  or ((select public.staff_role()) = 'driver' and (driver_session = (select public.tracker_session_id())
      or (driver_session is null and driver = (select auth.uid())) or status = 'Pending'))
);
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
  if person.role='driver' and person.also_officer and p_view='post' then job_role := 'post'; end if;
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


create function public.staff_directory(p_accounts boolean) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare actor text := public.staff_role();
begin
  if actor is null or actor not in ('admin','supervisor') or (p_accounts and actor <> 'admin')
    then raise exception 'Manager access required'; end if;
  return (select coalesce(jsonb_agg(jsonb_build_object(
    'id',s.id,'full',coalesce(s.first_name||' '||s.last_name,s.name),'nickname',s.nickname,
    'display',s.name,'email',case when p_accounts then u.email end,
    'roles',tracker_private.staff_views(s),'verified',s."EmailConfirmed",'approved',s."AdminConfirmed",
    'blocked',s.blocked,'revision',s.revision)), '[]'::jsonb)
    from public.staff s join auth.users u on u.id=s.id
    where s.role is distinct from 'admin'
      and (p_accounts or (s."EmailConfirmed" and s."AdminConfirmed")));
end $$;

create function public.manage_staff(p_id uuid,p_revision integer,p_action text,p_roles text[] default null)
returns void language plpgsql security definer set search_path='' as $$
declare actor text; target public.staff;
begin
  perform 1 from public.staff where id in (auth.uid(),p_id) order by id for update;
  actor := public.staff_role();
  select * into target from public.staff where id=p_id and revision=p_revision
    and "EmailConfirmed" and role is distinct from 'admin';
  if not found or actor is null then raise exception 'Account changed or unavailable. Refresh and retry.'; end if;
  if actor='admin' and (p_action='approve' or (p_action='block' and target."AdminConfirmed")) then
    update public.staff set "AdminConfirmed"=true,blocked=p_action='block',
      revoked_before=case when p_action='block' then clock_timestamp() else revoked_before end,
      revision=revision+1 where id=p_id;
  elsif actor in ('admin','supervisor') and p_action='roles' and target."AdminConfirmed"
    and p_roles <@ array['driver','post','supervisor'] then
    update public.staff set role=case when 'supervisor'=any(p_roles) then 'supervisor'
      when 'driver'=any(p_roles) then 'driver' when 'post'=any(p_roles) then 'post' end,
      also_officer=p_roles @> array['driver','post'],revision=revision+1 where id=p_id;
  else raise exception 'This account change is not allowed.'; end if;
  insert into public.tracker_audit(action,role,display_name,session_id,ip,detail)
    select p_action,actor,name,tracker_private.session_id(),tracker_private.request_ip(),
      concat(p_id,' ',array_to_string(p_roles,', ')) from public.staff where id=auth.uid();
end $$;
revoke execute on function public.account_status(), public.staff_directory(boolean), public.manage_staff(uuid,integer,text,text[]) from public,anon;
grant execute on function public.account_status(), public.staff_directory(boolean), public.manage_staff(uuid,integer,text,text[]) to authenticated;
notify pgrst,'reload schema';
commit;
