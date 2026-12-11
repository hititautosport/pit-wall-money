// Faux Pilot home screen widget, for the free Scriptable app on iPhone.
// Shows this month's spending line against your budget pace, like the Dashboard.
// It asks Faux Pilot for fresh numbers about every 15 minutes (iPhone decides exactly when).
// Tapping the widget opens Faux Pilot.
const KEY = 'PASTE_KEY';
const SRC = 'https://osbjpkhxerztakdqdyql.supabase.co/functions/v1/widget?k=' + KEY;
const APP = 'https://hititautosport.github.io/pit-wall-money/';
const fam = config.widgetFamily || 'medium';
const small = fam === 'small';

// ---------- data (keeps the last good copy for when there's no signal) ----------
let d = null, err = null;
try {
  const r = new Request(SRC);
  r.timeoutInterval = 20;
  d = await r.loadJSON();
  if (d.error) { err = d.error; d = null; }
} catch (e) { err = 'Can’t reach Faux Pilot right now'; }
const fm = FileManager.local(), cache = fm.joinPath(fm.documentsDirectory(), 'fauxpilot-widget.json');
let stale = false;
if (d) fm.writeString(cache, JSON.stringify(d));
else if (fm.fileExists(cache)) { d = JSON.parse(fm.readString(cache)); stale = true; }

// ---------- widget ----------
const W = new ListWidget();
const bg = new LinearGradient();
bg.colors = [new Color('#2a72dc'), new Color('#123f98'), new Color('#0a2a6e')];
bg.locations = [0, 0.48, 1];
bg.startPoint = new Point(0, 0);
bg.endPoint = new Point(1, 1);
W.backgroundGradient = bg;
W.setPadding(small ? 12 : 12, 14, 8, 14);
W.url = APP;
W.refreshAfterDate = new Date(Date.now() + 15 * 60 * 1000);

const money = (v) => '$' + Math.round(Math.abs(v)).toLocaleString('en-US');
const white = (a) => new Color('#ffffff', a);

const top = W.addStack();
top.centerAlignContent();
const brand = top.addText('FAUX PILOT');
brand.font = Font.heavySystemFont(10);
brand.textColor = white(0.75);
top.addSpacer();
if (d) {
  const t = new Date(stale ? d.now : Date.now());
  const df = new DateFormatter();
  df.useShortTimeStyle();
  const up = top.addText((stale ? 'Offline · ' : '') + df.string(t));
  up.font = Font.mediumSystemFont(10);
  up.textColor = white(0.6);
}

if (!d) {
  W.addSpacer();
  const m = W.addText(err || 'No data yet');
  m.font = Font.semiboldSystemFont(13);
  m.textColor = Color.white();
  W.addSpacer();
} else {
  const over = d.under < 0;
  const head = W.addStack();
  head.layoutVertically();
  if (!small) { head.layoutHorizontally(); head.bottomAlignContent(); }
  const big = head.addText(d.tb ? money(d.left) + (d.left >= 0 ? ' left' : ' over') : money(d.spent) + ' spent');
  big.font = Font.boldSystemFont(small ? 22 : 26);
  big.textColor = Color.white();
  big.minimumScaleFactor = 0.6;
  big.lineLimit = 1;
  if (d.tb) {
    if (small) head.addSpacer(3); else head.addSpacer();
    const pill = head.addStack();
    pill.backgroundColor = over ? new Color('#e2352b') : Color.white();
    pill.cornerRadius = 7;
    pill.setPadding(3, 8, 3, 8);
    const pt = pill.addText(money(d.under) + (over ? ' over' : ' under'));
    pt.font = Font.boldSystemFont(small ? 11 : 13);
    pt.textColor = over ? Color.white() : new Color('#123f98');
  }
  W.addSpacer(small ? 4 : 6);
  const img = W.addImage(chart(d, small ? 300 : 620, small ? 150 : 170));
  img.resizable = true;
  img.centerAlignImage();
}
if (config.runsInWidget) Script.setWidget(W);
else await (small ? W.presentSmall() : W.presentMedium());
Script.complete();

// ---------- chart: spending line, dashed budget pace, hex-pattern fill ----------
function chart(d, Wd, Ht) {
  const c = new DrawContext();
  c.size = new Size(Wd, Ht);
  c.opaque = false;
  c.respectScreenScale = true;
  const P = { l: 6, r: 14, t: 14, b: 6 }, iw = Wd - P.l - P.r, ih = Ht - P.t - P.b, base = P.t + ih;
  const hi = Math.max(d.tb || 0, ...d.cc, 1) * 1.05;
  const X = (i) => P.l + i * iw / Math.max(1, d.dim - 1), Y = (v) => P.t + ih - v / hi * ih;
  const pts = d.cc.map((v, i) => new Point(X(i), Y(v)));
  const lineY = (x) => {
    for (let i = 1; i < pts.length; i++) if (x <= pts[i].x) { const a = pts[i - 1], b = pts[i]; return a.y + (b.y - a.y) * (x - a.x) / (b.x - a.x || 1); }
    return pts[pts.length - 1].y;
  };
  if (pts.length > 1) {
    // soft white fill under the line
    const area = new Path();
    area.move(new Point(pts[0].x, base));
    pts.forEach((p) => area.addLine(p));
    area.addLine(new Point(pts[pts.length - 1].x, base));
    area.closeSubpath();
    c.addPath(area);
    c.setFillColor(white(0.1));
    c.fillPath();
    // little hexagons under the line, fading out toward the bottom
    const r = 6, hw = Math.sqrt(3) * r, vh = 1.5 * r;
    for (let row = 0; P.t + row * vh < base + r; row++) {
      const cy = P.t + row * vh, off = row % 2 ? hw / 2 : 0;
      for (let cx = pts[0].x + off; cx <= pts[pts.length - 1].x; cx += hw) {
        const ly = lineY(cx);
        if (cy - r < ly + 2) continue;
        const fade = 1 - (cy - ly) / (base - ly + 1);
        if (fade <= 0.05) continue;
        const h = new Path();
        for (let k = 0; k < 6; k++) { const ang = Math.PI / 180 * (60 * k - 90), p = new Point(cx + r * Math.cos(ang), cy + r * Math.sin(ang)); k ? h.addLine(p) : h.move(p); }
        h.closeSubpath();
        c.addPath(h);
        c.setStrokeColor(white(0.32 * fade));
        c.setLineWidth(1);
        c.strokePath();
      }
    }
  }
  // budget pace, dashed
  if (d.tb) {
    c.setStrokeColor(white(0.5));
    c.setLineWidth(2.5);
    let on = true, left = 6;
    for (let i = 1; i < d.dim; i++) {
      let a = new Point(X(i - 1), Y(d.pc[i - 1])); const b = new Point(X(i), Y(d.pc[i]));
      let len = Math.hypot(b.x - a.x, b.y - a.y);
      while (len > 0) {
        const step = Math.min(left, len), t = step / len, e = new Point(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t);
        if (on) { const p = new Path(); p.move(a); p.addLine(e); c.addPath(p); c.strokePath(); }
        a = e; len -= step; left -= step;
        if (left <= 0.01) { on = !on; left = on ? 6 : 8; }
      }
    }
  }
  // your spending: white while under pace, coral when over
  c.setLineWidth(5);
  for (let i = 1; i < pts.length; i++) {
    const p = new Path();
    p.move(pts[i - 1]); p.addLine(pts[i]);
    c.addPath(p);
    c.setStrokeColor(d.tb && d.cc[i] > d.pc[i] ? new Color('#ff7a5c') : Color.white());
    c.strokePath();
  }
  // today's dot
  const e = pts[pts.length - 1] || new Point(X(0), base);
  c.setFillColor(d.under >= 0 ? Color.white() : new Color('#ff7a5c'));
  c.fillEllipse(new Rect(e.x - 8, e.y - 8, 16, 16));
  c.setFillColor(new Color('#123f98'));
  c.fillEllipse(new Rect(e.x - 4, e.y - 4, 8, 8));
  return c.getImage();
}
