# TeamTask Premium — Live Google Sheet update (check-in AND check-out)

Live sync for the **TeamTask Premium Attendance** Sheet (id
`1eZjRd3arCO4O2TDLS60ItujN5gVqtP6TZq07tUB1CUI`, owned by
work.rohanmakwana@gmail.com). Every check-in and every check-out in
the app updates the Sheet within seconds — the nightly Apps Script
export (`Code.gs`, ~11:30 PM IST) stays exactly as it is, as the
backup. Nothing in `Code.gs` changes.

## How it works

```
attendance INSERT / UPDATE
  -> Supabase Database Webhook (dashboard)
  -> Edge Function sync-sheet  (x-webhook-secret = SHEET_WEBHOOK_SECRET)
  -> Google Sheets API v4      (service-account OAuth2)
  -> upsert row (Date + Name): update Check-In/Check-Out/Total
     if the row exists, else append a new row
```

The upsert is idempotent: a retried webhook never duplicates a
row. The row format is identical to the nightly export:
`Date | Name | Team | Check-In | Check-Out | Total Hours`
(Admin writes "Admin" as Team; missed check-out leaves Check-Out /
Total Hours blank; times are IST `HH:mm`, total is `Xh YYm`.)

## Setup (do once, in order)

### 1. Create a Google service account

1. Google Cloud Console → the project that owns the Sheet (or any
   project) → IAM & Admin → Service Accounts → Create.
2. Name it e.g. `teamtask-sheet-sync`. No role needed.
3. Keys → Add key → JSON → download the file. **Keep this file
   safe — it is a credential. Never commit it, never paste it into
   a repo file or chat.**
4. Open the **TeamTask Premium Attendance** Sheet → Share → add
   the service account's `client_email` (inside the JSON) as
   **Editor**.

### 2. Deploy the function

```bash
cd ~/workspace/teamtask-live-premium
supabase link --project-ref qwzdvjnrqnajrrsiwpet   # once
supabase functions deploy sync-sheet
```

### 3. Set the secrets (never hard-code them)

```bash
supabase secrets set SHEET_WEBHOOK_SECRET='<fresh random value, generated at setup>'
supabase secrets set SUPABASE_URL='https://qwzdvjnrqnajrrsiwpet.supabase.co'
supabase secrets set SUPABASE_SERVICE_ROLE_KEY='<service_role key>'
supabase secrets set SHEET_ID='1eZjRd3arCO4O2TDLS60ItujN5gVqtP6TZq07tUB1CUI'
supabase secrets set GOOGLE_SERVICE_ACCOUNT_KEY='{"type":"service_account", ... }'
```

Notes:
- `SHEET_WEBHOOK_SECRET` is the function's OWN secret, generated fresh
  at setup — deliberately NOT the send-push `WEBHOOK_SECRET`, whose
  value was never recorded; reusing it would risk breaking push. The
  dashboard webhook sends this same fresh value as its header.
- `GOOGLE_SERVICE_ACCOUNT_KEY` is the **whole JSON file content**
  on one line (the file you downloaded in step 1). Paste it as one
  quoted string; the function parses it.
- `SHEET_ID` is the **Premium** Sheet, never the live app's
  "TeamTask Attendance" Sheet.

### 4. Create the Database Webhook (dashboard)

Supabase Dashboard → Database → Webhooks → Create a new webhook:
- **Name:** `attendance-to-sheet`
- **Table:** `public.attendance`
- **Events:** tick **Insert** and **Update** (both — check-in is an
  insert, check-out is an update).
- **Type:** HTTP Request, method **POST**
- **URL:** `https://qwzdvjnrqnajrrsiwpet.supabase.co/functions/v1/sync-sheet`
- **HTTP Headers:** add one — name `x-webhook-secret`, value = the
  `SHEET_WEBHOOK_SECRET` value from step 3.
- Save.

(There is no SQL for this step: dashboard webhooks live outside
the database. Do not try to recreate it with pg_net — the dashboard
route is the supported one.)

### 5. Verify live

1. In the app, check someone in (or check yourself in).
2. Within ~10 seconds, open the Sheet: a new row for today with
   the name, Check-In time, and blank Check-Out / Total Hours.
3. Check the same person out: the same row's Check-Out and Total
   Hours fill in — **no second row appears**.
4. Supabase Dashboard → Edge Functions → sync-sheet → Logs: each
   call logs nothing on success; failures log `[sync-sheet] ...`.
   A failed call returns non-2xx and the webhook retries it.

## Failure behaviour (what happens when it breaks)

- If the function is down or the Sheet is unreachable, the webhook
  retries for a while, then gives up. The check-in itself is **never
  blocked** — the app does not wait for the Sheet.
- If a day's live syncs were missed, the **nightly export still
  appends the missing rows** (its dedupe skips rows the live sync
  already wrote). One gap to know: the nightly export never
  *updates* an existing row — so if the live sync wrote a check-in
  row but the check-out update failed, that row keeps a blank
  Check-Out until someone fixes it by hand. Check the function
  logs after any Sheet outage.
- If the Sheet is shared with the wrong account (service account
  not an Editor), every call fails with 403 in the logs — re-share
  the Sheet (step 1.4).

## What this does NOT do

- It never touches the live app's Sheet or the orphaned first Sheet.
- It never edits or deletes an existing Sheet row — only the
  Check-In / Check-Out / Total cells of the matching (Date + Name)
  row, or appends a new row.
- It never stores a secret in the repo: all four values live only
  in Edge Function secrets.
