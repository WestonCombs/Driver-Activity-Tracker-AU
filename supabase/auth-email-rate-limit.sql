-- Apply once to enforce a rolling maximum of three Auth emails per account
-- and per normalized recipient address in any 30-minute period.
begin;

create table if not exists tracker_private.auth_email_rate_events (
  rate_key text not null,
  sent_at timestamptz not null default clock_timestamp()
);

create index if not exists auth_email_rate_events_key_time
  on tracker_private.auth_email_rate_events(rate_key, sent_at desc);

revoke all on tracker_private.auth_email_rate_events from public, anon, authenticated, service_role;

create or replace function public.consume_auth_email_quota(p_account_id uuid, p_email_digest text)
returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  account_key text := case when p_account_id is null then null else 'account:' || p_account_id::text end;
  recipient_key text := 'recipient:' || p_email_digest;
  v_now timestamptz := clock_timestamp();
  account_count integer := 0;
  recipient_count integer := 0;
begin
  if p_email_digest is null or p_email_digest !~ '^[0-9a-f]{64}$' then
    raise exception 'Invalid recipient key.' using errcode = '22023';
  end if;

  -- Serialize sends for both identities, always locking in the same order.
  if account_key is not null then
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(account_key, 0));
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(recipient_key, 0));

  delete from tracker_private.auth_email_rate_events
    where sent_at <= v_now - interval '30 minutes';

  if account_key is not null then
    select count(*) into account_count from tracker_private.auth_email_rate_events
      where rate_key = account_key and sent_at > v_now - interval '30 minutes';
  end if;
  select count(*) into recipient_count from tracker_private.auth_email_rate_events
    where rate_key = recipient_key and sent_at > v_now - interval '30 minutes';

  if account_count >= 3 or recipient_count >= 3 then
    return false;
  end if;

  if account_key is not null then
    insert into tracker_private.auth_email_rate_events(rate_key, sent_at) values (account_key, v_now);
  end if;
  insert into tracker_private.auth_email_rate_events(rate_key, sent_at) values (recipient_key, v_now);
  return true;
end $$;

revoke all on function public.consume_auth_email_quota(uuid, text) from public, anon, authenticated;
grant execute on function public.consume_auth_email_quota(uuid, text) to service_role;
notify pgrst, 'reload schema';
commit;
