// Amazon emails -> Faux Pilot.
// 1) The app (signed in) asks for its private key: { action: "token" }.
// 2) The Google script in your Gmail posts new Amazon emails with that key every 3 days.
//    Only order numbers, Amazon's item labels, totals and refund amounts are saved.
// 3) The "Sync Amazon" Safari bookmark (amz.js) posts the same key with your recent orders read from
//    amazon.com: item names, prices, order totals and card charges (no addresses or payment details).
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

    // ---- Sync Amazon (the Safari bookmark on amazon.com) ----
    // "known": which orders are already saved with their items, so the bookmark can skip them.
    if (body.action === "known") {
      const since = new Date(Date.now() - 120 * 864e5).toISOString().slice(0, 10);
      const { data } = await admin.from("money_amazon_orders").select("order_id,order_date,items").eq("owner", owner).gte("order_date", since);
      // orders from the last 10 days get read again (they may still ship in pieces or change)
      const fresh = new Date(Date.now() - 10 * 864e5).toISOString().slice(0, 10);
      return json({ known: (data || []).filter((o) => Array.isArray(o.items) && o.items.length && o.order_date && o.order_date < fresh).map((o) => o.order_id) });
    }
    // "orders": item names, prices, totals and card charges read from your order pages.
    if (body.action === "orders") {
      const num = (v: unknown) => { const n = Number(v); return isFinite(n) ? Math.round(n * 100) / 100 : null; };
      const day = (v: unknown) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v)) ? String(v) : null);
      const rows = (Array.isArray(body.orders) ? body.orders.slice(0, 200) : [])
        .filter((o: { id?: string }) => /^\d{3}-\d{7}-\d{7}$/.test(String(o?.id || "")))
        // deno-lint-ignore no-explicit-any
        .map((o: any) => ({
          owner, order_id: o.id, order_date: day(o.date), total: num(o.total), subtotal: num(o.subtotal),
          // deno-lint-ignore no-explicit-any
          items: (Array.isArray(o.items) ? o.items : []).slice(0, 60).map((i: any) => ({ name: String(i.name || "").slice(0, 300), price: num(i.price), qty: Math.max(1, Math.min(99, Number(i.qty) || 1)) })).filter((i: { name: string }) => i.name),
          // deno-lint-ignore no-explicit-any
          charges: (Array.isArray(o.charges) ? o.charges : []).slice(0, 20).map((c: any) => ({ amount: num(c.amount), date: day(c.date), last4: String(c.last4 || "").slice(0, 4) || null, refund: !!c.refund })).filter((c: { amount: number | null }) => c.amount != null),
          synced_at: new Date().toISOString(),
        }))
        // don't overwrite a good earlier read with an empty one
        .filter((r: { items: unknown[]; total: number | null }) => r.items.length || r.total != null);
      const full = rows.filter((r: { items: unknown[] }) => r.items.length), bare = rows.filter((r: { items: unknown[] }) => !r.items.length);
      if (full.length) {
        const { error } = await admin.from("money_amazon_orders").upsert(full, { onConflict: "owner,order_id" });
        if (error) throw error;
      }
      if (bare.length) {
        const { error } = await admin.from("money_amazon_orders").upsert(bare, { onConflict: "owner,order_id", ignoreDuplicates: true });
        if (error) throw error;
      }
      if (body.debug) await admin.from("money_settings").upsert({ key: "amz_debug:" + owner, value: JSON.stringify({ at: new Date().toISOString(), ...body.debug }).slice(0, 60000) }, { onConflict: "key" });
      await admin.from("money_settings").upsert({ key: "amz_synced:" + owner, value: new Date().toISOString() }, { onConflict: "key" });
      return json({ ok: true, orders: rows.length, items: rows.reduce((s: number, r: { items: unknown[] }) => s + r.items.length, 0) });
    }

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
