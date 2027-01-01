# AU Dispatch Hub

AU Dispatch Hub is a static site backed by Supabase Auth and Postgres. It uses a Cloudflare Worker to send the visitor's public IP to Supabase over a trusted path. Supabase checks access on each protected request, including requests from sessions that were already signed in.

## 1. Set up Supabase

- **Existing project:** If you already ran `supabase/setup.sql` and `supabase/operator-controls.sql`, run `supabase/supervisor-admin.sql` if it has not already been applied in the Supabase SQL Editor. It converts existing `operations` staff entries to `supervisor` and preserves their logins, jobs, and dropdowns.
- **New project:** Run `supabase/setup.sql`, `supabase/operator-controls.sql`, then `supabase/supervisor-admin.sql` in that order. Run each migration once.
- In **Authentication**, keep public sign-ups disabled until the registration steps below are complete and leave **Single session per user** off so shared staff accounts can sign in on multiple browsers. The revised app signs out only the current session.
- In **Authentication → Users**, create the users below and copy their user IDs. Reuse the existing Supervisor, Driver, and Officer accounts where applicable. Keep the Admin credentials separate from the shared staff passwords.

| Login | Value in `public.staff.role` | Access |
| --- | --- | --- |
| Officer | `post` | Service requests. Officers can share one login. |
| Driver | `driver` | Claim requests and track driver activity. Drivers can share one login. |
| Supervisor | `supervisor` | Activity details, Excel export, dropdown management, and previews. |
| Admin | `admin` | Supervisor features plus Audit Log, Block session, Ban IP, and Lift block. |

Assign roles in the SQL Editor. Replace the placeholders with actual Auth user IDs and omit any row you already have. In an existing project with all three original accounts, you usually need only the Admin row.

```sql
insert into public.staff (id, name, role) values
  ('OFFICER_USER_UUID', 'Shared Officer', 'post'),
  ('DRIVER_USER_UUID', 'Shared Driver', 'driver'),
  ('SUPERVISOR_USER_UUID', 'Your Supervisor Name', 'supervisor'),
  ('ADMIN_USER_UUID', 'Your Admin Name', 'admin');
```

## 2. Deploy the IP gateway

1. Generate a random gateway secret locally with `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`. Store it privately.
2. Create a Cloudflare Worker and replace its starter code with `gateway/worker.js`. Add these settings under **Variables and Secrets**:
   - `SUPABASE_URL` is the project URL, for example `https://your-project-ref.supabase.co`.
   - `APP_ORIGIN` is the exact public origin of the Render site, for example `https://your-tracker.onrender.com`. Omit the trailing slash. For a Cloudflare custom domain, preserve the visitor IP settings.
   - `GATEWAY_SECRET` is the random value from step 1. Set its type to **Secret**.
3. In the Supabase SQL Editor, store the hash of the same value. Replace the placeholder before executing:

```sql
insert into tracker_private.gateway (secret_hash)
values (sha256(convert_to('PASTE_THE_GATEWAY_SECRET_HERE', 'UTF8')))
on conflict (singleton) do update set secret_hash = excluded.secret_hash;
```

4. Deploy the Worker. In `config.js`, set `supabaseUrl` and `supabasePublishableKey` to the project's URL and publishable key, and set `trackerGatewayUrl` to the Worker's HTTPS URL. The Worker secret stays in server configuration.

The new migration requires the gateway for app data. On an existing installation, coordinate the migration and frontend deploy in the same maintenance window so you can verify access immediately.

## 3. Deploy and verify

Render can continue hosting the frontend as a **Static Site**. Leave Root Directory and Build Command blank, and set Publish Directory to `.`. Deploy the updated frontend. All four roles use the same site URL.

- Sign in as Driver in two separate browser profiles or devices with the same credentials. Start separate jobs and verify each session can finish only its own job. Sign out of one profile and verify the other stays signed in. Tabs in the same browser profile share a Supabase session.
- Sign in as Officer and submit a request. Use Settings to change the nickname. Verify the activity records show the new nickname and clicking it reveals the registered full name.
- Sign in as Supervisor and check the Activity details landing page, Excel export, dropdown manager and Officer/Driver previews. Sign in as Admin and confirm those features plus Audit Log.
- From an Admin session on a different public IP, block a test Driver session and verify the Driver loses app access. Lift the block, reload the Driver page, and verify access returns. Repeat with a temporary IP ban from a separate test network.

The audit log associates the Supabase session IP with sign-in and records the public IP observed by the gateway for job and display-name changes. When Supabase has no session IP, the app uses the IP from the first successful app request. Sign-in audit entries appear once the browser reaches the app, and new job auditing starts after the migration. IP addresses stay in the Admin audit view and block list.

An IP ban affects everyone using that public IP. The Admin UI rejects bans on the Admin's current IP or current session. Bans apply to app data and actions after authentication. A session block can leave that session's current job in progress. If the session is still valid, lifting the block allows the driver to finish the job.

Supervisor and Admin previews share the existing job-controls setting. To make previews read-only, run this in Supabase SQL Editor:

```sql
update public.app_settings set "operatorMultiUserControls" = false where singleton;
```

Set it back to `true` to allow creating, claiming, and finishing jobs from previews. Those actions use the signed-in Supervisor or Admin's assigned name.

For job comments, run `supabase/job-comments.sql` once after `supabase/supervisor-admin.sql`. Deploy the updated `gateway/worker.js` to Cloudflare before deploying the updated frontend so the Worker allows loading, posting, and finishing jobs with comments. Private comments are visible only to supervisors and admins.
If you already applied the original job-comments migration, run supabase/job-comments-admin-access.sql to give admins access to private comments.

## Enable staff registration

1. After both job comment migrations, run **supabase/accounts.sql** once in the Supabase SQL Editor. Existing staff keep their roles and shared name prompts. Both confirmation flags start true for those rows. Check that at least one Admin exists.
2. Deploy **gateway/worker.js** to the existing Cloudflare Worker with its existing settings. Deploy the frontend including **icons/** to Render.
3. In Supabase Authentication, enable email and password with **Confirm email** on. Set Site URL and allowed redirect URLs to the deployed app URL. Enable new user signups last. The AU Dispatch Hub Send Email hook described below delivers the signup message through Brevo.
4. Test registration with a new address. Confirm the email and open Manager tools → Manage Users Accounts as an Admin. Review the requested roles before approving. Manage Account Permissions includes approved accounts with zero roles so a manager can restore access. Remove Supervisor first to edit its included roles individually.

For a new Admin, create an auto-confirmed Auth user in Supabase and insert its staff row with role `admin`. For an existing staff member, update the role in Supabase. Admins bypass the app approval checks and are excluded from both management tables. Never grant admin through user metadata.

Blocking denies protected requests immediately. The app checks access every five seconds while running and signs out blocked users. Suspended tabs may take longer. Unblocking requires a new login for revoked sessions.

## Enable account management and password recovery

1. Run **supabase/account-management.sql** in the Supabase SQL Editor after **accounts.sql**.
2. In Supabase Auth, keep email confirmation enabled. The current account flow has **Secure email change** turned off so the confirmation goes to the new address; the Brevo hook also supports secure changes that send to both old and new addresses.
3. Set the minimum password length to **6** with no required character classes or leaked-password filter. Enable **Require current password** for password updates and leave the separate **Require reauthentication when changing password** setting disabled. The reset flow uses a recovery session.
4. Keep the deployed app URL in the Auth redirect allow list. The Send Email hook below provides the branded password reset and email change messages.
5. Deploy the updated Worker before deploying the frontend. With a test account, verify password reset, password changes, and the yellow email status before the new address is confirmed. Verify the old address still signs in while the change is pending, then confirm the new address and test sign-in with it.
6. In **Manage Account Permissions**, verify that canceling a role change leaves the checkbox and the account's access unchanged. In **Manage Users Accounts**, cancel each deletion prompt with a test account before testing a fully confirmed deletion and registering the same email again.

Account deletion removes the Supabase identity and staff record and preserves job and audit history. The app records the deletion in the audit log.

## Enable account display names and shared current jobs

Run **supabase/profile-and-current-jobs.sql** after **account-management.sql** and before deploying the updated frontend. This migration uses the existing Worker routes.

Run **supabase/account-change-history.sql** before deploying the account settings update. History starts when the migration is applied. The email-change date updates when Auth switches the account to the new address.

Run **supabase/account-role-review.sql** before deploying the updated account approval flow. Admins can adjust requested roles and approve the account in one operation.

## Send Auth email through Brevo and limit retries

Supabase Auth creates and verifies the links. Its **Send Email** Auth hook sends signup, password recovery, email change, invitation, magic link, reauthentication, and enabled security notification emails through Brevo's transactional email API. Sender name defaults to **AU Dispatch Hub**; `BREVO_SENDER_EMAIL` must be a verified Brevo sender. A verified free Outlook address can be used to test delivery. Brevo may rewrite the visible From address for free email domains. For production, use an authenticated domain you control. Add the records Brevo provides at your DNS host.

1. In the Supabase SQL Editor, run **supabase/auth-email-rate-limit.sql** once after the account migrations have created the `tracker_private` schema.
2. Deploy `supabase/functions/send-auth-email` with the Supabase CLI: `supabase functions deploy send-auth-email --no-verify-jwt`.
3. Set these Edge Function secrets: `BREVO_API_KEY`, `BREVO_SENDER_EMAIL`, `AUTH_APP_URL`, and `AUTH_EMAIL_RATE_LIMIT_PEPPER`. Use the public app URL for `AUTH_APP_URL`. Hosted Edge Functions provide `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`. `BREVO_SENDER_NAME` is optional and defaults to `AU Dispatch Hub`. Keep the service role key, Brevo API key, hook secret, and rate-limit pepper server-side; never put them in `config.js` or frontend code. Use a newly generated random pepper and keep it stable after deployment so existing rate-limit hashes remain consistent.
4. In Supabase Authentication → Hooks, add an HTTPS **Send Email** hook pointing at `https://<project-ref>.supabase.co/functions/v1/send-auth-email`. Copy the generated hook secret into `SEND_EMAIL_HOOK_SECRET`, then enable the hook. When enabled, it replaces SMTP delivery for Auth emails.
5. In Brevo, verify the sender and make sure transactional email is enabled. If using a custom domain, authenticate it in Brevo. The code sends inline transactional content; it does not require Brevo template IDs. Supabase redirects still need to allow the deployed AU Dispatch Hub URL.
6. Verify signup confirmation, forgot password, email address change, and password/email-change security notifications if you enable them in Supabase Auth. Three messages per account are allowed in any rolling 30-minute period. A fourth request is rejected until one of the previous three falls outside that window. The same cap also applies by normalized recipient address, including signup requests that do not yet have a stable Auth account ID. A secure email change that sends to both the old and new addresses counts as two messages.

This limit only blocks sending more account emails; it does not disable sign-in or lock users out of the application. Delivery failures count toward the cap because quota is reserved before sending to prevent concurrent requests from exceeding it.

Run **supabase/role-requests.sql** and deploy the updated Worker before deploying the profile access request feature. Supervisors and admins can approve submitted Driver and Officer requests under **Manage Account Permissions**.

Run **supabase/role-request-denial.sql** after **role-requests.sql** and deploy the updated Worker before deploying the Deny button. Denied requests leave the shared queue and staff can submit a new request.

Sign in as two drivers. Claim a request with the first driver and check that the first driver sees the running timer and can finish the job. The second driver should see it under **Current jobs** with requested and claimed times and no timer or finish action. Open a nickname and a time on the job card, then complete the job and check the Finished timestamp in history.

## Enable job communication

Run **supabase/job-communication.sql** after **profile-and-current-jobs.sql**. Deploy the updated Cloudflare Worker before deploying the frontend so it accepts the read-receipt endpoint. Existing comments remain in their job conversations.

Open the same job as the requester and assigned driver. Send a public message and check that the other participant sees an unread count on **Communicate**. Open the conversation and check that the count clears after the messages are shown. Verify that a private message stays hidden from the other ordinary participant, then finish the job with a comment and check that it appears in the conversation.

## Enable Foot Patrol / Firewatch dispatch

1. Apply [dispatch-hub-1.1.sql](supabase/dispatch-hub-1.1.sql) after the job communication, account role review, and role request denial migrations. Existing job routing stays in place. The migration classifies ADC2 POST and ADC3 POST as building posts, classifies the other locations as standard posts, and marks existing mobile actions as Drivers only.
2. Apply [building-self-assignment.sql](supabase/building-self-assignment.sql) after the 1.1 migration. It assigns building numbers 2 and 3 to the ADC2 and ADC3 building posts, including sites that renamed them to ADC2 Building and ADC3 Building. Existing additional building posts receive available numbers. Review their numbers in **Dashboard Configuration → Post Locations**.
3. Deploy the updated Worker before the frontend, including the images under `icons/`. The Worker serves the new self-assignment call with its existing settings.
4. Grant **Foot Patrol / Firewatch** access in **Manager tools → Manage Account Permissions**, or approve the responder’s request there.
5. In the role menu, select **Foot Patrol / Firewatch** and choose a building to open the patrol dashboard. To change buildings, click the current building name next to the role title. Patrol selections are saved for the current sign-in session, including when staff share an account.
6. In **Dashboard Configuration**, review action eligibility and location classifications. A building post needs a unique number from 0 to 999. Other location types do not use a building number.

In staging, verify one standard request and one building request with separate Officer, Foot Patrol / Firewatch, Driver, and manager sessions. Confirm the building request stays in patrol dispatch when adding driver assistance. Try both claim and completion orders, verify that the optional note appears on the Driver card and in **Communicate** after claim, and confirm that canceling the dialog leaves the request unchanged. Use two responders to try claiming the same slot at once, and submit assistance from two eligible sessions to verify that the request gets one Driver slot and at most one initial note.

## Enable supervisor access to Accounts

Apply [supervisor-accounts.sql](supabase/supervisor-accounts.sql) after the building self-assignment migration and before deploying the updated frontend. Supervisors can view, approve, block, unblock, and delete non-admin accounts. Reapply this migration if you previously applied the read-only version.

## Enable officer work location confirmation

Apply [officer-request-location.sql](supabase/officer-request-location.sql) after the building self-assignment migration and before deploying the updated frontend. The existing Worker route handles request creation. **Work location** determines whether a request is routed to Driver or Foot Patrol / Firewatch. The selected location and building post are remembered per account in the current browser. Confirmation follows the device's local shift boundaries at 6 AM, 2 PM, and 10 PM.

## Enable multiple request claims and Drop Job

Apply [multi-job-dispatch.sql](supabase/multi-job-dispatch.sql) after the building self-assignment migration and before deploying the updated frontend. Drivers and Foot Patrol / Firewatch can claim multiple requests and drop their own unfinished claims. A dropped claim returns to its original queue and keeps the request's creation time.

Apply [multiple-self-started-activities.sql](supabase/multiple-self-started-activities.sql) after the multiple request claim migration and before deploying the additional activity confirmation. Driver and Foot Patrol / Firewatch actions stay selectable even while jobs are in progress. Starting another self-started activity checks the current role's unfinished jobs and asks for confirmation if any exist; selecting No leaves the form and existing jobs unchanged. Claiming queued requests and reporting for duty do not use this warning. Officer and Supervisor behavior is unchanged. No Worker changes are required.

## Enable Shift Roster

Apply [shift-roster.sql](supabase/shift-roster.sql) after the officer work location and multiple request claim migrations. Deploy the gateway Worker before deploying the updated frontend. The roster starts collecting activity after deployment. The header, roster, shift alerts and Officer location confirmation use Indiana Eastern time. At a Glance and Activity details filters still use device time. Supervisors and admins open **Shift Roster** from the account menu. Visits, jobs and claims still populate the roster automatically.

## Enable account display settings

Apply [display-settings.sql](supabase/display-settings.sql) after the building self-assignment migration. Deploy the updated Worker before deploying the frontend, including `theme.js`. In **Settings → Display settings**, choose a color and dark mode. The app saves each change to the signed-in account. Before sign-in, the app uses light mode from 7:00 AM through 7:00 PM and dark mode from 7:01 PM through 6:59 AM, using the device’s local time.

Apply [selected-profile.sql](supabase/selected-profile.sql) after the display settings migration and deploy the updated Worker before deploying the frontend. The account remembers the role chosen in the profile picker across refreshes and sign-ins on any device. If access to that role changes, the app opens the account’s default role.

## Enable custom option order

Apply [option-order.sql](supabase/option-order.sql) and deploy the updated gateway Worker before deploying the frontend. In **Dashboard Configuration**, supervisors and admins can drag items, hold and drag on a touch screen, or use Alt + Up and Alt + Down. Staff dropdowns follow the saved order. Driver and Foot Patrol / Firewatch filter the same action list, so moving a shared action can affect both. New options appear at the end.

## Enable supervisor activities

Apply [supervisor-activity.sql](supabase/supervisor-activity.sql) after the building self-assignment and custom option order migrations. Deploy the gateway Worker before the frontend. Supervisors start and finish their own activities on **Activity details**. In **Dashboard Configuration → Supervisor**, supervisors and admins can edit and reorder the actions. The migration adds **Site walkthrough** and **Shift handoff** to get started.

Apply [transport-messenger.sql](supabase/transport-messenger.sql) after supervisor activities. It adds **Transport individual to office** and the messenger. Deploy the updated gateway before the frontend. File sharing stores attachments up to 512 KB in Supabase.

Apply [job-chat-and-recent-requests.sql](supabase/job-chat-and-recent-requests.sql) after the transport migration and before deploying the updated frontend. It disables direct messages and file sharing. To enable either feature later, set its `direct` or `files` flag in the private database configuration `tracker_private.messenger_flags` using the Supabase SQL Editor.


## Enable Supervisor assistance dispatch

Apply [supervisor-assistance.sql](supabase/supervisor-assistance.sql) after the shift roster, supervisor activity, and job chat migrations. Deploy the gateway Worker, then the frontend. New **Supervisor assistance** requests appear in the **Supervisor requests** queue on **Activity details**. The claiming supervisor can request Driver support and can request Foot Patrol / Firewatch when the officer submitted the request from a building-classified work location. Foot Patrol requests go to responders assigned to that building. The officer can track each responder from the original request, which completes after all requested roles finish.

## Enable Officer request help actions

Apply [officer-request-actions.sql](supabase/officer-request-actions.sql) after the Supervisor assistance and job chat migrations. Deploy `gateway/worker.js` and then the updated frontend. The blue question mark appears only on an officer's own open request cards, not in manager previews or on responder dashboards.

- **Revoke Request** requires confirmation. It closes the job immediately and removes it from officer and responder queues, recent history, and the messenger list. Its original request, assignments, timestamps, and conversation are preserved for management. **Activity details**, **Activity details**, Excel exports, and the Admin audit log identify the request as revoked rather than successfully completed.
- **Request Supervisor** adds the same job to the existing Supervisor requests queue. Original Driver/Foot Patrol routing and any claims remain intact. Completion requires the supervisor and originally requested responder(s) to finish. The help menu disables the supervisor action once requested, so repeated requests do not create duplicate jobs or claims.

Apply [confirm-response.sql](supabase/confirm-response.sql) after the Officer request help actions migration, then deploy the gateway and frontend. **Confirm Response** appears first in the officer's help menu only while a Driver or Foot Patrol / Firewatch responder has an unfinished claim. The original requester confirms each active responder independently when both are assigned. The database records the actual confirmation time once per claim; dropping or replacing that claim clears only its confirmation. Finishing without confirming remains allowed, and any confirmation already made is retained when the job finishes. Managers see the timestamps in **Activity details**, **Activity details**, and Excel exports, and the Admin audit log records the confirmation event.

In staging, verify that a pending request and a supervisor-only claim have no confirmation option, that Driver and Patrol claims expose it, and that the timestamp persists through refresh and completion. Drop a confirmed claim and verify the timestamp clears; claim again (including with the same account) and verify a new confirmation is possible. For a job with two responders, test confirming and dropping each independently. Attempt an RPC using a stale claim timestamp after drop/reclaim and confirm that it is rejected. Verify no confirmation is required for completion.

Before production deployment, use separate officer, driver, patrol, supervisor, and admin sessions in staging. Verify pending and claimed requests can be revoked, a canceled confirmation changes nothing, another officer cannot act on the request ID, and a stale claim/finish after revocation is rejected. Verify that both standard and building requests can be escalated, that the supervisor claims the existing job ID, that completion waits for all requested roles in either finish order, and that repeated supervisor requests are harmless. Verify managers retain the revoked record, including its revoke timestamp and conversation, while ordinary participants no longer see it.

### Open jobs, reports, and job messaging

Apply [glance-reports-and-job-chat.sql](supabase/glance-reports-and-job-chat.sql) after [confirm-response.sql](supabase/confirm-response.sql). Deploy the updated Cloudflare Worker, then the frontend. The Worker allows the new delete endpoint.

**Activity details** shows the selected shift and lists open jobs from other shifts and dates below it. Open a job card (or use the table row) to delete it as a supervisor or admin. The action removes it from the open queues and records who deleted it. The record and its conversation remain available in **Activity details**, and in **Recent requests** and **Messages** for the involved accounts, including the person who deleted it.

**Report an Incident** and **Report an Observation** are available to Officers, Drivers, and Foot Patrol / Firewatch. Both require notes and go straight into the activity log. Participants can message on jobs after closure, and supervisors and admins can use **Communicate** on jobs across the dashboard.

### Troubleshoot Recent requests

Recent requests is account-specific, includes only completed jobs, and uses the generated `jobs.history_at` column to navigate by completion week. Check the deployed schema in the Supabase SQL Editor with this read-only query:

```sql
select column_name, data_type, is_generated
from information_schema.columns
where table_schema = 'public' and table_name = 'jobs'
  and column_name in ('history_at', 'supervisor');
```

- If `history_at` is missing, verify that [job-chat-and-recent-requests.sql](supabase/job-chat-and-recent-requests.sql) was applied.
- If `supervisor` is missing, verify that [supervisor-assistance.sql](supabase/supervisor-assistance.sql) was applied. The frontend can still load history for requesters, drivers, and patrol participants while that column is unavailable, but the full supervisor feature requires the migration.
- If both columns exist but requests still fail, inspect the browser console for the `Recent requests query failed` entry and its Supabase error code. If the API schema cache is stale, run `notify pgrst, 'reload schema';` in the SQL Editor.

Apply missing migrations in order; do not rerun already-applied migrations. After deploying, verify history for an account with completed work and an account without completed work, previous/next week navigation, and opening a completed job from the messenger.

## Dispatch notifications

Use **Receive Notifications for Shift** on a work screen to check in with or without alerts. Supervisors and admins use the account menu for alerts only. Settings → Notifications controls Job requests and Job conversations, app sound and device registration. Consent is separate from attendance. The automatic prompt follows a successful dispatch request or claim, even with no types selected. Not now and Escape pause it for 15 minutes. Checking in without alerts or stopping early suppresses prompts through shift end. Registration opens an hour before 6 AM, 2 PM and 10 PM ET. Early check-in joins the next roster at the boundary. Alerts can start immediately.

Visible alerts use a generic banner and optional sound. Hidden or closed apps require configured Web Push and device permission. Notification clicks open the appropriate queue, Messages or supervisor Activity details after sign-in. Open dialogs and unsaved text take priority.

Job requests follow the existing role, operator, and building-scoped queue rules. Firewatch and Foot Patrol share the Patrol role. Supervisors receive direct or escalated unclaimed supervisor requests, not ordinary driver/patrol queues just because supervisors can preview those dashboards. Requests are deduplicated per account and browser across tabs, including requests eligible in more than one queue. Conversations alert for new, unread, public messages sent through the job's **Communicate** control to the creator or its assigned Driver, Foot Patrol / Firewatch, or Supervisor responder. Membership follows the account, as in the existing job chat. Simply opening Communicate, writing a private message, or entering a completion note does not alert. The separate Messenger and older clients can still post to the conversation, but those sends do not carry the Communicate marker. The Messages launcher badge shows the actual number of unread eligible Communicate messages (including older unread messages), not notification deliveries: 1–20, then 20+. It clears as conversations are read and animates on increases, respecting reduced-motion preferences.

For rollout, apply [dispatch-notifications.sql](supabase/dispatch-notifications.sql) after [glance-reports-and-job-chat.sql](supabase/glance-reports-and-job-chat.sql), then apply [dispatch-request-alerts.sql](supabase/dispatch-request-alerts.sql). The second migration requests a PostgREST schema-cache reload. Update the gateway and verify both alert RPCs and `send_dispatch_message` through it before serving the frontend. Before the server change, the Communicate form can still send through the existing endpoint. That fallback does not generate alerts. Browser delivery uses the Notifications API and a same-origin service worker on HTTPS or a browser-trusted localhost origin. Both alert types require Web Locks and writable local storage for cross-tab deduplication. Preferences and deduplication do not sync across browsers or devices.

Request alerts are ordered by the time the responder was requested. The same job and request time count once across queues. Later support on that job can generate another alert. The app rechecks candidate events before delivery, and closes posted system alerts on opt-out and session reset.

### Background notifications (Web Push)

Job Requests and Communicate Messages apply to both delivery methods. Each account and session in this browser needs explicit consent from one hour before a shift through its end (Indiana Eastern time). Choose Minimized, locked or closed, then Continue to request device permission. Push enrollment requires an active shift. The server also checks that the enrolled auth session still exists, that the account is approved and unblocked, and that the current job/role/building/read state is eligible immediately before sending. Push payloads contain only a generic category, expiry and notification tag, not job or message details. An already queued delivery cannot be recalled with certainty, and when the app is closed its current network IP is unknown (the stored enrollment/login IP and session blocks are checked). The provider can throttle delivery; closed-app support depends on browser/OS, device permissions and network availability. On iOS/iPadOS, Web Push generally requires adding the website to the Home Screen. In-app sound is not a custom OS notification sound. There may be an in-app banner plus an OS alert for the same event, and OS notifications share a replacement tag.

**Deployment changes (not performed in local development):**

1. Take a verified restorable database backup, then apply `supabase/supervisor-and-background-alerts.sql` once after the existing notification and officer request action migrations. This replaces the open-app alert RPCs, adds the unread count, alters the Messenger job-log response, and adds private subscription/reservation tables and authenticated/service-only RPCs. Verify grants and eligibility in an isolated staging database first.
2. Update `gateway/worker.js`. Only the enrolled user's settings and unread count routes are exposed through the browser gateway; the delivery/reservation/expiry RPCs are service-role-only and must not be added to the gateway.
3. On a trusted server only, install the pinned dependency in `push-sender/` (`npm install`), arrange a scheduler to run a single `npm start` invocation about once a minute, and configure `SUPABASE_URL`, `SUPABASE_SERVER_KEY` (a server-side secret key with service-role privileges), `VAPID_SUBJECT` (contact URI), `VAPID_PUBLIC_KEY`, and `VAPID_PRIVATE_KEY`. Generate the VAPID key pair only when deployment is approved; never expose the private key or Supabase server key in frontend code, logs, or Git. Set `DISPATCH_PUSH_ENABLED=true` only when the isolated tests and staging rollout are approved. Without this flag and `--send`, the sender is inert. The script makes a bounded reservation of recent events, groups by device/type, rechecks eligibility, sends with a TTL capped at 60 seconds and shift end, and removes provider-expired subscriptions (404/410). Reservations prevent duplicate sender runs but favor at-most-once attempts: failed/crashed attempts are not replayed. Monitor aggregate failure counts, and do not log endpoints or keys.
4. Set only the matching VAPID **public** key in `config.js` (`dispatchPushPublicKey` is intentionally blank locally). Publish updated frontend assets, `manifest.webmanifest`, and `notification-worker.js` over HTTPS after backend and gateway checks. The manifest provides a standalone home-screen entry and uses the dedicated Dispatch Shield icons; no offline job-data caching is added. Existing workers activate the new version when it installs. Verify enrollment, opt-out, browser permission, sign-out and device/account separation. A key rotation or browser subscription expiry can require users to turn background alerts off and opt in again.
5. Test actual supported platforms with synthetic accounts and jobs in staging (desktop Chrome/Edge/Firefox, Android, and installed iOS/iPadOS web app with permission if supported). Check direct and escalated supervisor requests; only an assigned supervisor receives relevant messages; unrelated/read/revoked/deleted/private messages are excluded; patrol building and operator rules still hold; account/session/role/block/opt-out races; badge count independent of delivery; no credentials in frontend; OS delivery with all site tabs closed; notification click reopens the app. Never use real dispatch data for these tests.

Open-app delivery still skips events before app launch/opt-in and uses a ten-minute polling window. Background delivery skips events before device/type opt-in, also uses a ten-minute eligibility window, and is subject to sender scheduling and provider/device availability. No alert history is sent to either notification system.

### Verification status

The notification tests use synthetic records, mocked browser notifications, a mocked gateway upstream, and an injected fake sender. Run `node --test tests/dispatch-notifications.test.mjs tests/notification-extras.test.mjs`; the browser regression fixture is `node tests/dispatch-ui-focus.cjs`. These tests do not create credentials or contact any push provider. The shift migration has a separate isolated PostgreSQL fixture. Test full PostgREST integration in staging. Run the staging checks above before enabling the sender.

Before rollout, verify in an isolated stack with synthetic accounts and jobs:

- Apply both notification migrations in order. Confirm the comment trigger and function grants behave as intended and PostgREST exposes all three RPCs after reloading its schema cache.
- Exercise Driver and Patrol / Firewatch request eligibility, building selection and coverage, manager preview restrictions, and filtering of claimed, completed, revoked and deleted requests.
- Check Communicate alerts against job membership, read receipts and exclusions for the sender, private messages and messages written outside Communicate.
- Exercise authenticated calls to `dispatch_request_alerts`, `dispatch_message_alerts` and `send_dispatch_message` through the gateway and PostgREST. Verify actual browser and OS delivery separately on supported platforms.

## Interface inventory

| Area | Screens and navigation | Workflows and dialogs |
| --- | --- | --- |
| Access | Staff sign-in, account creation, password recovery, email verification and approval states | Requested roles, password visibility and validation, reset request, reset completion, invalid link |
| Shared workspace | Role and building picker, account menu, Recent requests, Messages | Switch profiles, request profile access, select or search for a patrol building, browse request history, open available conversations and shared files |
| Settings | Appearance, Name, Sign-in, Notifications | Theme and display controls, name edits, password and email changes, discard confirmation, per-type alert preferences and browser permission |
| Officer | Service Requests and Recent requests | Work location and shift confirmation, create a request, submit a statement, Receive Notifications for Shift, confirm a response, request Supervisor assistance, revoke a request, Communicate |
| Driver | Driver Activity, current jobs, request queue, team jobs | Claim, drop and finish, add completion comments, start additional activity with confirmation, Receive Notifications for Shift, submit a statement, request assistance where available, Communicate |
| Foot Patrol / Firewatch | Building picker, patrol activity, current jobs, building-scoped queue | Assign a building, claim, drop and finish, start an activity, Receive Notifications for Shift, submit a statement, request Driver assistance, Communicate |
| Supervisor | Activity details, Shift Roster, Account Permissions, Dashboard Configuration | Review and claim Supervisor requests, request support, start and finish Supervisor activities and transport, review role requests, edit and order dashboard options, filter activity and export |
| Admin | Manager screens plus Accounts and Audit Log | Review accounts and roles, block sessions or IPs, lift blocks, delete accounts and eligible unfinished jobs; account and delete confirmations |
| Shared task dialogs | Communicate, Driver assistance, information, duty, additional activity, work location, profile access and account review | Generic action dialog also handles completion, revoke/delete confirmations and block lifting; text and action labels follow the current task |
| Standalone demos | Officer shift demo and Manager Shift Roster demo | Simulated shift times, location confirmation, request creation, duty and roster changes |

The interface uses a shared header, surfaces, control sizes, focus styling and dialog treatments. Operations pages have a persistent page selector with the same role gates as the existing manager tools. Use the existing table layouts on desktop for comparisons and the responsive cards at narrow widths.

## Enable assistance requests

Apply [job-assistance.sql](supabase/job-assistance.sql) after the Glance reports and supervisor background alerts migrations, followed by [report-alerts.sql](supabase/report-alerts.sql) and [shift-notifications.sql](supabase/shift-notifications.sql). Deploy the updated static site and push sender. Reports use the Job requests preference for supervisors only. They remain completed activities. Alerts contain no report notes or reporter identity. The existing Cloudflare Worker routes create_job and update_dispatch_slot.

The migration adds Request Driver Assistance and makes Other available to Officers and both mobile roles. Keep those exact labels in Dashboard Configuration. Request Driver Assistance requires notes. Other accepts any combination of Driver, Foot Patrol / Firewatch, and Supervisor. Leaving all three unchecked keeps the usual service or activity behavior.

Each selected role claims and finishes its own part of the request. The posting account cannot claim it. Patrol coverage follows the selected building or the patrol poster's assigned building when no destination is specified. Standard locations use the shared patrol queue. Alerts follow existing notification preferences.

## Shift notification rollout and validation

Before applying database changes, get owner approval, back up the database and verify the installed save_dispatch_push signature includes p_end. Apply only missing migrations in the order above. Deploy the gateway before the app. Keep design-handoff/ and the design brief outside the published branch. Verify the five shift RPCs are accessible through the gateway while service-role sender functions remain private. For installations with pg_cron the new migration schedules 48-hour status cleanup. Otherwise report writes prune expired status rows and a server scheduler should run the same deletes every five minutes if idle-time cleanup is needed.

The roster reports settings, never delivery. Green requires one device with all applicable types registered, permission granted and a check in the past two hours. Sound is optional. Open-app information lasts ten minutes. Only the owner can stop a device. Check the roster with two devices and after signing out. A blank public key disables new push enrollment. Do not create keys, enable a sender or send test pushes without approval.

Local tests use synthetic accounts. Run node --test tests/*.test.mjs and node tests/dispatch-ui-focus.cjs with Edge installed. Set SHIFT_ONLY=1 for the dedicated shift screens. Run node tests/shift-db.mjs with the absolute path to an isolated PGlite dist/index.js as the argument (tested with 0.3.14). This uses an in-memory database and stub auth, session and delivery prerequisites.

Before production, record device and OS version for Home Screen iOS, Android installed and browser, and desktop Chrome and Edge. Test foreground, minimized, locked and fully closed states with staging accounts. Verify denied and dismissed permissions, re-installation, offline recovery, shift expiry, notification taps, shared-device sign-out, duplicate banner/OS delivery, Focus and battery restrictions. These checks require actual devices.
