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


// ---- Matrix month-tab sync (Rohan, 2026-12-12) ----
// One tab per month ("Dec 2026"), dates down the left, people across
// the top with In/Out columns, no numbering. A missing month tab is
// created with the full format; every webhook also backfills that
// whole month from the database, so old data lands in the new format
// and any missed sync self-heals on the next check-in/out.
const PEOPLE: Array<[string, string]> = [
  ["Rohan", "heyroh4n@gmail.com"],
  ["Mayur", "barotm486@gmail.com"],
  ["Tejas", "dhruvimsapariya41040@gmail.com"],
  ["Pragati", "pragatis2003@gmail.com"],
  ["Shyam", "shyam137922@gmail.com"],
  ["Harsh", "harshprij05@gmail.com"],
  ["Naina", "nayanachavda62@gmail.com"],
  ["Khushil", "khubu94@gmail.com"],
  ["Prakash", "shuklaprakash105@gmail.com"],
  ["Ashish", "daveashishkumar2710@gmail.com"],
  ["Khushboo", ""],
  ["Rahul", ""],
  ["Chirag", ""],
  ["Deviba", ""],
];
const MONTHS = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
const MONTH_NAMES = ["January","February","March","April","May","June","July","August","September","October","November","December"];
const DAYS = ["Sun","Mon","Tue","Wed","Thu","Fri","Sat"];

function colName(n: number): string {
  let s = "";
  while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); }
  return s;
}

async function sheetsBatch(sheetId: string, token: string, requests: unknown[]): Promise<Record<string, unknown>> {
  const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}:batchUpdate`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ requests }),
  });
  if (!res.ok) throw new Error(`sheets batchUpdate failed: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
  return (await res.json()) as Record<string, unknown>;
}

async function sheetsValuesUpdate(sheetId: string, token: string, range: string, values: unknown[][]): Promise<void> {
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}/values/${encodeURIComponent(range)}?valueInputOption=USER_ENTERED`;
  const res = await fetch(url, {
    method: "PUT",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ range, values }),
  });
  if (!res.ok) throw new Error(`sheets values update ${range} failed: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
}

async function ensureMonthTab(sheetId: string, token: string, year: number, month: number): Promise<string> {
  const title = `${MONTHS[month - 1]} ${year}`;
  const metaRes = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}?fields=sheets.properties`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!metaRes.ok) throw new Error(`sheets get failed: HTTP ${metaRes.status}`);
  const meta = (await metaRes.json()) as { sheets?: Array<{ properties: { title: string; sheetId: number } }> };
  const existing = (meta.sheets ?? []).find((s) => s.properties.title === title);
  if (existing) {
    // A tab with this name may pre-date the matrix format (the old
    // nightly export made a transposed "Dec 2026"). Ours has the
    // centre title in A1; anything else is renamed aside, untouched.
    const a1 = await sheetsGet(sheetId, token, `${title}!A1`);
    const hdr = await sheetsGet(sheetId, token, `${title}!A3:AD3`);
    const names = (hdr[0] ?? []).map((x) => String(x ?? ""));
    if (String(a1[0]?.[0] ?? "").includes("Ouroboros Art Hub") && names.includes("Khushboo")) return title;
    const taken = new Set((meta.sheets ?? []).map((x) => x.properties.title));
    let aside = `${title} (old)`;
    if (taken.has(aside)) aside = `${title} (old 2)`;
    await sheetsBatch(sheetId, token, [
      { updateSheetProperties: { properties: { sheetId: existing.properties.sheetId, title: aside }, fields: "title" } },
    ]);
  }

  const added = await sheetsBatch(sheetId, token, [
    { addSheet: { properties: { title, gridProperties: { rowCount: 70, columnCount: 32 } } } },
  ]);
  const replies = added.replies as Array<{ addSheet?: { properties: { sheetId: number } } }> | undefined;
  const sh = replies?.[0]?.addSheet?.properties.sheetId;
  if (typeof sh !== "number") throw new Error("addSheet returned no sheetId");

  const ndays = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const last = 4 + ndays;
  const rows: unknown[][] = [
    ["Ouroboros Art Hub - Internal Attendance Tracking"],
    [`${MONTH_NAMES[month - 1]} ${year}`],
  ];
  const hdr: unknown[] = ["Date", "Day"];
  PEOPLE.forEach(([n]) => hdr.push(n, ""));
  rows.push(hdr);
  const sub: unknown[] = ["", ""];
  PEOPLE.forEach(() => sub.push("In Time", "Out Time"));
  rows.push(sub);
  for (let d = 1; d <= ndays; d++) {
    const dow = new Date(Date.UTC(year, month - 1, d)).getUTCDay();
    rows.push([`${d}-${MONTHS[month - 1]}-${year}`, DAYS[dow]]);
  }
  const summary: Array<[string, (c: string, o: string) => string]> = [
    ["Present Days", (c) => `=COUNT(${c}5:${c}${last})+COUNTIF(${c}5:${c}${last},"Half Day")*0.5`],
    ["Leave Days", (c) => `=COUNTIF(${c}5:${c}${last},"On Leave*")`],
    ["Absent Days", (c) => `=COUNTIF(${c}5:${c}${last},"Absent")`],
    ["Total Hours", (c, o) => `=ROUND(SUM(MAP(${c}5:${c}${last},${o}5:${o}${last},LAMBDA(a,b,IF(AND(ISNUMBER(a),ISNUMBER(b)),(b-a)*24,0)))),1)`],
    ["Average Hours / Day", (c, o) => `=IF(COUNT(${c}5:${c}${last})=0,0,ROUND(SUM(MAP(${c}5:${c}${last},${o}5:${o}${last},LAMBDA(a,b,IF(AND(ISNUMBER(a),ISNUMBER(b)),(b-a)*24,0))))/COUNT(${c}5:${c}${last}),1))`],
    ["Short Shift (<8h)", (c, o) => `=SUM(MAP(${c}5:${c}${last},${o}5:${o}${last},LAMBDA(a,b,IF(ISNUMBER(a),IF(ISNUMBER(b),IF((b-a)*24<8,1,0),0),0))))`],
    ["Half Days", (c) => `=COUNTIF(${c}5:${c}${last},"Half Day")`],
  ];
  summary.forEach(([label, f]) => {
    const row: unknown[] = [label, ""];
    PEOPLE.forEach((_, pi) => { row.push(f(colName(3 + pi * 2), colName(4 + pi * 2)), ""); });
    rows.push(row);
  });
  rows.push([]);
  rows.push(["Email List"]);
  PEOPLE.forEach(([n, e]) => rows.push([n, e]));
  await sheetsValuesUpdate(sheetId, token, `${title}!A1:AD70`, rows);

  const dark = { red: 0.11, green: 0.11, blue: 0.12 };
  const gold = { red: 0.83, green: 0.63, blue: 0.14 };
  const white = { red: 1, green: 1, blue: 1 };
  const reqs: unknown[] = [];
  const style = (r1: number, r2: number, c1: number, c2: number, fmt: unknown, fields: string) =>
    reqs.push({ repeatCell: { range: { sheetId: sh, startRowIndex: r1, endRowIndex: r2, startColumnIndex: c1, endColumnIndex: c2 }, cell: { userEnteredFormat: fmt }, fields } });
  style(0, 1, 0, 30, { backgroundColor: dark, textFormat: { bold: true, fontSize: 15, foregroundColor: white }, verticalAlignment: "MIDDLE" }, "userEnteredFormat(backgroundColor,textFormat,verticalAlignment)");
  style(1, 2, 0, 30, { backgroundColor: gold, textFormat: { bold: true, fontSize: 11, foregroundColor: dark }, verticalAlignment: "MIDDLE" }, "userEnteredFormat(backgroundColor,textFormat,verticalAlignment)");
  style(2, 3, 0, 30, { backgroundColor: dark, textFormat: { bold: true, fontSize: 10, foregroundColor: white }, horizontalAlignment: "CENTER" }, "userEnteredFormat(backgroundColor,textFormat,horizontalAlignment)");
  style(3, 4, 0, 30, { backgroundColor: { red: 0.18, green: 0.18, blue: 0.20 }, textFormat: { bold: true, fontSize: 9, foregroundColor: gold }, horizontalAlignment: "CENTER" }, "userEnteredFormat(backgroundColor,textFormat,horizontalAlignment)");
  style(4, last, 0, 2, { backgroundColor: { red: 0.97, green: 0.95, blue: 0.90 }, textFormat: { bold: true, fontSize: 10 }, horizontalAlignment: "CENTER" }, "userEnteredFormat(backgroundColor,textFormat,horizontalAlignment)");
  style(4, last, 2, 30, { horizontalAlignment: "CENTER", textFormat: { fontSize: 10 } }, "userEnteredFormat(horizontalAlignment,textFormat)");
  style(last, last + 7, 2, 30, { backgroundColor: { red: 0.96, green: 0.94, blue: 0.90 }, textFormat: { bold: true, fontSize: 10 }, horizontalAlignment: "CENTER" }, "userEnteredFormat(backgroundColor,textFormat,horizontalAlignment)");
  style(last, last + 7, 0, 2, { backgroundColor: dark, textFormat: { bold: true, fontSize: 10, foregroundColor: white } }, "userEnteredFormat(backgroundColor,textFormat)");
  const border = { style: "SOLID", color: { red: 0.85, green: 0.85, blue: 0.85 } };
  reqs.push({ updateBorders: { range: { sheetId: sh, startRowIndex: 2, endRowIndex: last + 7, startColumnIndex: 0, endColumnIndex: 30 }, top: border, bottom: border, left: border, right: border, innerHorizontal: border, innerVertical: border } });
  PEOPLE.forEach((_, pi) => {
    reqs.push({ mergeCells: { range: { sheetId: sh, startRowIndex: 2, endRowIndex: 3, startColumnIndex: 2 + pi * 2, endColumnIndex: 4 + pi * 2 }, mergeType: "MERGE_ALL" } });
    for (let r = last; r < last + 7; r++) {
      reqs.push({ mergeCells: { range: { sheetId: sh, startRowIndex: r, endRowIndex: r + 1, startColumnIndex: 2 + pi * 2, endColumnIndex: 4 + pi * 2 }, mergeType: "MERGE_ALL" } });
    }
  });
  const cf = (formula: string, bg: unknown, fg?: unknown, c1 = 2) => {
    const fmt: Record<string, unknown> = { backgroundColor: bg };
    if (fg) fmt.textFormat = { foregroundColor: fg, bold: true };
    reqs.push({ addConditionalFormatRule: { rule: { ranges: [{ sheetId: sh, startRowIndex: 4, endRowIndex: last, startColumnIndex: c1, endColumnIndex: 30 }], booleanRule: { condition: { type: "CUSTOM_FORMULA", values: [{ userEnteredValue: formula }] }, format: fmt } }, index: 0 } });
  };
  cf('=LEFT(C5,8)="On Leave"', { red: 1, green: 0.85, blue: 0.6 });
  cf('=C5="Absent"', { red: 0.98, green: 0.75, blue: 0.75 }, { red: 0.6, green: 0, blue: 0 });
  cf('=C5="Half Day"', { red: 0.85, green: 0.9, blue: 1 }, { red: 0.1, green: 0.2, blue: 0.6 });
  cf('=AND(ISNUMBER(C5),D5="",$A5<TODAY())', { red: 0.98, green: 0.6, blue: 0.6 }, undefined, 3);
  for (let i = 0; i < 30; i++) {
    reqs.push({ updateDimensionProperties: { range: { sheetId: sh, dimension: "COLUMNS", startIndex: i, endIndex: i + 1 }, properties: { pixelSize: i === 0 ? 100 : i === 1 ? 48 : 64 }, fields: "pixelSize" } });
  }
  reqs.push({ updateSheetProperties: { properties: { sheetId: sh, gridProperties: { frozenRowCount: 4, frozenColumnCount: 2 } }, fields: "gridProperties(frozenRowCount,frozenColumnCount)" } });
  await sheetsBatch(sheetId, token, reqs);
  return title;
}

async function syncMatrixMonth(
  sheetId: string, token: string, supabaseUrl: string, serviceRoleKey: string, workDate: string,
): Promise<void> {
  const year = Number(workDate.slice(0, 4));
  const month = Number(workDate.slice(5, 7));
  const title = await ensureMonthTab(sheetId, token, year, month);
  const mStart = `${workDate.slice(0, 7)}-01`;
  const ndays = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const mEnd = `${workDate.slice(0, 7)}-${String(ndays).padStart(2, "0")}`;
  const [attRows, profRows, leaveRows] = await Promise.all([
    sbGet(supabaseUrl, serviceRoleKey, `/rest/v1/attendance?work_date=gte.${mStart}&work_date=lte.${mEnd}&select=user_id,work_date,check_in_at,check_out_at`),
    sbGet(supabaseUrl, serviceRoleKey, `/rest/v1/profiles?select=id,name`),
    sbGet(supabaseUrl, serviceRoleKey, `/rest/v1/leave_requests?status=eq.approved&date_from=lte.${mEnd}&date_to=gte.${mStart}&select=user_id,date_from,date_to,reason`),
  ]);
  const nameById: Record<string, string> = {};
  (profRows as Record<string, unknown>[]).forEach((p) => { if (typeof p.id === "string") nameById[p.id] = String(p.name ?? ""); });
  const colByName: Record<string, number> = {};
  PEOPLE.forEach(([n], pi) => { colByName[n] = 3 + pi * 2; });
  const grid: string[][] = Array.from({ length: ndays }, () => Array(28).fill(""));
  (leaveRows as Record<string, unknown>[]).forEach((lr) => {
    const col = colByName[nameById[String(lr.user_id)] ?? ""];
    if (!col) return;
    const from = String(lr.date_from).slice(0, 10);
    const to = String(lr.date_to).slice(0, 10);
    const reason = String(lr.reason ?? "").trim();
    const label = reason ? `On Leave (${reason})` : "On Leave";
    for (let d = 1; d <= ndays; d++) {
      const ds = `${workDate.slice(0, 7)}-${String(d).padStart(2, "0")}`;
      if (ds >= from && ds <= to) { grid[d - 1][col - 3] = label; grid[d - 1][col - 2] = label; }
    }
  });
  (attRows as Record<string, unknown>[]).forEach((a) => {
    const col = colByName[nameById[String(a.user_id)] ?? ""];
    if (!col) return;
    const d = Number(String(a.work_date).slice(8, 10));
    if (d < 1 || d > ndays) return;
    grid[d - 1][col - 3] = fmtTimeIST(a.check_in_at as string | null);
    grid[d - 1][col - 2] = fmtTimeIST(a.check_out_at as string | null);
  });
  await sheetsValuesUpdate(sheetId, token, `${title}!C5:AD${4 + ndays}`, grid);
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
      await syncMatrixMonth(sheetId, token, supabaseUrl, serviceRoleKey, row.date);
      return json(200, { result: "updated", row: foundRow, date: row.date, name: row.name });
    }
    await sheetsAppend(sheetId, token, [
      [row.date, row.name, row.team, row.checkIn, row.checkOut, row.total],
    ]);
    await syncMatrixMonth(sheetId, token, supabaseUrl, serviceRoleKey, row.date);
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
