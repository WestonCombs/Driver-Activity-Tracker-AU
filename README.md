# Relief & Rover Operations

Upload the contents of this folder to the root of a GitHub repository. This is a static web app with a Supabase backend. The original offline demo is separate.

## Connect Supabase

1. Create a Supabase project. Run `supabase/setup.sql` once in its SQL Editor. Use a fresh project for testing.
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

## Verify before staff use

- Sign in as Post, submit an ADC2 request, and verify the building location appears. Post accounts can see their own requests.
- On two separate driver sessions, try claiming the same request. One driver should succeed. Confirm that driver cannot start another job while busy.
- Finish the request and verify the Post and Operations views update. The page checks for updates every five seconds while visible and refreshes on return.
- Start and finish a driver activity, then check the Operations Compact table and expandable timestamps.
- Repeat with phones on cellular data and the Operations computer on its normal network.

The app starts with an empty shared database. Test with sample requests before using it on shift.
