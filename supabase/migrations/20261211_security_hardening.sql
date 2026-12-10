-- ============================================================================
-- Migration 20261211 — security hardening (Job: 2026-12-10, final polish).
--
-- RUN ONCE in the Supabase dashboard SQL Editor (project "TeamTask
-- Premium", ref qwzdvjnrqnajrrsiwpet). Do NOT run against any other
-- project. Safe to re-run: every policy is DROP IF EXISTS + CREATE,
-- every trigger is DROP IF EXISTS + CREATE, every function is
-- CREATE OR REPLACE. Nothing in this file deletes data or drops a
-- table/column.
--
-- LIVE BASELINE (verified 2026-12-10 ~23:47 IST, read-only dashboard
-- check): the live DB does NOT match the migration files in several
-- places. This file is written against the LIVE state, not the files:
--   * C-1 is already CLOSED live (see section 1) — the section below
--     only RECORDS the live fix as a migration, it does not re-fix it.
--   * H-1 live is tighter than the files in one way (members can only
--     notify themselves; no object binding at all) and the rewrite in
--     section 2 restores the legitimate member->approver flows while
--     binding every recipient. See section 2.
--   * H-4 is PARTIALLY mitigated live: attendance_insert_own already
--     requires work_date = today (Asia/Kolkata), so past/future date
--     fabrication is already blocked. The RPC + check-out guard in
--     section 13 are still the new parts.
--   * H-6 is PARTIALLY mitigated live: proofs read/upload are already
--     team-scoped via storage.foldername(name)[1]. Section 12 adds
--     the task-existence/role binding on read and the Admin bypass
--     on upload (a team-less Admin is locked out of proofs live).
--   * announcements_delete (table) is Admin-only live, but the app
--     shows a Delete button to the author (manager) too — a live bug
--     (see section 12). Fixed here.
--   * Auth settings are DELIBERATE and untouched: "Allow new users
--     to sign up" is ENABLED and "Confirm email" is DISABLED. Do NOT
--     disable sign-up — the in-app Add-member flow calls
--     auth.signUp, so disabling it would break adding members. The
--     open sign-up risk is contained by the live role-constrained
--     profile policies (self-registration only as member/manager).
--   * schema.sql in the working copy is a snapshot/demo file, NOT
--     the live schema. Its permissive policy text does not matter
--     while the live DB is correct; do NOT rewrite schema.sql.
--   * CRON: only ONE pg_cron job exists live (due-reminders-15min).
--     There is NO pg_cron job for the 30-day approved-photo
--     auto-delete, so that cleanup may not actually be running.
--     No job is created here — flagged as a follow-up.
--
-- APPLY ORDER: run sections 1-12 together (they are independent of
-- each other and of the app's current flows — each was checked against
-- the live index.html call sites). Section 13 (H-4) is DELIMITED at
-- the end: it is the HIGHEST-RISK change (it touches the live
-- check-in flow). Apply it SEPARATELY, after testing, and only
-- together with the matching client change that calls
-- check_in_secure() — the RPC alone changes nothing until the app
-- calls it, but the attendance trigger in the same block DOES affect
-- the current direct-insert flow.
--
-- What this adds:
--   C-1  profiles insert/update are Admin-only (closes self-registration
--        as admin / self-promotion). The in-app Add Member flow inserts
--        the profile row with the signed-in Admin's session, so it
--        keeps working.
--   H-1  notifications_insert is rewritten so every branch binds the
--        recipient (notifications.user_id) to the legitimate recipient
--        for that kind. The bare self-notify branch and the bare Admin
--        bypass are REMOVED. notifyUsers() never inserts for the
--        caller themselves, and the due-reminder Edge Function uses
--        the service_role key (bypasses RLS), so no legitimate flow
--        is lost. Kinds 'deadline' and 'due_reminder' have no client
--        insert path and are deliberately un-insertable via RLS.
--   H-2  tasks_update_guard trigger: non-admins may not change
--        ownership/identity fields, and may change status only along
--        the app's real transitions (assignee: assigned->in_progress,
--        in_progress->submitted, rejected->submitted; decider:
--        submitted->completed/rejected, any->completed for direct Done).
--        after_photo_required is NOT re-guarded here — it already has
--        its own trigger (trg_tasks_photo_required_guard, 20261128).
--   H-3  leave insert guard: forces status='pending',
--        decided_by/decided_at NULL. (No date check on purpose:
--        backdated sick leave — sick yesterday, applied today — is
--        a legitimate flow; approval is still gated by the
--        leave_decide RLS policy, so the manager sees the dates
--        and decides.)
--   H-5  submissions insert guard: forces decision='pending',
--        decided_at/reject_reason NULL.
--   M-2  request insert guards (checkin/checkout/fix): force
--        status='pending' and clear the decision fields.
--   M-3  checklist update guard: non-admin/non-manager may change
--        ONLY is_done.
--   M-5  decide/resolve guards: a decision update may not rewrite
--        user_id / team_id / dates / attendance_id.
--   M-6  tasks insert guard: a non-admin may only assign to a member
--        of the task's own team (Admins may assign cross-team).
--   M-8  comments update guard: non-admins may not change task_id.
--   M-9  notifications_update guard (non-admins: only is_read) and
--        submissions_update guard (only decision fields).
--   H-6  proofs storage: upload requires the first path segment to
--        be the caller's team (Admins exempt); read requires the
--        task to exist and the caller to be its assignee / team
--        member / Admin.
--   H-7  announcements storage: upload requires Manager/Admin AND
--        the first path segment to be the caller's own id; read
--        requires the object to be the photo of an announcement the
--        caller can see.
--   H-4  (section 13, delimited) SECURITY DEFINER check-in RPC that
--        verifies the 250 m geofence server-side + an attendance
--        guard trigger. APPLY SEPARATELY.
--
-- Deliberately NOT changed here (follow-ups, need a client change
-- or a product decision first):
--   M-1  profiles_read still lets any signed-in user read every
--        profile's name/phone. Fixing it needs a restricted view +
--        a client change; flagged as a follow-up, not done here.
--   M-7  is_active is still not checked inside the role helpers.
--        (The H-1 announcement branch checks p.is_active directly.)
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. C-1 — profiles insert / update (CLOSED live; recorded here).
--    LIVE STATE (pg_policies, 2026-12-10 ~23:47 IST): the 9 Dec 2026
--    dashboard fix is already in place and Admin count is 2 (no rogue
--    admin). The live policies are:
--      profiles_insert_own  — self-registration only as member/manager,
--        or Admin inserting any role.
--      profiles_update_admin — Admin-only update.
--      profiles_update_own  — a user may update only their own row and
--        may not change their own role or team.
--      profiles_delete      — Admin-only.
--    This section RE-CREATES those exact policies (DROP IF EXISTS +
--    CREATE with the LIVE names and definitions) so the fix exists as
--    a migration. It does NOT drop policies named profiles_insert /
--    profiles_update — those do not exist live. The in-app Add Member
--    flow inserts the profile row with the signed-in Admin's session
--    (sb, not the new user's session), so the Admin-only paths keep
--    it working.
--    NOTE: profiles_update_own below is reproduced from the live
--    policy as reported (role must equal the caller's current role;
--    team_id must equal the caller's current team). Before applying,
--    diff it against pg_policies — if the live text differs, keep
--    the live text.
-- ---------------------------------------------------------------------------
drop policy if exists "profiles_insert_own" on public.profiles;
create policy "profiles_insert_own" on public.profiles
  for insert to authenticated
  with check (
    (id = auth.uid() and role in ('member', 'manager'))
    or public.is_admin()
  );
drop policy if exists "profiles_update_admin" on public.profiles;
create policy "profiles_update_admin" on public.profiles
  for update to authenticated
  using (public.is_admin())
  with check (public.is_admin());
drop policy if exists "profiles_update_own" on public.profiles;
create policy "profiles_update_own" on public.profiles
  for update to authenticated
  using (id = auth.uid())
  with check (
    id = auth.uid()
    and role = (select role from public.profiles where id = auth.uid())
    and team_id is not distinct from
      (select team_id from public.profiles where id = auth.uid())
  );
drop policy if exists "profiles_delete" on public.profiles;
create policy "profiles_delete" on public.profiles
  for delete to authenticated using (public.is_admin());

-- ---------------------------------------------------------------------------
-- 2. H-1 — notifications_insert: every branch binds the recipient.
--    LIVE BASELINE (pg_policies, 2026-12-10 ~23:47 IST): the live
--    policy does NOT reference task_id / leave_request_id / etc. at
--    all — as reported, members can only notify themselves and
--    managers can notify anyone in their own team. That means the
--    audit's "any member can forge a notification to anyone" is NOT
--    true live — but it also means legitimate member->approver flows
--    (a member submitting a task notifies Admins/Managers; a member
--    requesting leave/check-in/check-out notifies the approvers) are
--    likely being SILENTLY BLOCKED live right now (notifyUsers() is
--    best-effort and swallows the error, so the action still
--    succeeds and only the notification is lost). This rewrite
--    RESTORES those flows while binding every recipient:
--    each branch below is kind-aware — the recipient
--    (notifications.user_id) must be the legitimate recipient for
--    that kind, and the caller (auth.uid()) must be the legitimate
--    sender. Every branch was checked against the notifyUsers() call
--    sites in index.html and the two direct inserts (Reminder ->
--    'overdue', Nudge -> 'nudge'). A notification that matches no
--    branch is rejected. Kinds 'deadline' and 'due_reminder' have no
--    client insert path by design (due_reminder comes from the Edge
--    Function with the service_role key, which bypasses RLS), so
--    they have no branch here.
-- ---------------------------------------------------------------------------
drop policy if exists "notifications_insert" on public.notifications;
create policy "notifications_insert" on public.notifications
  for insert to authenticated with check (
    -- Task assignment / move: the assigner (or an Admin / the team's
    -- Manager) notifies the task's assignee.
    (notifications.kind = 'assigned' and exists (
      select 1 from public.tasks t
      where t.id = notifications.task_id
        and notifications.user_id = t.assignee_id
        and (t.assigned_by_id = auth.uid()
             or public.is_admin()
             or (t.team_id = public.current_profile_team()
                 and public.current_profile_role() = 'manager'))
    ))
    -- Submission / resubmission: the assignee notifies the task's
    -- approvers (Admins + the team's Managers).
    or (notifications.kind = 'submitted' and exists (
      select 1 from public.tasks t
      where t.id = notifications.task_id
        and t.assignee_id = auth.uid()
        and exists (
          select 1 from public.profiles p
          where p.id = notifications.user_id
            and (p.role = 'admin'
                 or (p.role = 'manager' and p.team_id = t.team_id))
        )
    ))
    -- Task approval / rejection: a decider (Admin / own-team Manager)
    -- notifies the task's assignee. Never the assignee themselves.
    or (notifications.kind in ('approved', 'rejected') and exists (
      select 1 from public.tasks t
      where t.id = notifications.task_id
        and notifications.user_id = t.assignee_id
        and notifications.user_id <> auth.uid()
        and (public.is_admin()
             or (t.team_id = public.current_profile_team()
                 and public.current_profile_role() = 'manager'))
    ))
    -- Nudge / overdue reminder: an Admin (or the team's Manager)
    -- reminds the task's assignee. (Reminder button is Admin-only in
    -- the UI; the Nudge button sits on Inbox overdue cards.)
    or (notifications.kind in ('nudge', 'overdue') and exists (
      select 1 from public.tasks t
      where t.id = notifications.task_id
        and notifications.user_id = t.assignee_id
        and (public.is_admin()
             or (t.team_id = public.current_profile_team()
                 and public.current_profile_role() = 'manager'))
    ))
    -- Leave requested: the requester notifies the approvers
    -- (Admins + the team's Managers).
    or (notifications.kind = 'leave_requested' and exists (
      select 1 from public.leave_requests lr
      where lr.id = notifications.leave_request_id
        and lr.user_id = auth.uid()
        and exists (
          select 1 from public.profiles p
          where p.id = notifications.user_id
            and (p.role = 'admin'
                 or (p.role = 'manager' and p.team_id = lr.team_id))
        )
    ))
    -- Leave decided: a decider (Admin / own-team Manager) notifies
    -- the requester. Never the requester themselves.
    or (notifications.kind in ('leave_approved', 'leave_rejected') and exists (
      select 1 from public.leave_requests lr
      where lr.id = notifications.leave_request_id
        and notifications.user_id = lr.user_id
        and notifications.user_id <> auth.uid()
        and (public.is_admin()
             or (lr.team_id = public.current_profile_team()
                 and public.current_profile_role() = 'manager'))
    ))
    -- Fix requested: the requester notifies the approvers
    -- (Admins + the team's Managers, via the attendance row's team).
    or (notifications.kind = 'fix_requested' and exists (
      select 1 from public.attendance_fix_requests fr
      join public.attendance a on a.id = fr.attendance_id
      where fr.id = notifications.fix_request_id
        and fr.requested_by = auth.uid()
        and exists (
          select 1 from public.profiles p
          where p.id = notifications.user_id
            and (p.role = 'admin'
                 or (p.role = 'manager' and p.team_id = a.team_id))
        )
    ))
    -- Fix resolved: the Admin notifies the requester.
    -- (Fix resolution is Admin-only in the app and in RLS.)
    or (notifications.kind = 'fix_resolved' and exists (
      select 1 from public.attendance_fix_requests fr
      where fr.id = notifications.fix_request_id
        and notifications.user_id = fr.requested_by
        and public.is_admin()
    ))
    -- Check-in requested: the requester notifies the Admins.
    or (notifications.kind = 'checkin_requested'
        and exists (
          select 1 from public.profiles p
          where p.id = notifications.user_id and p.role = 'admin'
        )
        and exists (
          select 1 from public.checkin_requests cr
          where cr.id = notifications.checkin_request_id
            and cr.user_id = auth.uid()
        ))
    -- Check-out requested: the requester notifies the Admins.
    or (notifications.kind = 'checkout_requested'
        and exists (
          select 1 from public.profiles p
          where p.id = notifications.user_id and p.role = 'admin'
        )
        and exists (
          select 1 from public.checkout_requests cor
          where cor.id = notifications.checkout_request_id
            and cor.user_id = auth.uid()
        ))
    -- Check-in decided: the Admin notifies the requester.
    -- (Check-in decisions are Admin-only in the app and in RLS.)
    or (notifications.kind in ('checkin_approved', 'checkin_rejected') and exists (
      select 1 from public.checkin_requests cr
      where cr.id = notifications.checkin_request_id
        and notifications.user_id = cr.user_id
        and public.is_admin()
    ))
    -- Check-out decided: the Admin or the own-team Manager notifies
    -- the requester.
    or (notifications.kind in ('checkout_approved', 'checkout_rejected') and exists (
      select 1 from public.checkout_requests cor
      where cor.id = notifications.checkout_request_id
        and notifications.user_id = cor.user_id
        and (public.is_admin()
             or (cor.team_id = public.current_profile_team()
                 and public.current_profile_role() = 'manager'))
    ))
    -- Announcement: the author notifies the audience — active
    -- profiles of the team, or every active profile for an all-team
    -- post. (Matches announcementAudience() in index.html.)
    or (notifications.kind = 'announcement' and exists (
      select 1 from public.announcements an
      where an.id = notifications.announcement_id
        and an.author_id = auth.uid()
        and exists (
          select 1 from public.profiles p
          where p.id = notifications.user_id
            and p.is_active
            and (an.team_id is null or p.team_id = an.team_id)
        )
    ))
  );

-- ---------------------------------------------------------------------------
-- 3. H-2 — tasks_update_guard: column + status-transition guard.
--    ADAPTED from the audit draft: the audit's SQL referenced columns
--    that do not exist on public.tasks (user_id, assigned_by,
--    created_by) and forbade ALL non-admin status changes — but the
--    app legitimately changes status directly (assignee starts /
--    submits, decider approves / rejects / Marks Done). This version
--    uses the real columns (assignee_id, assigned_by_id) and allows
--    only the app's real transitions:
--      assignee: assigned->in_progress, in_progress->submitted,
--        rejected->submitted (resubmit).
--      decider (Admin / own-team Manager): submitted->completed,
--        submitted->rejected, any->completed (direct Mark Done).
--    Ownership/identity fields (team_id, assigned_by_id, title,
--    description, deadline, due_time, priority, created_at) are
--    never editable by non-admins. assignee_id may change only for
--    an Admin / own-team Manager (the Move flow). before_photo_path
--    may change only for an Admin / own-team Manager (set right
--    after task creation by the assigner). after_photo_required is
--    NOT guarded here — it already has its own trigger
--    (trg_tasks_photo_required_guard, migration 20261128).
--    updated_at is deliberately unchecked: set_updated_at() maintains
--    it on every update.
-- ---------------------------------------------------------------------------
create or replace function public.tasks_update_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  r text;
  t uuid;
begin
  if public.is_admin() then return new; end if;
  r := public.current_profile_role();
  t := public.current_profile_team();
  -- Identity / ownership fields are never editable by non-admins.
  if new.team_id is distinct from old.team_id
     or new.assigned_by_id is distinct from old.assigned_by_id
     or new.title is distinct from old.title
     or new.description is distinct from old.description
     or new.deadline is distinct from old.deadline
     or new.due_time is distinct from old.due_time
     or new.priority is distinct from old.priority
     or new.created_at is distinct from old.created_at
  then raise exception 'field not editable';
  end if;
  -- Re-assignment (Move flow) is Admin / own-team Manager only.
  if new.assignee_id is distinct from old.assignee_id
     and not (r = 'manager' and t = old.team_id)
  then raise exception 'assignee not editable';
  end if;
  -- before_photo_path is set by the assigner at creation time only.
  if new.before_photo_path is distinct from old.before_photo_path
     and not (r = 'manager' and t = old.team_id)
  then raise exception 'before_photo_path not editable';
  end if;
  -- Status transitions, exactly the app's real flow.
  if new.status is distinct from old.status then
    if r = 'manager' and t = old.team_id then
      if not ((old.status = 'submitted' and new.status in ('completed', 'rejected'))
              or new.status = 'completed') then
        raise exception 'status transition not allowed';
      end if;
    elsif old.assignee_id = auth.uid() then
      if not ((old.status = 'assigned' and new.status = 'in_progress')
              or (old.status = 'in_progress' and new.status = 'submitted')
              or (old.status = 'rejected' and new.status = 'submitted')) then
        raise exception 'status transition not allowed';
      end if;
    else
      raise exception 'status not editable';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists tasks_update_guard on public.tasks;
create trigger tasks_update_guard
  before update on public.tasks
  for each row execute function public.tasks_update_guard();

-- ---------------------------------------------------------------------------
-- 4. H-3 — leave insert guard: a request is born pending, with no
--    decision attached. No date check: backdated sick leave is a
--    legitimate flow and the manager still decides on the dates.
-- ---------------------------------------------------------------------------
create or replace function public.trg_leave_insert_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  new.status := 'pending';
  new.decided_by := null;
  new.decided_at := null;
  new.reject_reason := null;
  return new;
end;
$$;

drop trigger if exists trg_leave_insert_guard on public.leave_requests;
create trigger trg_leave_insert_guard
  before insert on public.leave_requests
  for each row execute function public.trg_leave_insert_guard();

-- ---------------------------------------------------------------------------
-- 5. H-5 — submissions insert guard: a submission is born pending,
--    with no decision attached.
-- ---------------------------------------------------------------------------
create or replace function public.trg_submissions_insert_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  new.decision := 'pending';
  new.decided_at := null;
  new.reject_reason := null;
  return new;
end;
$$;

drop trigger if exists trg_submissions_insert_guard on public.submissions;
create trigger trg_submissions_insert_guard
  before insert on public.submissions
  for each row execute function public.trg_submissions_insert_guard();

-- ---------------------------------------------------------------------------
-- 6. M-2 — request insert guards: a request is born pending, with no
--    decision attached. (Live checkin/checkout insert policies already
--    require work_date = today and, for check-out, an open attendance
--    row — those stay; this only forces the status/decision fields.)
-- ---------------------------------------------------------------------------
create or replace function public.trg_checkinreq_insert_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  new.status := 'pending';
  new.decided_by := null;
  new.decided_at := null;
  return new;
end;
$$;

drop trigger if exists trg_checkinreq_insert_guard on public.checkin_requests;
create trigger trg_checkinreq_insert_guard
  before insert on public.checkin_requests
  for each row execute function public.trg_checkinreq_insert_guard();

create or replace function public.trg_checkoutreq_insert_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  new.status := 'pending';
  new.decided_by := null;
  new.decided_at := null;
  return new;
end;
$$;

drop trigger if exists trg_checkoutreq_insert_guard on public.checkout_requests;
create trigger trg_checkoutreq_insert_guard
  before insert on public.checkout_requests
  for each row execute function public.trg_checkoutreq_insert_guard();

create or replace function public.trg_fixreq_insert_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  new.status := 'pending';
  new.resolved_by := null;
  new.resolved_at := null;
  return new;
end;
$$;

drop trigger if exists trg_fixreq_insert_guard on public.attendance_fix_requests;
create trigger trg_fixreq_insert_guard
  before insert on public.attendance_fix_requests
  for each row execute function public.trg_fixreq_insert_guard();

-- ---------------------------------------------------------------------------
-- 7. M-3 — checklist update guard: anyone who can read the task may
--    tick/untick (is_done), but only an Admin or the task's own-team
--    Manager may change the item itself (text / position / task).
-- ---------------------------------------------------------------------------
create or replace function public.trg_checklist_update_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_team uuid;
begin
  if public.is_admin() then return new; end if;
  select team_id into v_team from public.tasks where id = old.task_id;
  if public.current_profile_role() = 'manager'
     and v_team = public.current_profile_team() then
    return new;
  end if;
  if new.task_id is distinct from old.task_id
     or new.text is distinct from old.text
     or new.position is distinct from old.position
     or new.created_by is distinct from old.created_by
     or new.created_at is distinct from old.created_at
  then raise exception 'only is_done may change';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_checklist_update_guard on public.task_checklist_items;
create trigger trg_checklist_update_guard
  before update on public.task_checklist_items
  for each row execute function public.trg_checklist_update_guard();

-- ---------------------------------------------------------------------------
-- 8. M-5 — decide / resolve guards: a decision update may change only
--    the decision fields. It may NOT rewrite who asked, which team,
--    which dates, or which attendance row the request belongs to.
--    Admins bypass (they may fix data directly); the decide RLS
--    policies still decide WHO may decide. The approve/reject RPCs
--    only touch the allowed columns, so they are unaffected.
-- ---------------------------------------------------------------------------
create or replace function public.trg_leave_decide_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if public.is_admin() then return new; end if;
  if new.user_id is distinct from old.user_id
     or new.team_id is distinct from old.team_id
     or new.date_from is distinct from old.date_from
     or new.date_to is distinct from old.date_to
     or new.type is distinct from old.type
     or new.reason is distinct from old.reason
     or new.created_at is distinct from old.created_at
  then raise exception 'only the decision fields may change';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_leave_decide_guard on public.leave_requests;
create trigger trg_leave_decide_guard
  before update on public.leave_requests
  for each row execute function public.trg_leave_decide_guard();

create or replace function public.trg_checkinreq_decide_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if public.is_admin() then return new; end if;
  if new.user_id is distinct from old.user_id
     or new.team_id is distinct from old.team_id
     or new.work_date is distinct from old.work_date
     or new.note is distinct from old.note
     or new.latitude is distinct from old.latitude
     or new.longitude is distinct from old.longitude
     or new.distance_m is distinct from old.distance_m
     or new.accuracy_m is distinct from old.accuracy_m
     or new.requested_at is distinct from old.requested_at
     or new.created_at is distinct from old.created_at
  then raise exception 'only the decision fields may change';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_checkinreq_decide_guard on public.checkin_requests;
create trigger trg_checkinreq_decide_guard
  before update on public.checkin_requests
  for each row execute function public.trg_checkinreq_decide_guard();

create or replace function public.trg_checkoutreq_decide_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if public.is_admin() then return new; end if;
  if new.user_id is distinct from old.user_id
     or new.team_id is distinct from old.team_id
     or new.work_date is distinct from old.work_date
     or new.note is distinct from old.note
     or new.latitude is distinct from old.latitude
     or new.longitude is distinct from old.longitude
     or new.distance_m is distinct from old.distance_m
     or new.accuracy_m is distinct from old.accuracy_m
     or new.requested_at is distinct from old.requested_at
     or new.created_at is distinct from old.created_at
  then raise exception 'only the decision fields may change';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_checkoutreq_decide_guard on public.checkout_requests;
create trigger trg_checkoutreq_decide_guard
  before update on public.checkout_requests
  for each row execute function public.trg_checkoutreq_decide_guard();

create or replace function public.trg_fixreq_resolve_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if public.is_admin() then return new; end if;
  if new.attendance_id is distinct from old.attendance_id
     or new.requested_by is distinct from old.requested_by
     or new.created_at is distinct from old.created_at
  then raise exception 'only the resolution fields may change';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_fixreq_resolve_guard on public.attendance_fix_requests;
create trigger trg_fixreq_resolve_guard
  before update on public.attendance_fix_requests
  for each row execute function public.trg_fixreq_resolve_guard();

-- ---------------------------------------------------------------------------
-- 9. M-6 — tasks insert guard: a non-admin may only assign a task to
--    a member of the task's own team. Admins may assign cross-team
--    (the Admin UI offers members per team; the bypass exists so a
--    cross-team assignment by an Admin is never blocked by this
--    trigger). A team-less profile (e.g. an Admin with no team) can
--    only be assigned by an Admin.
-- ---------------------------------------------------------------------------
create or replace function public.trg_tasks_insert_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_team uuid;
begin
  if public.is_admin() then return new; end if;
  select team_id into v_team from public.profiles where id = new.assignee_id;
  if v_team is distinct from new.team_id then
    raise exception 'assignee must belong to the task team';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_tasks_insert_guard on public.tasks;
create trigger trg_tasks_insert_guard
  before insert on public.tasks
  for each row execute function public.trg_tasks_insert_guard();

-- ---------------------------------------------------------------------------
-- 10. M-8 — comments update guard: non-admins may edit the body of
--     their own comment, but may not move it to another task (or
--     re-attribute it). (The app does not use task_comments today;
--     this is a backstop for the table's RLS.)
-- ---------------------------------------------------------------------------
create or replace function public.trg_comments_update_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if public.is_admin() then return new; end if;
  if new.task_id is distinct from old.task_id
     or new.author_id is distinct from old.author_id
     or new.created_at is distinct from old.created_at
  then raise exception 'only the comment body may change';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_comments_update_guard on public.task_comments;
create trigger trg_comments_update_guard
  before update on public.task_comments
  for each row execute function public.trg_comments_update_guard();

-- ---------------------------------------------------------------------------
-- 11. M-9 — notifications_update + submissions_update guards.
--     Notifications: the app's only update is Mark-all-read
--     ({is_read:true}); non-admins may change NOTHING else.
--     Submissions: the app's decide updates set only decision /
--     reject_reason / decided_at. Non-admins may change NOTHING else.
--     (There is NO decided_by column on submissions — the app never
--     writes one — so the guard covers decision / decided_at /
--     reject_reason only.)
-- ---------------------------------------------------------------------------
create or replace function public.trg_notifications_update_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if public.is_admin() then return new; end if;
  if new.user_id is distinct from old.user_id
     or new.kind is distinct from old.kind
     or new.task_id is distinct from old.task_id
     or new.leave_request_id is distinct from old.leave_request_id
     or new.fix_request_id is distinct from old.fix_request_id
     or new.checkin_request_id is distinct from old.checkin_request_id
     or new.checkout_request_id is distinct from old.checkout_request_id
     or new.announcement_id is distinct from old.announcement_id
     or new.message is distinct from old.message
     or new.created_at is distinct from old.created_at
  then raise exception 'only is_read may change';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_notifications_update_guard on public.notifications;
create trigger trg_notifications_update_guard
  before update on public.notifications
  for each row execute function public.trg_notifications_update_guard();

create or replace function public.trg_submissions_update_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if public.is_admin() then return new; end if;
  if new.task_id is distinct from old.task_id
     or new.submitted_by is distinct from old.submitted_by
     or new.note is distinct from old.note
     or new.photo_paths is distinct from old.photo_paths
     or new.submitted_at is distinct from old.submitted_at
  then raise exception 'only the decision fields may change';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_submissions_update_guard on public.submissions;
create trigger trg_submissions_update_guard
  before update on public.submissions
  for each row execute function public.trg_submissions_update_guard();

-- ---------------------------------------------------------------------------
-- 12. H-6 + H-7 — path-scoped storage policies, plus the
--     announcements_delete table-policy fix (live bug).
--
--     H-6 proofs (LIVE: already team-scoped via
--     storage.foldername(name)[1] = current_profile_team(), so
--     cross-team access is already blocked; what this adds is the
--     task-existence + role binding on read, and the Admin bypass
--     on upload — a team-less Admin is locked out of proofs live):
--       upload: first path segment must be the caller's team
--         (app paths are <team_id>/<task_id>/...), Admins exempt.
--       read: the second path segment must be a real task id, and
--         the caller must be its assignee, a member of its team,
--         or an Admin. The comparison is done as TEXT (t.id::text)
--         so a non-conforming path can never raise a cast error.
--       delete: unchanged (Admin-only, proofs_admin_delete).
--     H-7 announcements:
--       upload: Manager/Admin AND the first path segment must be
--         the caller's own id (app paths are
--         <author_id>/<announcement_id>.jpg).
--       read: the object must be the photo of an announcement the
--         caller can see (all-team, own team, or Admin).
--       delete (storage): unchanged — Admin, or the author (first
--         path segment = caller).
--     announcements_delete (TABLE policy) — LIVE BUG FIX: live it is
--     is_admin() ONLY, but the app shows a Delete button to the
--     author (renderAnnouncements: canManage = admin OR author).
--     A manager author tapping Delete gets a 403 on the row delete
--     AFTER the photo was already removed — a half-deleted
--     announcement with a broken image. The fix below restores the
--     files' author-or-admin rule. (Pin/unpin is unaffected: it
--     goes through the set_announcement_pinned RPC.)
-- ---------------------------------------------------------------------------
drop policy if exists "proofs_upload" on storage.objects;
create policy "proofs_upload" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'proofs'
    and (public.is_admin()
         or exists (select 1 from public.profiles p
                    where p.id = auth.uid()
                      and p.team_id::text = split_part(name, '/', 1))));

drop policy if exists "proofs_read" on storage.objects;
create policy "proofs_read" on storage.objects
  for select to authenticated
  using (bucket_id = 'proofs'
    and exists (select 1 from public.tasks t
                where t.id::text = split_part(name, '/', 2)
                  and (public.is_admin()
                       or t.team_id = public.current_profile_team()
                       or t.assignee_id = auth.uid())));

drop policy if exists "announcements_upload" on storage.objects;
create policy "announcements_upload" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'announcements'
    and (public.is_admin()
         or public.current_profile_role() = 'manager')
    and split_part(name, '/', 1) = auth.uid()::text);

drop policy if exists "announcements_read" on storage.objects;
create policy "announcements_read" on storage.objects
  for select to authenticated
  using (bucket_id = 'announcements'
    and exists (select 1 from public.announcements a
                where a.image_path = name
                  and (a.team_id is null
                       or public.is_admin()
                       or a.team_id = public.current_profile_team())));

drop policy if exists "announcements_delete" on public.announcements;
create policy "announcements_delete" on public.announcements
  for delete to authenticated using (
    author_id = auth.uid()
    or public.is_admin()
  );

-- END OF SECTIONS 1-12. Section 13 (H-4) follows, DELIMITED.

-- ============================================================================
-- 13. H-4 — HIGHEST RISK — APPLY SEPARATELY, AFTER TESTING.
--     DO NOT run this block together with sections 1-12.
--     ------------------------------------------------------------------
--     What it does:
--       (a) Adds check_in_lat / check_in_lng / check_in_distance_m
--           columns to public.attendance (the table stores no
--           location today).
--       (b) Adds check_in_secure(p_lat, p_lng): a SECURITY DEFINER
--           RPC that verifies the 250 m geofence against
--           centre_settings SERVER-SIDE and inserts today's
--           attendance row with the coordinates + distance stored.
--           Returns the row (the existing row if already checked
--           in — idempotent, like check_in_for).
--       (c) Adds trg_attendance_guard: for non-admins, an attendance
--           row may only be created for TODAY (Asia/Kolkata) and
--           only for themselves or (manager) their own-team member;
--           on update only check_out_at may change, and it must not
--           be before check_in_at.
--     LIVE MITIGATION (2026-12-10 ~23:47 IST): attendance_insert_own
--     already requires work_date = today (Asia/Kolkata), so past /
--     future date fabrication is ALREADY blocked live — do not
--     present it as an open hole. The new parts here are the
--     server-side geofence check, the stored coordinates, the
--     check_out_at >= check_in_at rule, and the update column guard.
--     WHY HIGH RISK: the trigger fires on EVERY attendance write,
--     including the existing check_in_for / check_out_for RPCs and
--     the approve_checkin_request / approve_checkout_request RPCs.
--     It was written to pass all of those (Admin bypass; manager
--     check-in/out of own-team members allowed; RPCs only touch
--     allowed columns), but a mistake here blocks check-in for the
--     whole centre. TEST on a copy first: self check-in, manager
--     check-in/out for a teammate, admin check-in/out for anyone,
--     approve a check-in request, approve a check-out request,
--     member check-out, admin fix of a missed check-out.
--     The RPC alone changes nothing until the app calls it: the
--     client change (doSelfCheckIn -> rpc("check_in_secure")) is a
--     SEPARATE step and is NOT in this file.
--     Existing check_in_for / check_out_for RPCs are NOT changed.
-- ============================================================================

alter table public.attendance
  add column if not exists check_in_lat double precision,
  add column if not exists check_in_lng double precision,
  add column if not exists check_in_distance_m integer;

create or replace function public.check_in_secure(p_lat double precision, p_lng double precision)
returns public.attendance
language plpgsql
security definer
set search_path = public
as $$
declare
  v_centre public.centre_settings;
  v_dist_m double precision;
  v_today date := (now() at time zone 'Asia/Kolkata')::date;
  v_row public.attendance;
begin
  if p_lat is null or p_lng is null
     or p_lat < -90 or p_lat > 90
     or p_lng < -180 or p_lng > 180 then
    raise exception 'Invalid location';
  end if;
  select * into v_centre from public.centre_settings
    where id = '00000000-0000-0000-0000-000000000001';
  if v_centre is null then
    raise exception 'Centre location not configured';
  end if;
  -- Haversine distance in metres.
  v_dist_m := 6371000 * 2 * asin(sqrt(
      power(sin(radians((p_lat - v_centre.lat) / 2)), 2)
      + cos(radians(v_centre.lat)) * cos(radians(p_lat))
        * power(sin(radians((p_lng - v_centre.lng) / 2)), 2)));
  if v_dist_m > v_centre.radius_m then
    raise exception 'Outside the centre area';
  end if;
  insert into public.attendance
    (user_id, organisation_id, team_id, work_date, check_in_at,
     check_in_lat, check_in_lng, check_in_distance_m)
  values
    (auth.uid(), '00000000-0000-0000-0000-000000000001',
     public.current_profile_team(), v_today, now(),
     p_lat, p_lng, v_dist_m::integer)
  on conflict (user_id, work_date) do nothing
  returning * into v_row;
  if v_row is null then
    select * into v_row from public.attendance
    where user_id = auth.uid() and work_date = v_today;
  end if;
  return v_row;
end;
$$;

grant execute on function public.check_in_secure(double precision, double precision) to authenticated;

create or replace function public.trg_attendance_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_today date := (now() at time zone 'Asia/Kolkata')::date;
begin
  if public.is_admin() then return new; end if;
  if tg_op = 'INSERT' then
    -- Date fabrication is already blocked live by the
    -- attendance_insert_own policy (work_date = today); this is a
    -- backstop so the rule survives a policy change.
    if new.work_date is distinct from v_today then
      raise exception 'Attendance can only be created for today';
    end if;
    if new.user_id <> auth.uid()
       and not (public.current_profile_role() = 'manager'
                and exists (select 1 from public.profiles p
                            where p.id = new.user_id
                              and p.team_id = public.current_profile_team())) then
      raise exception 'Cannot check in for someone else';
    end if;
  end if;
  if tg_op = 'UPDATE' then
    -- Only the check-out may change on an existing row.
    if new.user_id is distinct from old.user_id
       or new.work_date is distinct from old.work_date
       or new.check_in_at is distinct from old.check_in_at
       or new.team_id is distinct from old.team_id
       or new.organisation_id is distinct from old.organisation_id
    then raise exception 'only check-out may change';
    end if;
  end if;
  if new.check_out_at is not null and new.check_in_at is not null
     and new.check_out_at < new.check_in_at then
    raise exception 'Check-out cannot be before check-in';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_attendance_guard on public.attendance;
create trigger trg_attendance_guard
  before insert or update on public.attendance
  for each row execute function public.trg_attendance_guard();

-- END OF MIGRATION 20261211.
