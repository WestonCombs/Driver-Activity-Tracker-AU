begin;

alter table public.job_options
  drop constraint job_options_category_check,
  drop constraint job_options_check,
  add check (category in ('action', 'service', 'location', 'supervisor_action')),
  add check (not requires_location or category in ('action', 'supervisor_action'));

alter table public.jobs
  drop constraint jobs_dispatch_role_check,
  add check (dispatch_role in ('driver', 'patrol', 'supervisor'));

create unique index one_active_supervisor_activity on public.jobs(creator_session)
  where dispatch_role = 'supervisor' and status = 'In progress';

insert into public.job_options (category, label, requires_location) values
  ('supervisor_action', 'Site walkthrough', true),
  ('supervisor_action', 'Shift handoff', false);

create function public.start_supervisor_activity(
  p_title text, p_location text, p_building text, p_notes text
) returns void language plpgsql security definer set search_path = '' as $$
declare
  sid uuid := tracker_private.session_id();
  person_id uuid := auth.uid();
  actor_name text;
  action public.job_options;
  destination public.job_options;
begin
  perform 1 from public.staff where id = person_id for share;
  if public.staff_role() is distinct from 'supervisor' then
    raise exception 'Supervisor access is required.' using errcode = '42501';
  end if;
  select display_name into actor_name from tracker_private.sessions
    where id = sid and user_id = person_id for share;
  if not found then raise exception 'Sign in again.'; end if;

  select * into action from public.job_options
    where category = 'supervisor_action' and label = p_title for share;
  if not found then raise exception 'Choose a valid supervisor action.'; end if;
  if action.requires_location then
    select * into destination from public.job_options
      where category = 'location' and label = p_location for share;
    if not found then raise exception 'Choose a valid location.'; end if;
  elsif p_location is distinct from '' then
    raise exception 'This action does not use a location.';
  end if;
  if coalesce(cardinality(destination.buildings), 0) > 0 then
    if not coalesce(p_building = any(destination.buildings), false) then
      raise exception 'Choose a valid building location.';
    end if;
  elsif p_building is distinct from '' then
    raise exception 'This location does not use a building.';
  end if;

  insert into public.jobs (kind, title, location, building, notes, creator, requester,
    status, creator_session, dispatch_role, claimed_at)
  values ('activity', p_title, p_location, p_building, p_notes, person_id, actor_name,
    'In progress', sid, 'supervisor', now());
exception when unique_violation then
  raise exception 'Finish your active item first.';
end;
$$;

create function public.finish_supervisor_activity(
  p_id bigint, p_body text default null, p_private boolean default false
) returns void language plpgsql security definer set search_path = '' as $$
declare
  sid uuid := tracker_private.session_id();
begin
  perform 1 from public.staff where id = auth.uid() for share;
  if public.staff_role() is distinct from 'supervisor' then
    raise exception 'Supervisor access is required.' using errcode = '42501';
  end if;
  update public.jobs set status = 'Complete', completed_at = now()
    where id = p_id and dispatch_role = 'supervisor' and status = 'In progress'
      and creator = auth.uid() and creator_session = sid;
  if not found then raise exception 'This item is no longer active for your session.'; end if;
  if nullif(trim(p_body), '') is not null then
    insert into tracker_private.job_comments (job_id, author, body, private)
      select p_id, display_name, trim(p_body), p_private
        from tracker_private.sessions where id = sid;
  end if;
end;
$$;

revoke execute on function public.start_supervisor_activity(text,text,text,text),
  public.finish_supervisor_activity(bigint,text,boolean) from public, anon;
grant execute on function public.start_supervisor_activity(text,text,text,text),
  public.finish_supervisor_activity(bigint,text,boolean) to authenticated;

commit;
