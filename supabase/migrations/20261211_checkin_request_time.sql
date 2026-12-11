-- 20261211_checkin_request_time.sql
--
-- Fix: a check-in approved from a request must record the REQUEST time,
-- not the approval time.
--
-- Before: approve_checkin_request() inserted attendance with
-- check_in_at = now(), so e.g. Mayur requesting at 10:00 and being
-- approved at 11:48 showed "In 11:48 am" in the app and in the Sheet.
-- After: check_in_at = v_req.requested_at, exactly like
-- approve_checkout_request() already does for check_out_at.
--
-- Safe / no data loss:
-- * Only the approve_checkin_request() function definition changes.
-- * No table is dropped, truncated or wiped; no existing row is
--   changed by this file. decided_at stays now() (approval time is
--   still recorded separately on the request row).
-- * work_date still comes from the request, so a next-day approval
--   still records the right day.
-- * If the member checked in by another path meanwhile, the insert
--   is still a no-op (ON CONFLICT DO NOTHING) and the request is
--   still approved.
--
-- Apply in the Supabase dashboard SQL Editor for project
-- TeamTask Premium (qwzdvjnrqnajrrsiwpet), then verify with:
--   select pg_get_functiondef('public.approve_checkin_request(uuid)'::regprocedure);
-- It must contain "check_in_at) values (..., v_req.requested_at)".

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

  -- Check-in time = when the member actually pressed "Check in"
  -- (requested_at), not the approval time. No-op if they already
  -- checked in by another path meanwhile.
  insert into public.attendance (user_id, organisation_id, team_id, work_date, check_in_at)
  values (v_req.user_id, '00000000-0000-0000-0000-000000000001', v_team, v_req.work_date, v_req.requested_at)
  on conflict (user_id, work_date) do nothing;

  update public.checkin_requests
  set status = 'approved', decided_by = auth.uid(), decided_at = now()
  where id = p_request_id
  returning * into v_req;
  return v_req;
end;
$$;
