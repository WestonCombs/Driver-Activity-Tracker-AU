-- Run once in a new Supabase project.
begin;
create table public.staff (
  id uuid primary key references auth.users(id) on delete cascade,
  name text not null check (length(trim(name)) between 1 and 80),
  role text not null check (role in ('post','driver','operations'))
);
create function public.staff_role() returns text language sql stable security definer
set search_path = '' as $$ select role from public.staff where id = auth.uid() $$;

create table public.jobs (
  id bigint generated always as identity primary key,
  kind text not null check (kind in ('request','activity')),
  title text not null check (length(trim(title)) between 1 and 100),
  location text not null default '' check (length(location) <= 100),
  building text not null default '' check (length(building) <= 80),
  notes text not null default '' check (length(notes) <= 500),
  creator uuid not null,
  requester text not null,
  driver uuid,
  driver_name text,
  status text not null check (status in ('Pending','In progress','Complete')),
  created_at timestamptz not null default now(),
  claimed_at timestamptz,
  completed_at timestamptz
);
create unique index one_active_job on public.jobs(driver) where status = 'In progress';
alter table public.staff enable row level security;
alter table public.jobs enable row level security;
revoke all on public.staff, public.jobs from anon, authenticated;
grant select on public.staff, public.jobs to authenticated;
create policy own_profile on public.staff for select to authenticated using (id = auth.uid());
create policy visible_jobs on public.jobs for select to authenticated using (
  (select public.staff_role()) = 'operations'
  or ((select public.staff_role()) = 'post' and creator = (select auth.uid()))
  or ((select public.staff_role()) = 'driver' and (driver = (select auth.uid()) or status = 'Pending'))
);

create function public.create_job(p_title text, p_location text, p_building text, p_notes text)
returns void language plpgsql security definer set search_path = '' as $$
declare person public.staff%rowtype;
begin
  select * into person from public.staff where id = auth.uid();
  if p_location not in ('','Paulding South 1','Paulding South 2','Tillman 1','Tillman 2','Paulding North','ACR1','ACR2','ADC2 POST','ADC3 POST') then
    raise exception 'Choose a valid location.';
  end if;
  if (p_location = 'ADC2 POST' and p_building not in ('SSNR','Sec Storage','Se','Sw','Ne','Nw','Firewatch','Building rover'))
     or (p_location = 'ADC3 POST' and p_building not in ('SSNR','Sec Storage','Se','Sw','Ne','Firewatch','Building rover'))
     or (p_location not in ('ADC2 POST','ADC3 POST') and p_building <> '') then
    raise exception 'Choose a valid building location.';
  end if;
  if person.role = 'post' then
    if nullif(trim(p_location),'') is null then raise exception 'Choose a post.'; end if;
    if p_title not in ('Break relief','Restroom relief','Supply delivery','Supervisor assistance','Incident assistance','Other') then
      raise exception 'Choose a valid service.';
    end if;
    insert into public.jobs(kind,title,location,building,notes,creator,requester,status)
    values ('request',p_title,p_location,p_building,p_notes,person.id,person.name,'Pending');
  elsif person.role = 'driver' then
    if p_title not in ('Relief at a post','Taking a break','Traveling to offsite location','Traveling to get gas','Reporting an observation','Reporting an incident','Other') then
      raise exception 'Choose a valid action.';
    end if;
    if (p_title = 'Relief at a post') <> (p_location <> '') then
      raise exception 'Location is required for post relief only.';
    end if;
    insert into public.jobs(kind,title,location,building,notes,creator,requester,driver,driver_name,status,claimed_at)
    values ('activity',p_title,p_location,p_building,p_notes,person.id,person.name,person.id,person.name,'In progress',now());
  else raise exception 'This account cannot create work.';
  end if;
exception when unique_violation then raise exception 'Finish your active item first.';
end $$;

create function public.claim_job(p_id bigint) returns void language plpgsql security definer
set search_path = '' as $$
declare person public.staff%rowtype;
begin
  select * into person from public.staff where id = auth.uid();
  if person.role is distinct from 'driver' then raise exception 'Driver account required.'; end if;
  update public.jobs set status='In progress', driver=person.id, driver_name=person.name, claimed_at=now()
  where id=p_id and kind='request' and status='Pending';
  if not found then raise exception 'This request is no longer available.'; end if;
exception when unique_violation then raise exception 'Finish your active item first.';
end $$;

create function public.finish_job(p_id bigint) returns void language plpgsql security definer
set search_path = '' as $$
begin
  if public.staff_role() is distinct from 'driver' then raise exception 'Driver account required.'; end if;
  update public.jobs set status='Complete', completed_at=now()
  where id=p_id and driver=auth.uid() and status='In progress';
  if not found then raise exception 'This item is no longer active for your account.'; end if;
end $$;

revoke execute on function public.staff_role(), public.create_job(text,text,text,text),
  public.claim_job(bigint), public.finish_job(bigint) from public, anon;
grant execute on function public.staff_role(), public.create_job(text,text,text,text),
  public.claim_job(bigint), public.finish_job(bigint) to authenticated;
commit;
