-- Announcement "seen by" (Rohan, 11 Dec 2026).
-- One row per member per announcement, written when the member's
-- app shows the announcement. Manager/Admin can read all rows to
-- see who has seen it; a member can only read/write their own.

create table if not exists public.announcement_views (
  announcement_id uuid not null references public.announcements(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  seen_at timestamptz not null default now(),
  primary key (announcement_id, user_id)
);

alter table public.announcement_views enable row level security;

drop policy if exists announcement_views_insert_own on public.announcement_views;
create policy announcement_views_insert_own
  on public.announcement_views
  for insert to authenticated
  with check (user_id = auth.uid());

drop policy if exists announcement_views_select on public.announcement_views;
create policy announcement_views_select
  on public.announcement_views
  for select to authenticated
  using (
    user_id = auth.uid()
    or public.current_profile_role() in ('admin', 'manager')
  );

grant select, insert on public.announcement_views to authenticated;
grant select, insert, delete on public.announcement_views to service_role;

-- Live "Seen by" updates in the app.
do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'announcement_views'
  ) then
    alter publication supabase_realtime add table public.announcement_views;
  end if;
end $$;
