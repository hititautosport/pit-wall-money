// Faux Pilot home screen widget (Scriptable on iPhone).
// 1) The app (signed in) asks for the widget's private key: POST { action: "token" }.
// 2) The widget asks every ~15 minutes: GET ?k=KEY. It gets this month's spending line, worked out fresh
//    from your transactions, against the budget pace the app last saved (money_widget). Nothing else.
import { createClient } from "jsr:@supabase/supabase-js@2";

const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false, autoRefreshToken: false } });
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type", "Access-Control-Allow-Methods": "GET, POST, OPTIONS" };
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": "no-store" } });
const r2 = (n: number) => Math.round(n * 100) / 100;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    if (req.method === "POST") {
      const body = await req.json().catch(() => ({}));
      if (body.action !== "token") return json({ error: "Unknown action" }, 400);
      const uc = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, { global: { headers: { Authorization: req.headers.get("Authorization") || "" } } });
      const { data: { user } } = await uc.auth.getUser();
      if (!user) return json({ error: "Please sign in again." }, 401);
      const key = "wid_token:" + user.id;
      const { data: have } = await admin.from("money_settings").select("value").eq("key", key).maybeSingle();
      if (have?.value && !body.reset) return json({ token: have.value });
      const b = crypto.getRandomValues(new Uint8Array(24));
      const token = btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      await admin.from("money_settings").upsert({ key, value: token }, { onConflict: "key" });
      return json({ token });
    }

    const k = new URL(req.url).searchParams.get("k") || "";
    if (k.length < 20) return json({ error: "Missing key" }, 401);
    const { data: hit } = await admin.from("money_settings").select("key").like("key", "wid_token:%").eq("value", k).maybeSingle();
    if (!hit) return json({ error: "This widget's key isn't valid anymore. Copy the widget script again from Faux Pilot." }, 401);
    const owner = hit.key.slice("wid_token:".length);

    // today, in your time zone
    const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
    const [y, m, d] = today.split("-").map(Number);
    const month = today.slice(0, 7), dim = new Date(y, m, 0).getDate(), day = d;
    const start = month + "-01", end = month + "-" + String(dim).padStart(2, "0");

    const [{ data: snap }, { data: cats }, { data: txs, error: te }] = await Promise.all([
      admin.from("money_widget").select("*").eq("owner", owner).maybeSingle(),
      admin.from("money_categories").select("id,kind").eq("owner", owner),
      admin.from("money_transactions").select("id,date,amount,category_id,excluded,created_at").eq("owner", owner).gte("date", start).lte("date", end).eq("excluded", false),
    ]);
    if (te) throw te;
    const kind: Record<string, string> = Object.fromEntries((cats || []).map((c) => [c.id, c.kind]));
    // same rule as the app: a category counts as spending unless it's income/transfer (no category counts too)
    const spend = (c: string | null) => !c || !kind[c] || kind[c] === "spend";
    const ids = (txs || []).map((t) => t.id);
    const splits: Record<string, { amount: number; category_id: string }[]> = {};
    for (let i = 0; i < ids.length; i += 300) {
      const { data } = await admin.from("money_splits").select("transaction_id,amount,category_id").in("transaction_id", ids.slice(i, i + 300));
      for (const s of data || []) (splits[s.transaction_id] ||= []).push(s);
    }
    const daily = new Array(dim).fill(0);
    let lastAt = "";
    for (const t of txs || []) {
      const amt = Number(t.amount), sg = amt < 0 ? -1 : 1, di = Number(t.date.slice(8)) - 1;
      const lines = splits[t.id]?.length ? splits[t.id].map((s) => ({ amt: sg * Math.abs(Number(s.amount)), cat: s.category_id })) : [{ amt, cat: t.category_id }];
      for (const l of lines) if (spend(l.cat)) daily[di] -= l.amt;
      if (t.created_at > lastAt) lastAt = t.created_at;
    }
    let c = 0;
    const cc = daily.slice(0, day).map((v) => r2(c += v));
    const tb = snap ? Number(snap.tb) : 0;
    // budget pace: what the app saved for this month, or an even spread if the month just turned over
    const pc = snap && snap.month === month && Array.isArray(snap.pc) && snap.pc.length === dim ? snap.pc.map(Number) : Array.from({ length: dim }, (_, i) => r2(tb * (i + 1) / dim));
    const spent = cc[day - 1] || 0;
    return json({ month, day, dim, tb, pc, cc, spent: r2(spent), left: r2(tb - spent), under: r2((pc[day - 1] || 0) - spent), newest: lastAt || null, pace_saved: snap?.updated_at || null, now: new Date().toISOString() });
  } catch (e) {
    console.error(e);
    return json({ error: (e as Error).message || String(e) }, 400);
  }
});
