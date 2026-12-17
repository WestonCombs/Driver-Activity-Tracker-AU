-- Apply after accounts.sql.
begin;

create table if not exists tracker_private.role_requests (
  user_id uuid not null references public.staff(id) on delete cascade,
  role text not null check (role in ('driver','post')),
  requested_at timestamptz not null default statement_timestamp(),
  primary key (user_id,role)
);
alter table tracker_private.role_requests enable row level security;
revoke all on tracker_private.role_requests from public,anon,authenticated;

create or replace function tracker_private.clear_granted_role_requests() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  delete from tracker_private.role_requests
    where user_id=new.id and role=any(tracker_private.staff_views(new));
  return new;
end $$;

revoke execute on function tracker_private.clear_granted_role_requests() from public,anon,authenticated;

drop trigger if exists staff_clear_granted_role_requests on public.staff;
create trigger staff_clear_granted_role_requests
after update of role,also_officer on public.staff
for each row when (old.role is distinct from new.role or old.also_officer is distinct from new.also_officer)
execute function tracker_private.clear_granted_role_requests();

create or replace function public.request_tracker_role(p_role text) returns void
language plpgsql security definer set search_path='' as $$
declare person public.staff;
begin
  if p_role is null or p_role not in ('driver','post') then
    raise exception 'Choose Driver or Officer.';
  end if;
  select * into person from public.staff where id=auth.uid() for update;
  perform public.account_status();
  if p_role=any(tracker_private.staff_views(person)) then
    raise exception 'You already have access to this profile.';
  end if;
  insert into tracker_private.role_requests(user_id,role) values (person.id,p_role)
  on conflict (user_id,role) do nothing;
end $$;

create or replace function public.tracker_role_requests(p_review boolean default false)
returns jsonb language plpgsql stable security definer set search_path='' as $$
begin
  perform public.account_status();
  if p_review is true and coalesce(public.staff_role(),'') not in ('admin','supervisor') then
    raise exception 'Manager access required.' using errcode='42501';
  end if;
  return (
    select coalesce(jsonb_agg(jsonb_build_object(
      'user_id',r.user_id,'role',r.role,'requested_at',r.requested_at,
      'name',coalesce(nullif(concat_ws(' ',s.first_name,s.last_name),''),s.name)
    ) order by r.requested_at,r.user_id,r.role), '[]'::jsonb)
    from tracker_private.role_requests r join public.staff s on s.id=r.user_id
    where (p_review is true or r.user_id=auth.uid())
      and s."EmailConfirmed" and s."AdminConfirmed" and not s.blocked
      and not (r.role=any(tracker_private.staff_views(s)))
  );
end $$;

create or replace function public.approve_tracker_role(p_user_id uuid,p_role text) returns void
language plpgsql security definer set search_path='' as $$
declare
  actor text;
  person public.staff;
begin
  -- Match manage_staff's lock order and serialize changes to a staff member's roles.
  perform 1 from public.staff where id in (auth.uid(),p_user_id) order by id for update;
  actor := public.staff_role();
  if coalesce(actor,'') not in ('admin','supervisor') then
    raise exception 'Manager access required.' using errcode='42501';
  end if;
  select * into person from public.staff where id=p_user_id
    and "EmailConfirmed" and "AdminConfirmed" and not blocked;
  if not found or not exists (
    select 1 from tracker_private.role_requests where user_id=p_user_id and role=p_role
  ) then
    raise exception 'This request is no longer available. Refresh and try again.';
  end if;
  if not (p_role=any(tracker_private.staff_views(person))) then
    update public.staff set
      role=case when p_role='driver' then 'driver' when role='driver' then 'driver' else 'post' end,
      also_officer=coalesce(person.role in ('driver','post') and person.role is distinct from p_role,false),
      revision=revision+1
    where id=p_user_id;
    insert into public.tracker_audit(action,role,display_name,session_id,ip,detail)
      select 'Approve role request',actor,name,tracker_private.session_id(),tracker_private.request_ip(),
        concat(p_user_id,' ',p_role) from public.staff where id=auth.uid();
  end if;
  delete from tracker_private.role_requests where user_id=p_user_id and role=p_role;
end $$;

revoke execute on function public.request_tracker_role(text), public.tracker_role_requests(boolean),
  public.approve_tracker_role(uuid,text) from public,anon;
grant execute on function public.request_tracker_role(text), public.tracker_role_requests(boolean),
  public.approve_tracker_role(uuid,text) to authenticated;
notify pgrst,'reload schema';
commit;
