-- Verbatim dependency functions from commit 94cc732b73becb9ec73668fe64792c3d91186c9b

-- supabase/supervisor-admin.sql
create function tracker_private.session_id() returns uuid
language sql stable set search_path = '' as $$
  select (auth.jwt()->>'session_id')::uuid
$$;

-- supabase/supervisor-admin.sql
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

-- supabase/supervisor-admin.sql
create function tracker_private.allowed() returns boolean
language sql stable set search_path = '' as $$
  select tracker_private.request_ip() is not null
    and exists (select 1 from auth.sessions where id = tracker_private.session_id() and user_id = auth.uid())
    and not exists (select 1 from public.tracker_blocks b
      where b.lifted_at is null and (b.expires_at is null or b.expires_at > now())
      and (b.session_id = tracker_private.session_id() or b.ip = tracker_private.request_ip()))
$$;

-- supabase/supervisor-admin.sql
create or replace function public.operator_controls_enabled() returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce((select "operatorMultiUserControls" from public.app_settings
    where singleton and public.staff_role() in ('supervisor','admin')), false)
$$;

-- supabase/accounts.sql
create or replace function public.staff_role() returns text
language sql stable security definer set search_path = '' as $$
  select s.role from public.staff s join tracker_private.sessions t on t.user_id = s.id
    where s.id = auth.uid() and t.id = tracker_private.session_id()
    and (s.role in ('supervisor','admin') or t.display_name is not null)
    and tracker_private.allowed()
    and (s.role='admin' or (s."EmailConfirmed" and s."AdminConfirmed" and not s.blocked
      and (s.revoked_before is null or t.started_at > s.revoked_before)))
$$;

-- supabase/dispatch-hub-1.1.sql
create or replace function tracker_private.staff_views(s public.staff) returns text[]
language sql immutable set search_path='' as $$
  select case s.role
    when 'admin' then array['admin','supervisor','driver','patrol','post']
    when 'supervisor' then array['supervisor','driver','patrol','post']
    else array_remove(array[s.role,
      case when s.also_patrol and s.role in ('driver','post') then 'patrol' end,
      case when s.role='driver' and s.also_officer then 'post' end],null)
  end
$$;

-- supabase/dispatch-hub-1.1.sql
create function tracker_private.has_dispatch_role(p_role text) returns boolean
language sql stable security definer set search_path='' as $$
  select coalesce((select
    case when s.role in ('supervisor','admin') then
      p_role in ('post','driver','patrol') and public.operator_controls_enabled()
    else p_role=any(tracker_private.staff_views(s)) end
    from public.staff s where s.id=auth.uid() and public.staff_role() is not null),false)
$$;

-- supabase/dispatch-hub-1.1.sql
create function tracker_private.owns_slot(p_user uuid,p_session uuid) returns boolean
language sql stable set search_path='' as $$
  select coalesce(case when p_session is null then p_user=auth.uid()
    else p_session=tracker_private.session_id() end,false)
$$;

-- supabase/building-self-assignment.sql
create function tracker_private.patrol_post() returns bigint
language sql stable security definer set search_path='' as $$
  select o.id from tracker_private.sessions s
  join public.job_options o on o.id=s.patrol_post_id and o.classification='building'
  where s.id=tracker_private.session_id() and s.user_id=auth.uid()
$$;

-- supabase/building-self-assignment.sql
create function tracker_private.patrol_can_cover(p_origin bigint) returns boolean
language sql stable set search_path='' as $$
  select tracker_private.patrol_post() is not null and (
    p_origin=tracker_private.patrol_post() or not exists (
      select from public.job_options where id=p_origin and classification='building'
    )
  )
$$;

-- supabase/selected-profile.sql
create or replace function public.account_status() returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare s public.staff;
  officer_post bigint;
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
  select officer_post_id into officer_post from tracker_private.sessions
    where id=tracker_private.session_id() and user_id=s.id;
  return jsonb_build_object('roles',tracker_private.staff_views(s),'personal',s.first_name is not null,
    'officer_post_id',officer_post,'patrol_post_id',tracker_private.patrol_post(),
    'display_color',s.display_color,'display_dark',s.display_dark,'selected_profile',s.selected_profile);
end $$;

-- supabase/supervisor-assistance.sql
create or replace function public.patrol_queue_job(j public.jobs) returns boolean
language sql stable security definer set search_path='' as $$
  select coalesce(tracker_private.has_dispatch_role('patrol')
    and (j.dispatch_role='patrol' or j.patrol_requested_at is not null)
    and (tracker_private.owns_slot(j.patrol,j.patrol_session)
      or (j.status <> 'Complete' and case when j.dispatch_role='supervisor'
        then j.origin_post_id=tracker_private.patrol_post()
        else tracker_private.patrol_can_cover(j.origin_post_id) end)),false)
$$;

-- supabase/glance-reports-and-job-chat.sql
create function tracker_private.can_use_job_chat(j public.jobs, viewer text) returns boolean
language sql stable set search_path='' as $$
  select viewer is not null and (viewer in ('supervisor','admin') or
    (j.revoked_at is null and coalesce(auth.uid() in (j.creator,j.driver,j.patrol,j.supervisor,j.deleted_by),false)))
$$;

-- supabase/glance-reports-and-job-chat.sql
create or replace function public.comment_on_job(p_id bigint,p_body text,p_private boolean)
returns void language plpgsql security definer set search_path='' as $$
declare
  viewer text := public.staff_role();
begin
  if not exists (select from public.jobs j where j.id=p_id and tracker_private.can_use_job_chat(j,viewer))
    then raise exception 'Job conversation unavailable.' using errcode='42501'; end if;
  if p_body is null or p_body !~ '[^[:space:]]' then raise exception 'Enter a message.'; end if;
  insert into tracker_private.job_comments(job_id,author,author_id,body,private)
    select p_id,s.display_name,s.user_id,btrim(p_body),coalesce(p_private,false)
      from tracker_private.sessions s where s.id=tracker_private.session_id() and s.user_id=auth.uid();
  if not found then raise exception 'Sign in again.'; end if;
end $$;

-- supabase/glance-reports-and-job-chat.sql
create or replace function public.read_job_messages(p_id bigint,p_through bigint) returns void
language plpgsql security definer set search_path='' as $$
declare
  viewer text := public.staff_role();
  seen bigint;
begin
  if viewer is null or not exists (select from public.jobs j
    where j.id=p_id and tracker_private.can_use_job_chat(j,viewer)) then return; end if;
  select max(c.id) into seen from tracker_private.job_comments c where c.job_id=p_id and c.id<=p_through
    and (not c.private or c.author_id=auth.uid() or viewer in ('supervisor','admin'));
  if seen is null then return; end if;
  insert into tracker_private.job_message_reads as r(job_id,user_id,through_id) values(p_id,auth.uid(),seen)
  on conflict (job_id,user_id) do update set through_id=excluded.through_id
    where r.through_id<excluded.through_id;
end $$;
