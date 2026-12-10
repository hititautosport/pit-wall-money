// Plaid calls this when new transactions are ready; the daily schedule calls it too.
// It never trusts data in the request: it only uses the item id to run a normal sync with the stored token.
import { admin, markError, PLAID_ENV, syncItem } from "../_shared/money.ts";
import { runAlerts, runAllAlerts } from "../_shared/alerts.ts";

const ok = () => new Response("ok");

Deno.serve(async (req) => {
  const body = await req.json().catch(() => ({}));

  if (body.cron) {
    const { data: k } = await admin.from("money_settings").select("value").eq("key", "cron_key").single();
    if (!k || body.key !== k.value) return new Response("no", { status: 401 });
    const { data: items } = await admin.from("money_plaid_items").select("item_id").eq("env", PLAID_ENV);
    // @ts-ignore EdgeRuntime is provided by Supabase
    EdgeRuntime.waitUntil((async () => {
      for (const it of items || []) { try { await syncItem(it.item_id); } catch (e) { await markError(it.item_id, e); } }
      await runAllAlerts(); // card payoff check, then a home screen alert if something new turned up
    })());
    return ok();
  }

  const { webhook_type, webhook_code, item_id } = body;
  if (!item_id) return ok();
  const { data: it } = await admin.from("money_plaid_items").select("item_id,owner").eq("item_id", item_id).single();
  if (!it) return ok();

  if (webhook_type === "TRANSACTIONS" && ["SYNC_UPDATES_AVAILABLE", "INITIAL_UPDATE", "HISTORICAL_UPDATE", "DEFAULT_UPDATE"].includes(webhook_code)) {
    // sync, then check for anything new worth a heads-up (big purchase, double charge, card due)
    // @ts-ignore EdgeRuntime is provided by Supabase
    EdgeRuntime.waitUntil(syncItem(item_id).catch((e) => markError(item_id, e)).then(() => runAlerts(it.owner)).catch((e) => console.error("alerts", e)));
  } else if ((webhook_type === "HOLDINGS" || webhook_type === "INVESTMENTS_TRANSACTIONS") && webhook_code === "DEFAULT_UPDATE") {
    // @ts-ignore EdgeRuntime is provided by Supabase
    EdgeRuntime.waitUntil(syncItem(item_id).catch((e) => markError(item_id, e)));
  } else if (webhook_type === "ITEM") {
    if (["PENDING_EXPIRATION", "PENDING_DISCONNECT"].includes(webhook_code) || (webhook_code === "ERROR" && body.error?.error_code === "ITEM_LOGIN_REQUIRED")) {
      await admin.from("money_connections").update({ status: "needs_login", error: "Your bank needs you to log in again." }).eq("item_id", item_id);
    } else if (webhook_code === "LOGIN_REPAIRED") {
      await admin.from("money_connections").update({ status: "ok", error: null }).eq("item_id", item_id);
    } else if (webhook_code === "ERROR") {
      await admin.from("money_connections").update({ status: "error", error: String(body.error?.error_message || "Bank connection error").slice(0, 300) }).eq("item_id", item_id);
    }
  }
  return ok();
});
