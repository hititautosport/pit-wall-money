// Shared server code for the Faux Pilot Plaid functions.
// Runs with the service role, so it can read bank access tokens; the browser never can.
import { createClient } from "jsr:@supabase/supabase-js@2";

export const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false, autoRefreshToken: false },
});

export const PLAID_ENV = (Deno.env.get("PLAID_ENV") || "sandbox").trim().toLowerCase() === "production" ? "production" : "sandbox";
const PLAID_BASE = PLAID_ENV === "production" ? "https://production.plaid.com" : "https://sandbox.plaid.com";
export const WEBHOOK_URL = `${Deno.env.get("SUPABASE_URL")}/functions/v1/plaid-webhook`;

export class PlaidError extends Error {
  code?: string;
  constructor(msg: string, code?: string) { super(msg); this.code = code; }
}

export async function plaid(path: string, body: Record<string, unknown>) {
  const client_id = Deno.env.get("PLAID_CLIENT_ID")?.trim();
  const secret = Deno.env.get("PLAID_SECRET")?.trim();
  if (!client_id || !secret) throw new PlaidError("Plaid keys are missing. Add PLAID_CLIENT_ID and PLAID_SECRET in Supabase → Edge Functions → Secrets.", "NO_KEYS");
  const r = await fetch(PLAID_BASE + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ client_id, secret, ...body }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new PlaidError(j.error_message || j.display_message || `Plaid error ${r.status}`, j.error_code);
  return j;
}

/* ---------- rules (same logic as the app) ---------- */
type Cond = { f: string; op: string; v?: unknown; v2?: unknown };
type Rule = { enabled: boolean; match: string; conditions: Cond[]; actions: { cat?: string; tags?: string; rename?: string; exclude?: boolean } };
type Tx = { desc: string; merchant: string; amt: number; acct: string; date: string };
const DOWS: Record<string, number[]> = { weekday: [1, 2, 3, 4, 5], weekend: [0, 6] };

function condOK(c: Cond, t: Tx): boolean {
  const A = Math.abs(t.amt);
  if (c.f === "desc" || c.f === "merchant") {
    const S = String(c.f === "desc" ? t.desc : t.merchant).toLowerCase(), v = String(c.v ?? "").toLowerCase().trim();
    if (!v) return false;
    if (c.op === "contains") return S.includes(v);
    if (c.op === "starts") return S.startsWith(v);
    if (c.op === "is") return S === v;
    if (c.op === "not") return !S.includes(v);
    if (c.op === "any") return v.split(",").map((x) => x.trim()).filter(Boolean).some((x) => S.includes(x));
    return false;
  }
  if (c.f === "amount") {
    if (c.v === "" || c.v == null) return false;
    const v = Number(c.v), v2 = Number(c.v2);
    if (c.op === "gt") return A > v;
    if (c.op === "lt") return A < v;
    if (c.op === "eq") return Math.abs(A - v) < 0.005;
    if (c.op === "between") return A >= Math.min(v, v2) && A <= Math.max(v, v2);
    return false;
  }
  if (c.f === "account") return t.acct === c.v;
  if (c.f === "dow") {
    const [y, m, d] = t.date.split("-").map(Number), w = new Date(y, m - 1, d).getDay();
    return DOWS[String(c.v)] ? DOWS[String(c.v)].includes(w) : Number(c.v) === w;
  }
  if (c.f === "dir") return c.v === "in" ? t.amt > 0 : t.amt < 0;
  return false;
}
const ruleOK = (r: Rule, t: Tx) => r.conditions?.length > 0 && (r.match === "any" ? r.conditions.some((c) => condOK(c, t)) : r.conditions.every((c) => condOK(c, t)));

// Plaid's own category, used only when no rule or habit decides.
function fromPlaid(pfc: { primary?: string; detailed?: string } | null | undefined): { cat: string | null; kind: string } {
  const p = pfc?.primary || "", d = pfc?.detailed || "";
  if (p === "INCOME") return { cat: "income", kind: "income" };
  if (p === "TRANSFER_IN" || p === "TRANSFER_OUT") return { cat: "transfer", kind: "transfer" };
  if (p === "LOAN_PAYMENTS") return d.includes("CREDIT_CARD") ? { cat: "transfer", kind: "transfer" } : d.includes("MORTGAGE") ? { cat: "mortgage", kind: "regular" } : { cat: "loans", kind: "regular" };
  const map: Record<string, string> = { FOOD_AND_DRINK: d.includes("COFFEE") ? "coffee" : d.includes("GROCERIES") ? "groceries" : "restaurants", ENTERTAINMENT: "entertainment", PERSONAL_CARE: "personal", GENERAL_MERCHANDISE: d.includes("CLOTHING") ? "clothing" : "shops", HOME_IMPROVEMENT: "home", BANK_FEES: "fees", RENT_AND_UTILITIES: "utilities" };
  if (p === "TRANSPORTATION" && d.includes("GAS")) return { cat: "gas", kind: "regular" };
  return { cat: map[p] || null, kind: "regular" };
}

/* ---------- accounts ---------- */
const RETIRE = /401|403|457|ira\b|roth|pension|keogh|tsp|retirement|profit sharing|thrift|sarsep/i;
const kindOf = (a: { type?: string; subtype?: string }) =>
  a.type === "credit" ? "credit" : a.type === "loan" ? "loan" :
  a.type === "investment" || a.type === "brokerage" ? (/crypto/i.test(a.subtype || "") ? "crypto" : RETIRE.test(a.subtype || "") ? "retirement" : "investment") : a.subtype === "savings" || a.subtype === "money market" || a.subtype === "cd" ? "savings" : a.type === "depository" ? "checking" : "other";

// deno-lint-ignore no-explicit-any
export async function linkAccounts(owner: string, itemId: string, accounts: any[], institution?: string) {
  const { data: mine, error } = await admin.from("money_accounts").select("*").eq("owner", owner);
  if (error) throw error;
  const map: Record<string, string> = {};
  for (const a of accounts) {
    const bal = { balance_current: a.balances?.current ?? null, balance_available: a.balances?.available ?? null, balance_limit: a.balances?.limit ?? null, balance_updated: new Date().toISOString() };
    let row = mine!.find((m) => m.plaid_account_id === a.account_id);
    if (!row && a.mask) row = mine!.find((m) => !m.plaid_account_id && m.mask === String(a.mask).padStart(4, "0"));
    if (row) {
      const { error: e } = await admin.from("money_accounts").update({ plaid_account_id: a.account_id, plaid_item_id: itemId, subtype: a.subtype || null, ...(row.kind === "other" || row.kind === "investment" ? { kind: kindOf(a) } : {}), ...(institution && !row.institution ? { institution } : {}), ...bal }).eq("id", row.id);
      if (e) throw e;
      row.plaid_account_id = a.account_id;
      map[a.account_id] = row.id;
    } else {
      const { data: ins, error: e } = await admin.from("money_accounts").insert({ owner, name: a.official_name || a.name || "Account", mask: a.mask ? String(a.mask).padStart(4, "0") : null, kind: kindOf(a), subtype: a.subtype || null, institution: institution || null, plaid_account_id: a.account_id, plaid_item_id: itemId, ...bal }).select().single();
      if (e) throw e;
      mine!.push(ins);
      map[a.account_id] = ins.id;
    }
  }
  return map;
}

/* ---------- transaction sync ---------- */
// deno-lint-ignore no-explicit-any
async function selectAll(q: () => any) {
  // deno-lint-ignore no-explicit-any
  let out: any[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await q().range(from, from + 999);
    if (error) throw error;
    out = out.concat(data);
    if (data.length < 1000) break;
  }
  return out;
}
const r2 = (n: number) => Math.round(n * 100) / 100;
const dayDiff = (a: string, b: string) => Math.abs((Date.parse(a) - Date.parse(b)) / 864e5);

const today = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
const CRYPTO = /^(BTC|ETH|SOL|DOGE|LTC|ADA|XRP|USDC|USDT|SHIB|AVAX|DOT|MATIC|POL|LINK|BCH|XLM|PEPE|SUI)$/i;
const INV_KINDS = ["investment", "retirement", "crypto"];
const NO_INV = ["PRODUCTS_NOT_SUPPORTED", "NO_INVESTMENT_ACCOUNTS", "NO_INVESTMENT_AUTH_ACCESS", "PRODUCT_NOT_ENABLED", "INVALID_PRODUCT", "ADDITIONAL_CONSENT_REQUIRED", "PRODUCT_NOT_READY"];

// Holdings (what you own in each investment account) and their current values.
// deno-lint-ignore no-explicit-any
async function syncInvestments(it: any) {
  if (it.has_inv === false) return null;
  if (it.has_inv == null && it.has_tx) {
    // only ask for investments when this bank actually has an investment account
    const { data: a } = await admin.from("money_accounts").select("kind").eq("plaid_item_id", it.item_id);
    if (!(a || []).some((x) => INV_KINDS.includes(x.kind))) return null;
  }
  // deno-lint-ignore no-explicit-any
  let r: any;
  try { r = await plaid("/investments/holdings/get", { access_token: it.access_token }); }
  catch (e) {
    const code = (e as PlaidError).code || "";
    if (code === "PRODUCT_NOT_READY") return null;
    if (NO_INV.includes(code)) { await admin.from("money_plaid_items").update({ has_inv: false }).eq("item_id", it.item_id); return null; }
    throw e;
  }
  const map = await linkAccounts(it.owner, it.item_id, r.accounts || [], it.institution);
  // deno-lint-ignore no-explicit-any
  const sec: Record<string, any> = Object.fromEntries((r.securities || []).map((s: any) => [s.security_id, s]));
  const now = new Date().toISOString();
  // deno-lint-ignore no-explicit-any
  const rows = (r.holdings || []).filter((h: any) => map[h.account_id]).map((h: any) => {
    const s = sec[h.security_id] || {};
    const type = s.type === "cryptocurrency" || CRYPTO.test(s.ticker_symbol || "") ? "cryptocurrency" : s.type === "cash" || (s.is_cash_equivalent && !s.ticker_symbol) || /^(USD|CUR:USD)$/i.test(s.ticker_symbol || "") ? "cash" : s.type || "other";
    return { owner: it.owner, account_id: map[h.account_id], security_id: h.security_id, ticker: type === "cash" ? null : s.ticker_symbol || null, name: s.name || s.ticker_symbol || (type === "cash" ? "Cash" : "Holding"), type,
      quantity: h.quantity ?? null, price: h.institution_price ?? s.close_price ?? null, value: h.institution_value ?? null, cost_basis: h.cost_basis ?? null, updated_at: now };
  });
  if (rows.length) {
    const { error } = await admin.from("money_holdings").upsert(rows, { onConflict: "account_id,security_id" });
    if (error) throw error;
  }
  // drop anything sold since last time
  const accts = Object.values(map);
  if (accts.length) await admin.from("money_holdings").delete().in("account_id", accts).lt("updated_at", now);
  if (it.has_inv !== true) await admin.from("money_plaid_items").update({ has_inv: true }).eq("item_id", it.item_id);
  return { holdings: rows.length };
}

// One balance per account per day, so net worth and investments can be charted over time.
export async function snapshot(owner: string, where: { item?: string; ids?: string[] }) {
  let q = admin.from("money_accounts").select("id,balance_current").eq("owner", owner).not("balance_current", "is", null);
  if (where.item) q = q.eq("plaid_item_id", where.item);
  if (where.ids) q = q.in("id", where.ids);
  const { data } = await q;
  const d = today();
  const rows = (data || []).map((a) => ({ owner, account_id: a.id, date: d, balance: a.balance_current }));
  if (rows.length) await admin.from("money_balance_history").upsert(rows, { onConflict: "account_id,date" });
}

// Credit card statement balance, minimum and due date (Plaid Liabilities).
// If the bank or Plaid plan doesn't share it, the app falls back to the due/closing days you enter.
const NO_LIAB = ["PRODUCTS_NOT_SUPPORTED", "PRODUCT_NOT_ENABLED", "INVALID_PRODUCT", "ADDITIONAL_CONSENT_REQUIRED", "NO_LIABILITY_ACCOUNTS", "NO_ACCOUNTS"];
// deno-lint-ignore no-explicit-any
async function syncLiabilities(it: any) {
  // keep asking unless the bank itself can't share it (a Plaid plan change or your OK can fix the others)
  if (it.has_liab === false && ["PRODUCTS_NOT_SUPPORTED", "NO_LIABILITY_ACCOUNTS", "NO_ACCOUNTS"].includes(it.liab_error)) return null;
  const { data: a } = await admin.from("money_accounts").select("id,plaid_account_id,kind").eq("plaid_item_id", it.item_id);
  const cards = (a || []).filter((x) => x.kind === "credit" && x.plaid_account_id);
  if (!cards.length) return null;
  // deno-lint-ignore no-explicit-any
  let r: any;
  try { r = await plaid("/liabilities/get", { access_token: it.access_token, options: { account_ids: cards.map((c) => c.plaid_account_id) } }); }
  catch (e) {
    const code = (e as PlaidError).code || "";
    if (code === "PRODUCT_NOT_READY") return null;
    if (NO_LIAB.includes(code)) { await admin.from("money_plaid_items").update({ has_liab: false, liab_error: code }).eq("item_id", it.item_id); return null; }
    throw e;
  }
  const by = Object.fromEntries(cards.map((c) => [c.plaid_account_id, c.id]));
  const now = new Date().toISOString();
  let n = 0;
  for (const c of r.liabilities?.credit || []) {
    const id = by[c.account_id];
    if (!id) continue;
    // deno-lint-ignore no-explicit-any
    const apr = (c.aprs || []).find((x: any) => x.apr_type === "purchase_apr")?.apr_percentage ?? null;
    await admin.from("money_accounts").update({ stmt_balance: c.last_statement_balance ?? null, stmt_date: c.last_statement_issue_date ?? null, min_payment: c.minimum_payment_amount ?? null,
      due_date: c.next_payment_due_date ?? null, last_pay_amt: c.last_payment_amount ?? null, last_pay_date: c.last_payment_date ?? null, apr, liab_updated: now }).eq("id", id);
    n++;
  }
  if (it.has_liab !== true || it.liab_error) await admin.from("money_plaid_items").update({ has_liab: true, liab_error: null }).eq("item_id", it.item_id);
  return n;
}

export async function syncItem(itemId: string) {
  const { data: it, error } = await admin.from("money_plaid_items").select("*").eq("item_id", itemId).single();
  if (error || !it) throw new Error("Unknown bank connection");
  let res: Record<string, number> = { added: 0, matched: 0, updated: 0, removed: 0 };
  if (it.has_tx) res = await syncTransactions(it);
  const inv = await syncInvestments(it);
  if (it.has_tx) { try { await syncLiabilities(it); } catch (e) { console.error("liabilities", itemId, e); } }
  await snapshot(it.owner, { item: itemId });
  await admin.from("money_connections").update({ last_synced: new Date().toISOString(), status: "ok", error: null }).eq("item_id", itemId);
  return { ...res, holdings: inv?.holdings ?? 0 };
}

// deno-lint-ignore no-explicit-any
async function syncTransactions(it: any) {
  const owner = it.owner, itemId = it.item_id;
  // deno-lint-ignore no-explicit-any
  let added: any[] = [], modified: any[] = [], removed: any[] = [], accounts: any[] = [], cursor = it.cursor || undefined;
  for (let attempt = 0; attempt < 3; attempt++) {
    added = []; modified = []; removed = []; cursor = it.cursor || undefined;
    try {
      for (let page = 0; page < 60; page++) {
        const r = await plaid("/transactions/sync", { access_token: it.access_token, cursor, count: 500, options: { include_original_description: true } });
        added.push(...r.added); modified.push(...r.modified); removed.push(...r.removed);
        if (r.accounts?.length) accounts = r.accounts;
        cursor = r.next_cursor;
        if (!r.has_more) break;
      }
      break;
    } catch (e) {
      if ((e as PlaidError).code === "TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION" && attempt < 2) continue;
      throw e;
    }
  }
  if (!accounts.length) accounts = (await plaid("/accounts/get", { access_token: it.access_token })).accounts || [];
  const acctMap = await linkAccounts(owner, itemId, accounts, it.institution);
  const ourAccts = Object.values(acctMap);

  // rules + habits for sorting new transactions
  const { data: rules } = await admin.from("money_rules").select("*").eq("owner", owner).eq("enabled", true).order("priority").order("created_at");
  const { data: habits } = await admin.from("money_merchant_habits").select("merchant,category_id,n,share").eq("owner", owner).gte("n", 2).gte("share", 0.8);
  const hab: Record<string, string> = {};
  for (const h of habits || []) hab[h.merchant] = h.category_id;
  // deno-lint-ignore no-explicit-any
  const sort = (t: Tx, pfc: any) => {
    let cat: string | null = null, rename: string | null = null, exclude = false;
    const tags: string[] = [];
    for (const r of (rules || []) as Rule[]) {
      if (!ruleOK(r, t)) continue;
      if (r.actions?.cat && !cat) cat = r.actions.cat;
      if (r.actions?.tags) tags.push(...String(r.actions.tags).split(",").map((x) => x.trim()).filter(Boolean));
      if (r.actions?.rename && !rename) rename = r.actions.rename;
      if (r.actions?.exclude) exclude = true;
    }
    const p = fromPlaid(pfc);
    if (!cat) cat = hab[t.merchant] || p.cat;
    const kind = cat === "transfer" ? "transfer" : cat === "income" || cat === "cashincome" ? "income" : p.kind === "regular" ? "regular" : p.kind;
    return { cat, rename, exclude, tags: [...new Set(tags)], kind };
  };

  // existing rows this sync could touch (removed ones too, so a pending charge can hand its row to the posted one)
  const ids = [...new Set([...added, ...modified].flatMap((t) => [t.transaction_id, t.pending_transaction_id]).concat(removed.map((r) => r.transaction_id)).filter(Boolean))];
  // deno-lint-ignore no-explicit-any
  const byPlaid: Record<string, any> = {};
  for (let i = 0; i < ids.length; i += 300) {
    const { data, error: e } = await admin.from("money_transactions").select("*").in("plaid_id", ids.slice(i, i + 300));
    if (e) throw e;
    for (const r of data || []) byPlaid[r.plaid_id] = r;
  }
  const dates = added.filter((t) => !t.pending).map((t) => t.date).sort();
  // deno-lint-ignore no-explicit-any
  let copilot: any[] = [];
  if (dates.length && ourAccts.length) {
    const lo = new Date(Date.parse(dates[0]) - 4 * 864e5).toISOString().slice(0, 10);
    copilot = await selectAll(() => admin.from("money_transactions").select("*").eq("owner", owner).eq("source", "copilot").is("plaid_id", null).in("account_id", ourAccts).gte("date", lo));
  }
  const used = new Set<string>();
  // Pending charges the bank dropped this sync. Some banks don't say which posted charge replaced them,
  // so a posted charge with the same account and amount within 10 days takes over that row instead.
  // deno-lint-ignore no-explicit-any
  const droppedPending: any[] = removed.map((r) => byPlaid[r.transaction_id]).filter((r) => r && r.status === "pending");
  for (const t of added) if (t.pending_transaction_id && byPlaid[t.pending_transaction_id]) used.add(byPlaid[t.pending_transaction_id].id); // already claimed by its linked posted charge
  // deno-lint-ignore no-explicit-any
  const upserts: any[] = [], inserts: any[] = [];
  let matched = 0, fresh = 0;

  added.sort((a, b) => a.date.localeCompare(b.date));
  for (const t of added) {
    const account_id = acctMap[t.account_id];
    if (!account_id) continue;
    const amount = r2(-t.amount), raw = t.original_description || t.name || "", status = t.pending ? "pending" : "posted";
    const same = byPlaid[t.transaction_id];
    // A transaction keeps the date it first showed up with (usually the pending day), so it never jumps days after you've sorted it.
    if (same) { upserts.push({ ...same, amount, raw_description: raw, status }); continue; }
    const prior = t.pending_transaction_id ? byPlaid[t.pending_transaction_id] : null;
    if (prior) {
      upserts.push({ ...prior, plaid_id: t.transaction_id, source_ref: prior.source === "plaid" ? t.transaction_id : prior.source_ref, amount, raw_description: raw, status });
      used.add(prior.id);
      continue;
    }
    if (!t.pending) {
      const when = t.authorized_date || t.date;
      // closest purchase day wins, so two same-price charges at the same place (Monday and Friday) each keep their own day
      const was = droppedPending
        .filter((r) => !used.has(r.id) && r.account_id === account_id && Math.abs(Number(r.amount) - amount) < 0.005 && dayDiff(r.date, when) <= 10)
        .sort((x, y) => dayDiff(x.date, when) - dayDiff(y.date, when))[0];
      if (was) {
        used.add(was.id);
        upserts.push({ ...was, plaid_id: t.transaction_id, source_ref: was.source === "plaid" ? t.transaction_id : was.source_ref, amount, raw_description: raw, status });
        continue;
      }
    }
    if (!t.pending) {
      let best = null, bd = 99;
      for (const c of copilot) {
        if (used.has(c.id) || c.account_id !== account_id || Math.abs(Number(c.amount) - amount) > 0.005) continue;
        const dd = dayDiff(c.date, t.date);
        if (dd <= 3 && dd < bd) { best = c; bd = dd; }
      }
      if (best) {
        used.add(best.id);
        upserts.push({ ...best, plaid_id: t.transaction_id, raw_description: raw, status: "posted" });
        matched++;
        continue;
      }
    }
    const merchant = t.merchant_name || t.name || "Unknown";
    // New rows use the day the charge was authorized (when you actually paid), falling back to Plaid's date.
    const date = t.authorized_date || t.date;
    const s = sort({ desc: raw, merchant, amt: amount, acct: account_id, date }, t.personal_finance_category);
    inserts.push({ owner, account_id, date, amount, merchant: s.rename || merchant, raw_description: raw, status, kind: s.kind, category_id: s.cat, manual_category: false, tags: s.tags, excluded: s.exclude, source: "plaid", source_ref: t.transaction_id, plaid_id: t.transaction_id });
    fresh++;
  }
  for (const t of modified) {
    const row = byPlaid[t.transaction_id];
    if (row) upserts.push({ ...row, amount: r2(-t.amount), raw_description: t.original_description || t.name || row.raw_description, status: t.pending ? "pending" : "posted" });
  }
  // de-duplicate upserts by id (last wins)
  const up = Object.values(Object.fromEntries(upserts.map((u) => [u.id, u])));
  for (let i = 0; i < up.length; i += 500) {
    const { error: e } = await admin.from("money_transactions").upsert(up.slice(i, i + 500), { onConflict: "id" });
    if (e) throw e;
  }
  for (let i = 0; i < inserts.length; i += 500) {
    const { error: e } = await admin.from("money_transactions").upsert(inserts.slice(i, i + 500), { onConflict: "owner,source,source_ref", ignoreDuplicates: true });
    if (e) throw e;
  }
  const gone = removed.map((r) => r.transaction_id).filter(Boolean);
  for (let i = 0; i < gone.length; i += 300) {
    const part = gone.slice(i, i + 300);
    await admin.from("money_transactions").delete().eq("source", "plaid").in("plaid_id", part);
    await admin.from("money_transactions").update({ plaid_id: null }).neq("source", "plaid").in("plaid_id", part);
  }
  await admin.from("money_plaid_items").update({ cursor }).eq("item_id", itemId);
  return { added: fresh, matched, updated: up.length - matched, removed: gone.length };
}

export async function markError(itemId: string, e: unknown) {
  const code = (e as PlaidError)?.code || "";
  const status = code === "ITEM_LOGIN_REQUIRED" || code === "PENDING_EXPIRATION" ? "needs_login" : "error";
  await admin.from("money_connections").update({ status, error: String((e as Error)?.message || e).slice(0, 300) }).eq("item_id", itemId);
}
