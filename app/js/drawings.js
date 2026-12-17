/**
 * Chart drawing tools: trend line, ray, arrow, horizontal / vertical line, rectangle, parallel channel,
 * fib retracement, long / short position, measure, brush and text. Drawings are stored as time + price so they stay on the candles across
 * pans, zooms and timeframes, and are saved per market in this browser.
 */
import { chartTheme } from './chart-theme.js';
import { fP } from './format.js';

const STORE_KEY = 'heatrip-drawings-v1';
const PREFS_KEY = 'heatrip-drawings-prefs-v1';
/** '' = the theme's ink colour (light on dark, dark on light). */
const COLORS = ['#308dff', '#f0b90b', '#0ecb81', '#f6465d', '#b886f9', ''];
const WIDTHS = [1.6, 2.6, 4];
/** Levels of a fib that has none of its own, and the ones offered in its settings. */
const FIB_DEFAULT = [0, 0.5, 1];
const FIB_CHOICES = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1, 1.272, 1.618, 2, 2.618];
const UP = '#089981';
const DOWN = '#f23645';
/** Points placed by hand for each tool (a channel and a position get a third one added); brush is freehand. */
const POINTS = { line: 2, ray: 2, arrow: 2, rect: 2, channel: 2, fib: 2, pos: 2, measure: 2, hline: 1, vline: 1, text: 1 };
const MONO = "-apple-system,BlinkMacSystemFont,'Segoe UI','Trebuchet MS',Roboto,Ubuntu,sans-serif";

const TOOLS = [
  ['cursor', 'Select and move drawings', '<path d="M5 3l14 8-6 2-2 6z"/>'],
  ['line', 'Trend line', '<path d="M6.5 17.5l11-11"/><circle cx="5" cy="19" r="2"/><circle cx="19" cy="5" r="2"/>'],
  ['ray', 'Ray', '<path d="M6.5 17.5L21 3"/><circle cx="5" cy="19" r="2"/>'],
  ['arrow', 'Arrow', '<path d="M5 19L19 5M10 5h9v9"/>'],
  ['hline', 'Horizontal line', '<path d="M3 12h18"/><circle cx="12" cy="12" r="2"/>'],
  ['vline', 'Vertical line', '<path d="M12 3v18"/><circle cx="12" cy="12" r="2"/>'],
  ['rect', 'Rectangle', '<rect x="4" y="6" width="16" height="12" rx="1"/>'],
  ['channel', 'Parallel channel', '<path d="M4 15L16 4M8 20L20 9"/><circle cx="4" cy="15" r="1.6"/><circle cx="20" cy="9" r="1.6"/>'],
  ['fib', 'Fib retracement', '<path d="M4 5h16M4 10h16M4 14h16M4 19h16"/>'],
  ['pos', 'Long / short position: drag from entry to target', '<path d="M4 12h16"/><rect x="4" y="4" width="16" height="8" rx="1"/><path d="M4 12v6h16v-6" stroke-dasharray="2 2.5"/>'],
  ['measure', 'Measure price and time', '<path d="M4 16L16 4l4 4L8 20z"/><path d="M9 11l2 2M12 8l2 2M6 14l2 2"/>'],
  ['brush', 'Brush', '<path d="M4 20l1-4L16 5l3 3L8 19z"/><path d="M14 7l3 3"/>'],
  ['text', 'Text', '<path d="M5 6V4h14v2M12 4v16M9 20h6"/>'],
];
const ICON_MAGNET = '<path d="M5 4v8a7 7 0 0 0 14 0V4h-4v8a3 3 0 0 1-6 0V4z"/><path d="M5 8h4M15 8h4"/>';
const ICON_UNDO = '<path d="M8 8L4 12l4 4"/><path d="M4 12h11a5 5 0 0 1 0 10h-3"/>';
const ICON_SHARE = '<path d="M12 15V3M8 7l4-4 4 4"/><path d="M5 12v7a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-7"/>';
const ICON_BELL = '<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/>';
const ICON_LEVELS = '<path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0"/><circle cx="16" cy="6" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="18" cy="18" r="2"/>';
const ICON_TRASH = '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6"/>';
const svg = (inner, size = 20) =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;

let host = null;
let store = {};
let sym = null;
let items = [];
let tool = 'cursor';
let color = COLORS[0];
let width = WIDTHS[0];
let magnet = false;
/** Levels given to the next fib drawn. */
let fibLevels = [...FIB_DEFAULT];
let sel = null;
/** Drawing being placed: `{ type, a, b, x0, y0, x1, y1, phase }` or `{ type: 'brush', raw }`. */
let create = null;
/** Drawing being moved: `{ id, h, x0, y0, origPx, isFy, before, moved }`. */
let drag = null;
let undoStack = [];
let seq = 0;
const textBoxes = new Map();
let $tools = null;
let $sel = null;
let $textDlg = null;
let textDone = null;

const clean = (d) => {
  const o = { id: d.id, type: d.type, pts: d.pts, color: d.color, w: d.w };
  if (d.text != null) o.text = d.text;
  if (Array.isArray(d.levels)) o.levels = d.levels;
  return o;
};
const snapshot = () => JSON.stringify(items.map(clean));
const byId = (id) => items.find((d) => d.id === id) || null;
const newId = () => `${Date.now().toString(36)}${(seq++).toString(36)}`;

function loadStore() {
  try {
    const raw = JSON.parse(localStorage.getItem(STORE_KEY) || '{}');
    if (raw && typeof raw === 'object') store = raw;
  } catch {
    store = {};
  }
  try {
    const p = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}');
    if (COLORS.includes(p.color)) color = p.color;
    if (WIDTHS.includes(p.width)) width = p.width;
    magnet = !!p.magnet;
    const lv = Array.isArray(p.fibLevels) ? p.fibLevels.filter((x) => FIB_CHOICES.includes(x)) : [];
    if (lv.length >= 2) fibLevels = lv;
  } catch {
    /* defaults */
  }
}

function save() {
  if (sym == null) return;
  if (items.length) store[sym] = items.map(clean);
  else delete store[sym];
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(store));
  } catch {
    host.toast('Could not save drawings: browser storage is full');
  }
}

function savePrefs() {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify({ color, width, magnet, fibLevels }));
  } catch {
    /* not essential */
  }
}

const NEEDS_3 = { channel: 1, pos: 1 };
const validItem = (d) =>
  d &&
  typeof d.type === 'string' &&
  Array.isArray(d.pts) &&
  d.pts.length >= (NEEDS_3[d.type] ? 3 : 1) &&
  d.pts.every((p) => Number.isFinite(p?.t));

/** Load the current market's drawings when the market changes. */
function sync() {
  const s = host.sym();
  if (s === sym) return;
  sym = s;
  items = Array.isArray(store[s]) ? JSON.parse(JSON.stringify(store[s])).filter(validItem) : [];
  sel = null;
  create = null;
  drag = null;
  undoStack = [];
  textBoxes.clear();
  updateUI();
}

function pushUndo(before = snapshot()) {
  undoStack.push(before);
  if (undoStack.length > 60) undoStack.shift();
}

function undo() {
  const prev = undoStack.pop();
  if (prev == null) return false;
  items = JSON.parse(prev);
  if (!byId(sel)) sel = null;
  create = null;
  drag = null;
  save();
  updateUI();
  host.redraw();
  return true;
}

/* ---------- coordinates ---------- */

function toData(x, y, forcePrice = true) {
  const { plot, ohlcBottom, pL } = host.layout();
  const f = (x - pL - plot.shift) / plot.cw - 0.5 + plot.st;
  const i = Math.max(0, Math.min(plot.all.length - 1, Math.floor(f)));
  const t = plot.all[i].t + (f - i) * host.tf() * 1000;
  if (forcePrice || y <= ohlcBottom) return { t, p: plot.pOf(y) };
  return { t, fy: y / host.size().H };
}

function toXY({ t, p, fy }) {
  const { plot, pL } = host.layout();
  let lo = 0;
  let hi = plot.all.length - 1;
  while (lo < hi) {
    const m = (lo + hi + 1) >> 1;
    if (plot.all[m].t <= t) lo = m;
    else hi = m - 1;
  }
  const f = lo + (t - plot.all[lo].t) / (host.tf() * 1000);
  return {
    x: pL + (f - plot.st + 0.5) * plot.cw + plot.shift,
    y: p == null ? fy * host.size().H : plot.yOf(p),
  };
}

/** Anchor for a canvas point, kept inside the price pane; with the magnet on it sticks to a nearby OHLC value. */
function anchor(mx, my) {
  const L = host.layout();
  let x = Math.max(L.pL, mx);
  let y = Math.max(L.ohlcTop, Math.min(L.ohlcBottom, my));
  if (magnet) {
    const { plot } = L;
    const i = Math.round((x - L.pL - plot.shift) / plot.cw - 0.5 + plot.st);
    const bar = plot.all[i];
    if (bar) {
      let best = 14;
      let by = null;
      for (const v of [bar.o, bar.h, bar.l, bar.c]) {
        const vy = plot.yOf(v);
        const d = Math.abs(vy - y);
        if (d < best) {
          best = d;
          by = vy;
        }
      }
      if (by != null) {
        y = by;
        x = L.pL + (i - plot.st + 0.5) * plot.cw + plot.shift;
      }
    }
  }
  return toData(x, y, true);
}

/* ---------- geometry ---------- */

function distSeg(px, py, a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const l2 = dx * dx + dy * dy;
  const u = l2 ? Math.max(0, Math.min(1, ((px - a.x) * dx + (py - a.y) * dy) / l2)) : 0;
  return Math.hypot(px - (a.x + u * dx), py - (a.y + u * dy));
}

/** Far end of a ray from `a` through `b`. */
function rayEnd(a, b) {
  const len = Math.hypot(b.x - a.x, b.y - a.y);
  if (len < 0.5) return b;
  const k = 6000 / len;
  return { x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k };
}

/** Fib box: spans the two anchors, or runs to the price axis when they are nearly above each other. */
function fibSpan(px, L) {
  const x0 = Math.min(px[0].x, px[1].x);
  let x1 = Math.max(px[0].x, px[1].x);
  if (x1 - x0 < 40) x1 = L.xRight;
  return { x0, x1 };
}

const levelsOf = (d) => (Array.isArray(d.levels) && d.levels.length >= 2 ? d.levels : FIB_DEFAULT);

/** Top and bottom of a fib on screen, extensions included. */
function fibYs(d, px) {
  const ys = levelsOf(d).map((lv) => px[1].y + (px[0].y - px[1].y) * lv);
  return { y0: Math.min(...ys), y1: Math.max(...ys) };
}

/** Channel: the second line is the first one moved down by `off` pixels (set by the third point). */
function channelOff(px) {
  const [a, b, c] = px;
  if (!c) return -50;
  const dx = b.x - a.x;
  return c.y - (Math.abs(dx) < 0.5 ? a.y : a.y + ((c.x - a.x) / dx) * (b.y - a.y));
}

/** Position box: from the entry to the target in time, at least wide enough to read. */
function posSpan(px) {
  const x0 = Math.min(px[0].x, px[1].x);
  let x1 = Math.max(px[0].x, px[1].x);
  if (x1 - x0 < 40) x1 = x0 + 150;
  return { x0, x1 };
}

/** Stop of a position being drawn: half the target's distance, on the other side of the entry. */
const autoStop = (entry, target) => entry - (target - entry) / 2;

/** Where the grab handles of a drawing sit. */
function handles(d, px, L) {
  if (d.type === 'hline') return [{ x: (L.pL + L.xRight) / 2, y: px[0].y }];
  if (d.type === 'vline') return [{ x: px[0].x, y: (L.ohlcTop + L.ohlcBottom) / 2 }];
  if (d.type === 'brush' || d.type === 'text') return [];
  return px;
}

function hitItem(d, mx, my, tol) {
  const L = host.layout();
  // The price axis belongs to the chart, apart from a horizontal line's own price tag.
  if (mx < L.pL || (mx > L.xRight && d.type !== 'hline')) return false;
  const px = d.pts.map(toXY);
  const inBox = (x0, y0, x1, y1) =>
    mx >= Math.min(x0, x1) - tol / 2 &&
    mx <= Math.max(x0, x1) + tol / 2 &&
    my >= Math.min(y0, y1) - tol / 2 &&
    my <= Math.max(y0, y1) + tol / 2;
  switch (d.type) {
    case 'line':
    case 'arrow':
      return distSeg(mx, my, px[0], px[1]) <= tol;
    case 'ray':
      return distSeg(mx, my, px[0], rayEnd(px[0], px[1])) <= tol;
    case 'hline':
      return Math.abs(my - px[0].y) <= tol && mx >= L.pL && mx <= L.xRight + 60;
    case 'vline':
      return Math.abs(mx - px[0].x) <= tol;
    case 'rect':
    case 'measure':
      return inBox(px[0].x, px[0].y, px[1].x, px[1].y);
    case 'fib': {
      const { x0, x1 } = fibSpan(px, L);
      const { y0, y1 } = fibYs(d, px);
      return inBox(x0, y0, x1, y1);
    }
    case 'pos': {
      const { x0, x1 } = posSpan(px);
      const ys = [px[0].y, px[1].y, px[2].y];
      return inBox(x0, Math.min(...ys), x1, Math.max(...ys));
    }
    case 'channel': {
      const off = channelOff(px);
      const a2 = { x: px[0].x, y: px[0].y + off };
      const b2 = { x: px[1].x, y: px[1].y + off };
      if (distSeg(mx, my, px[0], px[1]) <= tol || distSeg(mx, my, a2, b2) <= tol) return true;
      const dx = px[1].x - px[0].x;
      if (Math.abs(dx) < 1 || mx < Math.min(px[0].x, px[1].x) || mx > Math.max(px[0].x, px[1].x)) return false;
      const y = px[0].y + ((mx - px[0].x) / dx) * (px[1].y - px[0].y);
      return my >= Math.min(y, y + off) && my <= Math.max(y, y + off);
    }
    case 'text': {
      const b = textBoxes.get(d.id);
      return !!b && inBox(b.x, b.y, b.x + b.w, b.y + b.h);
    }
    case 'brush':
      for (let i = 1; i < px.length; i++) if (distSeg(mx, my, px[i - 1], px[i]) <= tol) return true;
      return false;
    default:
      return false;
  }
}

function hitAt(mx, my, tol) {
  for (let i = items.length - 1; i >= 0; i--) if (hitItem(items[i], mx, my, tol)) return items[i];
  return null;
}

function handleAt(d, mx, my, r) {
  const hs = handles(d, d.pts.map(toXY), host.layout());
  for (let i = 0; i < hs.length; i++) if (Math.hypot(mx - hs[i].x, my - hs[i].y) <= r) return i;
  return -1;
}

/* ---------- painting ---------- */

const inkOf = (d) => d.color || chartTheme.annotStroke;

function alpha(c, a) {
  if (c[0] === '#') {
    const n = parseInt(c.slice(1), 16);
    return `rgba(${n >> 16}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
  }
  return c.replace(/[\d.]+\)$/, `${a})`);
}

function fmtSpan(ms) {
  const m = Math.round(Math.abs(ms) / 60000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
  const dd = Math.floor(h / 24);
  return h % 24 ? `${dd}d ${h % 24}h` : `${dd}d`;
}

function paintItem(ctx, d, selected) {
  const L = host.layout();
  const { bottom } = host.size();
  const px = d.pts.map(toXY);
  const ink = inkOf(d);
  const lw = (d.w || WIDTHS[0]) + (selected ? 0.8 : 0);
  const [a, b] = px;

  ctx.save();
  ctx.beginPath();
  if (d.type === 'brush' || d.type === 'vline') ctx.rect(L.pL, L.ohlcTop, L.xRight - L.pL, bottom - L.ohlcTop);
  else ctx.rect(L.pL, L.ohlcTop, L.xRight - L.pL, L.ohlcBottom - L.ohlcTop);
  ctx.clip();
  ctx.strokeStyle = ink;
  ctx.fillStyle = ink;
  ctx.lineWidth = lw;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.setLineDash([]);

  const seg = (p, q) => {
    ctx.beginPath();
    ctx.moveTo(p.x, p.y);
    ctx.lineTo(q.x, q.y);
    ctx.stroke();
  };

  switch (d.type) {
    case 'line':
      seg(a, b);
      break;
    case 'ray':
      seg(a, rayEnd(a, b));
      break;
    case 'arrow': {
      seg(a, b);
      const ang = Math.atan2(b.y - a.y, b.x - a.x);
      const hl = 8 + lw * 2;
      ctx.beginPath();
      ctx.moveTo(b.x - hl * Math.cos(ang - 0.45), b.y - hl * Math.sin(ang - 0.45));
      ctx.lineTo(b.x, b.y);
      ctx.lineTo(b.x - hl * Math.cos(ang + 0.45), b.y - hl * Math.sin(ang + 0.45));
      ctx.stroke();
      break;
    }
    case 'hline':
      seg({ x: L.pL, y: a.y }, { x: L.xRight, y: a.y });
      break;
    case 'vline':
      seg({ x: a.x, y: L.ohlcTop }, { x: a.x, y: bottom });
      break;
    case 'rect':
      ctx.fillStyle = alpha(ink, 0.12);
      ctx.fillRect(a.x, a.y, b.x - a.x, b.y - a.y);
      ctx.strokeRect(a.x, a.y, b.x - a.x, b.y - a.y);
      break;
    case 'fib': {
      const { x0, x1 } = fibSpan(px, L);
      const pa = d.pts[0].p;
      const pb = d.pts[1].p;
      ctx.font = `10px ${MONO}`;
      ctx.textAlign = 'left';
      let prevY = null;
      for (const lv of levelsOf(d)) {
        // 0 at the second point, 1 at the first: drag from the swing start to the swing end.
        const y = b.y + (a.y - b.y) * lv;
        if (prevY != null) {
          ctx.fillStyle = alpha(ink, 0.05);
          ctx.fillRect(x0, Math.min(prevY, y), x1 - x0, Math.abs(y - prevY));
        }
        prevY = y;
        ctx.lineWidth = lv === 0 || lv === 1 ? lw : Math.max(1, lw - 0.6);
        seg({ x: x0, y }, { x: x1, y });
        ctx.fillStyle = ink;
        ctx.fillText(`${lv} (${fP(pb + (pa - pb) * lv)})`, x0 + 4, y - 3);
      }
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 4]);
      ctx.strokeStyle = alpha(ink, 0.6);
      seg(a, b);
      break;
    }
    case 'channel': {
      const off = channelOff(px);
      const a2 = { x: a.x, y: a.y + off };
      const b2 = { x: b.x, y: b.y + off };
      ctx.fillStyle = alpha(ink, 0.08);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.lineTo(b2.x, b2.y);
      ctx.lineTo(a2.x, a2.y);
      ctx.closePath();
      ctx.fill();
      seg(a, b);
      seg(a2, b2);
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = alpha(ink, 0.6);
      seg({ x: a.x, y: a.y + off / 2 }, { x: b.x, y: b.y + off / 2 });
      break;
    }
    case 'pos': {
      const entry = d.pts[0].p;
      const target = d.pts[1].p;
      const stop = d.pts[2] ? d.pts[2].p : autoStop(entry, target);
      const ys = toXY({ t: d.pts[1].t, p: stop }).y;
      const { x0, x1 } = posSpan(px);
      const long = target >= entry;
      ctx.fillStyle = alpha(UP, 0.2);
      ctx.fillRect(x0, Math.min(a.y, b.y), x1 - x0, Math.abs(b.y - a.y));
      ctx.fillStyle = alpha(DOWN, 0.2);
      ctx.fillRect(x0, Math.min(a.y, ys), x1 - x0, Math.abs(ys - a.y));
      ctx.lineWidth = 1;
      ctx.strokeStyle = UP;
      seg({ x: x0, y: b.y }, { x: x1, y: b.y });
      ctx.strokeStyle = DOWN;
      seg({ x: x0, y: ys }, { x: x1, y: ys });
      ctx.strokeStyle = ink;
      ctx.lineWidth = lw;
      seg({ x: x0, y: a.y }, { x: x1, y: a.y });
      const pct = (v) => (entry ? `${(Math.abs(v / entry - 1) * 100).toFixed(2)}%` : '');
      const risk = Math.abs(entry - stop);
      const rr = risk > 0 ? Math.abs(target - entry) / risk : 0;
      ctx.font = `600 11px ${MONO}`;
      ctx.textAlign = 'center';
      const cx = (x0 + x1) / 2;
      ctx.fillStyle = UP;
      ctx.fillText(`Target ${fP(target)} (+${pct(target)})`, cx, b.y + (b.y <= a.y ? -5 : 13));
      ctx.fillStyle = DOWN;
      ctx.fillText(`Stop ${fP(stop)} (−${pct(stop)})`, cx, ys + (ys >= a.y ? 13 : -5));
      ctx.fillStyle = ink;
      ctx.textAlign = 'left';
      ctx.fillText(`${long ? 'Long' : 'Short'} ${fP(entry)} · R:R ${rr.toFixed(2)}`, x0 + 5, a.y + (long ? -5 : 13));
      break;
    }
    case 'measure': {
      const up = d.pts[1].p >= d.pts[0].p;
      const c = up ? '#0ecb81' : '#f6465d';
      ctx.fillStyle = alpha(c, 0.14);
      ctx.fillRect(a.x, a.y, b.x - a.x, b.y - a.y);
      ctx.strokeStyle = c;
      ctx.lineWidth = 1.2;
      const mxx = (a.x + b.x) / 2;
      seg({ x: mxx, y: a.y }, { x: mxx, y: b.y });
      if (Math.abs(b.y - a.y) > 10) {
        const s = up ? 1 : -1;
        ctx.beginPath();
        ctx.moveTo(mxx - 4, b.y + s * 6);
        ctx.lineTo(mxx, b.y);
        ctx.lineTo(mxx + 4, b.y + s * 6);
        ctx.stroke();
      }
      const dp = d.pts[1].p - d.pts[0].p;
      const pct = d.pts[0].p ? (dp / d.pts[0].p) * 100 : 0;
      const dt = d.pts[1].t - d.pts[0].t;
      const bars = Math.round(Math.abs(dt) / (host.tf() * 1000));
      const l1 = `${dp >= 0 ? '+' : '−'}${fP(Math.abs(dp))} (${pct >= 0 ? '+' : '−'}${Math.abs(pct).toFixed(2)}%)`;
      const l2 = `${bars} bars · ${fmtSpan(dt)}`;
      ctx.font = `600 11px ${MONO}`;
      const tw = Math.max(ctx.measureText(l1).width, ctx.measureText(l2).width) + 14;
      const th = 34;
      let bx = mxx - tw / 2;
      let byy = up ? Math.min(a.y, b.y) - th - 6 : Math.max(a.y, b.y) + 6;
      bx = Math.max(L.pL + 2, Math.min(L.xRight - tw - 2, bx));
      byy = Math.max(L.ohlcTop + 2, Math.min(L.ohlcBottom - th - 2, byy));
      ctx.fillStyle = c;
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(bx, byy, tw, th, 4);
      else ctx.rect(bx, byy, tw, th);
      ctx.fill();
      ctx.fillStyle = '#0b0e11';
      ctx.textAlign = 'center';
      ctx.fillText(l1, bx + tw / 2, byy + 14);
      ctx.fillText(l2, bx + tw / 2, byy + 27);
      break;
    }
    case 'text': {
      ctx.font = "600 13px -apple-system,BlinkMacSystemFont,'Segoe UI','Trebuchet MS',Roboto,Ubuntu,sans-serif";
      ctx.textAlign = 'left';
      const tw = ctx.measureText(d.text || '').width;
      ctx.fillText(d.text || '', a.x, a.y);
      const box = { x: a.x - 4, y: a.y - 15, w: tw + 8, h: 21 };
      textBoxes.set(d.id, box);
      if (selected) {
        ctx.lineWidth = 1;
        ctx.setLineDash([3, 3]);
        ctx.strokeRect(box.x, box.y, box.w, box.h);
      }
      break;
    }
    case 'brush':
      if (px.length > 1) {
        ctx.beginPath();
        ctx.moveTo(px[0].x, px[0].y);
        for (let i = 1; i < px.length; i++) ctx.lineTo(px[i].x, px[i].y);
        ctx.stroke();
      }
      break;
  }
  ctx.setLineDash([]);

  if (selected) {
    ctx.lineWidth = 2;
    ctx.strokeStyle = ink;
    ctx.fillStyle = chartTheme.bg;
    for (const h of handles(d, px, L)) {
      ctx.beginPath();
      ctx.arc(h.x, h.y, 5, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
  }
  ctx.restore();

  // Price tag on the axis, outside the pane clip.
  if (d.type === 'hline' && a.y >= L.ohlcTop && a.y <= L.ohlcBottom) {
    const label = fP(d.pts[0].p);
    ctx.font = `bold 10px ${MONO}`;
    const tw = ctx.measureText(label).width + 5;
    ctx.fillStyle = ink;
    ctx.fillRect(L.xRight, a.y - 7, tw, 14);
    ctx.fillStyle = chartTheme.bg;
    ctx.textAlign = 'left';
    ctx.fillText(label, L.xRight + 2, a.y + 3);
  }
}

function paint(ctx) {
  sync();
  const L = host.layout();
  if (!L?.plot?.all?.length) return;
  for (const d of items) paintItem(ctx, d, d.id === sel);
  if (!create) return;
  if (create.type === 'brush') {
    const { bottom } = host.size();
    ctx.save();
    ctx.beginPath();
    ctx.rect(L.pL, L.ohlcTop, L.xRight - L.pL, bottom - L.ohlcTop);
    ctx.clip();
    ctx.strokeStyle = color || chartTheme.annotStroke;
    ctx.lineWidth = width;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    create.raw.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
    ctx.stroke();
    ctx.restore();
    return;
  }
  const n = POINTS[create.type];
  const text = create.type === 'text' ? 'Text' : undefined;
  const levels = create.type === 'fib' ? fibLevels : undefined;
  paintItem(ctx, { id: '', type: create.type, pts: n === 1 ? [create.b] : [create.a, create.b], color, w: width, text, levels }, n === 2);
}

/* ---------- pointer handling (canvas coordinates) ---------- */

function select(id) {
  if (sel === id) return;
  sel = id;
  updateUI();
  host.redraw();
}

function setTool(t) {
  tool = t;
  create = null;
  if (t !== 'cursor') sel = null;
  updateUI();
  host.redraw();
}

function commit(d) {
  pushUndo();
  const item = { id: newId(), color, w: width, ...d };
  items.push(item);
  save();
  return item;
}

function startDrag(d, h, mx, my) {
  drag = {
    id: d.id,
    h,
    x0: mx,
    y0: my,
    origPx: d.pts.map(toXY),
    isFy: d.pts.map((p) => p.p == null),
    before: snapshot(),
    moved: false,
  };
}

/** @returns true when the press belongs to a drawing (so the chart must not pan). */
function pointerDown(mx, my, isTouch) {
  sync();
  const L = host.layout();
  if (!L?.plot?.all?.length) return false;

  if (tool !== 'cursor') {
    if (mx > L.xRight || mx < L.pL) return false;
    if (tool === 'brush') {
      if (my < L.ohlcTop) return false;
      create = { type: 'brush', raw: [{ x: mx, y: my }] };
      return true;
    }
    if (my > L.ohlcBottom - 1 || my < L.ohlcTop) return false;
    const p = anchor(mx, my);
    if (create?.phase === 'second') {
      create.b = p;
      create.x1 = mx;
      create.y1 = my;
      create.phase = 'drag2';
    } else {
      create = { type: tool, a: p, b: p, x0: mx, y0: my, x1: mx, y1: my, phase: 'drag' };
    }
    host.redraw();
    return true;
  }

  const cur = byId(sel);
  if (cur) {
    const h = handleAt(cur, mx, my, isTouch ? 24 : 9);
    if (h >= 0) {
      startDrag(cur, h, mx, my);
      return true;
    }
  }
  const hit = hitAt(mx, my, isTouch ? 18 : 7);
  if (isTouch) {
    // A finger only moves a drawing that is already selected, so panning across drawings is safe.
    if (hit && hit.id === sel) {
      startDrag(hit, -1, mx, my);
      return true;
    }
    return false;
  }
  if (hit) {
    select(hit.id);
    startDrag(hit, -1, mx, my);
    return true;
  }
  if (sel) select(null);
  return false;
}

/** @returns true when a redraw is needed. */
function pointerMove(mx, my) {
  if (create) {
    if (create.type === 'brush') {
      const last = create.raw[create.raw.length - 1];
      if (Math.hypot(mx - last.x, my - last.y) >= 1.5) create.raw.push({ x: mx, y: my });
      return true;
    }
    create.b = anchor(mx, my);
    create.x1 = mx;
    create.y1 = my;
    if (POINTS[create.type] === 1) create.a = create.b;
    return true;
  }
  if (drag) {
    const d = byId(drag.id);
    if (!d) {
      drag = null;
      return false;
    }
    const dx = mx - drag.x0;
    const dy = my - drag.y0;
    if (!drag.moved && Math.hypot(dx, dy) < 2) return false;
    drag.moved = true;
    if (drag.h >= 0) {
      const o = drag.origPx[drag.h];
      // Single-handle lines grab at a fixed spot; move them by the pointer delta from their own anchor.
      d.pts[drag.h] = anchor(o.x + dx, o.y + dy);
      // A position's stop sits at the target's time; only its price is its own.
      if (d.type === 'pos') d.pts[2] = { t: d.pts[1].t, p: d.pts[2].p };
    } else {
      d.pts = drag.origPx.map((o, i) => toData(o.x + dx, o.y + dy, !drag.isFy[i]));
    }
    return true;
  }
  return false;
}

function pointerUp() {
  // While waiting for the second point, a release elsewhere (a toolbar button, say) places nothing.
  if (create && create.phase !== 'second') {
    const c = create;
    if (c.type === 'brush') {
      create = null;
      if (c.raw.length === 1) c.raw.push({ x: c.raw[0].x + 1, y: c.raw[0].y });
      commit({ type: 'brush', pts: c.raw.map((p) => toData(p.x, p.y, false)) });
      host.redraw();
      return;
    }
    if (POINTS[c.type] === 1) {
      create = null;
      if (c.type === 'text') {
        askText('', (txt) => {
          if (!txt) return;
          const item = commit({ type: 'text', pts: [c.b], text: txt });
          tool = 'cursor';
          sel = item.id;
          updateUI();
          host.redraw();
        });
        host.redraw();
        return;
      }
      const item = commit({ type: c.type, pts: [c.b] });
      tool = 'cursor';
      sel = item.id;
    } else if (Math.hypot(c.x1 - c.x0, c.y1 - c.y0) < 5) {
      // A click or tap instead of a drag: the next press places the second point.
      c.phase = 'second';
      c.b = c.a;
    } else {
      create = null;
      const extra = {};
      const pts = [c.a, c.b];
      if (c.type === 'fib') extra.levels = [...fibLevels];
      if (c.type === 'pos') pts.push({ t: c.b.t, p: autoStop(c.a.p, c.b.p) });
      if (c.type === 'channel') {
        // The second line starts a little above the first; its handle sets the width.
        const [pa, pb] = pts.map(toXY);
        pts.push(toData((pa.x + pb.x) / 2, (pa.y + pb.y) / 2 - 50, true));
      }
      const item = commit({ type: c.type, pts, ...extra });
      tool = 'cursor';
      sel = item.id;
    }
    updateUI();
    host.redraw();
  }
  if (drag) {
    if (drag.moved) {
      pushUndo(drag.before);
      save();
    }
    drag = null;
  }
}

/** Leave drawing altogether: drop a half-made drawing, back to the cursor, nothing selected. */
function stopAll() {
  if (drag?.moved) items = JSON.parse(drag.before);
  drag = null;
  const was = tool !== 'cursor' || create || sel;
  tool = 'cursor';
  create = null;
  sel = null;
  updateUI();
  host.redraw();
  return !!was;
}

/** A second finger landed (pinch): drop the half-made gesture without committing it. */
function cancelGesture() {
  if (create) {
    if (create.phase === 'drag2') {
      create.phase = 'second';
      create.b = create.a;
    } else if (create.phase !== 'second') create = null;
  }
  if (drag) {
    if (drag.moved) {
      items = JSON.parse(drag.before);
      if (!byId(sel)) sel = null;
    }
    drag = null;
  }
  host.redraw();
}

/** Finger tap with the cursor tool: select what is under it, or clear the selection. */
function tap(mx, my) {
  if (tool !== 'cursor' || !host.layout()?.plot) return false;
  const hit = hitAt(mx, my, 18);
  if (hit) {
    select(hit.id);
    return true;
  }
  if (sel) {
    select(null);
    return true;
  }
  return false;
}

/** @returns true when the double-click was for a drawing rather than the chart. */
function dblclick(mx, my) {
  if (tool !== 'cursor' || create || drag) return true;
  if (!host.layout()?.plot) return false;
  const hit = hitAt(mx, my, 7);
  if (!hit) return false;
  if (hit.type === 'text') editText(hit);
  return true;
}

function cursor(mx, my) {
  if (drag) return 'grabbing';
  const L = host.layout();
  if (!L?.plot) return null;
  if (tool !== 'cursor') return mx <= L.xRight && my <= L.ohlcBottom ? 'crosshair' : null;
  if (!items.length) return null;
  const cur = byId(sel);
  if (cur && handleAt(cur, mx, my, 9) >= 0) return 'move';
  return hitAt(mx, my, 7) ? 'pointer' : null;
}

function escape() {
  if (create) create = null;
  else if (tool !== 'cursor') tool = 'cursor';
  else if (sel) sel = null;
  else return false;
  updateUI();
  host.redraw();
  return true;
}

function deleteSelected() {
  if (!byId(sel)) return false;
  pushUndo();
  items = items.filter((d) => d.id !== sel);
  textBoxes.delete(sel);
  sel = null;
  save();
  updateUI();
  host.redraw();
  return true;
}

function clearAll() {
  if (!items.length) {
    host.toast('No drawings on this chart');
    return;
  }
  pushUndo();
  items = [];
  sel = null;
  create = null;
  save();
  updateUI();
  host.redraw();
  host.toast('Drawings cleared', 5000, () => undo());
}

/* ---------- text dialog ---------- */

function askText(initial, done) {
  if (!$textDlg) {
    const t = window.prompt('Text', initial);
    done(t == null ? null : t.trim());
    return;
  }
  textDone = done;
  const $in = $textDlg.querySelector('input');
  $in.value = initial;
  $textDlg.showModal();
  $in.select();
}

function editText(d) {
  askText(d.text || '', (txt) => {
    if (!txt || txt === d.text) return;
    pushUndo();
    d.text = txt;
    save();
    host.redraw();
  });
}

/* ---------- fib levels ---------- */

function makeDialog(id, title, body) {
  const dlg = document.createElement('dialog');
  dlg.id = id;
  dlg.className = 'dlg';
  dlg.innerHTML = `<div class="dlg-head"><h2>${title}</h2><button type="button" class="dlg-x" aria-label="Close">×</button></div>${body}`;
  dlg.querySelector('.dlg-x').addEventListener('click', () => dlg.close());
  dlg.addEventListener('click', (e) => {
    if (e.target === dlg) dlg.close(); // backdrop
  });
  document.body.append(dlg);
  return dlg;
}

let $fibDlg = null;
function openFibDialog() {
  if (!$fibDlg) {
    $fibDlg = makeDialog(
      'fib-dlg',
      'Fib levels',
      `<div class="fib-grid">${FIB_CHOICES.map((lv) => `<label class="layer-opt"><input type="checkbox" value="${lv}"> ${lv}</label>`).join('')}</div>
       <p class="dlg-err" role="alert"></p>
       <p class="dlg-note">Applies to the selected fib and to the ones you draw next.</p>`
    );
    $fibDlg.addEventListener('change', () => {
      const picked = [...$fibDlg.querySelectorAll('input:checked')].map((i) => Number(i.value));
      const $err = $fibDlg.querySelector('.dlg-err');
      if (picked.length < 2) {
        $err.textContent = 'Keep at least two levels';
        return;
      }
      $err.textContent = '';
      fibLevels = picked;
      savePrefs();
      const cur = byId(sel);
      if (cur?.type === 'fib') {
        pushUndo();
        cur.levels = [...picked];
        save();
      }
      host.redraw();
    });
  }
  const cur = byId(sel);
  const on = cur?.type === 'fib' ? levelsOf(cur) : fibLevels;
  for (const i of $fibDlg.querySelectorAll('input')) i.checked = on.includes(Number(i.value));
  $fibDlg.querySelector('.dlg-err').textContent = '';
  $fibDlg.showModal();
}

/* ---------- copy drawings between devices ---------- */

const SHARE_TAG = 'heatrip-drawings';
function exportAll() {
  save();
  return JSON.stringify({ [SHARE_TAG]: 1, markets: store });
}

/** Adds the drawings in `text` to the ones here. @returns how many were added, or -1 if it is not an export. */
function importAll(text) {
  let data;
  try {
    data = JSON.parse(text.trim());
  } catch {
    return -1;
  }
  if (!data || data[SHARE_TAG] !== 1 || !data.markets || typeof data.markets !== 'object') return -1;
  save();
  let added = 0;
  for (const [market, list] of Object.entries(data.markets)) {
    if (!Array.isArray(list) || !/^[\w:]{1,40}$/.test(market)) continue;
    const have = Array.isArray(store[market]) ? store[market] : [];
    const ids = new Set(have.map((d) => d.id));
    for (const d of list) {
      if (!validItem(d) || typeof d.id !== 'string' || ids.has(d.id)) continue;
      have.push(clean(d));
      ids.add(d.id);
      added++;
    }
    if (have.length) store[market] = have;
  }
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(store));
  } catch {
    host.toast('Could not save drawings: browser storage is full');
  }
  sym = null; // reload this market's drawings from the store
  host.redraw();
  return added;
}

let $shareDlg = null;
function openShareDialog() {
  if (!$shareDlg) {
    $shareDlg = makeDialog(
      'share-dlg',
      'Move drawings to another device',
      `<p class="dlg-note">1. Here: copy. 2. On the other device: open this window, paste, import. Drawings of every market are included; nothing is uploaded.</p>
       <div class="dlg-row"><button type="button" class="dlg-add" data-act="copy">Copy my drawings</button></div>
       <textarea rows="4" spellcheck="false" aria-label="Paste copied drawings here" placeholder="Paste drawings copied on another device"></textarea>
       <p class="dlg-err" role="alert"></p>
       <div class="dlg-row"><button type="button" class="dlg-alt" data-act="import">Import pasted drawings</button></div>`
    );
    const $msg = $shareDlg.querySelector('.dlg-err');
    const $ta = $shareDlg.querySelector('textarea');
    $shareDlg.querySelector('[data-act="copy"]').addEventListener('click', async () => {
      const text = exportAll();
      const count = Object.values(store).reduce((n, l) => n + l.length, 0);
      try {
        await navigator.clipboard.writeText(text);
        $msg.textContent = count ? `Copied ${count} drawing${count === 1 ? '' : 's'}.` : 'There are no drawings to copy yet.';
      } catch {
        $ta.value = text;
        $ta.select();
        $msg.textContent = 'Copying is blocked here. The text is in the box: copy it by hand.';
      }
    });
    $shareDlg.querySelector('[data-act="import"]').addEventListener('click', () => {
      const n = importAll($ta.value);
      if (n < 0) $msg.textContent = 'That is not a heat.rip drawings export.';
      else {
        $msg.textContent = n ? `Added ${n} drawing${n === 1 ? '' : 's'}.` : 'Nothing new: those drawings are already here.';
        $ta.value = '';
      }
    });
  }
  $shareDlg.querySelector('.dlg-err').textContent = '';
  $shareDlg.querySelector('textarea').value = '';
  $shareDlg.showModal();
}

/* ---------- toolbar ---------- */

function updateUI() {
  if (!$tools) return;
  for (const b of $tools.querySelectorAll('[data-tool]')) {
    const on = b.dataset.tool === tool;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  }
  const $m = $tools.querySelector('[data-act="magnet"]');
  $m.classList.toggle('on', magnet);
  $m.setAttribute('aria-pressed', magnet ? 'true' : 'false');

  const cur = byId(sel);
  $sel.hidden = !cur && tool === 'cursor';
  const c = cur ? cur.color : color;
  const w = cur ? cur.w || WIDTHS[0] : width;
  for (const b of $sel.querySelectorAll('[data-c]')) b.classList.toggle('on', b.dataset.c === c);
  const $w = $sel.querySelector('[data-act="width"]');
  $w.style.setProperty('--dw', `${Math.round(w)}px`);
  $sel.querySelector('[data-act="edit"]').hidden = cur?.type !== 'text';
  $sel.querySelector('[data-act="levels"]').hidden = !(cur ? cur.type === 'fib' : tool === 'fib');
  $sel.querySelector('[data-act="alert"]').hidden = cur?.type !== 'hline';
  $sel.querySelector('[data-act="del"]').hidden = !cur;
}

function buildUI() {
  $tools = document.getElementById('dtools');
  $sel = document.getElementById('dsel');
  $textDlg = document.getElementById('text-dlg');
  if (!$tools || !$sel) return;

  const btn = (attrs, label, icon) =>
    `<button type="button" class="dt-btn" ${attrs} title="${label}" aria-label="${label}">${svg(icon)}</button>`;
  $tools.innerHTML =
    TOOLS.map(([id, label, icon]) => btn(`data-tool="${id}" aria-pressed="false"`, label, icon)).join('') +
    '<span class="dt-sep" aria-hidden="true"></span>' +
    btn('data-act="magnet" aria-pressed="false"', 'Magnet: snap points to candle open, high, low, close', ICON_MAGNET) +
    btn('data-act="undo"', 'Undo (Ctrl+Z)', ICON_UNDO) +
    btn('data-act="clear"', 'Remove all drawings on this chart (Ctrl+X)', ICON_TRASH) +
    btn('data-act="share"', 'Copy drawings to another device', ICON_SHARE);

  $tools.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.tool) {
      // Pressing the active tool again puts it away.
      setTool(b.dataset.tool === tool ? 'cursor' : b.dataset.tool);
      return;
    }
    if (b.dataset.act === 'magnet') {
      magnet = !magnet;
      savePrefs();
      updateUI();
    } else if (b.dataset.act === 'undo') {
      if (!undo()) host.toast('Nothing to undo');
    } else if (b.dataset.act === 'clear') clearAll();
    else if (b.dataset.act === 'share') openShareDialog();
  });

  $sel.innerHTML =
    COLORS.map(
      (c) =>
        `<button type="button" class="ds-dot" data-c="${c}" style="--dc:${c || 'var(--ds-ink)'}" title="Colour" aria-label="${c ? `Colour ${c}` : 'Default colour'}"></button>`
    ).join('') +
    '<button type="button" class="ds-btn ds-w" data-act="width" title="Line thickness" aria-label="Line thickness"><i></i></button>' +
    `<button type="button" class="ds-btn" data-act="edit" title="Edit text" aria-label="Edit text" hidden>${svg('<path d="M4 20l1-4L16 5l3 3L8 19z"/>', 18)}</button>` +
    `<button type="button" class="ds-btn" data-act="levels" title="Fib levels" aria-label="Fib levels" hidden>${svg(ICON_LEVELS, 18)}</button>` +
    `<button type="button" class="ds-btn" data-act="alert" title="Alert me when price reaches this line" aria-label="Set a price alert at this line" hidden>${svg(ICON_BELL, 18)}</button>` +
    `<button type="button" class="ds-btn ds-del" data-act="del" title="Delete drawing (Del)" aria-label="Delete drawing" hidden>${svg(ICON_TRASH, 18)}</button>`;

  $sel.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    const cur = byId(sel);
    if (b.dataset.c != null) {
      color = b.dataset.c;
      savePrefs();
      if (cur && cur.color !== color) {
        pushUndo();
        cur.color = color;
        save();
      }
    } else if (b.dataset.act === 'width') {
      const now = cur ? cur.w || WIDTHS[0] : width;
      width = WIDTHS[(WIDTHS.indexOf(now) + 1) % WIDTHS.length];
      savePrefs();
      if (cur) {
        pushUndo();
        cur.w = width;
        save();
      }
    } else if (b.dataset.act === 'edit') {
      if (cur) editText(cur);
    } else if (b.dataset.act === 'levels') openFibDialog();
    else if (b.dataset.act === 'alert') {
      if (cur) host.alertAt?.(cur.pts[0].p);
    } else if (b.dataset.act === 'del') deleteSelected();
    updateUI();
    host.redraw();
  });

  if ($textDlg) {
    const finish = (val) => {
      const done = textDone;
      textDone = null;
      if ($textDlg.open) $textDlg.close();
      done?.(val);
    };
    $textDlg.querySelector('form').addEventListener('submit', (e) => {
      e.preventDefault();
      finish($textDlg.querySelector('input').value.trim().slice(0, 120));
    });
    $textDlg.querySelector('.dlg-x').addEventListener('click', () => finish(null));
    $textDlg.addEventListener('click', (e) => {
      if (e.target === $textDlg) finish(null);
    });
    $textDlg.addEventListener('close', () => {
      if (textDone) finish(null);
    });
  }

  window.addEventListener('keydown', (e) => {
    if (e.target.closest?.('input, textarea, select, dialog')) return;
    if (e.key === 'Escape') {
      escape();
    } else if ((e.key === 'Delete' || e.key === 'Backspace') && sel) {
      if (deleteSelected()) e.preventDefault();
    } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'x') {
      // Ctrl+X: remove every drawing on this chart (the toast offers Undo).
      e.preventDefault();
      clearAll();
    } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z') {
      if (undo()) e.preventDefault();
    }
  });

  // Another tab edited drawings: pick the change up instead of overwriting it later.
  window.addEventListener('storage', (e) => {
    if (e.key !== STORE_KEY || create || drag) return;
    loadStore();
    sym = null;
    host.redraw();
  });

  updateUI();
}

/**
 * @param h `{ layout(), tf(), sym(), size() -> { W, H, bottom }, redraw(), toast(msg, ms, undo), alertAt(price) }`
 */
export function initDrawings(h) {
  host = h;
  loadStore();
  buildUI();
  return {
    paint,
    pointerDown,
    pointerMove,
    pointerUp,
    cancelGesture,
    stopAll,
    tap,
    dblclick,
    cursor,
    /** A drawing tool is armed, so presses on the chart draw instead of reading it. */
    toolActive: () => tool !== 'cursor',
  };
}
