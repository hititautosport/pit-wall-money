// Called by the app (signed in). Actions: ping, link, exchange, sync, remove, push_key, push_test.
import { createClient } from "jsr:@supabase/supabase-js@2";
import { admin, linkAccounts, markError, plaid, PLAID_ENV, syncItem, WEBHOOK_URL } from "../_shared/money.ts";
import { pushTo, runAlerts, vapidPublic } from "../_shared/alerts.ts";

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...CORS, "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const userClient = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, { global: { headers: { Authorization: req.headers.get("Authorization") || "" } } });
    const { data: { user } } = await userClient.auth.getUser();
    if (!user) return json({ error: "Please sign in again." }, 401);
    const body = await req.json().catch(() => ({}));
    const own = async (itemId: string) => {
      const { data } = await admin.from("money_plaid_items").select("*").eq("item_id", itemId).eq("owner", user.id).single();
      if (!data) throw new Error("That bank connection wasn't found.");
      return data;
    };

    if (body.action === "ping") {
      let keys = "ok";
      try { await plaid("/link/token/create", { client_name: "Faux Pilot", user: { client_user_id: user.id }, products: ["transactions"], country_codes: ["US"], language: "en" }); }
      catch (e) { keys = (e as Error).message; }
      return json({ env: PLAID_ENV, keys });
    }

    if (body.action === "link") {
      const req: Record<string, unknown> = { client_name: "Faux Pilot", user: { client_user_id: user.id }, country_codes: ["US"], language: "en", webhook: WEBHOOK_URL };
      if (body.item_id) {
        req.access_token = (await own(body.item_id)).access_token; // fix a login (update mode)
        if (body.kind === "liab") req.additional_consented_products = ["liabilities"]; // let the bank share card due dates
      }
      else if (body.kind === "inv") req.products = ["investments"]; // brokerages, 401(k)s, crypto
      else { req.products = ["transactions"]; req.optional_products = ["investments"]; req.transactions = { days_requested: 730 }; }
      const r = await plaid("/link/token/create", req);
      return json({ link_token: r.link_token, env: PLAID_ENV });
    }

    if (body.action === "exchange") {
      const ex = await plaid("/item/public_token/exchange", { public_token: body.public_token });
      const institution = String(body.institution || "Bank").slice(0, 80);
      const { error: e1 } = await admin.from("money_plaid_items").upsert({ item_id: ex.item_id, owner: user.id, access_token: ex.access_token, institution, env: PLAID_ENV, has_tx: body.kind !== "inv", has_inv: body.kind === "inv" ? true : null });
      if (e1) throw e1;
      const { error: e2 } = await admin.from("money_connections").upsert({ item_id: ex.item_id, owner: user.id, institution, env: PLAID_ENV, status: "syncing" });
      if (e2) throw e2;
      const acc = await plaid("/accounts/get", { access_token: ex.access_token });
      await linkAccounts(user.id, ex.item_id, acc.accounts || [], institution);
      // pull what's ready now; Plaid's webhook brings the rest of the history as it arrives
      // @ts-ignore EdgeRuntime is provided by Supabase
      EdgeRuntime.waitUntil(syncItem(ex.item_id).catch((e) => markError(ex.item_id, e)));
      return json({ ok: true, item_id: ex.item_id, accounts: (acc.accounts || []).length });
    }

    if (body.action === "sync") {
      const { data: items } = await admin.from("money_plaid_items").select("item_id").eq("owner", user.id).eq("env", PLAID_ENV);
      const out: Record<string, unknown> = {};
      for (const it of items || []) {
        try { out[it.item_id] = await syncItem(it.item_id); } catch (e) { await markError(it.item_id, e); out[it.item_id] = { error: (e as Error).message }; }
      }
      return json({ ok: true, results: out });
    }

    // home screen alerts
    if (body.action === "alerts") return json({ ok: true, ...(await runAlerts(user.id, { push: false })) });
    if (body.action === "push_key") return json({ key: await vapidPublic() });
    if (body.action === "push_test") {
      const sent = await pushTo(user.id, { title: "Faux Pilot alerts are on", body: "You'll get a heads-up here when something needs a look.", badge: 1 });
      return json({ ok: true, sent });
    }

    if (body.action === "remove") {
      const it = await own(body.item_id);
      try { await plaid("/item/remove", { access_token: it.access_token }); } catch (_) { /* already gone at Plaid */ }
      const { data: accts } = await admin.from("money_accounts").select("id").eq("plaid_item_id", it.item_id);
      const ids = (accts || []).map((a) => a.id);
      if (it.env === "sandbox" && ids.length) {
        // test bank: delete its fake transactions and accounts so nothing fake stays in your history
        await admin.from("money_transactions").delete().in("account_id", ids).eq("source", "plaid");
        const { data: left } = await admin.from("money_transactions").select("account_id").in("account_id", ids);
        const keep = new Set((left || []).map((r) => r.account_id));
        const drop = ids.filter((id) => !keep.has(id));
        if (drop.length) await admin.from("money_accounts").delete().in("id", drop);
      }
      if (ids.length) {
        await admin.from("money_holdings").delete().in("account_id", ids);
        await admin.from("money_accounts").update({ plaid_account_id: null, plaid_item_id: null }).in("id", ids);
      }
      await admin.from("money_connections").delete().eq("item_id", it.item_id);
      await admin.from("money_plaid_items").delete().eq("item_id", it.item_id);
      return json({ ok: true });
    }

    return json({ error: "Unknown action" }, 400);
  } catch (e) {
    console.error(e);
    return json({ error: (e as Error).message || String(e), code: (e as { code?: string }).code }, 400);
  }
});
