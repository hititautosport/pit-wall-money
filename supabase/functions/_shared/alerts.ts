// Card payoff check and home screen alerts (web push with an app badge).
// The same card check runs in the app, so what you see on the Cash flow page matches the alert.
import webpush from "npm:web-push@3.6.7";
import { admin } from "./money.ts";

const APP_URL = "https://hititautosport.github.io/pit-wall-money/";
const MN = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const money = (n: number) => "$" + Math.round(n).toLocaleString("en-US");

// Month keys like 2026-10, counting back from the current month in Eastern time.
function monthsBack(n: number) {
  const now = new Date(new Date().toLocaleString("en-US", { timeZone: "America/New_York" }));
  const d = new Date(now.getFullYear(), now.getMonth() - n, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}
const label = (k: string) => MN[+k.slice(5) - 1];

// Charges are matched to payments one month later, since a statement is paid after it closes.
// Charged: the 3 months before last month's payments. Paid: the last 3 full months.
export function cardWindow() {
  return { charged: [monthsBack(4), monthsBack(3), monthsBack(2)], paid: [monthsBack(3), monthsBack(2), monthsBack(1)] };
}

export async function cardCheck(owner: string) {
  const { data: cards } = await admin.from("money_accounts").select("id,name").eq("owner", owner).eq("kind", "credit").eq("closed", false);
  if (!cards?.length) return null;
  const w = cardWindow();
  const { data: tx } = await admin.from("money_transactions").select("account_id,date,amount,kind,category_id")
    .in("account_id", cards.map((c) => c.id)).gte("date", w.charged[0] + "-01").lt("date", monthsBack(0) + "-01");
  const per: Record<string, { name: string; charged: number; paid: number }> = {};
  for (const c of cards) per[c.id] = { name: String(c.name).replace(/\s*\.{2,}\s*\d+$/, "").trim() || c.name, charged: 0, paid: 0 };
  for (const t of tx || []) {
    const p = per[t.account_id], m = t.date.slice(0, 7), a = Number(t.amount), isPay = t.kind === "transfer" || t.category_id === "transfer";
    if (!isPay && w.charged.includes(m)) p.charged -= a;
    if (isPay && a > 0 && w.paid.includes(m)) p.paid += a;
  }
  // A card is "building" when noticeably more was charged than paid: over $100 and over 15% of its charges.
  const bad = Object.values(per).filter((p) => p.charged > 0 && p.charged - p.paid > Math.max(100, p.charged * 0.15));
  if (!bad.length) return null;
  const charged = bad.reduce((x, p) => x + p.charged, 0), paid = bad.reduce((x, p) => x + p.paid, 0);
  return {
    key: "cards:" + monthsBack(1),
    title: "Card balance is building",
    body: `${bad.map((p) => p.name).join(" and ")}: ${money(charged)} charged ${label(w.charged[0])}–${label(w.charged[2])}, but only ${money(paid)} paid ${label(w.paid[0])}–${label(w.paid[2])}. About ${money(charged - paid)} carried over.`,
  };
}

async function vapid() {
  const { data } = await admin.from("money_settings").select("key,value").in("key", ["vapid_public", "vapid_private"]);
  const m = Object.fromEntries((data || []).map((r) => [r.key, r.value]));
  if (m.vapid_public && m.vapid_private) return { pub: m.vapid_public, priv: m.vapid_private };
  const k = webpush.generateVAPIDKeys();
  await admin.from("money_settings").upsert([{ key: "vapid_public", value: k.publicKey }, { key: "vapid_private", value: k.privateKey }], { onConflict: "key" });
  return { pub: k.publicKey, priv: k.privateKey };
}
export async function vapidPublic() { return (await vapid()).pub; }

// Sends one notification to every phone this person turned alerts on for. Dead subscriptions are removed.
export async function pushTo(owner: string, msg: { title: string; body: string; badge: number }) {
  const { pub, priv } = await vapid();
  webpush.setVapidDetails(APP_URL, pub, priv);
  const { data: subs } = await admin.from("money_push_subs").select("*").eq("owner", owner);
  let sent = 0;
  for (const s of subs || []) {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify({ ...msg, url: APP_URL }), { TTL: 86400, urgency: "normal" });
      sent++;
    } catch (e) {
      const code = (e as { statusCode?: number }).statusCode;
      if (code === 404 || code === 410) await admin.from("money_push_subs").delete().eq("endpoint", s.endpoint);
      else console.error("push failed", code, (e as Error).message);
    }
  }
  return sent;
}

// Daily: record any new alert, then send each alert that hasn't been seen or sent yet.
export async function runAlerts(owner: string) {
  const a = await cardCheck(owner);
  if (a) await admin.from("money_alerts").upsert({ owner, ...a }, { onConflict: "owner,key", ignoreDuplicates: true });
  const { data: open } = await admin.from("money_alerts").select("*").eq("owner", owner).is("dismissed_at", null).order("created_at");
  const due = (open || []).filter((x) => !x.notified_at);
  for (const x of due) {
    await pushTo(owner, { title: x.title, body: x.body || "", badge: (open || []).length });
    await admin.from("money_alerts").update({ notified_at: new Date().toISOString() }).eq("id", x.id);
  }
  return { open: (open || []).length, sent: due.length };
}

export async function runAllAlerts() {
  const { data } = await admin.from("money_accounts").select("owner").eq("kind", "credit");
  for (const o of [...new Set((data || []).map((r) => r.owner))]) {
    try { await runAlerts(o); } catch (e) { console.error("alerts", o, e); }
  }
}
