// TeamTask — cleanup-announcements Edge Function (Deno).
//
// Trigger: GitHub Actions cron, once an hour (see
// .github/workflows/cleanup-announcements.yml). Deletes announcements
// whose removal moment (expires_at) has passed — the ROW and its
// photo in the "announcements" bucket. Deleting the row also removes
// its in-app notification rows (the notifications.announcement_id
// FK is ON DELETE CASCADE, migration 20261210).
//
// Why a scheduled function: the app only hides expired posts
// client-side, and it cannot delete anything while closed. The
// client filter stays as the display rule — an expired post is
// hidden instantly, and this cleanup removes it for good within
// about an hour (sooner if the cron fires more often).
//
// Auth: GitHub Actions cannot send a user JWT, so this function runs
// with verify_jwt = false (see supabase/config.toml) and authenticates
// the caller with a shared-secret header instead: the request must
// carry `x-webhook-secret` equal to the CLEANUP_ANNOUNCEMENTS_SECRET
// env var. If CLEANUP_ANNOUNCEMENTS_SECRET is unset, every request
// is rejected — an unauthenticated call is never accepted. (This is
// a separate secret from WEBHOOK_SECRET and DUE_REMINDERS_SECRET,
// following the per-function secret pattern of due-reminders.)
//
// Env vars (set with `supabase secrets set ...`, never hard-coded):
//   CLEANUP_ANNOUNCEMENTS_SECRET - shared secret, must match the
//                                  caller header AND the GitHub repo
//                                  secret CLEANUP_ANNOUNCEMENTS_SECRET
//   SUPABASE_URL                 - project URL (PostgREST + Storage calls)
//   SUPABASE_SERVICE_ROLE_KEY    - service_role key (bypasses RLS to
//                                  read/delete announcements and their
//                                  storage objects)
//
// Per row: delete the storage object FIRST (best effort — a 404 means
// the photo is already gone, which is fine), then delete the row.
// The row delete is never skipped because of a photo failure: a
// lingering expired row is worse than an orphaned photo, and the
// counts below report image failures so they stay visible in logs.
// A run is idempotent — re-running after a partial failure retries
// whatever is still expired.
//
// Response is always 2xx JSON { checked, expired, deleted, imagesDeleted,
// imageFailures, rowFailures } on a handled request (4xx/5xx only for a
// missing or unauthenticated caller, or missing configuration).

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-webhook-secret",
};

function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function env(name: string): string | undefined {
  const value = Deno.env.get(name);
  return value && value.length > 0 ? value : undefined;
}

function restHeaders(serviceRoleKey: string): Record<string, string> {
  return {
    apikey: serviceRoleKey,
    Authorization: `Bearer ${serviceRoleKey}`,
    "Content-Type": "application/json",
    Accept: "application/json",
  };
}

interface AnnouncementRow {
  id: string;
  author_id: string;
  image_path: string | null;
  expires_at: string | null;
}

async function fetchExpired(
  supabaseUrl: string,
  serviceRoleKey: string,
  nowIso: string,
): Promise<AnnouncementRow[]> {
  const url =
    `${supabaseUrl}/rest/v1/announcements` +
    `?select=id,author_id,image_path,expires_at` +
    `&expires_at=lt.${encodeURIComponent(nowIso)}` +
    `&limit=1000`;
  const res = await fetch(url, { headers: restHeaders(serviceRoleKey) });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`announcements lookup failed: HTTP ${res.status} ${text}`);
  }
  return (await res.json()) as AnnouncementRow[];
}

// Delete one storage object. Returns true when the object is gone
// (deleted, or 404 = already gone). Returns false on any other
// failure — the caller logs it and still deletes the row.
async function deletePhoto(
  supabaseUrl: string,
  serviceRoleKey: string,
  imagePath: string,
): Promise<boolean> {
  const encodedPath = imagePath
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
  const url = `${supabaseUrl}/storage/v1/object/announcements/${encodedPath}`;
  const res = await fetch(url, {
    method: "DELETE",
    headers: restHeaders(serviceRoleKey),
  });
  if (res.ok || res.status === 404) return true;
  const text = await res.text().catch(() => "");
  console.error(
    `[cleanup-announcements] photo delete failed for ${imagePath}: HTTP ${res.status} ${text}`,
  );
  return false;
}

async function deleteRow(
  supabaseUrl: string,
  serviceRoleKey: string,
  id: string,
): Promise<boolean> {
  const url =
    `${supabaseUrl}/rest/v1/announcements` +
    `?id=eq.${encodeURIComponent(id)}`;
  const res = await fetch(url, {
    method: "DELETE",
    headers: restHeaders(serviceRoleKey),
  });
  if (res.ok) return true;
  const text = await res.text().catch(() => "");
  console.error(
    `[cleanup-announcements] row delete failed for ${id}: HTTP ${res.status} ${text}`,
  );
  return false;
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return json(405, { error: "method_not_allowed" });
  }

  // --- Auth: shared-secret header. Unset secret = reject everything. ---
  const cleanupSecret = env("CLEANUP_ANNOUNCEMENTS_SECRET");
  if (!cleanupSecret) {
    console.error("[cleanup-announcements] CLEANUP_ANNOUNCEMENTS_SECRET is not set; refusing call");
    return json(500, { error: "cleanup_announcements_secret_not_configured" });
  }
  if (req.headers.get("x-webhook-secret") !== cleanupSecret) {
    return json(401, { error: "unauthorized" });
  }

  const supabaseUrl = env("SUPABASE_URL");
  const serviceRoleKey = env("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !serviceRoleKey) {
    console.error("[cleanup-announcements] missing required env var(s)");
    return json(500, { error: "missing_configuration" });
  }

  const nowIso = new Date().toISOString();
  let rows: AnnouncementRow[];
  try {
    rows = await fetchExpired(supabaseUrl, serviceRoleKey, nowIso);
  } catch (err) {
    console.error("[cleanup-announcements] announcements lookup error:", err);
    return json(500, { error: "announcements_lookup_failed" });
  }

  let checked = 0;
  let expired = 0;
  let deleted = 0;
  let imagesDeleted = 0;
  let imageFailures = 0;
  let rowFailures = 0;

  for (const row of rows) {
    checked++;
    // Defensive re-check: never delete a row that is not actually
    // expired, whatever the query returned.
    if (!row.expires_at || new Date(row.expires_at).getTime() > Date.now()) {
      continue;
    }
    expired++;

    // Photo first, best effort (404 = already gone counts as deleted).
    // Only delete a photo whose path is exactly the announcement's
    // own upload (<author_id>/<announcement_id>.jpg). Anything else
    // — including a '..' traversal — is never deleted; the row is
    // still removed and the mismatch is logged.
    if (row.image_path) {
      const expected = `${row.author_id}/${row.id}.jpg`;
      if (row.image_path !== expected) {
        console.error(
          `[cleanup-announcements] refusing to delete unexpected image path for ${row.id}: ${row.image_path}`,
        );
        imageFailures++;
      } else {
        const photoOk = await deletePhoto(supabaseUrl, serviceRoleKey, row.image_path);
        if (photoOk) imagesDeleted++;
        else imageFailures++;
      }
    }

    // Row delete is never skipped because of a photo failure.
    if (await deleteRow(supabaseUrl, serviceRoleKey, row.id)) {
      deleted++;
    } else {
      rowFailures++;
    }
  }

  return json(200, { checked, expired, deleted, imagesDeleted, imageFailures, rowFailures });
});
