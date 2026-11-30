import { adminClient, CATEGORIES, clientIp, cors, generateToken, json, sha256Hex } from "../_shared/common.ts";
import { analyze } from "../_shared/gemini.ts";

const URGENCIES = ["not_sure", "routine", "urgent", "immediate"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_IMAGE = 5 * 1024 * 1024;

function sniffImage(b: Uint8Array): { mime: string; ext: string } | null {
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { mime: "image/jpeg", ext: "jpg" };
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return { mime: "image/png", ext: "png" };
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50)
    return { mime: "image/webp", ext: "webp" };
  return null;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  try {
    const db = adminClient();

    // ---- rate limit (server-side, by hashed IP) ----
    const ipKey = "submit:" + (await sha256Hex(clientIp(req))).slice(0, 32);
    const { data: allowed } = await db.rpc("check_rate_limit", { p_key: ipKey, p_max: 5, p_window_seconds: 600 });
    if (allowed === false) return json({ error: "Too many reports. Please try again in a few minutes." }, 429);

    const raw = await req.text();
    if (raw.length > 8_000_000) return json({ error: "Request too large." }, 413);
    let b: Record<string, unknown>;
    try { b = JSON.parse(raw); } catch { return json({ error: "Invalid JSON." }, 400); }

    // ---- validation ----
    const errors: string[] = [];
    const orgId = String(b.org_id ?? "");
    const category = String(b.category ?? "");
    const subcategory = String(b.subcategory ?? "");
    const description = String(b.description ?? "").trim();
    const location = b.location_text ? String(b.location_text).trim().slice(0, 300) : null;
    const urgency = String(b.reporter_urgency ?? "not_sure");
    const isAnon = b.is_anonymous !== false;
    const contactRaw = b.contact ? String(b.contact).trim().slice(0, 120) : "";
    const incident = new Date(String(b.incident_at ?? ""));

    if (!UUID.test(orgId)) errors.push("Choose an organization.");
    if (!CATEGORIES[category]) errors.push("Invalid category.");
    else if (!CATEGORIES[category].includes(subcategory)) errors.push("Invalid subcategory.");
    if (description.length < 10 || description.length > 4000) errors.push("Description must be 10–4000 characters.");
    if (!URGENCIES.includes(urgency)) errors.push("Invalid urgency.");
    if (isNaN(incident.getTime())) errors.push("Invalid incident date.");
    else if (incident.getTime() > Date.now() + 5 * 60_000) errors.push("Incident time cannot be in the future.");
    else if (incident.getTime() < Date.now() - 5 * 365 * 86400_000) errors.push("Incident date is too old.");

    let lat: number | null = null, lng: number | null = null;
    if (b.latitude != null && b.longitude != null && b.latitude !== "" && b.longitude !== "") {
      lat = Number(b.latitude); lng = Number(b.longitude);
      if (!(lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180)) errors.push("Invalid GPS coordinates.");
    }
    if (errors.length) return json({ error: errors.join(" ") }, 400);

    const { data: org } = await db.from("organizations").select("id").eq("id", orgId).maybeSingle();
    if (!org) return json({ error: "Unknown organization." }, 400);

    // ---- image (optional) ----
    let image: { bytes: Uint8Array; mime: string; ext: string } | null = null;
    let warning: string | null = null;
    if (typeof b.image_base64 === "string" && b.image_base64.length > 0) {
      try {
        const bytes = Uint8Array.from(atob(b.image_base64), (c) => c.charCodeAt(0));
        const kind = sniffImage(bytes);
        if (!kind) warning = "Image was not a valid JPEG/PNG/WebP and was not saved.";
        else if (bytes.length > MAX_IMAGE) warning = "Image was larger than 5 MB and was not saved.";
        else image = { bytes, ...kind };
      } catch { warning = "Image could not be read and was not saved."; }
    }

    // ---- store original report (secret token is hashed) ----
    const token = generateToken();
    const tokenHash = await sha256Hex(token.replace(/^MHZ-/, "").replaceAll("-", ""));
    const { data: report, error: insErr } = await db.from("reports").insert({
      org_id: orgId, tracking_token_hash: tokenHash, category, subcategory, description,
      incident_at: incident.toISOString(), location_text: location, latitude: lat, longitude: lng,
      is_anonymous: isAnon, contact: isAnon || !contactRaw ? null : contactRaw,
      reporter_urgency: urgency,
    }).select("id").single();
    if (insErr || !report) {
      console.error("insert failed", insErr?.code);
      return json({ error: "Could not save the report. Please try again." }, 500);
    }

    // ---- evidence (private bucket) ----
    if (image) {
      const path = `${orgId}/${report.id}/${crypto.randomUUID()}.${image.ext}`;
      const up = await db.storage.from("evidence").upload(path, image.bytes, { contentType: image.mime, upsert: false });
      if (up.error) warning = "Report saved, but the image could not be stored.";
      else await db.from("evidence").insert({ report_id: report.id, storage_path: path, mime_type: image.mime, size_bytes: image.bytes.length });
    }

    // ---- Gemini analysis (failure never loses the report) ----
    let aiStatus: "completed" | "failed" | "unavailable" = "unavailable";
    try {
      const { data: depts } = await db.from("departments").select("name").eq("org_id", orgId);
      const outcome = await analyze({
        category, subcategory, description, location,
        incident_at: incident.toISOString(), departments: (depts ?? []).map((d) => d.name),
      });
      aiStatus = outcome.status;
      await db.from("ai_analyses").insert({
        report_id: report.id, model: outcome.model, status: outcome.status === "completed" ? "completed" : "failed",
        result: outcome.status === "completed" ? outcome.result : null,
        error_message: outcome.status === "completed" ? null : outcome.error,
        latency_ms: outcome.latencyMs,
      });
      if (outcome.status !== "completed") console.error("gemini", outcome.status, outcome.error);
    } catch (e) {
      console.error("analysis pipeline error", (e as Error).message);
    }
    await db.from("reports").update({ ai_status: aiStatus }).eq("id", report.id);

    return json({ tracking_token: token, ai_status: aiStatus, warning }, 201);
  } catch (e) {
    console.error("submit-report error", (e as Error).message);
    return json({ error: "Server error. Please try again." }, 500);
  }
});
