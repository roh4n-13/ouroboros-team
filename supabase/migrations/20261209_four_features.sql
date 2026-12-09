-- ============================================================================
-- Migration 20261209 — four features (Job: 2026-12-09).
--
-- RUN ONCE in the Supabase dashboard SQL Editor (project "TeamTask
-- Premium", ref qwzdvjnrqnajrrsiwpet). Do NOT run against any other
-- project. Safe to re-run: every statement below is IF NOT EXISTS /
-- IF EXISTS guarded.
--
-- What this adds:
--   1. public.centre_settings — the geofence pin for location-based
--      check-in. ONE row (id = the fixed org id): lat/lng of Ouroboros
--      Art Hub + radius in metres. Seeded with the street-level
--      geocode of Iskcon Cross Road (23.0275, 72.50778) and radius
--      250 m (Rohan, 2026-12-09). The point is APPROXIMATE (street
--      match, not the building) — confirm on site and update the row
--      (Admin-only UI on the Attendance screen, or SQL below).
--   2. public.checkin_requests — out-of-area check-in requests.
--      A member outside the geofence (or whose location could not be
--      read) asks the Admin to check them in; the Admin approves
--      (attendance row is created for the request's work_date) or
--      rejects. Approved by the SECURITY DEFINER RPCs below so the
--      decision and the attendance write happen atomically.
--   3. Notifications: 'checkin_requested' / 'checkin_approved' /
--      'checkin_rejected' added to the kind CHECK, plus a
--      checkin_request_id column + FK (mirrors leave_request_id /
--      fix_request_id).
--   4. Realtime: checkin_requests + centre_settings added to the
--      supabase_realtime publication, so the Admin queue updates live.
--
-- What this deliberately does NOT change:
--   * Roles: NO change. profiles.role already allows several rows
--     with role='admin' — a second admin needs no schema change.
--     (Rahul Sir's account is created by add-admin.js / the in-app
--     Add member flow, not by this file.)
--   * No user rows are created or deleted here. The demo-account
--     cleanup is a separate, explicit step (see the cleanup SQL in
--     the delivery report — never fold it into a migration).
--   * Mark Done, due reminders, PWA: untouched.
--
-- ORDER: run this migration BEFORE deploying the matching index.html
-- (the app selects checkin_requests + centre_settings on load).
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. centre_settings — one row, the geofence pin.
-- ---------------------------------------------------------------------------
create table if not exists public.centre_settings (
  id uuid primary key default '00000000-0000-0000-0000-000000000001',
  name text not null default 'Ouroboros Art Hub',
  address text not null default 'Maruti 360 Lane, opp. Bellagio, off Iskcon Cross Road, Sanidhya, Ahmedabad, Gujarat 380015',
  lat double precision not null,
  lng double precision not null,
  radius_m integer not null default 250 check (radius_m > 0),
  updated_at timestamptz not null default now(),
  updated_by uuid references public.profiles (id) on delete set null
);

alter table public.centre_settings enable row level security;

drop policy if exists "centre_settings_read" on public.centre_settings;
create policy "centre_settings_read" on public.centre_settings
  for select to authenticated using (true);

drop policy if exists "centre_settings_admin_write" on public.centre_settings;
create policy "centre_settings_admin_write" on public.centre_settings
  for all to authenticated using (public.is_admin());

grant select on public.centre_settings to authenticated;
grant insert, update, delete on public.centre_settings to authenticated;

-- Seed: street-level geocode of Iskcon Cross Road, Ahmedabad
-- (23.0275, 72.50778), radius 250 m (Rohan, 2026-12-09).
-- APPROXIMATE — the geocoder matched the street, not the building.
-- Confirm on site (stand at the centre, take the phone GPS point)
-- and update lat/lng via the Admin UI or:
--   update public.centre_settings
--   set lat = <exact>, lng = <exact>, updated_at = now()
--   where id = '00000000-0000-0000-0000-000000000001';
insert into public.centre_settings (id, name, address, lat, lng, radius_m)
values ('00000000-0000-0000-0000-000000000001',
        'Ouroboros Art Hub',
        'Maruti 360 Lane, opp. Bellagio, off Iskcon Cross Road, Sanidhya, Ahmedabad, Gujarat 380015',
        23.0275, 72.50778, 250)
on conflict (id) do nothing;
-- NOTE: DO NOTHING on conflict is deliberate. If the pin was already
-- corrected on site (exact GPS), re-running this migration must NOT
-- overwrite it with the approximate geocode. To change the pin
-- later, update the row (Admin UI, or the SQL in the comment above).

-- ---------------------------------------------------------------------------
-- 2. checkin_requests — out-of-area check-in requests.
-- ---------------------------------------------------------------------------
create table if not exists public.checkin_requests (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles (id) on delete cascade,
  team_id uuid references public.teams (id) on delete set null,
  work_date date not null,
  status text not null default 'pending'
    check (status in ('pending', 'approved', 'rejected')),
  note text not null default '',
  latitude double precision,
  longitude double precision,
  distance_m integer,
  accuracy_m integer,
  requested_at timestamptz not null default now(),
  decided_by uuid references public.profiles (id) on delete set null,
  decided_at timestamptz,
  created_at timestamptz not null default now(),
  unique (user_id, work_date, status)
  -- NOTE: unique(user_id, work_date, status) allows at most one
  -- 'pending' row per user per day (and one approved / one rejected).
  -- The app also checks client-side before opening the request sheet.
);

alter table public.checkin_requests enable row level security;

-- Read: the requester, the Admin (all), or the own-team Manager.
drop policy if exists "checkinreq_select" on public.checkin_requests;
create policy "checkinreq_select" on public.checkin_requests
  for select to authenticated using (
    user_id = auth.uid()
    or public.is_admin()
    or (team_id = public.current_profile_team()
        and public.current_profile_role() = 'manager')
  );

-- Insert: the member themselves, for today, only while they have no
-- attendance row for today (a checked-in member never requests).
drop policy if exists "checkinreq_insert" on public.checkin_requests;
create policy "checkinreq_insert" on public.checkin_requests
  for insert to authenticated with check (
    user_id = auth.uid()
    and work_date = (now() at time zone 'Asia/Kolkata')::date
    and not exists (
      select 1 from public.attendance a
      where a.user_id = auth.uid() and a.work_date = (now() at time zone 'Asia/Kolkata')::date
    )
  );

-- Decide (update status/decided_by/decided_at): Admin only, and never
-- the requester themselves. The app decides through the RPCs below;
-- this policy is the backstop if anyone calls the table directly.
drop policy if exists "checkinreq_decide" on public.checkin_requests;
create policy "checkinreq_decide" on public.checkin_requests
  for update to authenticated
  using (
    status = 'pending'
    and public.is_admin()
    and user_id <> auth.uid()
  )
  with check (
    status in ('approved', 'rejected')
    and decided_by = auth.uid()
    and decided_by <> user_id
  );

-- No DELETE policy: request history stays (a request is never erased).
grant select, insert, update on public.checkin_requests to authenticated;

create index if not exists idx_checkinreq_user_date
  on public.checkin_requests (user_id, work_date);
create index if not exists idx_checkinreq_status
  on public.checkin_requests (status, created_at desc);

-- ---------------------------------------------------------------------------
-- Approve / reject RPCs (SECURITY DEFINER).
-- approve_checkin_request: Admin only, request must be pending.
-- Creates the attendance row for the request's work_date (check-in
-- time = approval time, Asia/Kolkata "today" is NOT assumed — the
-- request's own work_date is used, so a next-day approval still
-- records the right day), then marks the request approved.
-- If the member checked in by another path meanwhile, the insert
-- is a no-op (unique user+date) and the request is still approved.
-- reject_checkin_request: Admin only, request must be pending.
-- ---------------------------------------------------------------------------
create or replace function public.approve_checkin_request(p_request_id uuid)
returns public.checkin_requests
language plpgsql
security definer
set search_path = public
as $$
declare
  v_req public.checkin_requests;
  v_team uuid;
begin
  select * into v_req from public.checkin_requests where id = p_request_id;
  if v_req is null then
    raise exception 'Check-in request not found';
  end if;
  if v_req.status <> 'pending' then
    raise exception 'Check-in request is no longer pending';
  end if;
  if not public.is_admin() then
    raise exception 'Only an Admin can approve a check-in request';
  end if;
  if v_req.user_id = auth.uid() then
    raise exception 'You cannot approve your own check-in request';
  end if;

  select team_id into v_team from public.profiles where id = v_req.user_id;

  insert into public.attendance (user_id, organisation_id, team_id, work_date, check_in_at)
  values (v_req.user_id, '00000000-0000-0000-0000-000000000001', v_team, v_req.work_date, now())
  on conflict (user_id, work_date) do nothing;

  update public.checkin_requests
  set status = 'approved', decided_by = auth.uid(), decided_at = now()
  where id = p_request_id
  returning * into v_req;
  return v_req;
end;
$$;

create or replace function public.reject_checkin_request(p_request_id uuid)
returns public.checkin_requests
language plpgsql
security definer
set search_path = public
as $$
declare
  v_req public.checkin_requests;
begin
  select * into v_req from public.checkin_requests where id = p_request_id;
  if v_req is null then
    raise exception 'Check-in request not found';
  end if;
  if v_req.status <> 'pending' then
    raise exception 'Check-in request is no longer pending';
  end if;
  if not public.is_admin() then
    raise exception 'Only an Admin can reject a check-in request';
  end if;
  if v_req.user_id = auth.uid() then
    raise exception 'You cannot reject your own check-in request';
  end if;

  update public.checkin_requests
  set status = 'rejected', decided_by = auth.uid(), decided_at = now()
  where id = p_request_id
  returning * into v_req;
  return v_req;
end;
$$;

grant execute on function public.approve_checkin_request(uuid) to authenticated;
grant execute on function public.reject_checkin_request(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- 3. Notifications: new kinds + checkin_request_id column.
-- The full kind list below is schema.sql + the due_reminders migration
-- ('due_reminder') + the three new kinds. The old constraint is
-- dropped first (Postgres auto-name for the inline check is
-- notifications_kind_check), then re-added with the extended list.
-- ---------------------------------------------------------------------------
alter table public.notifications
  add column if not exists checkin_request_id uuid;

alter table public.notifications
  drop constraint if exists notifications_checkin_request_id_fkey;
alter table public.notifications
  add constraint notifications_checkin_request_id_fkey
  foreign key (checkin_request_id) references public.checkin_requests (id) on delete cascade;

alter table public.notifications
  drop constraint if exists notifications_kind_check;
alter table public.notifications
  add constraint notifications_kind_check
  check (kind in ('assigned', 'submitted', 'approved', 'rejected',
                  'deadline', 'overdue', 'nudge', 'due_reminder',
                  'leave_requested', 'leave_approved', 'leave_rejected',
                  'fix_requested', 'fix_resolved',
                  'checkin_requested', 'checkin_approved', 'checkin_rejected'));

-- The notifications_insert policy must understand the new FK, or an
-- Admin approving a request (checkin_request_id set, task_id NULL)
-- cannot notify the requester. Same shape as the leave/fix branches.
drop policy if exists "notifications_insert" on public.notifications;
create policy "notifications_insert" on public.notifications
  for insert to authenticated with check (
    user_id = auth.uid()
    or public.is_admin()
    or exists (
      select 1 from public.tasks t
      where t.id = notifications.task_id
        and (t.team_id = public.current_profile_team() or t.assignee_id = auth.uid())
    )
    or exists (
      select 1 from public.leave_requests lr
      where lr.id = notifications.leave_request_id
        and (lr.team_id = public.current_profile_team()
             or lr.user_id = auth.uid())
    )
    or exists (
      select 1 from public.attendance_fix_requests fr
      join public.attendance a on a.id = fr.attendance_id
      where fr.id = notifications.fix_request_id
        and (a.team_id = public.current_profile_team()
             or fr.requested_by = auth.uid())
    )
    or exists (
      select 1 from public.checkin_requests cr
      where cr.id = notifications.checkin_request_id
        and (cr.team_id = public.current_profile_team()
             or cr.user_id = auth.uid())
    )
  );

-- ---------------------------------------------------------------------------
-- 4. Realtime: the new tables join the publication so the Admin queue
--    and the geofence setting update live (same guarded pattern as
--    schema.sql — errors if a table is already a member).
-- ---------------------------------------------------------------------------
do $$
declare
  t text;
begin
  for t in select unnest(array['checkin_requests', 'centre_settings']) loop
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime'
        and schemaname = 'public'
        and tablename = t
    ) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;

-- END OF MIGRATION.
