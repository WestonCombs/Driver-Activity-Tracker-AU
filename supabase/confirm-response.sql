-- Apply after officer-request-actions.sql and supervisor-assistance.sql.
begin;

alter table public.jobs
  add column driver_response_confirmed_at timestamptz,
  add column patrol_response_confirmed_at timestamptz,
  add constraint driver_response_requires_claim check (
    driver_response_confirmed_at is null or (kind='request' and driver is not null
      and claimed_at is not null and driver_response_confirmed_at >= claimed_at)),
  add constraint patrol_response_requires_claim check (
    patrol_response_confirmed_at is null or (kind='request' and patrol is not null
      and patrol_claimed_at is not null and patrol_response_confirmed_at >= patrol_claimed_at));

-- A confirmation belongs to a particular claim, not to the whole job or the
-- responder's account. Reset it on drop, replacement, or a fresh claim, while
-- keeping the other responder's confirmation and completed claims intact.
create function tracker_private.reset_response_confirmation() returns trigger
language plpgsql set search_path='' as $$
begin
  if (old.driver,old.driver_session,old.claimed_at) is distinct from
     (new.driver,new.driver_session,new.claimed_at) then
    new.driver_response_confirmed_at := null;
  end if;
  if (old.patrol,old.patrol_session,old.patrol_claimed_at) is distinct from
     (new.patrol,new.patrol_session,new.patrol_claimed_at) then
    new.patrol_response_confirmed_at := null;
  end if;
  return new;
end $$;

create trigger reset_response_confirmation before update of
  driver,driver_session,claimed_at,patrol,patrol_session,patrol_claimed_at on public.jobs
  for each row execute function tracker_private.reset_response_confirmation();

create function public.confirm_officer_response(p_id bigint,p_role text,p_claimed_at timestamptz)
returns void language plpgsql security definer set search_path='' as $$
declare
  job public.jobs;
  sid uuid := tracker_private.session_id();
  actor_role text := public.staff_role();
  actor_name text;
  responder_name text;
  confirmed_at timestamptz;
begin
  if actor_role is null or actor_role in ('supervisor','admin')
    or not tracker_private.has_dispatch_role('post') then
    raise exception 'Officer access is required.' using errcode='42501';
  end if;
  if p_role is null or p_role not in ('driver','patrol') or p_claimed_at is null then
    raise exception 'Choose a valid responder.';
  end if;
  select display_name into actor_name from tracker_private.sessions
    where id=sid and user_id=auth.uid() for share;
  if not found then raise exception 'Sign in again.'; end if;

  -- Lock against concurrent drop, claim, finish, or revoke. The client must
  -- supply the claim timestamp it actually saw; never confirm a replacement.
  select * into job from public.jobs where id=p_id for update;
  if not found or job.kind <> 'request' or job.creator is distinct from auth.uid()
    or not tracker_private.owns_slot(job.creator,job.creator_session) then
    raise exception 'Only the officer who created this request can confirm the response.' using errcode='42501';
  end if;
  if job.status <> 'In progress' then raise exception 'This request has no active response.'; end if;

  confirmed_at := clock_timestamp();
  if p_role='driver' then
    if job.driver is null or job.claimed_at is distinct from p_claimed_at
      or job.driver_finished_at is not null then
      raise exception 'The driver claim changed or is no longer active. Refresh and try again.';
    end if;
    if job.driver_response_confirmed_at is not null then return; end if;
    update public.jobs set driver_response_confirmed_at=confirmed_at where id=p_id;
    responder_name := job.driver_name;
  else
    if job.patrol is null or job.patrol_claimed_at is distinct from p_claimed_at
      or job.patrol_finished_at is not null then
      raise exception 'The patrol claim changed or is no longer active. Refresh and try again.';
    end if;
    if job.patrol_response_confirmed_at is not null then return; end if;
    update public.jobs set patrol_response_confirmed_at=confirmed_at where id=p_id;
    responder_name := job.patrol_name;
  end if;

  insert into public.tracker_audit(action,role,display_name,session_id,ip,job_id,detail,occurred_at)
    values ('Confirmed response',actor_role,actor_name,sid,tracker_private.request_ip(),p_id,
      concat(case p_role when 'driver' then 'Driver' else 'Foot Patrol / Firewatch' end,
        ': ',coalesce(responder_name,'Unknown responder'),' (claim ',p_claimed_at,')'),confirmed_at);
end $$;

revoke execute on function public.confirm_officer_response(bigint,text,timestamptz) from public,anon;
grant execute on function public.confirm_officer_response(bigint,text,timestamptz) to authenticated;

notify pgrst,'reload schema';
commit;
