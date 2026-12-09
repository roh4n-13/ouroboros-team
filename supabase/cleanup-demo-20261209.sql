-- ============================================================================
-- TeamTask Premium — DEMO CLEANUP (run in the Supabase dashboard SQL
-- Editor, project "TeamTask Premium", ref qwzdvjnrqnajrrsiwpet).
--
-- Run AFTER the migration 20261209_four_features.sql (order between
-- the two does not matter — they touch different tables).
--
-- WHAT THIS DELETES (all verified live on 2026-12-09 ~16:20 IST):
--   * The 10 demo Auth users below (Disha, Meera, Arjun, Kavya,
--     Rohit, Sneha, Vikram, Ananya, Karan, Divya). Deleting the
--     Auth user cascades: their profiles row, their task_snoozes,
--     push_subscriptions, leave_requests, fix requests and
--     notifications; teams.manager_id is set to NULL for the 4
--     demo managers (Art/Cafe Table/Theatre/Team 4 will have no
--     manager until Rohan adds real managers in the app).
--   * The throwaway "Test Member" Auth user (919000000099@teamtask.in)
--     — created by Nova on 2026-12-09 to verify the in-app Add
--     member flow end-to-end (signUp + profile insert + sign-in).
--     It is NOT a real user; delete it here.
--   * Rohan's 3 TEST attendance rows, BY ID (not by user — a new
--     real check-in made after this list was written must survive):
--       2026-11-22 (in 19:09 / out 19:11 UTC)
--       2026-12-05 (in 15:50 / out 15:51 UTC)
--       2026-12-09 (in 10:15 / out 10:15 UTC — 7 seconds)
--
-- WHAT IS ALREADY DONE (by Nova via the API, 2026-12-09):
--   * All 8 demo tasks deleted ("Hello" x2, "Photo test Nova 12:35",
--     "Reminder test Nova 12:57", "Reminder test Nova 13:50",
--     "After photo", "Img", "hii"). Their cascades already removed:
--     4 submissions, 15 notifications, 24 activity rows, all
--     checklist items, all due_reminders_sent rows for those tasks.
--   * All 4 proof photos deleted from the `proofs` Storage bucket
--     (2 from "Photo test Nova 12:35", 2 from "Hello"). Bucket empty.
--   * Rahul Sir's second-admin account CREATED and sign-in verified
--     (919879193957@teamtask.in, role admin). It is NOT in any
--     delete list below.
--
-- WHAT THIS NEVER TOUCHES:
--   * Rohan's admin login (919998851767@teamtask.in, id
--     f95bd8da-63ff-4c98-8fd2-01259b08bb37) — NOT in any list.
--   * Rahul Sir's admin login (919879193957@teamtask.in, id
--     d0acb340-1631-479e-adcc-54e00f92ab11) — NOT in any list.
--   * The 4 teams, the organisation row, centre_settings,
--     checkin_requests (both from the new migration).
-- ============================================================================

-- BEFORE counts (expect: profiles 13, attendance 3, tasks 0)
select 'profiles' as t, count(*) from public.profiles;
select 'attendance' as t, count(*) from public.attendance;
select 'tasks' as t, count(*) from public.tasks;
select 'auth_users' as t, count(*) from auth.users;

begin;

-- 1. Demo + throwaway Auth users (cascades handle their profiles
--    and all their dependent rows).
delete from auth.users where email in (
  '919000000011@teamtask.in', -- Disha (Art manager)
  '919000000012@teamtask.in', -- Meera Shah (Cafe Table manager)
  '919000000013@teamtask.in', -- Arjun Desai (Theatre manager)
  '919000000014@teamtask.in', -- Kavya Nair (Team 4 manager)
  '919000000015@teamtask.in', -- Rohit Verma
  '919000000016@teamtask.in', -- Sneha Iyer
  '919000000017@teamtask.in', -- Vikram Singh
  '919000000018@teamtask.in', -- Ananya Gupta
  '919000000019@teamtask.in', -- Karan Mehta
  '919000000020@teamtask.in', -- Divya Reddy
  '919000000099@teamtask.in'  -- throwaway "Test Member" (Nova's flow test)
);

-- 2. Rohan's 3 TEST attendance rows, by id only.
delete from public.attendance where id in (
  '638c6c13-72ae-4c74-ace0-0b009a9b944d', -- 2026-11-22
  'b41989f9-a41f-4dca-ac12-daa0d223d88f', -- 2026-12-05
  '4984c654-4ce4-40d0-b97a-7b4e258af82a'  -- 2026-12-09
);

commit;

-- AFTER counts (expect: profiles 2, attendance 0, tasks 0,
-- auth_users 2). The two remaining profiles must be Rohan Makwana
-- (admin) and Rahul Sir (admin).
select 'profiles' as t, count(*) from public.profiles;
select id, name, phone, role, team_id from public.profiles order by name;
select 'attendance' as t, count(*) from public.attendance;
select 'tasks' as t, count(*) from public.tasks;
select 'auth_users' as t, count(*) from auth.users;
select id, name, manager_id from public.teams order by name;
-- NOTE: all four teams will show manager_id NULL after this run —
-- expected. Rohan adds the real managers from the app (Add member,
-- role Manager), which sets teams.manager_id again.
