// TeamTask — send-push Edge Function (Deno).
//
// Trigger: Supabase Database Webhook on public.notifications INSERT.
// Every notifications INSERT must be able to trigger a push, so this
// function is the ONLY sender — there is no per-event sender code
// anywhere in the app.
//
// Auth: the Database Webhook cannot send a user JWT, so this function
// runs with verify_jwt = false (see config.toml) and authenticates the
// webhook with a shared-secret header instead: the request must carry
// `x-webhook-secret` equal to the WEBHOOK_SECRET env var. If
// WEBHOOK_SECRET is unset, every request is rejected — an
// unauthenticated webhook is never accepted.
//
// Env vars (set with `supabase secrets set ...`, never hard-coded):
//   WEBHOOK_SECRET            - shared secret, must match the webhook header
//   SUPABASE_URL              - project URL (used for the PostgREST lookup)
//   SUPABASE_SERVICE_ROLE_KEY - service_role key (bypasses RLS to read
//                               push_subscriptions for the notified user)
//   VAPID_PUBLIC_KEY          - VAPID public key (same key as push.js)
//   VAPID_PRIVATE_KEY         - VAPID private key (from the parent's 0600 file)
//   VAPID_SUBJECT             - mailto: contact, e.g. mailto:team@example.com
//
// Behaviour per endpoint: 404/410 (expired subscription) -> delete
// that push_subscriptions row and continue; any other error -> log
// and continue. One bad endpoint never fails the whole batch.
// Response is always 2xx JSON { sent, failed, expired } on a handled
// request (4xx only for a missing/unauthenticated webhook or a
// payload with no usable record).

import * as webpush from "https://esm.sh/web-push@3.6.7";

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

interface PushSubscriptionRow {
  endpoint: string;
  p256dh: string;
  auth: string;
}

async function getSubscriptions(
  supabaseUrl: string,
  serviceRoleKey: string,
  userId: string,
): Promise<PushSubscriptionRow[]> {
  const url =
    `${supabaseUrl}/rest/v1/push_subscriptions` +
    `?user_id=eq.${encodeURIComponent(userId)}` +
    `&select=endpoint,p256dh,auth`;
  const res = await fetch(url, {
    headers: {
      apikey: serviceRoleKey,
      Authorization: `Bearer ${serviceRoleKey}`,
      Accept: "application/json",
    },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`push_subscriptions lookup failed: HTTP ${res.status} ${text}`);
  }
  return (await res.json()) as PushSubscriptionRow[];
}

async function deleteSubscription(
  supabaseUrl: string,
  serviceRoleKey: string,
  userId: string,
  endpoint: string,
): Promise<void> {
  const url =
    `${supabaseUrl}/rest/v1/push_subscriptions` +
    `?user_id=eq.${encodeURIComponent(userId)}` +
    `&endpoint=eq.${encodeURIComponent(endpoint)}`;
  const res = await fetch(url, {
    method: "DELETE",
    headers: {
      apikey: serviceRoleKey,
      Authorization: `Bearer ${serviceRoleKey}`,
    },
  });
  if (!res.ok) {
    console.error(
      `[send-push] failed to delete expired subscription for user ${userId}: HTTP ${res.status}`,
    );
  }
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return json(405, { error: "method_not_allowed" });
  }

  // --- Auth: shared-secret header. Unset secret = reject everything. ---
  const webhookSecret = env("WEBHOOK_SECRET");
  if (!webhookSecret) {
    console.error("[send-push] WEBHOOK_SECRET is not set; refusing webhook");
    return json(500, { error: "webhook_secret_not_configured" });
  }
  if (req.headers.get("x-webhook-secret") !== webhookSecret) {
    return json(401, { error: "unauthorized" });
  }

  // --- Parse the Database Webhook payload. ---
  // Supabase sends { type: "INSERT", table, schema, record: <new row>,
  // old_record: null }. The envelope is validated, then the row is
  // re-fetched from the database by id — the caller-supplied record
  // is NEVER trusted for the recipient or the message. A bare row is
  // no longer accepted: without the envelope there is nothing to
  // validate against.
  let payload: Record<string, unknown>;
  try {
    payload = (await req.json()) as Record<string, unknown>;
  } catch {
    return json(400, { error: "invalid_json" });
  }
  if (payload.type !== "INSERT" || payload.table !== "notifications" ||
      payload.schema !== "public") {
    return json(400, { error: "unexpected_payload" });
  }
  const record = payload.record as Record<string, unknown> | undefined;
  const recordId = record?.id as string | undefined;
  if (!record || typeof recordId !== "string" || !recordId) {
    return json(400, { error: "missing_record_id" });
  }

  const supabaseUrl = env("SUPABASE_URL");
  const serviceRoleKey = env("SUPABASE_SERVICE_ROLE_KEY");
  const vapidPublicKey = env("VAPID_PUBLIC_KEY");
  const vapidPrivateKey = env("VAPID_PRIVATE_KEY");
  const vapidSubject = env("VAPID_SUBJECT");
  if (!supabaseUrl || !serviceRoleKey || !vapidPublicKey || !vapidPrivateKey || !vapidSubject) {
    console.error("[send-push] missing required env var(s)");
    return json(500, { error: "missing_configuration" });
  }

  // Re-fetch the row: send only the DB-stored user_id / message.
  // If the row is missing or differs from the payload, drop the send.
  let dbRow: Record<string, unknown>;
  try {
    const res = await fetch(
      `${supabaseUrl}/rest/v1/notifications?id=eq.${encodeURIComponent(recordId)}&select=id,user_id,message`,
      {
        headers: {
          apikey: serviceRoleKey,
          Authorization: `Bearer ${serviceRoleKey}`,
          Accept: "application/json",
        },
      },
    );
    if (!res.ok) throw new Error(`notifications lookup failed: HTTP ${res.status}`);
    const rows = (await res.json()) as Record<string, unknown>[];
    if (!rows || rows.length === 0) {
      console.warn(`[send-push] notification ${recordId} not found; dropping send`);
      return json(200, { sent: 0, failed: 0, expired: 0 });
    }
    dbRow = rows[0];
  } catch (err) {
    console.error("[send-push] notification lookup error:", err);
    return json(500, { error: "notification_lookup_failed" });
  }
  if (dbRow.user_id !== record.user_id || dbRow.message !== record.message) {
    console.warn(`[send-push] notification ${recordId} differs from payload; dropping send`);
    return json(200, { sent: 0, failed: 0, expired: 0 });
  }

  const userId = dbRow.user_id as string | undefined;
  const messageRaw = dbRow.message as string | undefined;
  if (!userId || typeof messageRaw !== "string" || !messageRaw) {
    return json(400, { error: "missing_user_id_or_message" });
  }
  // Push payloads are small; cap the message so a long DB value
  // cannot bloat the notification.
  const message = messageRaw.slice(0, 1000);

  let subscriptions: PushSubscriptionRow[];
  try {
    subscriptions = await getSubscriptions(supabaseUrl, serviceRoleKey, userId);
  } catch (err) {
    console.error("[send-push] subscription lookup error:", err);
    return json(500, { error: "subscription_lookup_failed" });
  }

  if (subscriptions.length === 0) {
    return json(200, { sent: 0, failed: 0, expired: 0 });
  }

  webpush.setVapidDetails(vapidSubject, vapidPublicKey, vapidPrivateKey);
  const pushPayload = JSON.stringify({
    title: "Ouroboros App",
    body: message,
    url: "/",
  });

  let sent = 0;
  let failed = 0;
  let expired = 0;

  for (const sub of subscriptions) {
    try {
      await webpush.sendNotification(
        { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
        pushPayload,
        // High urgency: FCM delivers at once even when the phone is
        // dozing, instead of holding the push for a later batch.
        { urgency: "high" },
      );
      sent++;
    } catch (err) {
      const statusCode = (err as { statusCode?: number })?.statusCode;
      if (statusCode === 404 || statusCode === 410) {
        // Expired/gone subscription: prune the row so we stop trying.
        expired++;
        await deleteSubscription(supabaseUrl, serviceRoleKey, userId, sub.endpoint);
      } else {
        failed++;
        console.error(
          `[send-push] send failed for user ${userId} endpoint ${sub.endpoint}:`,
          err,
        );
      }
    }
  }

  console.log(
    `[send-push] user ${userId}: sent=${sent} failed=${failed} expired=${expired}`,
  );
  return json(200, { sent, failed, expired });
});
