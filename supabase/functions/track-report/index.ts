import { adminClient, clientIp, cors, json, normalizeToken, sha256Hex } from "../_shared/common.ts";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  try {
    const db = adminClient();
    const ipKey = "track:" + (await sha256Hex(clientIp(req))).slice(0, 32);
    const { data: allowed } = await db.rpc("check_rate_limit", { p_key: ipKey, p_max: 20, p_window_seconds: 600 });
    if (allowed === false) return json({ error: "Too many attempts. Try again later." }, 429);

    const body = await req.json().catch(() => ({}));
    const token = normalizeToken(String(body.token ?? ""));
    if (token.length !== 20) return json({ error: "Reference not found." }, 404);

    const hash = await sha256Hex(token);
    const { data: r } = await db.from("reports")
      .select("id, category, subcategory, status, created_at, updated_at")
      .eq("tracking_token_hash", hash).maybeSingle();
    if (!r) return json({ error: "Reference not found." }, 404);

    const { data: hist } = await db.from("status_history")
      .select("new_status, changed_at").eq("report_id", r.id).order("changed_at");

    // SAFE fields only: no notes, no AI output, no reviewer identity, no contact
    return json({
      status: r.status, category: r.category, subcategory: r.subcategory,
      submitted_at: r.created_at, last_update: r.updated_at,
      history: (hist ?? []).map((h) => ({ status: h.new_status, at: h.changed_at })),
    });
  } catch (e) {
    console.error("track-report error", (e as Error).message);
    return json({ error: "Server error." }, 500);
  }
});
