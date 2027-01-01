# Codex handoff: shift notifications and roster

**Status:** design approved by the owner on December 31, 2026, with all seven recommendations. Nothing here is implemented yet.

**Workspace:** `C:\Users\LSOC OFFICER\Documents\ChatGPT\AU Driver Activity Tracker`

**Read with:** `design-handoff\Approved Mockups.html`. Open it in a browser. Mockup names in this document, such as `SumBlocked`, are headings in that file. If the two differ, this document wins.

**Before you start**

- Use the current working tree, including uncommitted and untracked files. Do not reset, stash or clean it.
- `supabase/job-assistance.sql` and `supabase/report-alerts.sql` are untracked but part of the current design.
- Ask the owner before applying migrations, creating VAPID keys, enabling the sender, sending a real push or deploying.
- Render publishes the repository root as the static site. Keep `design-handoff/` and the design brief out of the deployed branch.
- Line numbers below describe the working tree on December 31, 2026. Search for the named function if they have moved.

## 1. Approved decisions

| # | Decision | Approved answer |
|---|---|---|
| 1 | Does sound count toward All on? | No. Show it in the summary only. |
| 2 | How old can a status be? | 10 minutes for an open app, 2 hours for a registered device. |
| 3 | Which clock sets the shift? | Site time (`America/Indiana/Indianapolis`) for alerts, roster and header. |
| 4 | Can the job prompt appear with no alert type chosen? | Yes, with the types inside it, unticked. |
| 5 | Are Supervisors listed on the roster? | No. Their button turns on alerts only. |
| 6 | Where does the button go? | A shift card at the top of each work screen. |
| 7 | What does a tapped alert open? | The matching screen. The alert carries no job number. |

Out of scope: a Supervisors roster group, a notification dashboard, delivery or read receipts, any change to who is eligible for alerts, and any way for a manager to change someone else's settings.

## 2. What exists today and what is new

| Area | Exists today | Proposed |
|---|---|---|
| Manual check-in | `record_shift_presence(..., 'duty', ...)` still works on the server. Its button and dialog were removed. | New shift card and dialog, plus a check-in tied to a shift |
| Automatic roster entries | Visits, jobs and claims (`shift-roster.sql:16-77`, `create_job` in `job-assistance.sql`) | Keep unchanged |
| Shift consent | Browser-local state in `shift-alerts.js:39-219` | Keep as the in-app gate, and report it to the server |
| Alert types | Browser-local, with revocation safeguards in `notifications.js` | Keep the safeguards. Add a callable setter |
| In-app alerts | Work while the app is visible, over a 10-minute window | Keep |
| Closed-app alerts | Server tables, RPCs, sender and worker exist. The app no longer enrolls devices. `dispatchPushPublicKey` is blank | Restore enrollment, then configure the server |
| Roster alert status | None. Managers cannot see browser-local settings | New status record, roster field and summary |
| Tapping an alert | Focuses or opens the app root | Opens the matching screen |

**Useful history:** commit `4b45694` has the last working enrollment code (`sync`, `turnOff` and `remove` in `shift-alerts.js`) and the old check-in flow (`reportForDuty` in `app.js`). Use them as references. Do not bring back the old label or copy.

**Test baseline, before any change (Node 24):**

- `node --test tests/dispatch-notifications.test.mjs tests/notification-extras.test.mjs tests/shift-alerts.test.mjs`: 35 pass, 3 fail.
  - "permission alone never enrolls…" expects enrollment, which was removed.
  - "worker uses only generic known payload types…" expects `index.html`. The worker opens the scope root.
  - "loading, polling, and shift expiry…" expects the older heading "Continue Receiving Notifications?".
- `node tests/dispatch-ui-focus.cjs` timed out waiting for `#records .item`. The cause was not investigated. Fix or explain it before relying on this fixture.

## 3. Interface changes and placement

| Surface | Where | Mockups |
|---|---|---|
| Shift card (new) | `index.html`: `<section id="shiftCard">` immediately before `#active` (line 388) | `EntryOfficer`, `EntryDriver320`, `EntryPatrol`, `EntryAfter`, `EntryDesktop` |
| Account menu item (new) | First group in `.menu-panel` (lines 79-83), above Recent requests. Supervisors and Admins only | `EntrySupervisor` |
| Check-in dialog (new) | `<dialog class="access-dialog">` beside `#shiftDialog` | `CheckDefault` to `CheckAdmin`, `Result*` |
| Job prompt (change) | `#shiftDialog` (line 529), `ask()` in `shift-alerts.js` | `Prompt*` |
| Closed-app setup (new) | A second dialog step, reused by check-in, the prompt and Settings | `Phone*` |
| Settings → Notifications (change) | `#profileNotifications` (lines 253-273) | `Settings*` |
| Turn-off dialog (change) | `#shiftOptOut` (line 521) | `OptOut`, `OptOutResult` |
| Roster status and key (new) | `rosterMembers()` (`app.js:1100`), `refreshShiftRoster()` (`app.js:1114`), `.roster-overview` (`index.html:476`) | `Main`, `RosterPhoneDark`, `RosterDesktop`, `RosterStates` |
| Person summary (new) | `<dialog class="access-dialog">` | `Sum*`, `RosterDesktopSummary` |

**Layout**

- Reuse `.access-dialog`, `.job-dialog-actions`, `.shift-consent-pick`, `.shift-consent-card`, `.roster-*` and the tokens in `styles/tokens.css`. Put new rules in `styles/dispatch.css`.
- Dialogs are already bottom sheets below 600 px and 440 px wide above that (`dispatch.css:479`, `725`). Keep the action buttons visible while a tall dialog scrolls.
- At 900 px and wider, the card spans both columns in row 1: `#workspace > #shiftCard { grid-column: 1 / -1 }`. This must beat the `> *` rule at `dispatch.css:614`. `#entry` currently starts at row 1 (lines 610 and 615), so move it to start at row 2.
- Show the card only when `screen === viewRole`, the role is Officer, Driver or Patrol, and `canWork()` is true. Hide it in manager previews.
- At 320 px the full button label wraps to two lines. Never shorten or cut it.
- Do not add a dock button. The dock is full.
- In `.shift-consent-card[data-active="true"]`, stop coloring the heading green (`dispatch.css:459`). Green belongs to All on.

**Exact label:** `Receive Notifications for Shift`. Do not use "Report for Duty" in user-facing copy. It remains in `shift-roster-demo.html`, five README lines and one server error (`shift-roster.sql:30`). Update these with the feature, but change the error only through a new migration.

## 4. Shift clock

- `periods()` in `shift-alerts.js` already uses site time and handles daylight saving. Move that logic to a small shared module, such as `site-clock.js`.
- Use it in `shiftAt()` (`shell.js:11`), `refreshShiftRoster()` and `confirmOfficerLocation()` (`app.js:338`).
- Use `1st shift`, `2nd shift` and `3rd shift` everywhere. The roster heading now says "Morning shift" (`app.js:1127`).
- Show `ET` after shift hours.
- Registration still opens one hour early: 5 AM, 1 PM and 9 PM. Ends stay at 2 PM, 10 PM and 6 AM.
- At a Glance and Activity details filter by device-local shifts. They were not part of the approval, so leave them alone and tell the owner.

## 5. Check-in flow

### Shift card

| State | Heading | Detail | Button |
|---|---|---|---|
| Not checked in | Not checked in for this shift | 1st shift, 6 AM to 2 PM ET | Receive Notifications for Shift |
| Patrol, no building | Not checked in for this shift | 1st shift, 6 AM to 2 PM ET. Choose a building before you check in. | Choose building (primary); main button disabled |
| Checked in | Checked in for 1st shift | Paulding South 1. Alerts stop today at 2 PM ET. (Leave out the place for Drivers) | Change, plus own status tag |
| Last hour | Checked in for 1st shift | Alerts stop today at 2 PM ET. | Change; Check in for 2nd shift |
| Previous shift ended | Your 1st shift alerts have stopped | Staying on? Check in for 2nd shift, 2 PM to 10 PM ET. | Receive Notifications for Shift |

If someone checked in without alerts, replace the alert end time with "Alerts are off."

### Dialog

**Title:** Receive Notifications for Shift

1. **Facts:** Name, Working as (`viewRole`), and Location for Officers or Building for Patrol. Drivers have no location row.
2. **Shift picker:** reuse the existing arrows and `aria-live`. Default to the upcoming shift when its window is open, as `ask()` does now.
3. **End line:** `Check-in and alerts end today at 2 PM ET.` Overnight: `Check-in and alerts end tomorrow, Fri, Jan 8, at 6 AM ET.`
4. **Alert types:** checkboxes, unticked the first time. Hide types the role can never receive.
   - Job requests: `New requests in the Driver queue.` Use the matching queue for Patrol. Supervisors: `Supervisor requests, plus incident and observation reports.`
   - Job conversations: `When someone messages on a job you requested or are assigned to.`
5. **How alerts reach this phone:** say "this device" on a computer.
   - While the app is open: `Always on for the types you choose.` This row has no control.
   - Minimized, locked or closed (switch): `Your phone asks for permission next.`
   - Play a sound while the app is open: `Your phone controls sound for other alerts.`
6. **Presence note:** `Checking in puts you on Shift Roster. Supervisors and admins see that you are here and your alert status.`
7. **Buttons:** `Check in with alerts` when a type is ticked, otherwise `Check in without alerts`. Then `Cancel`.

Later shifts may start from the last saved choices, but save nothing until the person confirms. Cancel and Escape save nothing. If no type is ticked, disable the closed-app switch.

| Case | Behavior and copy |
|---|---|
| Officer, no location | Location row: Not chosen. Notice: `Choose your work location before you check in.` Button: `Choose location`. Primary button disabled |
| Patrol, no building | Send them to the existing `openPatrolProfilePicker()` |
| Overlap, such as 5:35 AM | Notice: `3rd shift ends at 6 AM. Use the arrow if you are still finishing it.` End line: `You join the roster at 6 AM. Alerts start now and end today at 2 PM ET.` |
| Device clock in another zone | `Shifts use Eastern Time (Indiana). Your phone shows 8:42 AM. Site time is 9:42 AM.` |
| Already checked in, this device | `You checked in at 6:04 AM. You are listed once on Shift Roster.` Primary: `Save changes` |
| Already checked in, other device | `You checked in at 6:04 AM on another device. Alerts are not on for this one yet. Your check-in stays as it is.` Primary: `Turn on alerts here` |
| Supervisor | No location. `Shift Roster lists Drivers, Patrol and Officers, so this turns on alerts without adding you to it.` Primary: `Turn on alerts` |
| Admin | Same, plus `Admins do not get incident or observation report alerts.` With manager job controls off, show Job requests disabled: `Driver and Patrol requests, only while manager job controls are on. They are off now.` |

### Save order

1. Save the check-in on the server. Skip this for alerts-only managers and when the person is already checked in with the same details.
2. Save alert types and shift consent on this device, then report them to the server.
3. If the switch is on, show the closed-app explainer (section 7).

Each step stands alone. A later failure never undoes an earlier success.

| Result | Title | Buttons |
|---|---|---|
| Saving | Checking you in… | Checking in… (disabled) |
| All saved | You are checked in | Done |
| Checked in, no alerts chosen | You are checked in, with `You chose no alerts. You can turn them on any time from your shift card.` | Done |
| Alerts failed | Checked in. Alerts need a retry | Try alerts again; Continue without alerts |
| Check-in failed, alerts saved | Alerts are on. Check-in failed | Try check-in again; Close |
| Closed-app step failed | Checked in. One part is not on | Try again; Done |
| Nothing saved | Nothing was saved, with `Check your connection and try again. You can keep using Dispatch Hub.` | Try again; Cancel |
| Shift ended while open | This shift has ended | Check in for 2nd shift; Close |

Full body text and rows are in `ResultGood`, `ResultPartial` and `ResultFail`.

## 6. Job prompt

Keep the trigger rules in `isShiftTrigger()` and the assistance check in the form (`app.js:3249`). Open the prompt only after the server confirms the job.

| What just happened | Prompt? |
|---|---|
| Officer sent a service request; Driver, Patrol or Supervisor claimed a request | Yes |
| Request Driver Assistance, supervisor support, or Other with assistance ticked | Yes |
| Transport started with Driver or Patrol assistance | Yes |
| Transport with no assistance, or post coverage only | No |
| Own activity started; incident or observation report submitted | No |
| Alerts already on for this shift | No |
| Within 15 minutes of Not now or Escape | No |
| After turning alerts off early, or checking in without alerts | No, until that shift ends |

- **Heading:** `Get alerts for this shift?`, or `Keep alerts on for this shift?` for renewal. Buttons stay `Turn on alerts` and `Not now`.
- **First line:** the job result, such as `Request claimed.`
- **Types already chosen:** `You will get: Job conversations.`
- **No types chosen:** show the type checkboxes unticked, `Choose at least one type to turn on alerts.` and a disabled primary button.
- **Closed-app switch:** the same switch and second step as check-in.
- **Failure:** keep the job success message, then show `Your request was sent. Alerts could not be turned on.` with `Try again` and `Dismiss`. For a claim, start with `Request claimed.`

Code to change: `canOffer()` requires `any()` (`shift-alerts.js:115`), `shiftYes` requires it (line 140), and `tick()` closes the dialog without it (line 198). Update the matching `shouldAsk` test.

The prompt does not record a check-in. The job already lists the person.

## 7. Closed-app alerts

### Steps

1. Our screen, `Get alerts when the app is closed`: Continue, or Only while the app is open.
2. Continue calls `Notification.requestPermission()` directly from that tap. Never call it on load, on a timer or after an `await`.
3. If granted, register `notification-worker.js`, call `pushManager.subscribe()`, then `save_dispatch_push`.
4. Say alerts are on only after the server confirms the registration.

| State | How to detect it | Screen title and actions |
|---|---|---|
| Server not set up | `dispatchPushPublicKey` is blank | Not available yet: OK. Do not ask for permission |
| Unsupported | No `PushManager`, service worker or `Notification`, or not a secure page | This browser cannot do this: OK |
| iPhone or iPad browser | `platform === 'ios'` and not `installed` (`install-policy.js`) | Add Dispatch Hub to your Home Screen: Show me how; Keep using the browser |
| Android browser | `platform === 'android'` and not `installed` | Install Dispatch Hub first?: Install Dispatch Hub; Continue in this browser; Only while the app is open |
| Offline | Network request fails | You are offline: Try again; Close |
| Granted, registering | Waiting for subscribe or save | Finishing setup…: Continue in the app |
| Registered | Save succeeded | Alerts are on for this shift: Done |
| Dismissed | Permission is still `default` | No answer yet: Ask again; Not now |
| Denied | Permission is `denied` | Notifications are blocked: Check again; Keep using the app |
| Registration slow or failed | Timeout or error after granting | Registration is taking a while: Try again; Continue |
| Registration missing or expired | Consent is active, but `getSubscription()` is null or `dispatch_push_preferences` returns null | Turn alerts on again: Turn on again; Not now |
| Device registered to another sign-in | `save_dispatch_push` reports an existing subscription | This device has another sign-in's alerts: Use this device for my alerts; Cancel |

Body text is in `PhoneExplain`, `PhoneOutcomes`, `PhoneDeniedIos`, `PhoneDeniedAndroid`, `PhoneInstallIos`, `PhoneInstallAndroid` and `PhoneUnavailable`. `Show me how` opens the existing `install.html` guide. The dashed prompt in `PhoneNative` belongs to the phone, so do not imitate it.

**Another sign-in on the device:** after the person agrees, call `unsubscribe()` on the browser's current subscription, subscribe again and save the new endpoint. This needs no server transfer and must not identify the other person. The sender removes the old endpoint when the push service returns 404 or 410.

### Alert text and taps

Title: `AU Dispatch Hub`. Keep the current body text. Never include names, places, notes or job numbers.

| Body | Opens |
|---|---|
| A new job request is available. | Request queue. Supervisors: Supervisor requests on At a Glance |
| There is new activity in a job conversation. | Messages |
| A new report is available in the activity log. | Activity details, Supervisors only |

- Store only a category in `notification.data`. Post it to an open window, or open the scope root with a value from a fixed list, such as `?alert=requests`. Remove the parameter after reading it.
- If signed out, sign in first. Then check the role and load the screen normally.
- If a dialog is open or a form has unsaved text, focus the app but do not navigate.

### Deployment prerequisites (owner approval needed)

1. Check what is live. The comment at `shift-alerts.js:71` says the deployed `save_dispatch_push` may be the older four-argument version. The current file has five, including `p_end`.
2. Back up the database, then apply migrations in the order given in the README.
3. Deploy `gateway/worker.js`, then the frontend.
4. Generate VAPID keys. Put only the public key in `config.js`. Keep the private key and server key on the sender.
5. Run `push-sender` about once a minute with `DISPATCH_PUSH_ENABLED=true`. Without that flag and `--send`, it does nothing.
6. Test in staging with made-up accounts and jobs.

The sender attempts each alert at most once and does not retry failures. Never promise delivery, or control over sound, Focus or battery settings.

## 8. Settings, turning off and shift end

**Settings → Notifications** replaces "Allow browser alerts" and "Saved background alert preference" with:

- a shift status card with `Turn off alerts`, or `Receive Notifications for Shift` when alerts are off
- Alert types
- How alerts reach this device
- Your other devices, each with `Turn off`

| Closed-app switch state | Help text |
|---|---|
| Registered | Registered until 2 PM ET. |
| Blocked | Blocked in your phone settings. Add button `How to allow alerts` |
| Not checked in | Turn this on after you check in. |
| Server not set up | Not available yet. The server is not set up for this. |

**Turn-off dialog:** `Turn off alerts for this shift?` with `This device` (default) and `All my devices`. Body: `1st shift, 6 AM to 2 PM ET. You stay checked in on Shift Roster, and your alert status there updates to match.` Buttons: `Keep alerts` and `Turn off`.

| Action | This device | Other devices | Roster status |
|---|---|---|---|
| Turn off, this device | All alerts stop | No change | Best remaining device, otherwise Off |
| Turn off, all devices | All alerts stop | Push registrations are removed now. In-app alerts stop at the next check | Off |
| Untick one type | That type stops | No change | Some on, or Off if none are left |
| Sign out | All alerts stop | No change | Best remaining device, otherwise Unconfirmed |
| Block in phone settings | Closed-app alerts stop | No change | Some on, then Blocked 10 minutes after the app was last open |
| Shift ends | All alerts stop | All alerts stop | New roster, new choice needed |

- None of these actions removes attendance.
- **Failed turn-off:** stop alerts in the app at once, then show `Could not confirm`: `Alerts are off in the app, but the server did not confirm that closed-app alerts stopped on this phone. To be sure, block Dispatch Hub in your phone’s notification settings.` Buttons: Try again; Close. Today `revoke()` runs without waiting for a result, so return one.
- **Failed settings save:** `Changes not saved`: `Your earlier choices are still in effect. Check your connection and try again.`
- **Sign out:** add the `Sign out?` confirmation from `LifeSignOut` when alerts are on. Keep `turnOff()` before `signOut()` (`app.js:2999`), and send the sign-out report before the session ends. If removal is not confirmed, show the warning in that mockup.
- **Consistency:** after any save, permission change, focus, storage event or shift change, redraw the card, Settings and any open dialog from the same state.

## 9. Shift Roster

### Status control

Place a `<button>` immediately after every `<strong>` name, including people listed automatically. Keep role groups, posts, building labels, Possible overtime, counts and jump buttons.

| Code | Label | Symbol | Color token |
|---|---|---|---|
| `all` | All on | Filled check | `--complete` |
| `some` | Some on | Half circle | `--pending` |
| `unsure` | Unconfirmed | Question mark | `--ink-3` |
| `blocked` | Blocked | Bar | `--danger` |
| `off` | Off | Slash | `--danger` |
| `ended` | Ended | Clock | `--ink-3` |
| `none` | No status | Dashed ring | `--ink-3` |

- Always show the symbol and word. Never rely on color or hover.
- Accessible name: `Jordan Ellis, alerts: All on. Open details`. Set `aria-haspopup="dialog"`.
- Make the touch area at least 44 px high, even though the chip looks smaller. Check that neighboring touch areas do not overlap when a chip wraps below a long name.
- Use the ID `roster-status-<staff_id>`. The current refresh restores focus by element ID (`app.js:1154-1196`).
- Do not announce every five-second refresh. Announce loading and errors only.
- For repeated names, add `Checked in 5:52 AM` or `Listed since 6:10 AM`. If those match too, rely on the post. Never show an ID.
- Key: a collapsed `What alert status means` in the overview card. Copy is in `RosterPhoneDark`.
- While status loads, show `Checking…` instead of a status. If status fails, keep the names and say so.
- If the server is not set up, show: `Alerts for a closed app are not set up yet, so nobody can show All on.`

### Which types apply

Use one server function, and match `dispatch_alert_events` in `report-alerts.sql`.

| Person | Job requests apply when | Job conversations |
|---|---|---|
| Officer | Never, unless the account also has Patrol and a building is chosen | Yes |
| Driver | Always | Yes |
| Patrol | Always. Without a building nothing can arrive, so show Some on at most, with that reason | Yes |
| Supervisor | Always. Includes reports | Yes |
| Admin | Only while manager job controls are on. Never includes reports | Yes |

Supervisors and Admins appear on the roster only when manager job controls let them work as another role. Never count a type that does not apply against someone.

### Choosing the status

Judge each device alone, in this order. The first match wins.

1. **Off:** no applicable type is on, or alerts were turned off for this shift on this device.
2. **Unconfirmed:** the device signed out.
3. **All on:** permission is granted, the last check is under 2 hours old, and the server holds an allowed registration that covers every applicable type through the end of this shift.
4. **Some on:** the app was open within 10 minutes, or a registration checked within 2 hours covers at least one applicable type.
5. **Blocked:** the last reported permission is denied.
6. **Unconfirmed:** anything else.

Then show the person's strongest device: All on, Some on, Unconfirmed, Blocked, Off. Never add devices together.

With no device record for this shift, show **Ended** if alerts were on in the shift just before. Otherwise show **No status**. Missing data is never Off and never consent.

| Example | Status |
|---|---|
| Driver, both types, registered iPhone app checked 4 minutes ago | All on |
| Driver, one phone with requests only and another with conversations only | Some on |
| Officer, conversations on, browser open, not registered | Some on |
| Patrol, denied, app open now | Some on |
| Patrol, denied, app last open 21 minutes ago | Blocked |
| Officer, registered, last check 3 h 22 min ago | Unconfirmed |
| Driver, checked in without alerts | Off |
| Possible overtime, alerts on last shift, nothing for this one | Ended |
| Officer listed from a request, never answered | No status |

**Expected effect of the 2-hour rule:** a phone locked for more than 2 hours turns Unconfirmed even if its registration still works, because a closed app cannot report. This is not a bug. Do not extend it without asking the owner.

### Person summary

View only. Open it with the name, role and post already on screen, then load the rest.

- **Contents:** name, status and one-sentence reason; Role; Assignment; Shift; Alerts end; On roster; Alert types; Devices this shift; the note below; Close and Refresh.
- **Each device:** general kind, last checked time, While the app is open, Minimized, locked or closed, Phone permission, Sound in the app.
- **Row words:** On, Off, Blocked, Unknown, Not for this role, Ready, Registered, Not registered, Not set up, Allowed, Denied, Not asked. Use neutral icons, not green.
- **Note:** `This shows settings, not delivery. It does not mean an alert arrived or was read. Only this person can change them.`
- **Two of a kind:** `Android phone` and `Android phone 2`.
- **Focus:** move to the heading on open. On close, return to the same person's status button, or to the group heading if they left the roster.
- **Late replies:** ignore one for a person or shift that is no longer open.

| State | Copy |
|---|---|
| Loading | Loading alert status… |
| No device | No device has reported for this shift. |
| Could not load | Could not load alert status. This says nothing about whether alerts are on. (Try again; Close) |
| Could not refresh | Could not refresh. Showing status from 9:38 AM. (Try again; Close) |
| Left the roster | Marcus Webb is no longer listed for this shift. (Back to roster) |
| Access removed | Only supervisors and admins can see alert status. (Close) |

Reason sentences are in `SumAllOn`, `SumSomeOn`, `SumBlocked`, `SumNoStatus` and `SumUnconfirmed`. Have the server return a reason code and let the app choose the sentence.

## 10. Server and data

Names and signatures here are suggestions. The rules are requirements. Put changes in a new migration that runs after `report-alerts.sql`. Do not edit migrations that may already be applied.

### Shift-tied check-in

- Add nullable `shift_start` to `tracker_private.shift_presence`. Old rows stay null and keep their current behavior.
- `check_in_shift(p_role, p_post, p_building, p_start)` keeps every check in `record_shift_presence`. It also confirms that `p_start` is a real site shift whose window is open. Return the check-in time and whether the person was already checked in.
- Keep one check-in per person, role and shift. A repeat updates the assignment. Lock as the current function does so two tabs cannot add two.
- In the roster, a check-in counts only for its own shift, and confirms the person from the start of that shift.
- If someone has checked in for the next shift and their only activity in the ending shift falls in its last hour, leave them off the ending roster. Otherwise the automatic visit from opening the app would list them there.
- Keep `record_shift_presence` working for older clients during rollout.

### Status record

`tracker_private.shift_alert_status`, one row per session and shift:

| Field | Source |
|---|---|
| `id`, `staff_id`, `session_id`, `shift_start`, `shift_end` | Server. Take staff and session from the sign-in, never from the request |
| `requests_on`, `messages_on`, `sound_on` | Device |
| `os_permission`: granted, denied, default, unsupported | Device |
| `device_kind`: fixed list, such as iPhone app or Windows browser | Device |
| `opened_at`, `checked_at` | Server clock, when a report arrives |
| `stopped_at`, `signed_out_at` | Server |

- Do not cascade-delete rows when an auth session ends. That would turn a signed-out device into No status. Do delete them with the staff record.
- Work out registration from `dispatch_push_subscriptions` and `dispatch_push_allowed()`. Never accept "registered" from a device.
- Someone may register for the next shift during the last hour. The subscription's end then moves later, so test `subscription.shift_end >= status.shift_end`, not equality.
- Enable row level security, grant no direct access, and delete rows 48 hours after the shift ends.

### Calls

| Call | Who | Purpose |
|---|---|---|
| `check_in_shift` | Self | Above |
| `report_shift_alerts` | Self | Save this device's state. Returns any stop request for this device |
| `my_shift_status` | Self | Own check-in, own devices and own status |
| `stop_shift_alerts(p_start, p_device)` | Self | Stop one of your devices, or all when `p_device` is null. Deletes the matching push registrations |
| `current_shift_roster` (extend) | Supervisor, Admin | Add `staff_id`, `alert_status`, `checked_in_at` and `listed_since` |
| `shift_alert_summary(p_staff, p_start)` | Supervisor, Admin | One person's summary, only if they are on the current roster |

- Report after each change, when the app becomes visible, and every 3 minutes while visible. Do not report from a hidden page.
- A stop request newer than this device's consent turns its alerts off. Remember an all-devices stop for the shift, so a device with no record yet also obeys it. A later explicit opt-in on a device overrides it.
- The roster and summary must use the same status function.
- Leave changing times such as `checked_at` out of the roster response. The app compares the whole response to decide whether to redraw (`app.js:1151`).
- Have the server check shift times against the site clock. Do not trust the times sent by a browser.
- Add new browser calls to `gateway/worker.js:3-52`. Never add `claim_dispatch_push`, `dispatch_push_delivery` or `expire_dispatch_push`.

### Privacy

- Managers read. Only the person writes. An Officer, Driver or Patrol user who calls a manager function gets an error.
- Never return endpoints, keys, session IDs, IP addresses, exact device models, user-agent text or job details.
- Return the device `id` only to its owner. Managers get an ordered list without IDs.
- Do not log endpoints or keys.

### Client notes

- Alert types change only through `controls.onchange` in `notifications.js`, which protects against races between tabs and failed opt-outs. Extract that logic into something like `alerts.set(user, type, on)` that reports success. Do not write its storage keys directly.
- `canReceive()` shows Admins Job requests even when manager job controls are off (`notifications.js:5`). Pass in that setting and show the type as unavailable.
- Browser enrollment fell out of the app along with service worker registration. The only `register()` call left (`notifications.js:368`) sits behind `!shiftSince`, and `shiftSince` is always supplied.

## 11. Accessibility

- All flows work with a keyboard, at 200% zoom and at 320 px.
- Every dialog has a labelled heading, traps focus, closes with Escape and returns focus. Escape on the job prompt means Not now. In check-in it means Cancel.
- Use `role="status"` for progress and success, and `role="alert"` for errors that block an action.
- Use real checkboxes. Give the switch `role="switch"` and the stop choices real radio buttons.
- Disabled controls need a visible reason beside them.
- Check text and symbol contrast in light, dark and each accent. Respect reduced motion.

## 12. Acceptance tests

Automate what you can with made-up accounts. Update the three outdated tests in section 2 to match this design.

| Area | Must pass |
|---|---|
| Officer | Sees Job conversations only. Cannot check in without a valid location. The full label is visible at 390 and 320 px |
| Driver | Checks in without a location. Gets both types. All on needs both registered on one device |
| Patrol | Must choose a building first. Changing building updates the assignment and does not add a person |
| Supervisor | Turns on alerts from the menu and Settings. Is not added to the roster. Gets supervisor requests and reports, not Driver or Patrol queues |
| Admin | Never gets report alerts or supervisor requests. Gets Driver and Patrol requests only with manager job controls on |
| Consent denial | Refusing or closing the phone prompt keeps the check-in. The app stays usable. In-app alerts still work |
| Cancel | Canceling check-in writes nothing |
| Job prompts | Each row in section 6. The job is saved even when alert setup fails |
| Skipped setup | Someone with no types chosen sees unticked types in the prompt |
| Duplicates | Two taps, two tabs, or check-in plus a job and a claim still show one person |
| Early check-in | At 5:35 AM the person is missing from 3rd shift and appears on 1st at 6 AM, without Possible overtime |
| Overnight and DST | 3rd shift ends the next day at 6 AM ET, including on clock-change nights |
| Clock | A device in another time zone shows the same shift in the header, roster and dialog |
| Roster status | Each example in section 9, plus the 10-minute and 2-hour limits on both sides |
| Multiple devices | Partial devices never combine into All on |
| Same names | Two people with one name open their own summaries |
| Refresh | Focus stays on the same person's button. A failed refresh keeps the last roster |
| Access | Non-managers cannot call the summary. Managers cannot look up someone who is not on the roster. Responses contain no private fields |
| Turn off | This device leaves others on. All devices removes every registration. Attendance stays |
| Shift expiry | At the boundary, in-app alerts and sending stop, and the next shift needs a new choice |
| Sign-out | The next person on a shared device gets none of the previous person's alerts |
| Reports | Supervisors get one alert per report, with no reporter or notes. The reporter's notice is unchanged |
| Taps | Each alert opens its screen, asks for sign-in if needed and does not discard unsaved text |
| Old data | Presence rows without `shift_start` still list people, with No status |

### Needs real devices

These cannot be confirmed by code review or simulated tests. Record the device, OS version and result.

| Device | Open | Minimized | Locked | App closed |
|---|---|---|---|---|
| iPhone, Home Screen app | ☐ | ☐ | ☐ | ☐ |
| iPhone, browser | ☐ | Not supported | Not supported | Not supported |
| Android, installed app | ☐ | ☐ | ☐ | ☐ |
| Android, browser | ☐ | ☐ | ☐ | ☐ |
| Windows Chrome and Edge | ☐ | ☐ | ☐ | ☐ |

Also check on real phones:

- granting, refusing, closing the prompt, then recovering through phone settings
- removing the app from the Home Screen and adding it again
- a push that arrives at or after shift end. The worker drops expired pushes without showing anything (`notification-worker.js:9`). Browsers can penalize silent pushes, and iPhone may cancel the registration
- an in-app banner and a phone alert for the same event. The README already accepts this. Confirm it is tolerable
- Focus, silent mode and battery saver, so the wording stays honest

## 13. Suggested order

1. Repair the test baseline. Add the shared site clock and its tests.
2. Add the migration, status function and access tests in an isolated database.
3. Add the shift card, check-in dialog, results and reporting.
4. Add roster status, key and person summary.
5. Update the job prompt, Settings, turn-off and sign-out.
6. Restore closed-app enrollment and alert taps, still showing Not available yet while the key is blank.
7. Update the README and demos.
8. With the owner's approval, configure staging push and complete the device table.

Steps 1 to 5 are useful without push. Until step 8 is done, nobody can show All on. That is correct.

## 14. Details settled in this handoff

The mockups left these open or were less exact. Raise any concerns with the owner.

- Blocked is checked before Unconfirmed on a single device. Across devices, Unconfirmed ranks higher because that device may still work.
- Signing out on the only device gives Unconfirmed, not Off, because signing out is not a refusal.
- Ended appears only if alerts were on during the previous shift.
- Someone who checks in early is left off the ending roster if they only opened the app in its last hour.
- Handing over a shared device needs a new browser subscription, not a server transfer as `CodexNeeds` suggests.
- Status rows are kept for 48 hours after the shift.
- At a Glance and Activity details filters stay on device time.
