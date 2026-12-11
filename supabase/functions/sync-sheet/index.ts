// TeamTask — sync-sheet Edge Function (Deno).
//
// Trigger: Supabase Database Webhook on public.attendance INSERT and
// UPDATE. Every check-in and every check-out must update the Google
// Sheet "TeamTask Premium Attendance" LIVE (Rohan, 2026-12-09) —
// the nightly Apps Script export (Code.gs, ~11:30 PM IST) stays as
// the backup and is NOT changed by this function.
//
// Auth: the Database Webhook cannot send a user JWT, so this function
// runs with verify_jwt = false (see config.toml) and authenticates
// the webhook with a shared-secret header instead: the request must
// carry `x-webhook-secret` equal to the SHEET_WEBHOOK_SECRET env var —
// its OWN secret, generated fresh at setup (NOT the send-push
// WEBHOOK_SECRET — that value was never recorded, and reusing it would
// risk breaking push). If SHEET_WEBHOOK_SECRET is
// unset, every request is rejected.
//
// Env vars (set with `supabase secrets set ...`, never hard-coded):
//   SHEET_WEBHOOK_SECRET      - shared secret, must match the webhook
//                               header (fresh value, set at setup)
//   SUPABASE_URL              - project URL (PostgREST lookups)
//   SUPABASE_SERVICE_ROLE_KEY - service_role key (bypasses RLS to read
//                               attendance/profiles/teams)
//   SHEET_ID                  - "TeamTask Premium Attendance" sheet id
//   GOOGLE_SERVICE_ACCOUNT_KEY - the service account's FULL JSON key
//                               (one line, as downloaded from Google
//                               Cloud). The Sheet must be SHARED with
//                               that account's client_email as Editor.
//
// Behaviour per attendance row:
//   - Builds the Sheet row exactly like the nightly export:
//     Date | Name | Team | Check-In | Check-Out | Total Hours
//     (Admin writes "Admin" as Team; missed check-out leaves
//     Check-Out / Total Hours blank; times are IST HH:mm, total
//     is "Xh YYm".)
//   - Finds the existing row for (Date + Name); if found, updates
//     its Check-In / Check-Out / Total cells; if not found, appends
//     a new row. Idempotent — a retried webhook never duplicates.
//   - Returns 2xx JSON { result: "updated" | "appended", row } on a
//     handled request. A non-2xx makes the Supabase webhook retry,
//     which is safe because of the idempotent upsert.
//
// No external dependencies: Google auth is a signed service-account
// JWT (RS256 via WebCrypto) exchanged for an access token, then the
// Sheets API v4 over plain fetch.

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-webhook-secret",
};

const SHEETS_SCOPE = "https://www.googleapis.com/auth/spreadsheets";
const TOKEN_URL = "https://oauth2.googleapis.com/token";

function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

// Env shim: Deno in production, process.env under Node (tests).
function env(name: string): string | undefined {
  try {
    const d = (globalThis as unknown as { Deno?: { env: { get(n: string): string | undefined } } }).Deno;
    if (d && d.env) {
      const v = d.env.get(name);
      if (v && v.length > 0) return v;
    }
  } catch { /* ignore */ }
  try {
    const p = (globalThis as unknown as { process?: { env: Record<string, string | undefined> } }).process;
    if (p && p.env) {
      const v = p.env[name];
      if (v && v.length > 0) return v;
    }
  } catch { /* ignore */ }
  return undefined;
}

function b64url(bytes: Uint8Array): string {
  let s = "";
  bytes.forEach((b) => { s += String.fromCharCode(b); });
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlText(text: string): string {
  return b64url(new TextEncoder().encode(text));
}

function pemToDer(pem: string): Uint8Array {
  const b64 = pem
    .replace(/-----BEGIN [^-]+-----/g, "")
    .replace(/-----END [^-]+-----/g, "")
    .replace(/\s+/g, "");
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

// Service-account JWT (RS256) -> OAuth2 access token.
async function googleAccessToken(saJson: string): Promise<string> {
  const sa = JSON.parse(saJson) as { client_email?: string; private_key?: string };
  if (!sa.client_email || !sa.private_key) {
    throw new Error("service account JSON is missing client_email or private_key");
  }
  const now = Math.floor(Date.now() / 1000);
  const header = b64urlText(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = b64urlText(JSON.stringify({
    iss: sa.client_email,
    scope: SHEETS_SCOPE,
    aud: TOKEN_URL,
    exp: now + 3600,
    iat: now,
  }));
  const signingInput = `${header}.${claims}`;
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToDer(sa.private_key) as BufferSource,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(signingInput),
  );
  const assertion = `${signingInput}.${b64url(new Uint8Array(sig))}`;
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
  });
  if (!res.ok) {
    throw new Error(`google token exchange failed: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
  }
  const data = (await res.json()) as { access_token?: string };
  if (!data.access_token) throw new Error("google token exchange returned no access_token");
  return data.access_token;
}

async function sbGet(
  supabaseUrl: string,
  serviceRoleKey: string,
  path: string,
): Promise<unknown[]> {
  const res = await fetch(`${supabaseUrl}${path}`, {
    headers: {
      apikey: serviceRoleKey,
      Authorization: `Bearer ${serviceRoleKey}`,
      Accept: "application/json",
    },
  });
  if (!res.ok) {
    throw new Error(`supabase GET ${path} failed: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
  }
  return (await res.json()) as unknown[];
}

function fmtTimeIST(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(d);
  const h = parts.find((p) => p.type === "hour")?.value ?? "00";
  const m = parts.find((p) => p.type === "minute")?.value ?? "00";
  return `${h}:${m}`;
}

function fmtHM(totalMinutes: number): string {
  const h = Math.floor(totalMinutes / 60);
  let m = Math.round(totalMinutes % 60);
  let hh = h;
  if (m === 60) { hh += 1; m = 0; }
  return `${hh}h ${String(m).padStart(2, "0")}m`;
}

function dateKey(value: unknown): string {
  // Sheets date serials: before the RAW fix, USER_ENTERED turned
  // "2026-12-09" into the serial 46365 (and "17:45" into 0.73958).
  // A stored serial — a plain number, or its string form — is days
  // since 1899-12-30 (Sheets/Excel epoch). Convert it back to
  // yyyy-MM-dd so old rows still match for updates instead of
  // appending a duplicate row.
  const serialToDate = (n: number): string | null => {
    if (!isFinite(n) || n < 20000 || n >= 80000) return null;
    const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(n) * 86400000);
    return d.toISOString().slice(0, 10);
  };
  if (typeof value === "number") {
    return serialToDate(value) ?? String(value);
  }
  const s = String(value ?? "").trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  if (/^\d+(\.\d+)?$/.test(s)) {
    return serialToDate(Number(s)) ?? s;
  }
  const d = new Date(s);
  if (!isNaN(d.getTime())) return d.toISOString().slice(0, 10);
  return s;
}

interface SheetRow {
  date: string;
  name: string;
  team: string;
  checkIn: string;
  checkOut: string;
  total: string;
}

async function sheetsGet(
  sheetId: string,
  token: string,
  range: string,
): Promise<unknown[][]> {
  const url =
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}` +
    `/values/${encodeURIComponent(range)}`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    throw new Error(`sheets GET ${range} failed: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
  }
  const data = (await res.json()) as { values?: unknown[][] };
  return data.values ?? [];
}

async function sheetsUpdate(
  sheetId: string,
  token: string,
  range: string,
  values: unknown[][],
): Promise<void> {
  const url =
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}` +
    `/values/${encodeURIComponent(range)}?valueInputOption=RAW`;
  const res = await fetch(url, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ range, values }),
  });
  if (!res.ok) {
    throw new Error(`sheets UPDATE ${range} failed: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
  }
}

async function sheetsAppend(
  sheetId: string,
  token: string,
  values: unknown[][],
): Promise<void> {
  const url =
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}` +
    `/values/A:F:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ values }),
  });
  if (!res.ok) {
    throw new Error(`sheets APPEND failed: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
  }
}

export async function handler(req: Request): Promise<Response> {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return json(405, { error: "method_not_allowed" });
  }

  // --- Auth: shared-secret header. Unset secret = reject everything. ---
  const webhookSecret = env("SHEET_WEBHOOK_SECRET");
  if (!webhookSecret) {
    console.error("[sync-sheet] SHEET_WEBHOOK_SECRET is not set; refusing webhook");
    return json(500, { error: "webhook_secret_not_configured" });
  }
  if (req.headers.get("x-webhook-secret") !== webhookSecret) {
    console.error("[sync-sheet] unauthorized: secret mismatch");
    return json(401, { error: "unauthorized" });
  }

  // --- Parse the Database Webhook payload. ---
  // Supabase sends { type: "INSERT"|"UPDATE", table, schema,
  // record: <new row>, old_record: <old row>|null } — BUT the
  // dashboard webhook for this project is the "Supabase Edge
  // Functions" type, which sends the attendance row directly as a
  // bare row (no envelope). Accept both: prefer payload.record,
  // fall back to the payload itself. The attendance row is then
  // re-read from the database — the caller-supplied record is used
  // ONLY for its user_id / work_date keys, never for the check-in /
  // check-out values written to the Sheet.
  let payload: Record<string, unknown>;
  try {
    payload = (await req.json()) as Record<string, unknown>;
  } catch {
    console.error("[sync-sheet] invalid JSON in webhook body");
    return json(400, { error: "invalid_json" });
  }
  const record = (
    (payload.record as Record<string, unknown> | undefined) ?? payload
  ) as Record<string, unknown>;
  const userId = record?.user_id as string | undefined;
  const workDate = record?.work_date as string | undefined;
  if (!record || !userId || !workDate) {
    console.error("[sync-sheet] missing user_id or work_date in payload");
    return json(400, { error: "missing_user_id_or_work_date" });
  }
  console.log("[sync-sheet] webhook for user", userId, "date", workDate);

  const supabaseUrl = env("SUPABASE_URL");
  const serviceRoleKey = env("SUPABASE_SERVICE_ROLE_KEY");
  const sheetId = env("SHEET_ID");
  const saJson = env("GOOGLE_SERVICE_ACCOUNT_KEY");
  if (!supabaseUrl || !serviceRoleKey || !sheetId || !saJson) {
    console.error("[sync-sheet] missing required env var(s)");
    return json(500, { error: "missing_configuration" });
  }

  try {
    // --- Build the Sheet row (same rules as the nightly export). ---
    const [attendanceRows, profileRows, teamRows] = await Promise.all([
      sbGet(
        supabaseUrl,
        serviceRoleKey,
        `/rest/v1/attendance?user_id=eq.${encodeURIComponent(userId)}` +
          `&work_date=eq.${encodeURIComponent(workDate)}` +
          `&select=user_id,team_id,work_date,check_in_at,check_out_at`,
      ),
      sbGet(
        supabaseUrl,
        serviceRoleKey,
        `/rest/v1/profiles?id=eq.${encodeURIComponent(userId)}&select=id,name,role,team_id`,
      ),
      sbGet(supabaseUrl, serviceRoleKey, `/rest/v1/teams?select=id,name`),
    ]);
    // The attendance row is read back from the database. If it does
    // not exist, there is nothing to sync — skip instead of writing
    // the caller-supplied record to the Sheet.
    const att = attendanceRows[0] as Record<string, unknown> | undefined;
    if (!att) {
      console.warn(`[sync-sheet] no attendance row for user ${userId} on ${workDate}; skipping`);
      return json(404, { error: "attendance_not_found" });
    }
    const profile = (profileRows[0] as Record<string, unknown> | undefined) ?? {};
    const teamNameById: Record<string, string> = {};
    (teamRows as Record<string, unknown>[]).forEach((t) => {
      if (typeof t.id === "string" && typeof t.name === "string") teamNameById[t.id] = t.name;
    });
    const name = typeof profile.name === "string" ? profile.name : "";
    const team = profile.role === "admin"
      ? "Admin"
      : teamNameById[String(att.team_id ?? profile.team_id ?? "")] ?? "";
    const checkIn = fmtTimeIST(att.check_in_at as string | null | undefined);
    const checkOut = fmtTimeIST(att.check_out_at as string | null | undefined);
    let total = "";
    if (att.check_in_at && att.check_out_at) {
      const minutes = (new Date(String(att.check_out_at)).getTime() -
        new Date(String(att.check_in_at)).getTime()) / 60000;
      if (minutes >= 0) total = fmtHM(minutes);
    }
    const row: SheetRow = {
      date: String(workDate).slice(0, 10),
      name,
      team,
      checkIn,
      checkOut,
      total,
    };

    // --- Upsert into the Sheet (dedupe by Date + Name). ---
    const token = await googleAccessToken(saJson);
    const values = await sheetsGet(sheetId, token, "A:F");
    // values[0] is the header row; data rows start at sheet row 2.
    let foundRow = -1;
    for (let i = 1; i < values.length; i++) {
      const r = values[i] ?? [];
      if (dateKey(r[0]) === row.date && String(r[1] ?? "").trim() === row.name.trim()) {
        foundRow = i + 1; // 1-based sheet row number
        break;
      }
    }
    if (foundRow > 0) {
      // Rewrite the WHOLE row (A:F), not just D:F: rows written
      // before the RAW fix hold serials (46365 / 0.73958) in A and D,
      // and rewriting them here restores the readable strings.
      await sheetsUpdate(sheetId, token, `A${foundRow}:F${foundRow}`, [
        [row.date, row.name, row.team, row.checkIn, row.checkOut, row.total],
      ]);
      return json(200, { result: "updated", row: foundRow, date: row.date, name: row.name });
    }
    await sheetsAppend(sheetId, token, [
      [row.date, row.name, row.team, row.checkIn, row.checkOut, row.total],
    ]);
    return json(200, { result: "appended", date: row.date, name: row.name });
  } catch (err) {
    // Generic error only: the detail (URLs, tokens, row contents)
    // must never be echoed back to the caller.
    console.error("[sync-sheet] sync failed:", err);
    return json(500, { error: "sync_failed" });
  }
}

// Deno entry point. Under Node (tests) this block is skipped.
const denoGlobal = (globalThis as unknown as { Deno?: { serve(h: (req: Request) => Promise<Response>): void } }).Deno;
if (denoGlobal && typeof denoGlobal.serve === "function") {
  denoGlobal.serve(handler);
}
