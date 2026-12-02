// Amazon emails -> Faux Pilot.
// 1) The app (signed in) asks for its private key: { action: "token" }.
// 2) The Google script in your Gmail posts new Amazon emails with that key every 3 days.
//    Only order numbers, Amazon's item labels, totals and refund amounts are saved.
import { createClient } from "jsr:@supabase/supabase-js@2";
import { parseAmazon } from "./parse.ts";

const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false, autoRefreshToken: false } });
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...CORS, "Content-Type": "application/json" } });
const etDate = (iso: string) => new Date(iso).toLocaleDateString("en-CA", { timeZone: "America/New_York" });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const body = await req.json().catch(() => ({}));

    if (body.action === "token") {
      const uc = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, { global: { headers: { Authorization: req.headers.get("Authorization") || "" } } });
      const { data: { user } } = await uc.auth.getUser();
      if (!user) return json({ error: "Please sign in again." }, 401);
      const key = "amz_token:" + user.id;
      const { data: have } = await admin.from("money_settings").select("value").eq("key", key).maybeSingle();
      if (have?.value && !body.reset) return json({ token: have.value });
      const b = crypto.getRandomValues(new Uint8Array(24));
      const token = btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      await admin.from("money_settings").upsert({ key, value: token }, { onConflict: "key" });
      return json({ token });
    }

    const token = String(body.token || "");
    if (token.length < 20) return json({ error: "Missing key" }, 401);
    const { data: hit } = await admin.from("money_settings").select("key").like("key", "amz_token:%").eq("value", token).maybeSingle();
    if (!hit) return json({ error: "That key isn't valid anymore. Copy the script again from Faux Pilot." }, 401);
    const owner = hit.key.slice("amz_token:".length);

    const msgs = Array.isArray(body.messages) ? body.messages.slice(0, 300) : [];
    const rows: Record<string, unknown>[] = [];
    for (const m of msgs) {
      if (!m?.id || !m?.date) continue;
      for (const r of parseAmazon(String(m.subject || ""), String(m.from || ""), String(m.text || "").slice(0, 12000))) {
        rows.push({ owner, msg_id: String(m.id).slice(0, 80), date: etDate(m.date), ...r, order_id: r.order_id || "" });
      }
    }
    if (rows.length) {
      const { error } = await admin.from("money_amazon_mail").upsert(rows, { onConflict: "owner,msg_id,order_id", ignoreDuplicates: true });
      if (error) throw error;
    }
    return json({ ok: true, emails: msgs.length, orders: rows.filter((r) => r.kind === "order").length, refunds: rows.filter((r) => r.kind === "refund").length });
  } catch (e) {
    console.error(e);
    return json({ error: (e as Error).message || String(e) }, 400);
  }
});
