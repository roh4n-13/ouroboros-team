-- Migration 20261215 — run ONCE in Supabase dashboard SQL Editor
-- (project "TeamTask Premium", ref qwzdvjnrqnajrrsiwpet).
-- Adds: (1) admin self-approval for leave/check-in/check-out requests,
-- (2) opt-in check-in reminder (push) with already-checked-in + leave skip.
-- Password reset by admin still needs a service-role Edge Function.

-- 1) Allow an Admin to decide their OWN requests (Rahul Sir).
--    Non-admin self-approval stays blocked.
drop policy if exists "leave_decide" on public.leave_requests;
create policy "leave_decide" on public.leave_requests
  for update to authenticated
  using (
    status = 'pending'
    and (
      public.is_admin()
      or ((team_id = public.current_profile_team()
           and public.current_profile_role() = 'manager')
          and user_id <> auth.uid())
    )
  )
  with check (
    status in ('approved', 'rejected')
    and decided_by = auth.uid()
    and (public.is_admin() or decided_by <> user_id)
  );
-- NOTE: apply the same pattern to checkin_requests / checkout_requests
-- decide policies after checking their live names in pg_policies:
--   select policyname, cmd from pg_policies
--   where tablename in ('checkin_requests','checkout_requests');

-- 2) Check-in reminder preference on profiles.
alter table public.profiles
  add column if not exists checkin_reminder_time time,
  add column if not exists checkin_reminder_sent_on date;

-- 3) Notification kind for the reminder.
alter table public.notifications drop constraint if exists notifications_kind_check;
alter table public.notifications add constraint notifications_kind_check
  check (kind in ('assigned','submitted','approved','rejected','deadline',
    'overdue','nudge','due_reminder','leave_requested','leave_approved',
    'leave_rejected','fix_requested','fix_resolved','checkin_requested',
    'checkin_approved','checkin_rejected','checkout_requested',
    'checkout_approved','checkout_rejected','announcement',
    'checkout_reminder','checkin_reminder'));

-- 4) Sender: opt-in only, at/after set time (IST), skip if already
--    checked in today or on approved leave, once per day.
create or replace function public.send_checkin_reminders()
returns void language plpgsql security definer as $fn$
declare
  r record;
  v_today date := (now() at time zone 'Asia/Kolkata')::date;
  v_now time := (now() at time zone 'Asia/Kolkata')::time;
begin
  for r in
    select p.id from public.profiles p
    where p.is_active
      and p.checkin_reminder_time is not null
      and v_now >= p.checkin_reminder_time
      and (p.checkin_reminder_sent_on is null or p.checkin_reminder_sent_on < v_today)
      and not exists (select 1 from public.attendance a
                      where a.user_id = p.id and a.work_date = v_today)
      and not exists (select 1 from public.leave_requests l
                      where l.user_id = p.id and l.status = 'approved'
                        and l.date_from <= v_today and l.date_to >= v_today)
  loop
    update public.profiles set checkin_reminder_sent_on = v_today where id = r.id;
    insert into public.notifications (user_id, kind, message)
    values (r.id, 'checkin_reminder', 'Please remember to check in');
  end loop;
end;
$fn$;

select cron.schedule('checkin-reminder-5min', '*/5 * * * *',
                     'select public.send_checkin_reminders()');
