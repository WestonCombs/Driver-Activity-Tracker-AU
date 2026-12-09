# Driver Activity Tracker Allied Universal

Upload the contents of this folder to the root of a GitHub repository. This is a static web app with a Supabase backend. The original offline demo is separate.

## Connect Supabase

1. For a new Supabase project, run `supabase/setup.sql` once in its SQL Editor. Then run `supabase/operator-controls.sql` once. For an existing project that already ran setup, run only `supabase/operator-controls.sql` before deploying the updated frontend.
2. In Authentication, disable public sign-ups and create staff users with email and password. Copy each user ID from Authentication → Users. Provision credentials privately outside this repository.
3. Assign one role per account. Run the following in the SQL Editor, replacing each sample ID with a real user ID. Repeat for additional staff.

```sql
insert into public.staff (id, name, role) values
  ('POST_USER_UUID', 'Post Staff', 'post'),
  ('DRIVER_USER_UUID', 'Rover Driver', 'driver'),
  ('OPERATIONS_USER_UUID', 'Operations Lead', 'operations');
```

4. Put your project URL and **publishable** key in `config.js`. These values are used by the browser. Never put a service-role key, secret key, database password, or staff credentials in the repository.

## Host on Render

1. Connect the GitHub repository to a new **Static Site** in Render.
2. Leave Root Directory and Build Command blank. Set Publish Directory to `.`.
3. Open the resulting HTTPS address. Staff use this same link on phones and computers. Their account determines which view they see.

For a local check, serve this folder over HTTP with a local static server. Opening index.html directly as a file can prevent browser modules from loading.

## Operator controls

An operator starts at **At a Glance**. Select **More Details** beneath the compact table to see activity totals, timestamps, and notes. **Home** returns to **At a Glance**. The top-right menu also opens **Manage dropdown options** and lets an operator preview the Officer or Driver screen. In a preview, the menu offers **Exit Officer Preview** or **Exit Driver Preview**, plus **Sign out**. The option editor manages shared driver actions, officer services, and locations. Existing jobs keep their original labels when options change.

The original dropdown choices remain available on databases that have only run `setup.sql`. Run `operator-controls.sql` to make those choices editable and enable job controls in operator previews.

`operatorMultiUserControls` defaults to `true` in the migration. Because the frontend is static, this setting lives in Supabase, where the job functions can enforce it. Run this in the SQL Editor to make the previews read-only:

```sql
update public.app_settings set "operatorMultiUserControls" = false where singleton;
```

Set it back to `true` to let operators submit requests in Officer view and start, claim, and finish jobs in Driver view. Jobs use the operator's own account. Operators can manage options with either setting.

## Verify before staff use

- Sign in as Post, submit an ADC2 request, and verify the building location appears. Post accounts can see their own requests.
- On two separate driver sessions, try claiming the same request. One driver should succeed. Confirm that driver cannot start another job while busy.
- Finish the request and verify the Post and Operations views update. The page checks for updates every five seconds while visible and refreshes on return.
- Start and finish a driver activity, then check the compact table in At a Glance and the timestamps in More Details.
- As an operator, add, rename, and remove options and verify the changes appear in both preview and staff sessions. Check both values of `operatorMultiUserControls` and verify that a fresh operator session starts at At a Glance.
- Repeat with phones on cellular data and the Operations computer on its normal network.

The app starts with an empty shared database. Test with sample requests before using it on shift.
