// Faux Pilot · Sync Amazon
// Loaded by the "Sync to Faux Pilot" Safari bookmark while you're signed in on amazon.com.
// Reads your last 3 months of orders (item names, prices, order totals, card charges) from Amazon's own
// order pages and sends them to Faux Pilot, which puts each item in the matching charge's note and sorts it.
// Nothing else on the page (addresses, payment details) is sent. The private key comes from the bookmark.
(async () => {
  'use strict';
  const FN = 'https://osbjpkhxerztakdqdyql.supabase.co/functions/v1/amazon-mail';
  const APP = 'https://hititautosport.github.io/pit-wall-money/';
  const KEY = window.FP_KEY;
  const MAX = 60;

  /* ---------- little status box on the Amazon page ---------- */
  let box = document.getElementById('fp-amz');
  if (box) box.remove();
  box = document.createElement('div');
  box.id = 'fp-amz';
  box.style.cssText = 'position:fixed;left:10px;right:10px;top:10px;z-index:2147483647;padding:14px 16px;border-radius:14px;color:#fff;font:15px/1.4 -apple-system,system-ui,sans-serif;box-shadow:0 10px 30px rgba(0,0,0,.35);background:linear-gradient(135deg,#0b2a6b,#1b4fbf 55%,#3d8bff)';
  document.body.appendChild(box);
  const say = (html, done) => {
    box.innerHTML = '<b style="display:block;margin-bottom:4px">Faux Pilot · Sync Amazon</b>' + html +
      (done ? '<button id="fp-x" style="display:block;margin-top:10px;width:100%;padding:10px;border:0;border-radius:10px;background:#fff;color:#0b2a6b;font:600 15px -apple-system,system-ui,sans-serif">Close</button>' : '');
    const x = document.getElementById('fp-x');
    if (x) x.onclick = () => box.remove();
  };
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  if (!/(^|\.)amazon\.com$/.test(location.hostname)) {
    say('Open <a style="color:#fff" href="https://www.amazon.com/your-orders/orders">amazon.com → Your Orders</a> first, then tap the bookmark again.', true);
    return;
  }
  if (!KEY) { say('This bookmark is missing its key. Copy it again from Faux Pilot → Review → Sync Amazon → Set up.', true); return; }

  const post = async (body) => {
    const r = await fetch(FN, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: KEY, ...body }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(j.error || 'Faux Pilot said ' + r.status), { server: true });
    return j;
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /* ---------- reading Amazon pages ---------- */
  const MON = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
  const isoDay = (s) => {
    const m = String(s || '').match(/([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})/);
    if (!m || !MON[m[1].toLowerCase()]) return null;
    return m[3] + '-' + String(MON[m[1].toLowerCase()]).padStart(2, '0') + '-' + m[2].padStart(2, '0');
  };
  const money = (s) => { const n = parseFloat(String(s).replace(/[$,\s]/g, '')); return isFinite(n) ? Math.round(n * 100) / 100 : null; };
  const DATE = '([A-Z][a-z]+\\.? \\d{1,2},? \\d{4})';
  const BLOCK = /^(DIV|P|TR|TD|TH|LI|UL|OL|TABLE|TBODY|THEAD|SECTION|H[1-6]|BR|HR|FORM|HEADER|FOOTER|ARTICLE|CENTER|DL|DT|DD)$/;
  const SKIP = /^(SCRIPT|STYLE|NOSCRIPT|SVG|TEMPLATE|IFRAME|SELECT|OPTION|BUTTON)$/;
  function lines(root) {
    const out = [];
    const walk = (n) => {
      if (n.nodeType === 3) { out.push(n.nodeValue); return; }
      if (n.nodeType !== 1 || SKIP.test(n.tagName)) return;
      const b = BLOCK.test(n.tagName);
      if (b) out.push('\n');
      for (const c of n.childNodes) walk(c);
      if (b) out.push('\n');
    };
    walk(root);
    return out.join('').split('\n').map((s) => s.replace(/[\s ​-‏]+/g, ' ').trim()).filter(Boolean);
  }
  const NOT_ITEM = /^(buy it again|view your item|view item|track package|write a (product )?review|return( or replace)? items?|get product support|leave seller feedback|ask product question|share gift receipt|archive order|view order details|invoice|problem with order|see all|visit the .* store|\d+ (stars?|ratings?))$/i;

  function parseOrder(html, id, url) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const L = lines(doc.body || doc.documentElement), T = L.join('\n'), S = L.join(' ');
    const o = { id, date: null, total: null, subtotal: null, items: [], charges: [] };
    o.date = isoDay((T.match(new RegExp('(?:Order Placed|Ordered on|Order placed|Order Date|Order date)\\s*:?\\s*\\n?\\s*' + DATE)) || [])[1]);
    o.total = money((T.match(/(?:Grand Total|Order Total|Order total)\s*:?\s*\n?\s*\$\s*([\d,]+\.\d\d)/) || [])[1]);
    o.subtotal = money((T.match(/Item\(s\) Subtotal\s*:?\s*\n?\s*\$\s*([\d,]+\.\d\d)/i) || [])[1]);
    // card charges and refunds ("Visa ending in 1234: December 6, 2026: $45.12")
    for (const m of S.matchAll(new RegExp('(.{0,40})ending in (\\d{4})\\s*:?\\s*' + DATE + '\\s*:?\\s*[-–]?\\s*\\$\\s*([\\d,]+\\.\\d\\d)', 'g'))) {
      o.charges.push({ last4: m[2], date: isoDay(m[3]), amount: money(m[4]), refund: /refund/i.test(m[1]) });
    }
    // items, invoice style: "1 of: Product name" then "Sold by …", "Condition …", "$12.99"
    for (let i = 0; i < L.length; i++) {
      const m = L[i].match(/^(\d+)\s+of\s*:\s*(.*)$/i);
      if (!m) continue;
      let name = m[2].trim(), j = i + 1;
      if (!name && L[j]) name = L[j++];
      let price = null;
      for (; j < L.length && j < i + 10; j++) {
        if (/^\d+\s+of\s*:/i.test(L[j])) break;
        const p = L[j].match(/^\$\s*([\d,]+\.\d\d)$/);
        if (p) { price = money(p[1]); break; }
      }
      if (name) o.items.push({ name, price, qty: +m[1] || 1 });
    }
    // items, order-details style: product links, with the nearest price
    if (!o.items.length) {
      const seen = new Set();
      for (const a of doc.querySelectorAll('a[href*="/dp/"],a[href*="/gp/product/"]')) {
        const name = (a.textContent || '').replace(/\s+/g, ' ').trim();
        if (name.length < 4 || NOT_ITEM.test(name) || seen.has(name)) continue;
        seen.add(name);
        let price = null, qty = 1, el = a;
        for (let k = 0; k < 6 && el && el !== doc.body; k++, el = el.parentElement) {
          const t = (el.textContent || '').replace(/\s+/g, ' ');
          const q = t.match(/(?:Qty|Quantity)\s*:?\s*(\d+)/i);
          if (q) qty = +q[1];
          const ps = t.match(/\$\s*[\d,]+\.\d\d/g);
          if (ps && ps.length === 1) { price = money(ps[0]); break; }
          if (ps && ps.length > 1) break;
        }
        o.items.push({ name, price, qty });
      }
    }
    o.items = o.items.slice(0, 60);
    return { o, L, url };
  }

  async function get(path) {
    const r = await fetch(path, { credentials: 'include', headers: { Accept: 'text/html' } });
    const html = await r.text();
    if (/\/ap\/signin|\/ap\/mfa/.test(r.url) || /name="email"[^>]*id="ap_email"|id="ap_password"/.test(html)) throw Object.assign(new Error('signin'), { signin: true });
    return { html, url: r.url };
  }

  const debug = { ua: navigator.userAgent, page: location.pathname, lists: [], failed: [] };
  try {
    say('Checking what Faux Pilot already has…');
    let known = [];
    try { known = (await post({ action: 'known' })).known || []; }
    catch (e) { if (e.server) throw e; debug.knownBlocked = String(e); }
    const have = new Set(known);

    // 1) order numbers from your order list (last 3 months), plus anything on this page
    const ids = [];
    // returns how many order numbers the page had, and how many of those were new
    const add = (html) => { const on = new Set([...html.matchAll(/\b(\d{3}-\d{7}-\d{7})\b/g)].map((m) => m[1])); let n = 0; for (const id of on) if (!ids.includes(id)) { ids.push(id); n++; } return [on.size, n]; };
    add(document.documentElement.innerHTML);
    for (const base of ['/your-orders/orders?timeFilter=months-3&startIndex=', '/gp/css/order-history?orderFilter=months-3&startIndex=']) {
      for (let s = 0; s < 100; s += 10) {
        say('Finding your recent orders… ' + ids.length + ' so far');
        let on = 0, n = 0;
        try { const r = await get(base + s); [on, n] = add(r.html); debug.lists.push({ u: base + s, at: r.url.replace(/^https:\/\/[^/]+/, '').slice(0, 80), on, new: n }); }
        catch (e) { if (e.signin) throw e; debug.lists.push({ u: base + s, err: String(e).slice(0, 80) }); }
        if (!on || (s > 0 && !n)) break;
        await sleep(200);
      }
      if (ids.length >= MAX) break;
    }
    const todo = ids.filter((id) => !have.has(id)).slice(0, MAX);
    if (!ids.length) {
      debug.sample = { url: location.href.slice(0, 120), lines: lines(document.body).slice(0, 200) };
      await post({ action: 'orders', orders: [], debug }).catch(() => {});
      say('Couldn’t find any orders. Make sure you’re signed in, open <b>Your Orders</b>, and tap the bookmark again. If it still says this, tell Claude “Sync Amazon found no orders.”', true);
      return;
    }

    // 2) each order's invoice (or its details page): items, prices, total, card charges
    const orders = [];
    let i = 0;
    const one = async (id) => {
      let best = null;
      for (const u of ['/gp/css/summary/print.html?orderID=' + id, '/gp/your-account/order-details?orderID=' + id, '/your-orders/order-details?orderID=' + id]) {
        try {
          const r = parseOrder((await get(u)).html, id, u);
          if (!best || r.o.items.length > best.o.items.length || (r.o.items.length === best.o.items.length && r.o.total != null && best.o.total == null)) best = r;
          if (r.o.items.length && r.o.total != null && r.o.items.some((x) => x.price != null)) break;
        } catch (e) { if (e.signin) throw e; }
        await sleep(150);
      }
      i++;
      say('Reading order ' + i + ' of ' + todo.length + '…');
      if (!best) return;
      orders.push(best.o);
      if ((!best.o.items.length || best.o.total == null) && debug.failed.length < 2) debug.failed.push({ id, url: best.url, lines: best.L.slice(0, 220) });
    };
    const queue = [...todo];
    await Promise.all([0, 1].map(async () => { while (queue.length) await one(queue.shift()); }));

    // 3) send to Faux Pilot
    const items = orders.reduce((s, o) => s + o.items.length, 0), empty = orders.filter((o) => !o.items.length).length;
    debug.stats = { found: ids.length, skipped: ids.length - todo.length, read: orders.length, items, empty };
    const send = { action: 'orders', orders, debug: debug.failed.length || debug.knownBlocked ? debug : { stats: debug.stats, lists: debug.lists } };
    say('Sending ' + orders.length + ' orders to Faux Pilot…');
    try {
      const r = await post(send);
      say('✓ Sent <b>' + r.orders + '</b> order' + (r.orders === 1 ? '' : 's') + ' (' + r.items + ' item' + (r.items === 1 ? '' : 's') + ')' +
        (todo.length < ids.length ? ', skipped ' + (ids.length - todo.length) + ' it already had' : '') + '.<br>Switch back to Faux Pilot and it’ll sort them.' +
        (empty ? '<br><span style="opacity:.8">' + empty + ' order' + (empty === 1 ? '' : 's') + ' had no items Faux Pilot could read (often digital or gift card orders).</span>' : ''), true);
    } catch (e) {
      if (e.server) throw e;
      // Amazon's page blocked the direct send: hand the orders to a Faux Pilot page that sends them instead.
      for (const o of send.orders) for (const it of o.items) it.name = it.name.slice(0, 140);
      const data = btoa(unescape(encodeURIComponent(JSON.stringify({ ...send, token: KEY, debug: { stats: debug.stats, blocked: String(e).slice(0, 120) } })))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      say('Amazon blocked the direct send, so Faux Pilot’s page will send them.<a id="fp-go" style="display:block;margin-top:10px;padding:10px;border-radius:10px;background:#fff;color:#0b2a6b;text-align:center;font-weight:600;text-decoration:none" href="' + APP + 'amz-send.html#' + data + '">Send ' + orders.length + ' orders</a>', true);
    }
  } catch (e) {
    if (e.signin) say('Amazon wants you to sign in again. Sign in, open <b>Your Orders</b>, then tap the bookmark again.', true);
    else say('Something went wrong: ' + esc(e.message || e) + '<br>Tell Claude what it says and I’ll fix it.', true);
  }
})();
