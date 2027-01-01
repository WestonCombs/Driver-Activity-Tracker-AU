begin;
set local lock_timeout='4s';
create extension if not exists pg_net;
do $$
begin
 if not exists(select from vault.decrypted_secrets where name='dispatch_hook_v1')
 or to_regprocedure('public.save_dispatch_push(jsonb,uuid,boolean,boolean,timestamptz)') is null
 then raise exception 'Missing push prerequisites'; end if;
end $$;
create or replace function tracker_private.wake_dispatch_push()
returns trigger language plpgsql security definer set search_path='' as $$
declare hook text;
begin
 if not exists(select from tracker_private.dispatch_push_subscriptions s
   where s.shift_end>now() and (case when TG_TABLE_NAME='jobs' then s.requests_since else s.messages_since end) is not null)
 then return null; end if;
 select decrypted_secret into strict hook from vault.decrypted_secrets where name='dispatch_hook_v1';
 perform net.http_post(
  url:='https://pemqvaeqkrwoaeecjgez.supabase.co/functions/v1/dispatch-push',
  headers:=jsonb_build_object('Content-Type','application/json','x-dispatch-hook',hook),
  body:='{}'::jsonb,timeout_milliseconds:=60000);
 return null;
exception when others then
 -- A notification outage must never prevent dispatch work.
 raise warning 'Dispatch notification enqueue failed (%)',sqlstate;
 return null;
end $$;
revoke all on function tracker_private.wake_dispatch_push() from public,anon,authenticated;
drop trigger if exists dispatch_push_created on public.jobs;
create trigger dispatch_push_created after insert on public.jobs for each row
 when ((new.kind='request' or new.is_statement) and new.deleted_at is null and new.revoked_at is null)
 execute function tracker_private.wake_dispatch_push();
drop trigger if exists dispatch_push_changed on public.jobs;
create trigger dispatch_push_changed after update on public.jobs for each row
 when (new.deleted_at is null and new.revoked_at is null and
 ((new.is_statement and old.is_statement is distinct from new.is_statement) or
 (new.kind='request' and new.status<>'Complete' and
 (old.assistance_requested_at is distinct from new.assistance_requested_at
 or old.patrol_requested_at is distinct from new.patrol_requested_at
 or old.supervisor_requested_at is distinct from new.supervisor_requested_at
 or old.dispatch_role is distinct from new.dispatch_role
 or old.kind is distinct from new.kind
 or (old.driver is not null and new.driver is null)
 or (old.patrol is not null and new.patrol is null)
 or (old.supervisor is not null and new.supervisor is null)))))
 execute function tracker_private.wake_dispatch_push();
drop trigger if exists dispatch_push_message on tracker_private.job_comments;
create trigger dispatch_push_message after insert on tracker_private.job_comments for each row
 when (new.sent_from_communicate and not new.private)
 execute function tracker_private.wake_dispatch_push();
commit;
