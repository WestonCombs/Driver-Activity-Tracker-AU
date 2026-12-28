-- Apply after account-management.sql.
begin;

create or replace function public.tracker_session(p_name text default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  person public.staff%rowtype;
  sid uuid := tracker_private.session_id();
  auth_session auth.sessions%rowtype;
  display text;
  entered text;
begin
  perform public.account_status();
  if not tracker_private.allowed() then
    raise exception 'This session or network cannot access the app.' using errcode = '42501';
  end if;
  select * into person from public.staff where id = auth.uid();
  if not found then raise exception 'Ask your administrator to assign this account a staff role.'; end if;
  select * into auth_session from auth.sessions where id = sid and user_id = person.id;
  if not found then raise exception 'Sign in again.'; end if;
  entered := coalesce(person.nickname, nullif(concat_ws(' ',person.first_name,person.last_name),''), person.name);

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

create or replace function public.update_tracker_profile(p_first_name text,p_last_name text,p_nickname text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  first_part text := nullif(trim(p_first_name),'');
  last_part text := nullif(trim(p_last_name),'');
  nick text := nullif(trim(p_nickname),'');
  session_data jsonb;
begin
  perform public.account_status();
  if (p_first_name is not null and first_part is null) or (p_last_name is not null and last_part is null)
    or length(first_part)>39 or length(last_part)>39 or length(nick)>80
    or concat(first_part,last_part,nick) ~ '[[:cntrl:]]' then
    raise exception 'Enter a valid first name, last name or nickname.';
  end if;
  update public.staff set first_name=coalesce(first_part,first_name),last_name=coalesce(last_part,last_name),
    nickname=case when p_nickname is null then nickname else nick end,
    revision=revision+1 where id=auth.uid();
  session_data := public.tracker_session();
  update tracker_private.sessions t set display_name=session_data->>'name'
    where t.user_id=auth.uid() and t.id<>tracker_private.session_id()
      and t.display_name is distinct from session_data->>'name'
      and exists (select from auth.sessions a where a.id=t.id and a.user_id=t.user_id);
  return session_data;
end $$;

-- Resolve current names by account ID. Existing labels remain usable after account deletion.
create function tracker_private.registered_name(p_id uuid) returns jsonb
language sql stable security definer set search_path='' as $$
  select jsonb_build_object('full',coalesce(nullif(concat_ws(' ',s.first_name,s.last_name),''),s.name),
    'nickname',s.nickname) from public.staff s where s.id=p_id
$$;

create or replace function public.staff_directory(p_accounts boolean) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare actor text := public.staff_role();
begin
  if actor is null or actor not in ('admin','supervisor') or (p_accounts and actor <> 'admin')
    then raise exception 'Manager access required'; end if;
  return (select coalesce(jsonb_agg(jsonb_build_object(
    'id',s.id,'full',coalesce(nullif(concat_ws(' ',s.first_name,s.last_name),''),s.name),'nickname',s.nickname,
    'display',coalesce(s.nickname,nullif(concat_ws(' ',s.first_name,s.last_name),''),s.name),'email',case when p_accounts then u.email end,
    'roles',tracker_private.staff_views(s),'verified',s."EmailConfirmed",'approved',s."AdminConfirmed",
    'email_change_pending', p_accounts and s."EmailConfirmed"
      and u.email_change_sent_at is not null and nullif(u.email_change,'') is not null,
    'blocked',s.blocked,'revision',s.revision)), '[]'::jsonb)
    from public.staff s join auth.users u on u.id=s.id
    where s.role is distinct from 'admin'
      and (p_accounts or (s."EmailConfirmed" and s."AdminConfirmed")));
end $$;

create function public.requester_profile(public.jobs) returns jsonb
language sql stable security definer set search_path='' as $$
  select tracker_private.registered_name($1.creator) where public.staff_role() is not null
$$;

create function public.driver_profile(public.jobs) returns jsonb
language sql stable security definer set search_path='' as $$
  select tracker_private.registered_name($1.driver) where public.staff_role() is not null
$$;

create function public.actor_profile(public.tracker_audit) returns jsonb
language sql stable security definer set search_path='' as $$
  select tracker_private.registered_name(s.user_id) from tracker_private.sessions s
  where s.id=$1.session_id and public.staff_role()='admin'
$$;

alter table tracker_private.job_comments add column author_id uuid;
with matches as (
  select c.id, array_agg(distinct participant.id) as authors
  from tracker_private.job_comments c
  join public.jobs j on j.id=c.job_id
  cross join lateral (values (j.creator,j.requester),(j.driver,j.driver_name)) participant(id,name)
  where participant.id is not null and participant.name=c.author
  group by c.id
)
update tracker_private.job_comments c set author_id=m.authors[1]
from matches m where m.id=c.id and cardinality(m.authors)=1;
alter table tracker_private.job_comments alter column author_id set default auth.uid();
drop function public.job_comments(bigint);
create function public.job_comments(p_id bigint)
returns table(author text, body text, private boolean, created_at timestamptz, author_profile jsonb)
language sql stable security definer set search_path='' as $$
  select c.author,c.body,c.private,c.created_at,tracker_private.registered_name(c.author_id)
  from tracker_private.job_comments c
  join public.jobs j on j.id=c.job_id where j.id=p_id and
    (public.staff_role() in ('supervisor','admin') or (not c.private and public.staff_role() is not null and
      (j.driver_session=public.tracker_session_id()
       or j.creator_session=public.tracker_session_id()
       or (j.driver_session is null and j.driver=auth.uid())
       or (j.creator_session is null and j.creator=auth.uid()))))
  order by c.id
$$;

drop policy visible_jobs on public.jobs;
create policy visible_jobs on public.jobs for select to authenticated using (
  (select public.staff_role()) in ('supervisor','admin')
  or (((select public.staff_role()) = 'post' or exists
      (select from public.staff where id=(select auth.uid()) and role='driver' and also_officer))
    and (creator_session = (select public.tracker_session_id())
      or (creator_session is null and creator = (select auth.uid()))))
  or ((select public.staff_role()) = 'driver' and (driver_session = (select public.tracker_session_id())
      or (driver_session is null and driver = (select auth.uid())) or status in ('Pending','In progress')))
);

revoke execute on function public.requester_profile(public.jobs), public.driver_profile(public.jobs),
  public.actor_profile(public.tracker_audit), public.job_comments(bigint) from public,anon;
grant execute on function public.requester_profile(public.jobs), public.driver_profile(public.jobs),
  public.actor_profile(public.tracker_audit), public.job_comments(bigint) to authenticated;
notify pgrst,'reload schema';
commit;
