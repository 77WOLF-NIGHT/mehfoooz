import { createClient } from "npm:@supabase/supabase-js@2";

export const CATEGORIES: Record<string, string[]> = {
  campus: ["Ragging","Harassment","Bullying","Theft","Fighting","Threats","Property damage","Other campus incident"],
  community: ["Public violence","Theft","Robbery","Vandalism","Public harassment","Dangerous infrastructure","Road hazard","Other community incident"],
  cyber: ["Phishing","Online scam","Fake social media account","Identity impersonation","Cyberbullying","Online harassment","Account compromise","Financial fraud","Suspicious link","Digital threat"],
};

export const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json" },
  });
}

// service_role client: lives ONLY on the server, never sent to the browser
export function adminClient() {
  const url = Deno.env.get("SUPABASE_URL");
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !key) throw new Error("server_not_configured");
  return createClient(url, key, { auth: { persistSession: false } });
}

export async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function clientIp(req: Request): string {
  return (req.headers.get("x-forwarded-for") ?? "unknown").split(",")[0].trim();
}

const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // 31 chars, no confusing 0/O/1/I/L

// 20 random chars (~99 bits). Shown to the reporter once; only its SHA-256 is stored.
export function generateToken(): string {
  let out = "";
  while (out.length < 20) {
    const b = crypto.getRandomValues(new Uint8Array(32));
    for (const x of b) {
      if (x < 248 && out.length < 20) out += ALPHABET[x % 31];
    }
  }
  return `MHZ-${out.slice(0, 5)}-${out.slice(5, 10)}-${out.slice(10, 15)}-${out.slice(15, 20)}`;
}

export function normalizeToken(input: string): string {
  let t = input.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (t.length === 23 && t.startsWith("MHZ")) t = t.slice(3); // strip prefix only when present
  return t;
}
