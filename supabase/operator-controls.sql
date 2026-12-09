-- Run after setup.sql, or once on an existing installation.
begin;

create table public.job_options (
  id bigint generated always as identity primary key,
  category text not null check (category in ('action', 'service', 'location')),
  label text not null check (label = trim(label) and length(label) between 1 and 100),
  requires_location boolean not null default false check (not requires_location or category = 'action'),
  buildings text[] not null default '{}' check (cardinality(buildings) = 0 or category = 'location'),
  unique (category, label)
);

insert into public.job_options (category, label, requires_location) values
  ('action', 'Relief at a post', true),
  ('action', 'Taking a break', false),
  ('action', 'Traveling to offsite location', false),
  ('action', 'Traveling to get gas', false),
  ('action', 'Reporting an observation', false),
  ('action', 'Reporting an incident', false),
  ('action', 'Other', false);

insert into public.job_options (category, label) values
  ('service', 'Break relief'), ('service', 'Restroom relief'), ('service', 'Supply delivery'),
  ('service', 'Supervisor assistance'), ('service', 'Incident assistance'), ('service', 'Other'),
  ('location', 'Paulding South 1'), ('location', 'Paulding South 2'), ('location', 'Tillman 1'),
  ('location', 'Tillman 2'), ('location', 'Paulding North'), ('location', 'ACR1'), ('location', 'ACR2');

insert into public.job_options (category, label, buildings) values
  ('location', 'ADC2 POST', array['SSNR','Sec Storage','Se','Sw','Ne','Nw','Firewatch','Building rover']),
  ('location', 'ADC3 POST', array['SSNR','Sec Storage','Se','Sw','Ne','Firewatch','Building rover']);

alter table public.job_options enable row level security;
revoke all on public.job_options from public, anon, authenticated;
grant select, insert, update, delete on public.job_options to authenticated;
create policy staff_read_options on public.job_options for select to authenticated
  using ((select public.staff_role()) is not null);
create policy operator_manage_options on public.job_options for all to authenticated
  using ((select public.staff_role()) = 'operations')
  with check ((select public.staff_role()) = 'operations');

-- Trusted server setting. Change this value in the Supabase SQL Editor.
create table public.app_settings (
  singleton boolean primary key default true check (singleton),
  "operatorMultiUserControls" boolean not null
);
insert into public.app_settings ("operatorMultiUserControls") values (true);
alter table public.app_settings enable row level security;
revoke all on public.app_settings from public, anon, authenticated;

create function public.operator_controls_enabled() returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce((
    select "operatorMultiUserControls" from public.app_settings where singleton
  ), false)
$$;

drop function public.create_job(text, text, text, text);
create function public.create_job(
  p_title text, p_location text, p_building text, p_notes text, p_view text default null
) returns void language plpgsql security definer set search_path = '' as $$
declare
  person public.staff%rowtype;
  job_role text;
  selected_option public.job_options%rowtype;
  allowed_buildings text[];
begin
  select * into person from public.staff where id = auth.uid();
  job_role := person.role;
  if job_role = 'operations' and public.operator_controls_enabled() then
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
    insert into public.jobs(kind,title,location,building,notes,creator,requester,status)
    values ('request',p_title,p_location,p_building,p_notes,person.id,person.name,'Pending');
  else
    insert into public.jobs(kind,title,location,building,notes,creator,requester,driver,driver_name,status,claimed_at)
    values ('activity',p_title,p_location,p_building,p_notes,person.id,person.name,person.id,person.name,'In progress',now());
  end if;
exception when unique_violation then raise exception 'Finish your active item first.';
end $$;

create or replace function public.claim_job(p_id bigint) returns void language plpgsql security definer
set search_path = '' as $$
declare person public.staff%rowtype;
begin
  select * into person from public.staff where id = auth.uid();
  if person.role is distinct from 'driver'
    and not (coalesce(person.role = 'operations', false) and public.operator_controls_enabled()) then
    raise exception 'Driver access required.';
  end if;
  update public.jobs set status='In progress', driver=person.id, driver_name=person.name, claimed_at=now()
  where id=p_id and kind='request' and status='Pending';
  if not found then raise exception 'This request is no longer available.'; end if;
exception when unique_violation then raise exception 'Finish your active item first.';
end $$;

create or replace function public.finish_job(p_id bigint) returns void language plpgsql security definer
set search_path = '' as $$
declare role text := public.staff_role();
begin
  if role is distinct from 'driver'
    and not (coalesce(role = 'operations', false) and public.operator_controls_enabled()) then
    raise exception 'Driver access required.';
  end if;
  update public.jobs set status='Complete', completed_at=now()
  where id=p_id and driver=auth.uid() and status='In progress';
  if not found then raise exception 'This item is no longer active for your account.'; end if;
end $$;

revoke execute on function public.operator_controls_enabled(), public.create_job(text,text,text,text,text) from public, anon;
grant execute on function public.operator_controls_enabled(), public.create_job(text,text,text,text,text) to authenticated;
commit;
