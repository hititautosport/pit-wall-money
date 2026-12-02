// Pulls order numbers, Amazon's item labels, totals and refunds out of Amazon emails.
// Only these few fields are kept; the email text itself is never stored.
export type Row = { kind: "order" | "refund"; order_id: string | null; amount: number | null; label: string | null; item: string | null; to_card: boolean };
const num = (s: string | undefined) => (s ? Number(s.replace(/,/g, "")) : null);
const clean = (t: string) => t.replace(/[​-‏‪-‮͏­﻿⁠]/g, "").replace(/[ \t ]+/g, " ").replace(/\r/g, "");
const OID = /(\d{3}-\d{7}-\d{7})/;

export function parseAmazon(subject: string, from: string, body: string): Row[] {
  const t = clean(body), s = clean(subject || "");
  const out: Row[] = [];
  if (/return|refund/i.test(s) || /return|refund/i.test(from)) {
    const oid = t.match(OID)?.[1] || null;
    const amt = num(t.match(/(?:Total estimated refund|Refund total|Total refund|Refund subtotal)\*?\s*:?\s*\$\s*([\d,]+\.\d{2})/i)?.[1]) ?? num(t.match(/refund of \$\s*([\d,]+\.\d{2})/i)?.[1]);
    let item = t.match(/Item\(s\) in your return request\s*\n+\s*([^\n]+)/i)?.[1] || s.match(/(?:return request confirmed for|refund (?:issued )?for|refund for your)\s+(.+)/i)?.[1] || null;
    if (item) item = item.replace(/\.\.\.$/, "…").trim();
    const toCard = !/refunded to (your )?Amazon (account balance|gift card)|gift card balance/i.test(t);
    if (oid || amt) out.push({ kind: "refund", order_id: oid, amount: amt, label: null, item, to_card: toCard });
    return out;
  }
  if (!/^ordered/i.test(s) && !/auto-confirm/i.test(from)) return out;
  // one block per "Order #": the label is just above it, the Grand Total just below
  const re = /Order #\s*([\d-]{19})/g;
  const hits = [...t.matchAll(re)];
  hits.forEach((h, i) => {
    const before = t.slice(Math.max(0, (i ? (hits[i - 1].index ?? 0) : 0)), h.index);
    const after = t.slice(h.index, i + 1 < hits.length ? hits[i + 1].index : undefined);
    const lines = before.split("\n").map((x) => x.trim()).filter(Boolean);
    let label: string | null = null;
    for (let j = lines.length - 1; j >= 0 && !label; j--) {
      const a = lines[j].match(/^\d+\s+items?:\s*(.+)$/i), b = lines[j].match(/^\d+\s+(.+?)\s+items?$/i);
      if (a) label = a[1]; else if (b) label = b[1];
    }
    if (!label) label = s.match(/^Ordered\s*(?:\d+ items?:)?\s*"?(.+?)"?$/i)?.[1] || null;
    const amount = num(after.match(/Grand Total:?\s*\$\s*([\d,]+\.\d{2})/i)?.[1]);
    out.push({ kind: "order", order_id: h[1], amount, label: label ? label.replace(/\s+/g, " ").trim().slice(0, 80) : null, item: null, to_card: true });
  });
  return out;
}
