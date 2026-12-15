-- Migration 20261215 (v35) — run ONCE in Supabase dashboard SQL Editor
-- (project "TeamTask Premium", ref qwzdvjnrqnajrrsiwpet).
-- Deviba simple view + Admin-only announcement / check-in / check-out
-- approval + Admin exact-time approval. Sheet sync untouched.
-- Safe to run after v35 client is live (client has fallbacks).

-- 1) Deviba's people list (server-side persistence) -------------------
create table if not exists public.deviba_people (
  owner_id uuid not null references public.profiles(id) on delete cascade,
  member_id uuid not null references public.profiles(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (owner_id, member_id)
);
alter table public.deviba_people enable row level security;
drop policy if exists "deviba_people_own" on public.deviba_people;
create policy "deviba_people_own" on public.deviba_people
  for all to authenticated
  using (owner_id = auth.uid() or public.is_admin())
  with check (owner_id = auth.uid() or public.is_admin());
grant select, insert, update, delete on public.deviba_people to authenticated;

-- 2) Help messages (Deviba -> Rohan, with reply + seen) ---------------
create table if not exists public.help_messages (
  id uuid primary key default gen_random_uuid(),
  sender_id uuid not null references public.profiles(id) on delete cascade,
  recipient_id uuid references public.profiles(id) on delete set null,
  body text not null,
  reply_body text,
  reply_by uuid references public.profiles(id) on delete set null,
  seen_at timestamptz,
  replied_at timestamptz,
  created_at timestamptz not null default now()
);
alter table public.help_messages enable row level security;
drop policy if exists "help_insert" on public.help_messages;
create policy "help_insert" on public.help_messages
  for insert to authenticated with check (sender_id = auth.uid());
drop policy if exists "help_select" on public.help_messages;
create policy "help_select" on public.help_messages
  for select to authenticated
  using (sender_id = auth.uid() or recipient_id = auth.uid() or public.is_admin());
drop policy if exists "help_update" on public.help_messages;
create policy "help_update" on public.help_messages
  for update to authenticated
  using (public.is_admin())
  with check (public.is_admin());
grant select, insert, update on public.help_messages to authenticated;
create index if not exists idx_help_sender_created
  on public.help_messages (sender_id, created_at desc);
-- realtime (ignore error if already added)
do $$
begin
  begin
    alter publication supabase_realtime add table public.help_messages;
  exception when duplicate_object then null;
  end;
  begin
    alter publication supabase_realtime add table public.deviba_people;
  exception when duplicate_object then null;
  end;
end $$;

-- 3) Announcement posting: Admin only --------------------------------
drop policy if exists "announcements_insert" on public.announcements;
create policy "announcements_insert" on public.announcements
  for insert to authenticated with check (
    author_id = auth.uid() and public.is_admin()
  );
drop policy if exists "announcements_delete" on public.announcements;
create policy "announcements_delete" on public.announcements
  for delete to authenticated using (public.is_admin());
-- announcement photo upload: Admin only (path <author_id>/...)
drop policy if exists "announcements_upload" on storage.objects;
create policy "announcements_upload" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'announcements' and public.is_admin());

-- 4) Check-in / check-out decide: Admin only (Admin may decide own,
--    e.g. Rahul Sir; Managers no longer decide) -----------------------
drop policy if exists "checkinreq_decide" on public.checkin_requests;
create policy "checkinreq_decide" on public.checkin_requests
  for update to authenticated
  using (status = 'pending' and public.is_admin())
  with check (status in ('approved','rejected') and decided_by = auth.uid());
drop policy if exists "checkoutreq_decide" on public.checkout_requests;
create policy "checkoutreq_decide" on public.checkout_requests
  for update to authenticated
  using (status = 'pending' and public.is_admin())
  with check (status in ('approved','rejected') and decided_by = auth.uid());

-- Approve RPCs with exact time (p_at optional). Old 1-arg calls keep
-- working because p_at has a default.
create or replace function public.approve_checkin_request(p_request_id uuid, p_at timestamptz default null)
returns public.checkin_requests
language plpgsql security definer set search_path = public as $$
declare v_req public.checkin_requests; v_team uuid;
begin
  select * into v_req from public.checkin_requests where id = p_request_id;
  if v_req is null then raise exception 'Check-in request not found'; end if;
  if v_req.status <> 'pending' then raise exception 'Check-in request is no longer pending'; end if;
  if not public.is_admin() then raise exception 'Only an Admin can approve a check-in request'; end if;
  select team_id into v_team from public.profiles where id = v_req.user_id;
  insert into public.attendance (user_id, organisation_id, team_id, work_date, check_in_at)
  values (v_req.user_id, '00000000-0000-0000-0000-000000000001', v_team, v_req.work_date, coalesce(p_at, now()))
  on conflict (user_id, work_date) do update set check_in_at = coalesce(p_at, public.attendance.check_in_at);
  update public.checkin_requests set status='approved', decided_by=auth.uid(), decided_at=now()
  where id = p_request_id returning * into v_req;
  return v_req;
end $$;

create or replace function public.approve_checkout_request(p_request_id uuid, p_at timestamptz default null)
returns public.checkout_requests
language plpgsql security definer set search_path = public as $$
declare v_req public.checkout_requests;
begin
  select * into v_req from public.checkout_requests where id = p_request_id;
  if v_req is null then raise exception 'Check-out request not found'; end if;
  if v_req.status <> 'pending' then raise exception 'Check-out request is no longer pending'; end if;
  if not public.is_admin() then raise exception 'Only an Admin can approve a check-out request'; end if;
  update public.attendance set check_out_at = coalesce(p_at, v_req.requested_at)
  where user_id = v_req.user_id and work_date = v_req.work_date
    and (check_out_at is null or p_at is not null);
  update public.checkout_requests set status='approved', decided_by=auth.uid(), decided_at=now()
  where id = p_request_id returning * into v_req;
  return v_req;
end $$;

create or replace function public.reject_checkin_request(p_request_id uuid)
returns public.checkin_requests
language plpgsql security definer set search_path = public as $$
declare v_req public.checkin_requests;
begin
  select * into v_req from public.checkin_requests where id = p_request_id;
  if v_req is null then raise exception 'Check-in request not found'; end if;
  if v_req.status <> 'pending' then raise exception 'Check-in request is no longer pending'; end if;
  if not public.is_admin() then raise exception 'Only an Admin can reject a check-in request'; end if;
  update public.checkin_requests set status='rejected', decided_by=auth.uid(), decided_at=now()
  where id = p_request_id returning * into v_req;
  return v_req;
end $$;

create or replace function public.reject_checkout_request(p_request_id uuid)
returns public.checkout_requests
language plpgsql security definer set search_path = public as $$
declare v_req public.checkout_requests;
begin
  select * into v_req from public.checkout_requests where id = p_request_id;
  if v_req is null then raise exception 'Check-out request is no longer pending'; end if;
  if not public.is_admin() then raise exception 'Only an Admin can reject a check-out request'; end if;
  update public.checkout_requests set status='rejected', decided_by=auth.uid(), decided_at=now()
  where id = p_request_id returning * into v_req;
  return v_req;
end $$;

grant execute on function public.approve_checkin_request(uuid, timestamptz) to authenticated;
grant execute on function public.approve_checkout_request(uuid, timestamptz) to authenticated;
grant execute on function public.reject_checkin_request(uuid) to authenticated;
grant execute on function public.reject_checkout_request(uuid) to authenticated;

-- 5) Delete own task (Deviba long-press; Admin can delete any) -------
create or replace function public.delete_own_task(p_task_id uuid)
returns void
language plpgsql security definer set search_path = public as $$
declare v_task public.tasks;
begin
  select * into v_task from public.tasks where id = p_task_id;
  if v_task is null then raise exception 'Task not found'; end if;
  if not (public.is_admin() or v_task.assigned_by_id = auth.uid()) then
    raise exception 'Only the person who gave this task, or an Admin, can delete it';
  end if;
  delete from public.task_checklist_items where task_id = p_task_id;
  delete from public.submissions where task_id = p_task_id;
  delete from public.activity_log where task_id = p_task_id;
  delete from public.notifications where task_id = p_task_id;
  delete from public.task_snoozes where task_id = p_task_id;
  delete from public.tasks where id = p_task_id;
end $$;
grant execute on function public.delete_own_task(uuid) to authenticated;
