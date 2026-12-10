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

/* ---------- notifications ---------- */
// What to watch for. Each can be switched off on the app's Settings → Notifications page (saved in money_profile.prefs.notify).
export const NDEF = { due: true, dueDays: 5, build: true, big: true, bigAmt: 500, low: true, lowAmt: 300, login: true, dup: true, badge: true };
const KINDS = ["due", "cards", "big", "low", "login", "dup"];
const money2 = (n: number) => "$" + Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const todayET = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
const pd = (s: string) => { const [y, m, d] = s.split("-").map(Number); return new Date(y, m - 1, d); };
const ds = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const days = (a: string, b: string) => Math.round((pd(b).getTime() - pd(a).getTime()) / 864e5);
const nice = (s: string) => pd(s).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
const short = (s: string) => pd(s).toLocaleDateString("en-US", { month: "short", day: "numeric" });
const cleanName = (n: string) => String(n).replace(/\s*\.{2,}\s*\d+$/, "").trim() || n;
// The day-of-month `day` on or after `from` (or on or before, going back), clamped to short months.
function onDay(from: string, day: number, back = false) {
  const f = pd(from);
  for (let k = 0; k < 3; k++) {
    const m = back ? f.getMonth() - k : f.getMonth() + k, last = new Date(f.getFullYear(), m + 1, 0).getDate();
    const d = new Date(f.getFullYear(), m, Math.min(day, last));
    if (back ? d <= f : d >= f) return ds(d);
  }
  return from;
}

// Each card's next payment: from the bank through Plaid when it shares it, otherwise worked out
// from the due day and closing day you enter (statement balance = today's balance minus what posted after it closed).
// deno-lint-ignore no-explicit-any
export function cardDues(cards: any[], tx: any[], manual: Record<string, { due?: number; close?: number }>, today: string) {
  // deno-lint-ignore no-explicit-any
  const out: any[] = [];
  for (const a of cards) {
    const m = manual[a.id] || {}, bal = a.balance_current == null ? null : Number(a.balance_current);
    let due: string | null = null, stmtDate: string | null = null, stmt: number | null = null, src = "plaid";
    if (a.due_date && a.stmt_date) { due = a.due_date; stmtDate = a.stmt_date; stmt = a.stmt_balance == null ? null : Number(a.stmt_balance); }
    else if (m.due) {
      src = "manual"; due = onDay(today, m.due);
      if (m.close && bal != null) {
        stmtDate = onDay(today, m.close, true);
        // the bank's balance only counts posted charges, so pending ones are left out here too
        // between a due date and the next closing day, the bill for the next due date isn't out yet
        if (days(stmtDate, due) > 40) stmtDate = null;
        else stmt = bal + tx.filter((t) => t.account_id === a.id && t.date > stmtDate! && t.status !== "pending").reduce((x, t) => x + Number(t.amount), 0);
      }
    }
    if (!due) { out.push({ id: a.id, name: cleanName(a.name), source: null, bal }); continue; }
    const paid = stmtDate ? tx.filter((t) => t.account_id === a.id && t.date > stmtDate! && t.status !== "pending" && Number(t.amount) > 0).reduce((x, t) => x + Number(t.amount), 0) : 0;
    let left = stmt == null ? null : Math.max(0, stmt - paid);
    if (left != null && bal != null) left = Math.min(left, Math.max(0, bal));
    out.push({ id: a.id, name: cleanName(a.name), source: src, bal, due, days: days(today, due), stmt, stmtDate, min: a.min_payment == null ? null : Number(a.min_payment), paid, left, apr: a.apr ?? null });
  }
  return out;
}

// Works out every heads-up that applies right now, adds new ones, and clears ones that no longer apply
// (a card got paid, a balance came back up, a login got fixed). Sends new ones to the phone when asked.
export async function runAlerts(owner: string, opt: { push?: boolean } = {}) {
  const { data: prof } = await admin.from("money_profile").select("prefs").eq("owner", owner).maybeSingle();
  const prefs = prof?.prefs || {}, N = { ...NDEF, ...(prefs.notify || {}) };
  const today = todayET(), since = ds(new Date(pd(today).getTime() - 70 * 864e5));
  const { data: accts } = await admin.from("money_accounts").select("*").eq("owner", owner).eq("closed", false);
  const AC = Object.fromEntries((accts || []).map((a) => [a.id, a]));
  const cards = (accts || []).filter((a) => a.kind === "credit"), checking = (accts || []).filter((a) => a.kind === "checking" && a.plaid_item_id);
  const { data: tx } = await admin.from("money_transactions").select("id,account_id,date,amount,merchant,kind,category_id,excluded,created_at,status")
    .eq("owner", owner).gte("date", since).order("date");
  const T = tx || [];
  const dues = cardDues(cards, T, prefs.cards || {}, today);
  const want: { key: string; title: string; body: string }[] = [];

  if (N.due) for (const c of dues) {
    if (!c.due || c.left == null || c.left < 1 || c.days > N.dueDays || c.days < -3) continue;
    want.push({ key: `due:${c.id}:${c.due}`, title: `${c.name} payment due ${short(c.due)}`,
      body: `Pay ${money2(c.left)} by ${nice(c.due)} to avoid interest${c.min ? ` (minimum is ${money2(c.min)})` : ""}.${c.paid >= 1 ? ` You've paid ${money2(c.paid)} since the statement.` : ""}` });
  }
  if (N.build) { const b = await cardCheck(owner); if (b) want.push(b); }
  const isPay = (t: { kind: string; category_id: string }) => t.kind === "transfer" || t.category_id === "transfer";
  if (N.big) {
    const cut = Date.now() - 3 * 864e5;
    for (const t of T) if (!t.excluded && !isPay(t) && Number(t.amount) <= -Math.abs(N.bigAmt) && Date.parse(t.created_at) >= cut)
      want.push({ key: `big:${t.id}`, title: `Big purchase: ${money2(t.amount)} at ${t.merchant}`, body: `${cleanName(AC[t.account_id]?.name || "")} · ${nice(t.date)}` });
  }
  if (N.low) for (const a of checking) {
    const v = a.balance_available ?? a.balance_current;
    if (v != null && Number(v) < N.lowAmt) want.push({ key: `low:${a.id}`, title: `${cleanName(a.name)} is getting low`, body: `Balance is ${money2(Number(v))}, under your ${money(N.lowAmt)} heads-up.` });
  }
  if (N.login) {
    const { data: conns } = await admin.from("money_connections").select("item_id,institution,status").eq("owner", owner);
    for (const c of conns || []) if (c.status === "needs_login" || c.status === "error")
      want.push({ key: `login:${c.item_id}`, title: c.status === "needs_login" ? `${c.institution} needs you to log in again` : `${c.institution} isn't syncing`,
        body: "Open Settings → Banks & accounts and tap Log in so your transactions keep coming in." });
  }
  if (N.dup) {
    const recent = T.filter((t) => !t.excluded && !isPay(t) && Number(t.amount) < 0 && days(t.date, today) <= 7);
    const g: Record<string, typeof recent> = {};
    for (const t of recent) (g[`${t.account_id}|${String(t.merchant).toLowerCase()}|${t.amount}`] ||= []).push(t);
    for (const list of Object.values(g)) for (let i = 1; i < list.length; i++) {
      const a = list[i - 1], b = list[i];
      if (days(a.date, b.date) <= 1) want.push({ key: `dup:${a.id}:${b.id}`, title: `Possible double charge at ${a.merchant}`,
        body: `${money2(a.amount)} ${a.date === b.date ? `twice on ${nice(a.date)}` : `on ${short(a.date)} and again ${short(b.date)}`} (${cleanName(AC[a.account_id]?.name || "")}). If both are right, tap Got it.` });
    }
  }

  // add new ones (ones you already dismissed stay dismissed), then clear what no longer applies
  if (want.length) await admin.from("money_alerts").upsert(want.map((w) => ({ owner, ...w })), { onConflict: "owner,key", ignoreDuplicates: true });
  const keep = new Set(want.map((w) => w.key));
  const { data: all } = await admin.from("money_alerts").select("*").eq("owner", owner).order("created_at");
  const stale = (all || []).filter((x) => KINDS.includes(x.key.split(":")[0]) && !keep.has(x.key)).map((x) => x.id);
  if (stale.length) await admin.from("money_alerts").delete().in("id", stale);
  const open = (all || []).filter((x) => !stale.includes(x.id) && !x.dismissed_at);
  const fresh = open.filter((x) => !x.notified_at);
  if (fresh.length) {
    if (opt.push !== false) {
      const one = fresh.length === 1;
      await pushTo(owner, { title: one ? fresh[0].title : `${fresh.length} things need a look`, body: one ? fresh[0].body || "" : fresh.map((x) => x.title).join(" · "), badge: N.badge ? open.length : 0 });
    }
    await admin.from("money_alerts").update({ notified_at: new Date().toISOString() }).in("id", fresh.map((x) => x.id));
  }
  const { data: items } = await admin.from("money_plaid_items").select("item_id,institution,has_liab,liab_error").eq("owner", owner);
  const cardItems = new Set(cards.map((c) => c.plaid_item_id).filter(Boolean));
  return { alerts: open, cards: dues, liab: (items || []).filter((i) => cardItems.has(i.item_id)), notify: N };
}

export async function runAllAlerts() {
  const { data } = await admin.from("money_accounts").select("owner");
  for (const o of [...new Set((data || []).map((r) => r.owner))]) {
    try { await runAlerts(o); } catch (e) { console.error("alerts", o, e); }
  }
}
