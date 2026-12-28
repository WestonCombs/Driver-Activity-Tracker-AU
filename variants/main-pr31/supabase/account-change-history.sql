-- Apply after account-management.sql. Track completed changes from Auth, including password recovery.
begin;

create table if not exists tracker_private.account_change_history (
  user_id uuid primary key references auth.users(id) on delete cascade,
  password_changed_at timestamptz,
  email_changed_at timestamptz
);
alter table tracker_private.account_change_history enable row level security;
revoke all on tracker_private.account_change_history from public, anon, authenticated;

create or replace function tracker_private.record_account_changes() returns trigger
language plpgsql security definer set search_path='' as $$
declare
  password_changed boolean := old.encrypted_password is distinct from new.encrypted_password;
  email_changed boolean := old.email is distinct from new.email;
  changed_at timestamptz := statement_timestamp();
begin
  insert into tracker_private.account_change_history as history
    (user_id, password_changed_at, email_changed_at)
  values (new.id, case when password_changed then changed_at end,
    case when email_changed then changed_at end)
  on conflict (user_id) do update set
    password_changed_at = coalesce(excluded.password_changed_at, history.password_changed_at),
    email_changed_at = coalesce(excluded.email_changed_at, history.email_changed_at);
  return new;
end $$;

revoke execute on function tracker_private.record_account_changes() from public, anon, authenticated;

drop trigger if exists tracker_account_changes on auth.users;
create trigger tracker_account_changes
after update of encrypted_password, email on auth.users
for each row
when (old.encrypted_password is distinct from new.encrypted_password or old.email is distinct from new.email)
execute function tracker_private.record_account_changes();

create or replace function public.tracker_profile() returns jsonb
language plpgsql stable security definer set search_path='' as $$
begin
  perform public.account_status();
  return (select jsonb_build_object('first_name',s.first_name,'last_name',s.last_name,
    'nickname',s.nickname,'email',u.email,
    'pending_email',case when u.email_change_sent_at is not null then nullif(u.email_change,'') end,
    'password_changed_at',history.password_changed_at,'email_changed_at',history.email_changed_at)
    from public.staff s join auth.users u on u.id=s.id
    left join tracker_private.account_change_history history on history.user_id=u.id
    where s.id=auth.uid());
end $$;

notify pgrst,'reload schema';
commit;
