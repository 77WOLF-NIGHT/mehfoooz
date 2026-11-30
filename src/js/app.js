import { createClient } from "@supabase/supabase-js";

const SB_URL = import.meta.env.VITE_SUPABASE_URL;
const SB_KEY = import.meta.env.VITE_SUPABASE_KEY;
const sb = createClient(SB_URL, SB_KEY);

const SUBS = {
  campus: ["Ragging","Harassment","Bullying","Theft","Fighting","Threats","Property damage","Other campus incident"],
  community: ["Public violence","Theft","Robbery","Vandalism","Public harassment","Dangerous infrastructure","Road hazard","Other community incident"],
  cyber: ["Phishing","Online scam","Fake social media account","Identity impersonation","Cyberbullying","Online harassment","Account compromise","Financial fraud","Suspicious link","Digital threat"],
};
const CAT_LABEL = { campus: "Campus", community: "Community", cyber: "Cyber" };
const STATUS_LABEL = { new: "New", under_review: "Under review", referred: "Referred", resolved: "Resolved", closed: "Closed" };
const TRACK_LABEL = { new: "Received", under_review: "Under review", referred: "Referred to a department", resolved: "Resolved", closed: "Closed" };
const URG_RANK = { critical: 0, high: 1, medium: 2, low: 3 };

const $ = (s) => document.querySelector(s);
function h(tag, props = {}, ...kids) {           // builds DOM with textContent only => no XSS
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (k === "class") e.className = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) e.setAttribute(k, v === true ? "" : v);
  }
  for (const c of kids.flat()) { if (c == null || c === false) continue; e.append(c.nodeType ? c : document.createTextNode(String(c))); }
  return e;
}
let toastTimer;
function toast(msg, err = false) {
  const t = $("#toast"); t.textContent = msg; t.className = "toast" + (err ? " err" : ""); t.style.display = "block";
  clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.style.display = "none"), 4500);
}
const fmt = (v) => { try { return new Date(v).toLocaleString(); } catch { return String(v); } };

/* ---------------- routing ---------------- */
const VIEWS = ["home", "report", "track", "admin"];
function route() {
  const v = VIEWS.includes(location.hash.slice(1)) ? location.hash.slice(1) : "home";
  VIEWS.forEach((n) => $("#view-" + n).classList.toggle("hidden", n !== v));
  document.querySelectorAll("[data-nav]").forEach((a) => a.classList.toggle("active", a.dataset.nav === v));
  if (v === "admin") initAdmin();
  window.scrollTo({ top: 0 });
}
window.addEventListener("hashchange", route);

/* ---------------- report form ---------------- */
let photo = null;
async function loadOrgs() {
  const sel = $("#org");
  const { data, error } = await sb.from("organizations").select("id,name").order("name");
  sel.replaceChildren();
  if (error || !data?.length) { sel.append(h("option", { value: "" }, "Could not load organizations")); return; }
  data.forEach((o) => sel.append(h("option", { value: o.id }, o.name)));
}
function setCategory(cat) {
  const s = $("#subcategory"); s.replaceChildren();
  if (!SUBS[cat]) { s.append(h("option", { value: "" }, "Choose a category first")); s.disabled = true; return; }
  s.disabled = false; s.append(h("option", { value: "" }, "Choose…"));
  SUBS[cat].forEach((x) => s.append(h("option", { value: x }, x)));
}
function defaultWhen() {
  const d = new Date(); d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  $("#when").value = d.toISOString().slice(0, 16); $("#when").max = d.toISOString().slice(0, 16);
}
let gps = null;
$("#category").addEventListener("change", (e) => setCategory(e.target.value));
$("#description").addEventListener("input", (e) => ($("#charCount").textContent = e.target.value.length));
$("#anon").addEventListener("change", (e) => {
  $("#contactField").classList.toggle("hidden", e.target.checked);
  if (e.target.checked) $("#contact").value = "";
});
document.querySelectorAll("[data-cat]").forEach((a) => a.addEventListener("click", () => {
  setTimeout(() => { $("#category").value = a.dataset.cat; setCategory(a.dataset.cat); }, 0);
}));
$("#gpsBtn").addEventListener("click", () => {
  const help = $("#gpsHelp");
  if (!navigator.geolocation) { help.textContent = "GPS is not available on this device."; return; }
  help.textContent = "Locating…";
  navigator.geolocation.getCurrentPosition(
    (p) => { gps = { lat: +p.coords.latitude.toFixed(6), lng: +p.coords.longitude.toFixed(6) }; help.textContent = `GPS added (${gps.lat}, ${gps.lng}). You may also type a landmark.`; },
    () => { help.textContent = "Could not get GPS. Please type the location instead."; },
    { timeout: 10000 });
});
function compress(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file); const img = new Image();
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("bad image")); };
    img.onload = () => {
      const s = Math.min(1, 1280 / Math.max(img.width, img.height));
      const c = document.createElement("canvas"); c.width = Math.round(img.width * s); c.height = Math.round(img.height * s);
      c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);       // re-encode strips EXIF/GPS metadata
      URL.revokeObjectURL(url);
      c.toBlob((b) => {
        if (!b) return reject(new Error("bad image"));
        const r = new FileReader(); r.onload = () => resolve({ base64: String(r.result).split(",")[1], dataUrl: String(r.result) }); r.readAsDataURL(b);
      }, "image/jpeg", 0.72);
    };
    img.src = url;
  });
}
$("#photo").addEventListener("change", async (e) => {
  photo = null; const f = e.target.files[0]; const pv = $("#preview"); pv.classList.add("hidden");
  if (!f) return;
  if (!["image/jpeg", "image/png", "image/webp"].includes(f.type)) { toast("Use a JPEG, PNG or WebP image.", true); e.target.value = ""; return; }
  if (f.size > 5 * 1024 * 1024) { toast("Image is larger than 5 MB.", true); e.target.value = ""; return; }
  try { photo = await compress(f); pv.src = photo.dataUrl; pv.classList.remove("hidden"); } catch { toast("Could not read that image.", true); e.target.value = ""; }
});
let lastSubmit = 0;
$("#reportForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = $("#submitBtn");
  const f = {
    org_id: $("#org").value, category: $("#category").value, subcategory: $("#subcategory").value,
    description: $("#description").value.trim(), incident_at: $("#when").value ? new Date($("#when").value).toISOString() : "",
    location_text: $("#location").value.trim(), reporter_urgency: $("#urgency").value,
    is_anonymous: $("#anon").checked, contact: $("#anon").checked ? "" : $("#contact").value.trim(),
    latitude: gps?.lat ?? null, longitude: gps?.lng ?? null, image_base64: photo?.base64 ?? null,
  };
  if (!f.org_id || !f.category || !f.subcategory) return toast("Please choose organization, category and type.", true);
  if (f.description.length < 10) return toast("Please describe what happened (at least 10 characters).", true);
  if (!f.incident_at) return toast("Please enter when it happened.", true);
  if (Date.now() - lastSubmit < 8000) return toast("Please wait a few seconds.", true);
  btn.disabled = true; btn.textContent = "Submitting & analysing…";
  try {
    const res = await fetch(`${SB_URL}/functions/v1/submit-report`, {
      method: "POST", headers: { "Content-Type": "application/json", apikey: SB_KEY }, body: JSON.stringify(f),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Submission failed.");
    lastSubmit = Date.now();
    $("#tokenText").textContent = data.tracking_token;
    $("#aiNote").textContent = (data.ai_status === "completed"
      ? "AI analysis completed and sent to the reviewer."
      : "Your report was saved. AI analysis is currently unavailable; a human reviewer will still see it.") + (data.warning ? " " + data.warning : "");
    $("#success").classList.remove("hidden"); $("#reportForm").classList.add("hidden");
    $("#reportForm").reset(); photo = null; gps = null; $("#preview").classList.add("hidden");
    setCategory(""); $("#charCount").textContent = "0"; $("#contactField").classList.add("hidden"); defaultWhen();
    window.scrollTo({ top: 0, behavior: "smooth" });
  } catch (err) { toast(err.message, true); }
  finally { btn.disabled = false; btn.textContent = "Submit report"; }
});
$("#copyToken").addEventListener("click", async () => {
  try { await navigator.clipboard.writeText($("#tokenText").textContent); toast("Reference copied."); } catch { toast("Select and copy it manually.", true); }
});
$("#newReport").addEventListener("click", () => { $("#success").classList.add("hidden"); $("#reportForm").classList.remove("hidden"); });

/* ---------------- tracking ---------------- */
$("#trackForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const box = $("#trackResult"); box.replaceChildren(h("p", { class: "help" }, "Checking…"));
  try {
    const res = await fetch(`${SB_URL}/functions/v1/track-report`, {
      method: "POST", headers: { "Content-Type": "application/json", apikey: SB_KEY }, body: JSON.stringify({ token: $("#trackToken").value }),
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) { box.replaceChildren(h("div", { class: "alert" }, d.error || "Could not check status.")); return; }
    box.replaceChildren(
      h("p", {}, h("b", {}, "Status: "), h("span", { class: "badge b-" + d.status }, TRACK_LABEL[d.status] || d.status)),
      h("p", { class: "kv" }, `${CAT_LABEL[d.category] || d.category} · ${d.subcategory}`),
      h("p", { class: "kv" }, "Submitted: " + fmt(d.submitted_at) + " · Last update: " + fmt(d.last_update)),
      h("ul", { class: "timeline" }, d.history.map((x) => h("li", {}, h("b", {}, TRACK_LABEL[x.status] || x.status), " — " + fmt(x.at)))));
  } catch { box.replaceChildren(h("div", { class: "alert" }, "Network error. Please try again.")); }
});

/* ---------------- admin ---------------- */
let reports = [], depts = [], selected = null, adminReady = false;
async function initAdmin() {
  const { data } = await sb.auth.getSession();
  $("#loginBox").classList.toggle("hidden", !!data.session);
  $("#dash").classList.toggle("hidden", !data.session);
  if (data.session) { $("#who").textContent = "Signed in as " + data.session.user.email; await loadReports(); }
}
$("#loginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const { error } = await sb.auth.signInWithPassword({ email: $("#email").value.trim(), password: $("#password").value });
  $("#password").value = "";
  if (error) return toast("Login failed: " + error.message, true);
  initAdmin();
});
$("#logout").addEventListener("click", async () => { await sb.auth.signOut(); reports = []; selected = null; initAdmin(); });
$("#refresh").addEventListener("click", loadReports);
["#fSearch", "#fCat", "#fStatus", "#fUrg"].forEach((s) => $(s).addEventListener("input", renderRows));

const ai = (r) => [...(r.ai_analyses || [])].sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
const aiUrg = (r) => ai(r)?.result?.urgency_recommendation || null;

async function loadReports() {
  const { data, error } = await sb.from("reports")
    .select("*, departments(name), ai_analyses(*), evidence(*), status_history(*)")
    .order("created_at", { ascending: false }).limit(300);
  if (error) return toast("Could not load reports: " + error.message, true);
  reports = data;
  const d = await sb.from("departments").select("id,name,org_id").order("name"); depts = d.data || [];
  renderStats(); renderRows(); if (selected) renderDetail(selected);
}
function renderStats() {
  const c = (f) => reports.filter(f).length;
  const items = [["Total", reports.length], ["New", c((r) => r.status === "new")], ["Under review", c((r) => r.status === "under_review")],
    ["High/Critical (AI)", c((r) => ["high", "critical"].includes(aiUrg(r)))], ["AI unavailable", c((r) => r.ai_status === "unavailable" || r.ai_status === "failed")]];
  $("#stats").replaceChildren(...items.map(([l, n]) => h("div", { class: "stat" }, h("b", {}, n), h("span", {}, l))));
}
function filtered() {
  const q = $("#fSearch").value.toLowerCase(), cat = $("#fCat").value, st = $("#fStatus").value, ug = $("#fUrg").value;
  return reports.filter((r) =>
    (!cat || r.category === cat) && (!st || r.status === st) && (!ug || aiUrg(r) === ug) &&
    (!q || [r.description, r.location_text, r.subcategory].some((v) => String(v || "").toLowerCase().includes(q))))
    .sort((a, b) => (URG_RANK[aiUrg(a)] ?? 4) - (URG_RANK[aiUrg(b)] ?? 4) || b.created_at.localeCompare(a.created_at));
}
function renderRows() {
  const list = filtered(); const body = $("#rows"); body.replaceChildren();
  $("#emptyRows").classList.toggle("hidden", list.length > 0);
  list.forEach((r) => {
    const u = aiUrg(r);
    const tr = h("tr", { class: selected === r.id ? "sel" : "", tabindex: "0", onclick: () => select(r.id), onkeydown: (e) => { if (e.key === "Enter") select(r.id); } },
      h("td", {}, h("b", {}, r.id.slice(0, 8)), h("div", { class: "help" }, (r.description || "").slice(0, 60))),
      h("td", {}, CAT_LABEL[r.category], h("div", { class: "help" }, r.subcategory)),
      h("td", {}, u ? h("span", { class: "badge b-" + u }, u) : h("span", { class: "badge b-" + r.ai_status }, r.ai_status)),
      h("td", {}, h("span", { class: "badge b-" + r.status }, STATUS_LABEL[r.status])),
      h("td", {}, fmt(r.created_at)));
    body.append(tr);
  });
}
function select(id) { selected = id; renderRows(); renderDetail(id); }
const ul = (arr) => h("ul", {}, (arr || []).map((x) => h("li", {}, x)));

async function renderDetail(id) {
  const r = reports.find((x) => x.id === id); const box = $("#detail");
  if (!r) { box.replaceChildren(h("div", { class: "empty" }, "Select a report to review it.")); return; }
  const a = ai(r); const res = a?.result;
  const orgDepts = depts.filter((d) => d.org_id === r.org_id);
  const stSel = h("select", { id: "dStatus" }, Object.entries(STATUS_LABEL).map(([v, l]) => h("option", { value: v, selected: v === r.status }, l)));
  const dpSel = h("select", { id: "dDept" }, h("option", { value: "" }, "— none —"), orgDepts.map((d) => h("option", { value: d.id, selected: d.id === r.department_id }, d.name)));
  const notes = h("textarea", { id: "dNotes", maxlength: "4000", dir: "auto" }); notes.value = r.internal_notes || "";

  const aiBlock = res
    ? h("div", { class: "ai" },
        h("p", { class: "kv" }, "Model: ", h("b", {}, a.model), ` · ${a.latency_ms ?? "?"} ms · language: `, h("b", {}, res.language)),
        h("p", { class: "kv" }, "Urgency: ", h("span", { class: "badge b-" + res.urgency_recommendation }, res.urgency_recommendation),
          " · Suggested dept: ", h("b", {}, res.suggested_department), " · AI category: ", h("b", {}, `${res.category} / ${res.subcategory}`)),
        h("h3", {}, "Summary"), h("p", {}, res.summary),
        h("h3", {}, "Extracted facts"), ul(res.extracted_facts),
        h("h3", {}, "Recommended next steps"), ul(res.recommended_next_steps),
        res.warnings?.length ? [h("h3", { class: "warn" }, "Warnings"), ul(res.warnings)] : null,
        h("p", { class: "help" }, "AI suggestion only. A human reviewer must verify and decide."))
    : h("div", { class: "alert" }, a ? `AI analysis ${a.status}: ${a.error_message || "no result"}.` : "AI analysis not available for this report.");

  box.replaceChildren(
    h("h2", {}, `${CAT_LABEL[r.category]} · ${r.subcategory}`),
    h("p", { class: "kv" }, "Ref ", h("b", {}, r.id.slice(0, 8)), " · received ", fmt(r.created_at), " · incident ", fmt(r.incident_at)),
    h("p", { class: "kv" }, "Location: ", h("b", {}, r.location_text || "—"), r.latitude != null ? ` (GPS ${r.latitude}, ${r.longitude})` : ""),
    h("p", { class: "kv" }, "Reporter: ", h("b", {}, r.is_anonymous ? "Anonymous" : r.contact || "No contact given"), " · reporter urgency: ", h("b", {}, r.reporter_urgency)),
    h("h3", {}, "Original report"), h("div", { class: "orig", dir: "auto" }, r.description),
    h("h3", {}, "Gemini analysis"), aiBlock,
    h("div", { class: "evid", id: "evid" }, h("h3", {}, "Evidence"), (r.evidence || []).length ? "" : h("p", { class: "help" }, "No evidence uploaded.")),
    h("h3", {}, "Review"),
    h("div", { class: "row" }, h("div", { class: "field" }, h("label", { for: "dStatus" }, "Status"), stSel), h("div", { class: "field" }, h("label", { for: "dDept" }, "Department"), dpSel)),
    h("div", { class: "field" }, h("label", { for: "dNotes" }, "Internal notes (never shown to reporter)"), notes),
    h("button", { class: "btn btn-green", type: "button", onclick: () => saveReview(r.id) }, "Save changes"),
    h("h3", {}, "Status history"),
    h("ul", { class: "timeline" }, [...(r.status_history || [])].sort((x, y) => x.changed_at.localeCompare(y.changed_at))
      .map((x) => h("li", {}, h("b", {}, STATUS_LABEL[x.new_status] || x.new_status), " — " + fmt(x.changed_at) + (x.changed_by ? "" : " (system)")))));

  for (const ev of r.evidence || []) {                              // private bucket => short-lived signed URL
    const { data } = await sb.storage.from("evidence").createSignedUrl(ev.storage_path, 300);
    if (data?.signedUrl) $("#evid")?.append(h("img", { src: data.signedUrl, alt: "Evidence image" }));
  }
}
async function saveReview(id) {
  const { error } = await sb.from("reports").update({
    status: $("#dStatus").value, department_id: $("#dDept").value || null, internal_notes: $("#dNotes").value.trim() || null,
  }).eq("id", id);
  if (error) return toast("Could not save: " + error.message, true);
  toast("Saved."); await loadReports();
}

/* ---------------- start ---------------- */
defaultWhen(); loadOrgs(); route();
