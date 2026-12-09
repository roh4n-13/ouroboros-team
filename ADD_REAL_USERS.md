# TeamTask Premium — Adding real users

Two paths exist. Both write the same thing: one Supabase Auth user
(pseudo-email `91<phone>@teamtask.in`) + one `profiles` row. Use
whichever fits — one person at a time, or a whole list at once.

> **Do not delete the demo accounts from here.** Deleting demo
> accounts/data is a separate, explicit cleanup step with its own
> SQL (see the delivery report). This doc only ADDS users.

## Path A — in the app (one at a time, Rohan does this himself)

1. Sign in as Rohan (Admin).
2. Team screen → **Add member** (Admin only; the button is hidden
   for everyone else).
3. Fill in: **Name**, **Phone** (10 digits), **Password** (min.
   6 characters — choose it with the person, and give it to them
   privately), **Team**, **Role** (Member or Manager).
4. Tap **Add member**. The person can sign in immediately with
   their phone + password.
5. If the role is Manager, that person becomes the manager of the
   chosen team (the previous manager of that team is replaced).

Notes:
- Role **Admin is not offered in the app** (Rohan's instruction) —
  a second admin is created with `add-admin.js` or the dashboard
  (see below).
- If the phone is already registered, the app says so — no
  duplicate is created.
- The app never shows anyone's password after creation. If a
  password is forgotten, Rohan resets it (dashboard Auth → Users →
  the user → Reset password) — there is no in-app reset yet.

## Path B — bulk, with create-users-v2.js

For a whole list at once. The script reads everything from STDIN
(never put secrets in a file):

```bash
cd ~/workspace/teamtask-live-premium
NODE_USE_ENV_PROXY=1 node create-users-v2.js <<'EOF'
{
  "supabaseUrl": "https://qwzdvjnrqnajrrsiwpet.supabase.co",
  "serviceRoleKey": "<service_role key>",
  "anonKey": "<anon key>",
  "users": [
    { "name": "Full Name", "phone": "9876543210", "password": "<their password>",
      "role": "manager", "team": "Art" },
    { "name": "Full Name", "phone": "9876543211", "password": "<their password>",
      "role": "member", "team": "Cafe Table" }
  ]
}
EOF
```

Rules for the `users` list:
- `phone`: 10 digits (Indian mobile, no +91, no spaces).
- `password`: min. 6 characters. One password per person — do not
  reuse one password for everyone.
- `role`: `admin`, `manager`, or `member`.
- `team`: `Art`, `Cafe Table`, `Theatre`, `Team 4`, or `null`
  (null only for `admin` — an Admin sees all teams).
- A Manager's team gets linked automatically (`teams.manager_id`).
- Re-running with the same list is safe: existing Auth users are
  fetched, not duplicated, and profile rows are upserted.
- The script signs in as Rohan to write the profile rows, so the
  `users` list **must include Rohan** (phone `9998851767`, role
  `admin`, team `null`) with his current password — otherwise the
  script refuses to run. (That is a property of the script, not a
  data rule: Rohan's row itself is upserted, not duplicated.)

## Adding a second admin

- `add-admin.js` — same STDIN pattern as above, for exactly one
  admin (see the header comment in the file). It also verifies the
  new admin can sign in.
- Or dashboard: Auth → Users → Add user (email
  `91<phone>@teamtask.in`, Auto Confirm ON), then SQL:
  `insert into public.profiles (id, name, phone, role, team_id)
   values ('<uid>', '<name>', '<phone>', 'admin', null);`

## Verify after adding

- Sign in as the new person once (phone + password): the app must
  open their role view with **empty** lists (no tasks, no
  attendance, no leave, no notifications). Any seeded row is a bug.
- Admin → Team screen: the person appears under their team (or
  under Admin, for an admin).
- Manager of a team: the Team screen shows them as the manager.
