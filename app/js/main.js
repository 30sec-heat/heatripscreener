import { GLOW, EMBER, MAX_BARS, EX_COLORS, EX_SHORT, SNIPER_MIN } from './constants.js';
import { chartTheme, setChartTheme } from './chart-theme.js';
import { fP, fN, fSignedN, isStock, symName, symDex, symText, symPair } from './format.js';
import { computeOIForSlice, oiAbsBoundsFromAgg } from './oi.js';
import { cumNetLS, cumNetLSMulti } from './net-ls.js';
import { alignUpnl, mergeUpnl, upnlNote } from './hl-upnl.js';
import {
  computeSniper,
  computeReversionScreener,
  computeVolRangeSniper,
} from './sniper.js';
import { drawLine, drawOiCandlesPanel, linePanelScale, staggerEndLabelYs } from './draw.js';
import { aggregateOHLCVFrom1m, downsampleCumToTf, aggregatePerExOiToTf } from './timeframe.js';
import { drawVerticalGrid, drawHorizontalGridBands } from './chart-grid.js';
import { mirrorlyXAt, TIME_X_EXTRAP_BARS } from './chart-time-x.js';
import { mirrorlyBarForTime, mirrorlyPriceAtTime } from './mirrorly-geometry.js';
import {
  registerMirrorlyRedraw,
  loadExchangeLogoManifest,
  drawMirrorlyExchangeDisc,
  drawCohortDisc,
  mirrorlySidJit,
  pickMirrorlyHit,
  mirrorlyHitKey,
  showMirrorlyTip,
  showClusterTip,
  hideMirrorlyTip,
} from './mirrorly-ui.js';
import {
  newsItems,
  newsHits,
  newsHitKey,
  pickNewsHit,
  showNewsTip,
  hideNewsTip,
  fetchNews,
  clearNewsForToggle,
  registerNewsRedraw,
} from './news-ui.js';
import {
  oscCache,
  ensureOscDerived,
  invalidateOscDerived,
  drawOscPanel,
  drawPctArrows,
} from './chart-osc-panel.js';

import {
  allAlerts,
  alertsFor,
  addAlert,
  removeAlert,
  takeCrossed,
  armAlertOutputs,
  ringAlert,
} from './alerts.js';
import { initDrawings } from './drawings.js';
import { looksLikePrivateKey, takeAddresses, tradedCoins, coinToSymbol } from './hl-wallet.js';
import {
  allLists,
  activeList,
  targetList,
  selectList,
  nameError,
  createList,
  updateList,
  deleteList,
  toggleInList,
  parseSymbols,
  exportSymbols,
  onListsChanged,
} from './watchlists.js';

const cv = document.getElementById('cv');
const ctx = cv.getContext('2d', { alpha: false, colorSpace: 'srgb' });
let W, H;

let rafDraw = 0;
function scheduleRedraw() {
  if (rafDraw) return;
  rafDraw = requestAnimationFrame(() => {
    rafDraw = 0;
    draw();
  });
}

registerMirrorlyRedraw(scheduleRedraw);
registerNewsRedraw(scheduleRedraw);

/** WS tick updates can flood 50+/s; cap redraws for live price / forming candle. */
let liveRedrawTimer = null;
let liveRedrawT = 0;
function scheduleLiveRedraw() {
  const now = performance.now();
  const gap = 55;
  const flush = () => {
    liveRedrawTimer = null;
    liveRedrawT = performance.now();
    if (sym && lastP != null && Number.isFinite(lastP)) patchSidebarLivePrice(sym, lastP);
    scheduleRedraw();
  };
  if (now - liveRedrawT >= gap) {
    flush();
    return;
  }
  if (liveRedrawTimer) return;
  liveRedrawTimer = setTimeout(flush, gap - (now - liveRedrawT));
}

function pixelRatio() {
  return Math.min(3, Math.max(1, window.devicePixelRatio || 1));
}

let booted = false;
function resize() {
  const parent = cv.parentElement;
  if (!parent) return;
  // Hidden behind the phone's Markets tab: keep the last size until it is visible again.
  if (W && (!parent.clientWidth || !parent.clientHeight)) return;
  const W0 = Math.max(1, Math.floor(parent.clientWidth || 0));
  const H0 = Math.max(1, Math.floor(parent.clientHeight || 0));
  const dpr = pixelRatio();
  if (booted) pB = $sbw.clientHeight ? 30 : 18;
  if (W === W0 && H === H0 && cv.width === Math.max(1, Math.round(W0 * dpr))) return;
  W = W0;
  H = H0;
  const bw = Math.max(1, Math.round(W * dpr));
  const bh = Math.max(1, Math.round(H * dpr));
  cv.style.width = `${W}px`;
  cv.style.height = `${H}px`;
  cv.width = bw;
  cv.height = bh;
  ctx.setTransform(bw / W, 0, 0, bh / H, 0, 0);
  ctx.imageSmoothingEnabled = true;
  // Resizing clears the canvas; repaint now so it does not flash.
  if (booted) draw();
}
resize();
window.addEventListener('resize', resize);
if (window.visualViewport) window.visualViewport.addEventListener('resize', resize);
if (cv.parentElement && typeof ResizeObserver !== 'undefined') {
  const ro = new ResizeObserver(() => resize());
  ro.observe(cv.parentElement);
}

const THEME_KEY = 'heatrip-theme';

function syncThemeToggleLabel() {
  const btn = $('theme-toggle');
  if (!btn) return;
  const light = document.documentElement.dataset.theme === 'light';
  btn.setAttribute('aria-pressed', light ? 'true' : 'false');
  const t = light ? 'Use dark theme' : 'Use light theme';
  btn.title = t;
  btn.setAttribute('aria-label', t);
  const sun = btn.querySelector('.theme-ico-sun');
  const moon = btn.querySelector('.theme-ico-moon');
  if (sun && moon) {
    sun.classList.toggle('hidden', light);
    moon.classList.toggle('hidden', !light);
  }
}

function initTheme() {
  const light = localStorage.getItem(THEME_KEY) === 'light';
  document.documentElement.dataset.theme = light ? 'light' : 'dark';
  setChartTheme(light);
  syncThemeToggleLabel();
}

function toggleTheme() {
  const nextLight = document.documentElement.dataset.theme !== 'light';
  document.documentElement.dataset.theme = nextLight ? 'light' : 'dark';
  localStorage.setItem(THEME_KEY, nextLight ? 'light' : 'dark');
  setChartTheme(nextLight);
  syncThemeToggleLabel();
  scheduleRedraw();
}

/** Price and OI come from /api/chart as the finest rows available (1m recent, coarser further back). */
const ind = {
  netlongs: true,
  netshorts: true,
  uplongs: false,
  upshorts: false,
  oi: false,
  osc: false,
  sniper: false,
  rev: false,
  vrng: false,
  volume: false,
  split: false,
  headlines: false,
  mirrorly: true,
  hdprofit: true,
  hdloss: true,
  hdnet: true,
  hdliq: true,
  obwalls: false,
};
/** Raised when the default indicators change, so saved choices from before are replaced once. */
const IND_DEFAULTS_VERSION = 2;
const PANEL_GAP = 4;
/** Min height for all indicator rows combined (drag OHLC vs stack divider). */
const MIN_IND_BLOCK_PER_ROW = 14;
const OHLC_FRAC_MIN = 0.38;
const OHLC_FRAC_MAX = 0.88;
let ohlcFrac = 0.64;
/** >1 = more vertical padding (wider price range on screen); &lt;1 = tighter. Right-drag or Shift+drag on candles. */
let priceYZoom = 1;
let priceZoomDrag = null;
const PRICE_Y_ZOOM_MIN = 0.12;
const PRICE_Y_ZOOM_MAX = 52;
const PRICE_ZOOM_SENS = 0.0065;
let panelFracs = [];
let lastLayout = null;
let resizeDrag = null;
const exOn = new Set(['binance-futures', 'bybit', 'okex-swap', 'deribit', 'hyperliquid']);
const KNOWN_EX = ['binance-futures', 'bybit', 'okex-swap', 'deribit', 'hyperliquid'];

/** Bumped whenever bars, OI or venues change; derived series are cached against it. */
let dataVer = 0;
let oiFullCacheKey = '';
let oiFullCached = null;

/** 1m (+ forming) price series → OI rows aligned to ext1m; cache invalidates on closed bars / venues / forming OHLC. */
function getOIFull1m(ext1m) {
  const nClosed = bars1m.length;
  const lc = bars1m[nClosed - 1];
  const f = curBar;
  const k = `${nClosed}:${lc?.t ?? 0}:${f ? `${f.o},${f.h},${f.l},${f.c}` : '-'}:${[...exOn].join(',')}:${ind.split}:${ext1m.length}`;
  if (k === oiFullCacheKey && oiFullCached) return oiFullCached;
  oiFullCacheKey = k;
  oiFullCached = computeOIForSlice(ext1m, oiRaw, exOn);
  return oiFullCached;
}

function sumPerExToAgg(perExDisp, activeEx, len) {
  const agg = [];
  for (let i = 0; i < len; i++) {
    let oiO = 0,
      oiC = 0,
      oiH = 0,
      oiL = 0;
    for (const ex of activeEx) {
      const r = perExDisp[ex]?.[i];
      if (!r) continue;
      oiO += r.oiO;
      oiC += r.oiC;
      oiH += r.oiH;
      oiL += r.oiL;
    }
    agg.push({ oiO, oiH, oiL, oiC, oi: oiC });
  }
  return agg;
}

/** OI rows aggregated to the chart timeframe, for all loaded bars. */
let oiDispCache = { src: null, tf: 0, perEx: null, agg: null };
function getOIDisp(ext1m, all) {
  const full = getOIFull1m(ext1m);
  if (oiDispCache.src !== full || oiDispCache.tf !== tf) {
    const perEx = tf <= 60 ? full.perEx : aggregatePerExOiToTf(full.perEx, ext1m, all, full.activeEx, tf);
    const agg = tf <= 60 ? full.agg : sumPerExToAgg(perEx, full.activeEx, all.length);
    oiDispCache = { src: full, tf, perEx, agg };
  }
  return oiDispCache;
}

/**
 * Cumulative net longs/shorts per display bar. Computed on the finest rows, then read at each bar's
 * close, so a 1h bar sums its 1m moves instead of judging one net hourly move.
 */
let netCache = { src: null, tf: 0, vals: new Map() };
function getNetLS(ext1m, all, mode, ex = '') {
  const full = getOIFull1m(ext1m);
  if (netCache.src !== full || netCache.tf !== tf) netCache = { src: full, tf, vals: new Map() };
  const k = mode + ex;
  if (!netCache.vals.has(k)) {
    const cum = ex
      ? cumNetLS(full.perEx[ex], ext1m, mode)
      : cumNetLSMulti(full.perEx, full.activeEx, ext1m, mode);
    netCache.vals.set(k, downsampleCumToTf(cum, ext1m, all, tf));
  }
  return netCache.vals.get(k);
}

/**
 * Hyperliquid longs' and shorts' unrealized PnL of `upnl.sym`: [t, long, short] per minute from
 * /api/hl-upnl. Loaded whole once per market, then only the newest minutes are fetched.
 */
const UPNL_REFRESH_MS = 55_000;
const emptyUpnl = (s, loading) => ({ sym: s, from: 0, at: 0, points: [], coverage: null, status: '', progress: 0, loading });
let upnl = emptyUpnl('', false);
let upnlReq = 0;
let upnlVer = 0;
async function refreshUpnl() {
  if ((!ind.uplongs && !ind.upshorts) || !bars1m.length) return;
  const from = bars1m[0].t;
  const sameMarket = upnl.sym === sym;
  const covered = sameMarket && upnl.points.length > 0 && from >= upnl.from - 3600_000;
  if (covered && Date.now() - upnl.at < UPNL_REFRESH_MS) return;
  const req = ++upnlReq;
  const reqSym = sym;
  if (!sameMarket) upnl = emptyUpnl(reqSym, true);
  upnl.at = Date.now();
  // The last point held is the live one, so ask again from the one before it.
  const since = covered ? (upnl.points[upnl.points.length - 2]?.[0] ?? from) : from;
  let next = null;
  try {
    const r = await fetch(`/api/hl-upnl?${new URLSearchParams({ symbol: reqSym, from: String(since) })}`);
    if (r.status === 401) location.reload();
    if (!r.ok) throw new Error(String(r.status));
    next = await r.json();
  } catch (e) {
    console.warn('hl upnl', e);
  }
  if (req !== upnlReq) return;
  if (!next) upnl = { ...upnl, loading: false, status: upnl.points.length ? '' : 'unreachable' };
  else
    upnl = {
      sym: reqSym,
      from: covered ? upnl.from : from,
      at: Date.now(),
      points: covered ? mergeUpnl(upnl.points, next.points ?? []) : (next.points ?? []),
      coverage: next.coverage ?? upnl.coverage,
      status: next.status ?? '',
      progress: next.progress ?? 0,
      loading: false,
    };
  upnlVer++;
  scheduleRedraw();
}

/** The points read at each display bar's close; NaN before the first point. */
let upnlCache = { k: '', vals: null };
function getUpnlVals(all) {
  const k = `${upnlVer}:${tf}:${all.length}:${all[0]?.t}:${all[all.length - 1]?.t}`;
  if (upnlCache.k !== k) upnlCache = { k, vals: alignUpnl(upnl.sym === sym ? upnl.points : [], all, tf * 1000) };
  return upnlCache.vals;
}
let sniperCache = { k: '', sig: [], extSt: 0 };
let revCache = { k: '', sig: [] };
let vrngCache = { k: '', sig: [], extSt: 0 };

function invalidateOISlice() {
  dataVer++;
  oiFullCacheKey = '';
  oiFullCached = null;
  sniperCache.k = '';
  revCache.k = '';
  vrngCache.k = '';
}

function invalidateOICaches() {
  invalidateOISlice();
  invalidateOscDerived();
}

document.querySelectorAll('input[data-ind]').forEach((inp) => {
  inp.addEventListener('change', () => {
    const kk = inp.dataset.ind;
    ind[kk] = inp.checked;
    if (kk === 'headlines') {
      if (ind.headlines) void fetchNews(ind.headlines);
      else {
        clearNewsForToggle();
        newsTipPinned = false;
        newsTipPinnedKey = '';
        hideNewsTip();
      }
    }
    if (kk === 'mirrorly') {
      if (ind.mirrorly) void refreshMirrorly();
      else {
        mirrorlyRows = [];
        mirrorlyTipPinned = false;
        mirrorlyTipPinnedKey = '';
        hideMirrorlyTip();
      }
    }
    if ((kk === 'hdnet' || kk === 'hdliq') && ind[kk]) void refreshHyperdash();
    if (kk === 'hdprofit' || kk === 'hdloss') {
      if (ind[kk]) void refreshHyperdash();
      mirrorlyTipPinned = false;
      mirrorlyTipPinnedKey = '';
      hideMirrorlyTip();
    }
    if ((kk === 'uplongs' || kk === 'upshorts') && ind[kk]) void refreshUpnl();
    if (kk === 'obwalls' && !ind.obwalls) {
      tapeWallsLoadedKey = '';
      tapeWallsSegments.length = 0;
      tapeWallsFetchGen++;
      if (tapeWallsDeb) {
        clearTimeout(tapeWallsDeb);
        tapeWallsDeb = null;
      }
    }
    if (kk === 'split' && ind.split) {
      exOn.delete('deribit');
      document.querySelector('[data-ex="deribit"]')?.classList.remove('on');
    }
    invalidateOISlice();
    scheduleSaveUiConfig();
    if (kk === 'split') loadChart();
    else scheduleRedraw();
  });
});
document.querySelectorAll('[data-ex]').forEach((b) => {
  b.addEventListener('click', () => {
    const k = b.dataset.ex;
    if (exOn.has(k)) {
      if (exOn.size === 1) {
        toast('Keep at least one venue on');
        return;
      }
      exOn.delete(k);
    } else exOn.add(k);
    b.classList.toggle('on', exOn.has(k));
    scheduleSaveUiConfig();
    if (ind.split) {
      invalidateOISlice();
      scheduleRedraw();
    } else void reloadChartData(); // the server sums OI over the selected venues
  });
});

/** False until /api/chart finishes (empty response still counts). Used so canvas is not stuck on “Loading…” forever. */
let chartHistoryLoaded = false;

let sym = 'BTCUSDT';
/** TapeSurf OB wall segments from GET /api/tapesurf-walls (1m snapshots, Binance). */
let tapeWallsSegments = [];
let tapeWallsDeb = null;
let tapeWallsFetchGen = 0;
/** Last chart view for which we finished a fetch (avoid rescheduling every animation frame). */
let tapeWallsLoadedKey = '';

function scheduleTapeWallsFetch(shown) {
  if (!ind.obwalls || !shown.length) {
    tapeWallsLoadedKey = '';
    tapeWallsSegments.length = 0;
    tapeWallsFetchGen++;
    if (tapeWallsDeb) {
      clearTimeout(tapeWallsDeb);
      tapeWallsDeb = null;
    }
    return;
  }
  const toMs = shown[shown.length - 1].t + tf * 1000;
  const fromMs = Math.max(shown[0].t, toMs - 3 * 86400000);
  const key = `${sym}|${fromMs}|${toMs}`;
  if (key === tapeWallsLoadedKey) return;
  if (tapeWallsDeb) clearTimeout(tapeWallsDeb);
  tapeWallsDeb = setTimeout(() => {
    tapeWallsDeb = null;
    const gen = ++tapeWallsFetchGen;
    void (async () => {
      try {
        const r = await fetch(
          `/api/tapesurf-walls?symbol=${encodeURIComponent(sym)}&fromMs=${fromMs}&toMs=${toMs}`,
          { cache: 'no-store' },
        );
        const j = await r.json();
        if (gen !== tapeWallsFetchGen) return;
        if (!ind.obwalls) return;
        tapeWallsLoadedKey = key;
        tapeWallsSegments = Array.isArray(j.segments) ? j.segments : [];
        scheduleRedraw();
      } catch (_e) {
        if (gen === tapeWallsFetchGen && ind.obwalls) {
          tapeWallsLoadedKey = key;
          tapeWallsSegments = [];
          scheduleRedraw();
        }
      }
    })();
  }, 420);
}

/** Mirrorly overlay rows from GET /api/mirrorly (server-side aggregated). */
let mirrorlyRows = [];
/** Hit targets for hover: filled in draw() when Mirrorly is on. Canvas coords. */
let mirrorlyHits = [];
/** Tip stays open after bubble click until the same bubble is clicked again. */
let mirrorlyTipPinned = false;
let mirrorlyTipPinnedKey = '';
let newsTipPinned = false;
let newsTipPinnedKey = '';
let tf = 60;
let vis = 1000;
let scrollOff = 0;
let autoScr = true;
let targetVis = 1000;
let bars1m = [];
let oiRaw = {};
let curBar = null;
let lastP = null;
let isDrag = false;
let dragX0 = 0;
let dragPos0 = 0;
/** Live-edge overscroll + Alt/⌘ fine nudge: horizontal px shift for candle strip (±PLOT_SHIFT_MAX). */
let plotShiftX = 0;
const PLOT_SHIFT_MAX = 320;
let plotShiftDrag = false;
let plotShiftDragX0 = 0;
let plotShift0 = 0;
const drawings = initDrawings({
  layout: () => lastLayout,
  tf: () => tf,
  sym: () => sym,
  size: () => ({ W, H, bottom: H - pB }),
  redraw: () => scheduleRedraw(),
  toast: (...a) => toast(...a),
  /** Price alert at a drawn level. */
  alertAt: (price) => {
    armAlertOutputs();
    const err = addAlert(sym, Number(fP(price)), Number(lastP ?? NaN));
    toast(err || `Alert set at ${fP(price)}`, err ? 2600 : 2200);
    if (!err) renderAlerts();
  },
});
/** The current press was taken by a drawing (placing or moving one), so it is not a pan or a tap. */
let drawCaptured = false;
let mouseX = -1;
let mouseY = -1;
let showXH = false;
let prevMouseCanvasX = NaN;
let prevMouseCanvasY = NaN;
let prevShowXH = false;
let panelDividerY = 0;

let extCache = { ver: -1, loaded: false, ext: [], tf: 0, all: null };
/** Loaded rows plus the forming minute (which replaces a row with the same open time). */
function ext1mSeries() {
  if (!chartHistoryLoaded) return bars1m;
  if (extCache.ver !== dataVer || !extCache.loaded) {
    let ext = bars1m;
    if (curBar) {
      const lastT = bars1m.length ? bars1m[bars1m.length - 1].t : -Infinity;
      if (curBar.t > lastT) ext = bars1m.concat([curBar]);
      else if (curBar.t === lastT) ext = bars1m.slice(0, -1).concat([curBar]);
    }
    extCache = { ver: dataVer, loaded: true, ext, tf: 0, all: null };
  }
  return extCache.ext;
}

function displayAllFromExt(ext) {
  if (!ext.length || tf <= 60) return ext;
  if (ext !== extCache.ext) return aggregateOHLCVFrom1m(ext, tf);
  if (extCache.tf !== tf) {
    extCache.tf = tf;
    extCache.all = aggregateOHLCVFrom1m(ext, tf);
  }
  return extCache.all;
}

function displayBarCount() {
  return displayAllFromExt(ext1mSeries()).length;
}

async function refreshMirrorly() {
  if (!ind.mirrorly) return;
  void loadExchangeLogoManifest();
  try {
    const r = await fetch(`/api/mirrorly?symbol=${encodeURIComponent(sym)}`, { cache: 'no-store' });
    if (!r.ok) return;
    const j = await r.json();
    mirrorlyRows = Array.isArray(j.positions) ? j.positions : [];
    renderPositions();
    scheduleRedraw();
  } catch (_e) {
    /* ignore */
  }
}

/** Hyperdash cohort positions (very profitable / very unprofitable wallets) from GET /api/hyperdash. */
let hyperdashRows = [];
/** Every tracked cohort position of this market (dated or not), for the cohort net panel. */
let hyperdashBook = [];
const cohortsOn = () => ind.hdprofit || ind.hdloss || ind.hdnet || ind.hdliq || cohortAlerts.on;
async function refreshHyperdash() {
  if (!cohortsOn()) return;
  const forSym = sym;
  try {
    const r = await fetch(`/api/hyperdash?symbol=${encodeURIComponent(forSym)}`, { cache: 'no-store' });
    if (!r.ok || forSym !== sym) return;
    const j = await r.json();
    hyperdashRows = Array.isArray(j.positions) ? j.positions : [];
    hyperdashUntimed = Array.isArray(j.untimed) ? j.untimed : [];
    hyperdashNetHistory = Array.isArray(j.netHistory) ? j.netHistory : [];
    hyperdashLiqs = Array.isArray(j.liqs) ? j.liqs : [];
    hyperdashBook = Array.isArray(j.book) ? j.book : [];
    checkNewWinnerPositions(forSym, hyperdashRows);
    renderPositions();
    scheduleRedraw();
  } catch (_e) {
    /* ignore */
  }
}

/**
 * The panel under the chart: every tracked position still open on this market, Mirrorly traders and
 * both Hyperdash cohorts, whatever markers are switched on.
 */
const POS_KEY = 'heatrip-positions-panel-v1';
let hyperdashUntimed = [];
const posUi = { open: !window.matchMedia('(max-width: 767px)').matches, sort: 'size', dir: 1 };
try {
  const c = JSON.parse(localStorage.getItem(POS_KEY) || '{}');
  if (typeof c.open === 'boolean') posUi.open = c.open;
} catch (_e) {
  /* defaults */
}
function posAge(iso) {
  if (!iso) return '—';
  const m = Math.max(0, (Date.now() - Date.parse(iso)) / 60_000);
  if (m < 60) return `${Math.round(m)}m`;
  if (m < 48 * 60) return `${Math.round(m / 60)}h`;
  return `${Math.round(m / 1440)}d`;
}
function openPositions() {
  const px = Number(lastP);
  const rows = [];
  const seen = new Set();
  for (const r of [...mirrorlyRows, ...hyperdashRows, ...hyperdashUntimed]) {
    if (r.closed || seen.has(r.positionId)) continue;
    seen.add(r.positionId);
    const size = Number(r.notionalUsd ?? r.positionSize) || 0;
    const entry = Number(r.entryPrice) || 0;
    const long = r.side === 'long';
    // The trackers report PnL every few minutes; between reports it follows the live price.
    let pnl = r.unrealizedPnl;
    if (px > 0 && entry > 0) pnl = (px / entry - 1) * size * (long ? 1 : -1);
    rows.push({ r, size, entry, long, pnl: pnl == null ? NaN : Number(pnl), liq: Number(r.liqPx) || NaN, t: r.opened ? Date.parse(r.opened) : NaN });
  }
  const key = { name: (x) => String(x.r.name).toLowerCase(), side: (x) => (x.long ? 1 : 0), size: (x) => x.size, entry: (x) => x.entry, pnl: (x) => x.pnl, liq: (x) => x.liq, age: (x) => x.t }[posUi.sort];
  rows.sort((a, b) => {
    const x = key(a);
    const y = key(b);
    // Rows without the figure go last either way.
    if (typeof x === 'number' && Number.isNaN(x)) return 1;
    if (typeof y === 'number' && Number.isNaN(y)) return -1;
    return (x < y ? 1 : x > y ? -1 : 0) * posUi.dir;
  });
  return rows;
}
let posRenderAt = 0;
function renderPositions() {
  const $rows = $('pos-rows');
  if (!$rows) return;
  posRenderAt = Date.now();
  const rows = openPositions();
  let longs = 0;
  let shorts = 0;
  for (const x of rows) {
    if (x.long) longs += x.size;
    else shorts += x.size;
  }
  const small = window.matchMedia('(max-width: 767px)').matches;
  $('pos-title').textContent = `${small ? 'Positions' : 'Open positions'} · ${symName(sym)}`;
  const $sum = $('pos-sum');
  $sum.replaceChildren();
  const part = (txt, cls) => {
    const el = document.createElement('span');
    el.textContent = txt;
    if (cls) el.className = cls;
    $sum.append(el);
  };
  part(small ? String(rows.length) : `${rows.length} tracked`);
  if (rows.length) {
    part(`Long $${fN(longs)}`, 'pos-long');
    part(`Short $${fN(shorts)}`, 'pos-short');
  }
  $('pos-bar').setAttribute('aria-expanded', String(posUi.open));
  $('pos').classList.toggle('open', posUi.open);
  $('pos-body').hidden = !posUi.open;
  if (!posUi.open) return;
  $('pos-table').querySelectorAll('th').forEach((th) => {
    th.dataset.dir = th.dataset.psort === posUi.sort ? (posUi.dir > 0 ? 'down' : 'up') : '';
  });
  const cell = (txt, cls) => {
    const td = document.createElement('td');
    td.textContent = txt;
    if (cls) td.className = cls;
    return td;
  };
  $rows.replaceChildren(
    ...rows.map((x) => {
      const r = x.r;
      const tr = document.createElement('tr');
      const who = document.createElement('td');
      who.className = 'l pos-who';
      const dot = document.createElement('span');
      dot.className = 'pos-dot';
      const hd = r.source === 'hyperdash';
      dot.style.background = hd ? (r.cohort === 'very_profitable' ? COHORT_WIN : COHORT_LOSE) : '#3b82f6';
      const a = document.createElement(r.profileUrl ? 'a' : 'span');
      a.textContent = r.name || '—';
      if (r.profileUrl) {
        a.href = r.profileUrl;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
      }
      const tag = document.createElement('span');
      tag.className = 'pos-tag';
      tag.textContent = hd ? (r.cohort === 'very_profitable' ? 'HD winner' : 'HD loser') : `Mirrorly · ${r.exchangeRef ?? ''}`;
      who.append(dot, a, tag);
      tr.append(
        who,
        cell(x.long ? 'Long' : 'Short', `l ${x.long ? 'pos-long' : 'pos-short'}`),
        cell(`$${fN(x.size)}`),
        cell(x.entry > 0 ? fP(x.entry) : '—'),
        cell(Number.isFinite(x.pnl) ? fSignedN(x.pnl) : '—', Number.isFinite(x.pnl) ? (x.pnl >= 0 ? 'pos-long' : 'pos-short') : ''),
        cell(Number.isFinite(x.liq) ? fP(x.liq) : '—', 'pos-wide'),
        cell(posAge(r.opened), 'pos-wide')
      );
      return tr;
    })
  );
  const $empty = $('pos-empty');
  $empty.hidden = rows.length > 0;
  if (!rows.length)
    $empty.textContent = cohortsOn() || ind.mirrorly
      ? 'No tracked trader has an open position of $100K or more on this market.'
      : 'Switch on Mirrorly or a Hyperdash layer in Indicators to track positions.';
}
document.getElementById('pos-bar')?.addEventListener('click', () => {
  posUi.open = !posUi.open;
  try {
    localStorage.setItem(POS_KEY, JSON.stringify({ open: posUi.open }));
  } catch (_e) {
    /* lasts until the page closes */
  }
  renderPositions();
});
document.getElementById('pos-table')?.querySelector('thead').addEventListener('click', (e) => {
  const th = e.target.closest('[data-psort]');
  if (!th) return;
  posUi.dir = th.dataset.psort === posUi.sort ? -posUi.dir : 1;
  posUi.sort = th.dataset.psort;
  renderPositions();
});
// PnL follows the price: refresh the open panel every few seconds while it is on screen.
setInterval(() => {
  if (posUi.open && document.visibilityState === 'visible' && Date.now() - posRenderAt > 4000) renderPositions();
}, 5000);

/** Trader markers of either kind are showing, so the chart has marker hit targets. */
const markersOn = () => ind.mirrorly || ind.hdprofit || ind.hdloss;
/** Rows to mark on the chart: Mirrorly traders plus the Hyperdash cohorts that are switched on. */
function markerRows() {
  const rows = ind.mirrorly ? mirrorlyRows : [];
  if (!hyperdashRows.length || (!ind.hdprofit && !ind.hdloss)) return rows;
  return rows.concat(
    hyperdashRows.filter((r) => (r.cohort === 'very_profitable' ? ind.hdprofit : ind.hdloss))
  );
}

/** Per market: [winners' net USD, losers' net USD] over open cohort positions of $100K or more. */
let hdNet = {};
async function refreshHdNet() {
  if (!cohortsOn()) return;
  try {
    const r = await fetch('/api/hyperdash-net');
    if (!r.ok) return;
    const j = await r.json();
    hdNet = j.net && typeof j.net === 'object' ? j.net : {};
    checkCohortFlips(hdNet);
    renT();
  } catch (_e) {
    /* ignore */
  }
}
/**
 * Cohort alerts, while the site is open: a market on a watchlist (or on the chart) where the winners
 * flip between net long and net short, and a winner opening a large position on the open chart.
 */
const COHORT_ALERT_KEY = 'heatrip-cohort-alerts-v1';
const FLIP_MIN_USD = 250_000;
const cohortAlerts = { on: false, minUsd: 1_000_000 };
try {
  const c = JSON.parse(localStorage.getItem(COHORT_ALERT_KEY) || '{}');
  cohortAlerts.on = c.on === true;
  if ([250_000, 500_000, 1_000_000, 5_000_000].includes(c.minUsd)) cohortAlerts.minUsd = c.minUsd;
} catch (_e) {
  /* defaults */
}
/** Winners' side per market as last seen: 1 long, -1 short. Only sides of real size count. */
let winnerSides = null;
function checkCohortFlips(net) {
  const sides = {};
  for (const [s, v] of Object.entries(net)) if (Math.abs(v[0]) >= FLIP_MIN_USD) sides[s] = Math.sign(v[0]);
  const before = winnerSides;
  winnerSides = { ...before, ...sides };
  if (!before || !cohortAlerts.on) return; // the first reading is the baseline
  const watched = new Set([sym, ...allLists().flatMap((l) => l.syms)]);
  for (const [s, side] of Object.entries(sides)) {
    if (!watched.has(s) || !before[s] || before[s] === side) continue;
    const msg = `${symText(s)}: Hyperdash winners flipped net ${side > 0 ? 'long' : 'short'} (${fSignedN(net[s][0])})`;
    toast(msg, 12000);
    ringAlert(msg);
  }
}
const seenWinnerOpens = new Set();
let winnerOpensFor = '';
function checkNewWinnerPositions(symbol, rows) {
  const first = winnerOpensFor !== symbol;
  winnerOpensFor = symbol;
  for (const r of rows) {
    if (r.cohort !== 'very_profitable' || r.closed || seenWinnerOpens.has(r.positionId)) continue;
    seenWinnerOpens.add(r.positionId);
    // Only what opened in the last few minutes is news; the rest was there when the chart opened.
    if (first || !cohortAlerts.on || r.notionalUsd < cohortAlerts.minUsd) continue;
    if (Date.now() - Date.parse(r.opened) > 15 * 60_000) continue;
    const msg = `${symText(symbol)}: a Hyperdash winner opened a ${r.side} of $${fN(r.notionalUsd)} at ${fP(r.entryPrice)}`;
    toast(msg, 12000);
    ringAlert(msg);
  }
}

/** How far apart the two cohorts are on a market: positive when winners lean long and losers short. */
function hdSplit(symbol) {
  const v = hdNet[symbol];
  return v ? v[0] - v[1] : 0;
}

/** Another market drawn over this one as a line, both measured in % from the left edge of the screen. */
const COMPARE_COL = '#ff9800';
let compareSym = '';
let compareBars = [];
let compareCache = { all: null, bars: null, vals: [] };
async function loadCompare() {
  const want = compareSym;
  if (!want) {
    compareBars = [];
    scheduleRedraw();
    return;
  }
  try {
    const r = await fetch(`/api/chart?${new URLSearchParams({ symbol: want, tf: String(tf), oi: '0' })}`);
    if (!r.ok) throw new Error(String(r.status));
    const j = await r.json();
    if (want !== compareSym) return;
    compareBars = Array.isArray(j.bars) ? j.bars : [];
  } catch (_e) {
    if (want === compareSym && !compareBars.length) toast(`Could not load ${symText(want)} to compare`);
  }
  scheduleRedraw();
}
/** The compared market's close at each of this chart's bars (NaN where it has none). */
function compareSeries(all) {
  if (compareCache.all === all && compareCache.bars === compareBars) return compareCache.vals;
  const tfMs = tf * 1000;
  const vals = new Array(all.length).fill(NaN);
  let j = 0;
  let last = NaN;
  for (let i = 0; i < all.length; i++) {
    const until = all[i].t + tfMs;
    let seen = false;
    while (j < compareBars.length && compareBars[j].t < until) {
      if (compareBars[j].t >= all[i].t) seen = true;
      last = compareBars[j++].c;
    }
    // A bar the other market did not trade in keeps its last price, once it has one.
    vals[i] = seen || (Number.isFinite(last) && j > 0 && j < compareBars.length) ? last : NaN;
  }
  // The newest bar follows the live ticker between chart reloads.
  const live = parseFloat(tickers.find((t) => t.symbol === compareSym)?.lastPrice);
  if (live > 0 && all.length && Number.isFinite(vals[all.length - 1])) vals[all.length - 1] = live;
  compareCache = { all, bars: compareBars, vals };
  return vals;
}
function setCompare(symbol) {
  compareSym = symbol && symbol !== sym ? symbol : '';
  compareBars = [];
  const $in = $('cmp-in');
  if ($in) $in.value = compareSym ? symName(compareSym) : '';
  $('cmp-clear').hidden = !compareSym;
  scheduleSaveUiConfig();
  void loadCompare();
}

/** Net exposure of each cohort at every bar, from when each tracked position opened and closed. */
const COHORT_NET_DAYS = 7;
const COHORT_WIN = '#e6b422';
const COHORT_LOSE = '#a78bfa';
let cohortNetCache = { all: null, book: null, win: [], lose: [] };
/** What the server noted at each poll: [time, winners, losers]. Exact, but only while someone was on the site. */
let hyperdashNetHistory = [];
/** Liquidation prices of open cohort positions: { px, usd, side, cohort }. */
let hyperdashLiqs = [];
function getCohortNet(all) {
  if (cohortNetCache.all === all && cohortNetCache.book === hyperdashBook) return cohortNetCache;
  const tfMs = tf * 1000;
  const n = all.length;
  const series = (cohort) => {
    const ev = [];
    let cur = 0;
    for (const r of hyperdashBook) {
      if (r.cohort !== cohort || !(r.notional > 0)) continue;
      const usd = r.side === 'long' ? r.notional : -r.notional;
      if (r.openedMs == null) cur += usd; // open since before the tracked window
      else ev.push([r.openedMs, usd]);
      if (r.closedMs != null) ev.push([r.closedMs, -usd]);
    }
    ev.sort((a, b) => a[0] - b[0]);
    const out = new Array(n);
    let j = 0;
    for (let i = 0; i < n; i++) {
      const until = i === n - 1 ? Infinity : all[i].t + tfMs;
      while (j < ev.length && ev[j][0] < until) cur += ev[j++][1];
      out[i] = cur;
    }
    return out;
  };
  const win = series('very_profitable');
  const lose = series('very_unprofitable');
  // Where the server has its own record, it replaces the estimate made from open and close times.
  const hist = hyperdashNetHistory;
  if (hist.length) {
    let j = -1;
    for (let i = 0; i < n - 1; i++) {
      const until = all[i].t + tfMs;
      while (j + 1 < hist.length && hist[j + 1][0] < until) j++;
      if (j < 0) continue;
      win[i] = hist[j][1];
      lose[i] = hist[j][2];
    }
  }
  cohortNetCache = { all, book: hyperdashBook, win, lose };
  return cohortNetCache;
}

const TIMEFRAMES = [60, 300, 900, 3600, 14400, 86400];
/** Log price axis: equal percentage moves take equal height. */
let logScale = false;

function setTf(sec) {
  const n = Number(sec);
  if (!TIMEFRAMES.includes(n) || tf === n) return;
  stopGlide();
  tf = n;
  scrollOff = 0;
  plotShiftX = 0;
  targetVis = defaultVis();
  showXH = false;
  // Show the new timeframe at once from what is loaded; fetch deeper history if it needs any.
  dropCoarserThanTf();
  document.querySelectorAll('[data-tf]').forEach((b) => b.classList.toggle('on', Number(b.dataset.tf) === tf));
  invalidateOICaches();
  fitVis();
  updSB();
  scheduleSaveUiConfig();
  scheduleRedraw();
  if (tf > loadedTf) void reloadChartData();
  if (compareSym) void loadCompare();
}

const $ = (id) => document.getElementById(id);
const DOC_TITLE_PAIR = (pair) => `${pair} · heat.rip`;
const $pl = $('pl'),
  $tl = $('tl'),
  $si = $('si'),
  $sbt = $('sbt'),
  $sbw = $('sbw');
const $zv = $('zv');

function syncVisLabel() {
  if ($zv) $zv.textContent = String(vis);
}

/** Warn when the socket is down or the newest bar is old: stale prices must not look live. */
const STALE_BAR_MS = 4 * 60_000;
let wsDownAt = 0;
function updStale() {
  const lastT = curBar?.t ?? bars1m[bars1m.length - 1]?.t;
  const down = wsDownAt && Date.now() - wsDownAt > 4000;
  const old = chartHistoryLoaded && lastT && Date.now() - lastT > STALE_BAR_MS;
  $('stale').hidden = !(down || old);
}
setInterval(updStale, 2000);

let ws = null;
function connectWS() {
  ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}`);
  ws.onopen = () => {
    ws.send(JSON.stringify({ subscribe: [sym], timeframes: [60] }));
    // Bars closed while disconnected were never sent; reload them.
    if (wsDownAt) refreshChartSilent();
    wsDownAt = 0;
    updStale();
  };
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (
      !chartHistoryLoaded &&
      m.symbol === sym &&
      (m.type === 'bar_update' || m.type === 'bar')
    ) {
      return;
    }
    if (m.type === 'trade' && m.symbol === sym) {
      lastP = m.price;
      scheduleLiveRedraw();
      return;
    }
    if (m.type === 'bar_update' && m.symbol === sym && m.tf === 60) {
      curBar = {
        t: m.bar.ts,
        o: m.bar.open,
        h: m.bar.high,
        l: m.bar.low,
        c: m.bar.close,
        v: m.bar.volume,
      };
      lastP = m.bar.close;
      invalidateOISlice();
      scheduleLiveRedraw();
      return;
    }
    if (m.type === 'bar' && m.symbol === sym && m.tf === 60) {
      if (liveRedrawTimer) {
        clearTimeout(liveRedrawTimer);
        liveRedrawTimer = null;
      }
      const closed = {
        t: m.bar.ts,
        o: m.bar.open,
        h: m.bar.high,
        l: m.bar.low,
        c: m.bar.close,
        v: m.bar.volume,
      };
      // The bar's high/low catches wicks that fell between price updates.
      fireAlerts(takeCrossed(sym, closed.h, closed.l, closed.t));
      const prevT = bars1m.length ? bars1m[bars1m.length - 1].t : -Infinity;
      if (closed.t > prevT) bars1m.push(closed);
      else {
        // The data feed's own version of a candle first drawn from live prices: it has the volume.
        for (let i = bars1m.length - 1; i >= Math.max(0, bars1m.length - 5); i--)
          if (bars1m[i].t === closed.t) {
            if (closed.v > 0 || !(bars1m[i].v > 0)) bars1m[i] = closed;
            break;
          }
      }
      if (!curBar || curBar.t <= closed.t) curBar = null;
      lastP = m.bar.close;
      patchSidebarLivePrice(sym, lastP);
      invalidateOICaches();
      if (autoScr) updSB();
      scheduleRedraw();
    }
  };
  ws.onclose = () => {
    wsDownAt ||= Date.now();
    setTimeout(connectWS, 2000);
  };
  ws.onerror = () => ws.close();
}
function resub() {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify({ subscribe: [sym], timeframes: [60] }));
}

function clamp() {
  const t = displayBarCount();
  if (t <= 0) {
    scrollOff = 0;
    autoScr = true;
    return;
  }
  scrollOff = Math.max(0, Math.min(Math.max(0, t - vis), scrollOff));
  autoScr = scrollOff === 0 && plotShiftX === 0;
}

/**
 * Change visible bar count while keeping the time slice under `canvasMouseX` stable
 * (same plot-X fraction before/after zoom).
 */
function zoomVisAnchored(rawTargetVis, canvasMouseX) {
  const all = displayAllFromExt(ext1mSeries());
  const n = all.length;
  const total = Math.max(1, n);
  const newVis = Math.max(10, Math.min(total, Math.round(rawTargetVis)));
  targetVis = Math.max(10, rawTargetVis);

  const cW = plotWidth();
  const vis0 = Math.min(total, vis);
  const pos0 = cW <= 1 ? 0 : scrollOff + (plotShiftX * vis0) / cW;
  const pFrac = cW <= 1 ? 1 : Math.max(0, Math.min(1, (canvasMouseX - pL) / cW));
  vis = newVis;
  // Keep the bar under the pointer still, without opening a gap after the newest bar.
  setScrollPos(Math.max(Math.min(0, pos0), pos0 + (1 - pFrac) * (vis0 - newVis)));
  syncVisLabel();
  scheduleSaveUiConfig();
}

function plotWidth() {
  return W - pL - pR - CHART_PAD_R;
}

function pxPerBar() {
  return Math.max(0.01, plotWidth() / Math.max(1, vis));
}

/** Bars shown by default: 1000 on a desktop chart, fewer when candles would be under ~2px. */
function defaultVis() {
  return W < 900 ? Math.max(90, Math.round(plotWidth() / 1.8)) : 1000;
}

/** Bars on screen = what was asked for, capped by what is loaded. */
function fitVis() {
  vis = Math.max(10, Math.min(displayBarCount() || targetVis, Math.round(targetVis)));
  clamp();
  syncVisLabel();
}

/** Horizontal position in bars back from the newest one; fractional, negative = blank space after it. */
function scrollPos() {
  return scrollOff + plotShiftX / pxPerBar();
}

function setScrollPos(pos) {
  const ppb = pxPerBar();
  const maxS = Math.max(0, displayBarCount() - vis);
  if (pos < 0) {
    scrollOff = 0;
    plotShiftX = Math.max(-Math.min(PLOT_SHIFT_MAX, plotWidth() * 0.5), pos * ppb);
  } else {
    const p = Math.min(maxS, pos);
    scrollOff = Math.round(p);
    plotShiftX = (p - scrollOff) * ppb;
  }
  clamp();
  updSB();
  scheduleRedraw();
}

/** Normalize wheel deltas to ~pixel units so LINE/PAGE devices match trackpads. */
function wheelPixelDeltas(e) {
  let dy = e.deltaY;
  let dx = e.deltaX;
  if (e.deltaMode === WheelEvent.DOM_DELTA_LINE) {
    dy *= 16;
    dx *= 16;
  } else if (e.deltaMode === WheelEvent.DOM_DELTA_PAGE) {
    dy *= 400;
    dx *= 400;
  }
  return { dx, dy };
}

cv.addEventListener(
  'wheel',
  (e) => {
    e.preventDefault();
    stopGlide();
    const { dx, dy } = wheelPixelDeltas(e);
    if (e.shiftKey) {
      // Browsers may report shift+wheel as horizontal.
      setScrollPos(Math.max(0, scrollPos() + ((dy || dx) / 100) * vis * 0.1));
    } else if (Math.abs(dx) > Math.abs(dy)) {
      setScrollPos(scrollPos() - dx / pxPerBar());
    } else if (dy !== 0) {
      // ctrlKey = trackpad pinch, which reports much smaller deltas.
      const k = e.ctrlKey ? 0.01 : 0.0018;
      const base = Math.abs(targetVis - vis) < 1 ? targetVis : vis;
      const factor = Math.exp(Math.max(-240, Math.min(240, dy)) * k);
      zoomVisAnchored(base * factor, e.clientX - cv.getBoundingClientRect().left);
    }
  },
  { passive: false }
);

/** Two right-clicks in a row on the chart leave drawing: tool off, half-made drawing dropped, nothing selected. */
let lastRightClick = { t: 0, x: 0, y: 0 };
cv.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  const now = performance.now();
  const twice = now - lastRightClick.t < 450 && Math.hypot(e.clientX - lastRightClick.x, e.clientY - lastRightClick.y) < 12;
  lastRightClick = twice ? { t: 0, x: 0, y: 0 } : { t: now, x: e.clientX, y: e.clientY };
  if (twice) drawings.stopAll();
});

/** Tip for one marker, or the list of markers merged into one disc. */
let hoverTipKey = '';
const mirrorlyTipHidden = () => $('mirrorly-tip')?.hidden !== false;
function showMarkTip(hit, clientX, clientY) {
  hoverTipKey = mirrorlyHitKey(hit);
  if (hit.items) showClusterTip(hit.items, clientX, clientY);
  else showMirrorlyTip(hit.row, hit.kind, clientX, clientY);
}

/** Pin or unpin the Mirrorly / headline marker at a canvas point. */
function toggleTipAt(mx, my, clientX, clientY) {
  if (markersOn() && lastLayout?.pL != null) {
    const otop = lastLayout.ohlcTop ?? pT;
    const overOhlc =
      mx >= lastLayout.pL &&
      mx <= lastLayout.xRight &&
      my >= otop + 2 &&
      my <= lastLayout.ohlcBottom - 2;
    const mh = overOhlc ? pickMirrorlyHit(mx, my, mirrorlyHits) : null;
    if (mh) {
      const k = mirrorlyHitKey(mh);
      if (mirrorlyTipPinned && mirrorlyTipPinnedKey === k) {
        mirrorlyTipPinned = false;
        mirrorlyTipPinnedKey = '';
        hideMirrorlyTip();
      } else {
        mirrorlyTipPinned = true;
        mirrorlyTipPinnedKey = k;
        newsTipPinned = false;
        newsTipPinnedKey = '';
        hideNewsTip();
        showMarkTip(mh, clientX, clientY);
      }
      return true;
    }
  }

  if (ind.headlines && lastLayout?.pL != null) {
    const otop = lastLayout.ohlcTop ?? pT;
    const overOhlcNews =
      mx >= lastLayout.pL &&
      mx <= lastLayout.xRight &&
      my >= otop + 2 &&
      my <= lastLayout.ohlcBottom - 2;
    const nhDown = overOhlcNews ? pickNewsHit(mx, my, ind.headlines, lastLayout) : null;
    if (nhDown) {
      const nk = newsHitKey(nhDown);
      if (newsTipPinned && newsTipPinnedKey === nk) {
        newsTipPinned = false;
        newsTipPinnedKey = '';
        hideNewsTip();
      } else {
        newsTipPinned = true;
        newsTipPinnedKey = nk;
        mirrorlyTipPinned = false;
        mirrorlyTipPinnedKey = '';
        hideMirrorlyTip();
        showNewsTip(nhDown.title, nhDown.url, nhDown.macro, clientX, clientY);
      }
      return true;
    }
  }
  return false;
}

/** Mouse press, or first finger down (`e.touch`). */
function onPointerDown(e) {
  stopGlide();
  const r = cv.getBoundingClientRect();
  const my = e.clientY - r.top;
  const mx = e.clientX - r.left;

  if (e.button === 2) {
    if (
      lastLayout &&
      mx >= lastLayout.pL &&
      mx <= lastLayout.xRight &&
      my > (lastLayout.ohlcTop ?? pT) + 4 &&
      my < lastLayout.ohlcBottom - 4
    ) {
      priceZoomDrag = { sy: e.clientY, z0: priceYZoom };
      e.preventDefault();
      cv.style.cursor = 'ns-resize';
    }
    return;
  }

  if (e.button) return;

  drawCaptured =
    !e.noDraw &&
    !(e.altKey || e.metaKey || e.shiftKey) &&
    mx >= 0 &&
    mx <= r.width &&
    my >= 0 &&
    my <= r.height &&
    drawings.pointerDown(mx, my, !!e.touch);
  if (drawCaptured) {
    e.preventDefault();
    return;
  }

  // Touch opens tips on tap instead, so a drag can start on top of a marker.
  if (!e.touch && toggleTipAt(mx, my, e.clientX, e.clientY)) {
    e.preventDefault();
    return;
  }

  const totalH = H - pT - pB;
  const gap = 4;
  const n = lastLayout?.subsLen ?? 0;
  const minInd = n
    ? n * MIN_IND_BLOCK_PER_ROW + (n > 1 ? (n - 1) * PANEL_GAP : 0)
    : 0;

  const slop = e.touch ? 12 : 6;
  if (lastLayout && n > 0) {
    if (Math.abs(my - lastLayout.ohlcBottom) < slop) {
      resizeDrag = { type: 'ohlc', sy: e.clientY, sFrac: ohlcFrac, totalH, minInd, n };
      e.preventDefault();
      return;
    }
    for (let i = 0; i < lastLayout.panelDividers.length; i++) {
      if (Math.abs(my - lastLayout.panelDividers[i]) < slop - 1) {
        resizeDrag = {
          type: 'panel',
          sy: e.clientY,
          idx: i,
          f0: [...panelFracs],
          indBody: lastLayout.indBody,
        };
        e.preventDefault();
        return;
      }
    }
  }

  const ohlcBottom = lastLayout?.ohlcBottom ?? H;
  if (my < ohlcBottom - 4 && mx >= 0 && mx <= r.width) {
    const otop = lastLayout?.ohlcTop ?? pT;
    if (
      lastLayout &&
      mx > lastLayout.xRight &&
      mx <= r.width &&
      my > otop + 4 &&
      my < lastLayout.ohlcBottom - 4
    ) {
      priceZoomDrag = { sy: e.clientY, z0: priceYZoom };
      e.preventDefault();
      cv.style.cursor = 'ns-resize';
      return;
    }
    if (
      e.shiftKey &&
      lastLayout &&
      mx >= lastLayout.pL &&
      mx <= lastLayout.xRight &&
      my > otop + 4 &&
      my < lastLayout.ohlcBottom - 4
    ) {
      priceZoomDrag = { sy: e.clientY, z0: priceYZoom };
      e.preventDefault();
      cv.style.cursor = 'ns-resize';
      return;
    }
    if (e.altKey || e.metaKey) {
      plotShiftDrag = true;
      plotShiftDragX0 = e.clientX;
      plotShift0 = plotShiftX;
      cv.style.cursor = 'grabbing';
      e.preventDefault();
      return;
    }
  }
  // Anywhere else, indicator panels included, drags the chart sideways.
  if (mx < 0 || mx > r.width) return;
  isDrag = true;
  dragX0 = e.clientX;
  dragPos0 = scrollPos();
  cv.style.cursor = 'grabbing';
}

function onPointerMove(e) {
  if (priceZoomDrag) {
    const dy = e.clientY - priceZoomDrag.sy;
    let z = priceZoomDrag.z0 * Math.exp(dy * PRICE_ZOOM_SENS);
    priceYZoom = Math.max(PRICE_Y_ZOOM_MIN, Math.min(PRICE_Y_ZOOM_MAX, z));
    scheduleRedraw();
  } else if (resizeDrag) {
    if (resizeDrag.type === 'ohlc') {
      const dy = e.clientY - resizeDrag.sy;
      let nf = resizeDrag.sFrac + dy / resizeDrag.totalH;
      nf = Math.max(OHLC_FRAC_MIN, Math.min(OHLC_FRAC_MAX, nf));
      let oH = resizeDrag.totalH * nf;
      let iB = resizeDrag.totalH - oH - PANEL_GAP;
      if (iB < resizeDrag.minInd) {
        iB = resizeDrag.minInd;
        oH = resizeDrag.totalH - PANEL_GAP - iB;
        nf = oH / resizeDrag.totalH;
      }
      ohlcFrac = nf;
    } else if (resizeDrag.type === 'panel' && resizeDrag.indBody > 0) {
      const dy = e.clientY - resizeDrag.sy;
      const d = dy / resizeDrag.indBody;
      const i = resizeDrag.idx;
      const f = [...resizeDrag.f0];
      const pair = f[i] + f[i + 1];
      const minf = 0.05;
      f[i] = Math.max(minf, Math.min(pair - minf, f[i] + d));
      f[i + 1] = pair - f[i];
      panelFracs = f;
    }
  } else if (plotShiftDrag) {
    plotShiftX = Math.max(
      -PLOT_SHIFT_MAX,
      Math.min(PLOT_SHIFT_MAX, plotShift0 + (e.clientX - plotShiftDragX0))
    );
    scheduleRedraw();
  } else if (isDrag) {
    setScrollPos(dragPos0 + (e.clientX - dragX0) / pxPerBar());
  }
  const r = cv.getBoundingClientRect();
  mouseX = e.clientX - r.left;
  mouseY = e.clientY - r.top;
  const drawMoved = drawings.pointerMove(mouseX, mouseY);
  showXH = mouseX >= 0 && mouseX <= r.width && mouseY >= 0 && mouseY <= r.height;
  if (!isDrag && !resizeDrag && !plotShiftDrag && !priceZoomDrag) {
    const my = e.clientY - r.top;
    const onPriceRuler =
      lastLayout &&
      mouseX > lastLayout.xRight &&
      mouseX <= r.width &&
      my > (lastLayout.ohlcTop ?? pT) + 4 &&
      my < lastLayout.ohlcBottom - 4;
    const mlOhlcTop = lastLayout?.ohlcTop ?? pT;
    const mlNear =
      markersOn() &&
      lastLayout?.pL != null &&
      mouseX >= lastLayout.pL &&
      mouseX <= lastLayout.xRight &&
      my >= mlOhlcTop + 2 &&
      my <= lastLayout.ohlcBottom - 2 &&
      pickMirrorlyHit(mouseX, mouseY, mirrorlyHits);
    const nhNear =
      ind.headlines &&
      lastLayout?.pL != null &&
      mouseX >= lastLayout.pL &&
      mouseX <= lastLayout.xRight &&
      my >= mlOhlcTop + 2 &&
      my <= lastLayout.ohlcBottom - 2 &&
      pickNewsHit(mouseX, my, ind.headlines, lastLayout);
    if (lastLayout?.subsLen) {
      if (Math.abs(my - lastLayout.ohlcBottom) < 6) cv.style.cursor = 'ns-resize';
      else if (lastLayout.panelDividers.some((y) => Math.abs(my - y) < 5)) cv.style.cursor = 'ns-resize';
      else if (mlNear || nhNear) cv.style.cursor = 'pointer';
      else if (onPriceRuler) cv.style.cursor = 'ns-resize';
      else if (
        e.shiftKey &&
        my > (lastLayout.ohlcTop ?? pT) + 4 &&
        my < lastLayout.ohlcBottom - 4 &&
        mouseX >= lastLayout.pL &&
        mouseX <= lastLayout.xRight
      )
        cv.style.cursor = 'ns-resize';
      else if (my < lastLayout.ohlcBottom - 4)
        cv.style.cursor = e.altKey || e.metaKey ? 'grab' : 'crosshair';
      else cv.style.cursor = 'default';
    } else if (mlNear || nhNear) cv.style.cursor = 'pointer';
    else if (onPriceRuler) cv.style.cursor = 'ns-resize';
    else if (
      lastLayout &&
      e.shiftKey &&
      my > (lastLayout.ohlcTop ?? pT) + 4 &&
      my < lastLayout.ohlcBottom - 4 &&
      mouseX >= lastLayout.pL &&
      mouseX <= lastLayout.xRight
    )
      cv.style.cursor = 'ns-resize';
    else cv.style.cursor = e.altKey || e.metaKey ? 'grab' : 'crosshair';
    const drawCursor = !e.touch && cv.style.cursor !== 'ns-resize' ? drawings.cursor(mouseX, mouseY) : null;
    if (drawCursor) cv.style.cursor = drawCursor;
  }

  if (markersOn() && lastLayout?.pL != null) {
    const my2 = mouseY;
    const otop = lastLayout.ohlcTop ?? pT;
    const overOhlc =
      mouseX >= lastLayout.pL &&
      mouseX <= lastLayout.xRight &&
      my2 >= otop + 2 &&
      my2 <= lastLayout.ohlcBottom - 2;
    const overTip = e.target?.closest?.('#mirrorly-tip');
    const overNewsTip = e.target?.closest?.('#news-tip');
    const mh =
      overOhlc && !isDrag && !resizeDrag && !plotShiftDrag && !priceZoomDrag
        ? pickMirrorlyHit(mouseX, mouseY, mirrorlyHits)
        : null;
    const nh =
      ind.headlines && overOhlc && !isDrag && !resizeDrag && !plotShiftDrag && !priceZoomDrag && !mh
        ? pickNewsHit(mouseX, my2, ind.headlines, lastLayout)
        : null;
    if (!mirrorlyTipPinned) {
      if (overTip) {
        /* keep tooltip for link hover */
      } else if (overNewsTip) {
        hideMirrorlyTip();
      } else if (mh) {
        if (!newsTipPinned) hideNewsTip();
        if (mirrorlyHitKey(mh) !== hoverTipKey || mirrorlyTipHidden()) showMarkTip(mh, e.clientX, e.clientY);
      } else if (nh) {
        hideMirrorlyTip();
        if (!newsTipPinned) showNewsTip(nh.title, nh.url, nh.macro, e.clientX, e.clientY);
      } else {
        hideMirrorlyTip();
        if (!newsTipPinned) hideNewsTip();
      }
    }
  } else {
    mirrorlyTipPinned = false;
    mirrorlyTipPinnedKey = '';
    if (!e.target?.closest?.('#mirrorly-tip')) hideMirrorlyTip();
    if (ind.headlines && lastLayout?.pL != null) {
      const my3 = mouseY;
      const otop = lastLayout.ohlcTop ?? pT;
      const overOhlc =
        mouseX >= lastLayout.pL &&
        mouseX <= lastLayout.xRight &&
        my3 >= otop + 2 &&
        my3 <= lastLayout.ohlcBottom - 2;
      const overNewsTip = e.target?.closest?.('#news-tip');
      if (overOhlc && !isDrag && !resizeDrag && !plotShiftDrag && !priceZoomDrag) {
        const nh = pickNewsHit(mouseX, my3, ind.headlines, lastLayout);
        if (overNewsTip) {
          /* keep */
        } else if (nh) {
          if (!newsTipPinned) showNewsTip(nh.title, nh.url, nh.macro, e.clientX, e.clientY);
        } else if (!newsTipPinned) hideNewsTip();
      } else if (!overNewsTip && !newsTipPinned) hideNewsTip();
    } else if (!e.target?.closest?.('#news-tip') && !newsTipPinned) hideNewsTip();
  }
  const xhChanged = prevShowXH !== showXH;
  prevShowXH = showXH;
  const rx = Math.round(mouseX);
  const ry = Math.round(mouseY);
  const moved = rx !== prevMouseCanvasX || ry !== prevMouseCanvasY;
  if (moved) {
    prevMouseCanvasX = rx;
    prevMouseCanvasY = ry;
  }
  if (resizeDrag || isDrag || plotShiftDrag || priceZoomDrag || drawMoved) scheduleRedraw();
  else if (xhChanged) scheduleRedraw();
  else if (showXH && moved) scheduleRedraw();
}

function onPointerUp() {
  drawings.pointerUp();
  if (resizeDrag) scheduleSaveUiConfig();
  if (resizeDrag || isDrag || plotShiftDrag || priceZoomDrag) scheduleRedraw();
  if (resizeDrag) resizeDrag = null;
  if (priceZoomDrag) {
    priceZoomDrag = null;
    scheduleSaveUiConfig();
    cv.style.cursor = 'crosshair';
  }
  if (plotShiftDrag) {
    plotShiftDrag = false;
    cv.style.cursor = 'crosshair';
  }
  if (isDrag) {
    isDrag = false;
    cv.style.cursor = 'crosshair';
  }
}

cv.addEventListener('mousedown', onPointerDown);
window.addEventListener('mousemove', onPointerMove);
window.addEventListener('mouseup', onPointerUp);

function resetView() {
  stopGlide();
  scrollOff = 0;
  plotShiftX = 0;
  targetVis = defaultVis();
  fitVis();
  priceYZoom = 1;
  newsTipPinned = false;
  newsTipPinnedKey = '';
  hideNewsTip();
  updSB();
  scheduleSaveUiConfig();
  scheduleRedraw();
}
cv.addEventListener('dblclick', (e) => {
  const r = cv.getBoundingClientRect();
  if (!drawings.dblclick(e.clientX - r.left, e.clientY - r.top)) resetView();
});
cv.addEventListener('mouseleave', () => {
  showXH = false;
  prevShowXH = false;
  if (!mirrorlyTipPinned) hideMirrorlyTip();
  if (!newsTipPinned) hideNewsTip();
  scheduleRedraw();
});
cv.style.cursor = 'crosshair';

let glideRaf = 0;
function stopGlide() {
  if (glideRaf) cancelAnimationFrame(glideRaf);
  glideRaf = 0;
}

/** Keep panning after a flick, slowing down; `v` in px per ms. */
function glide(v) {
  let last = performance.now();
  const step = (now) => {
    const dt = Math.max(0, Math.min(40, now - last));
    last = now;
    const before = scrollPos();
    const want = before + (v * dt) / pxPerBar();
    setScrollPos(Math.max(0, want));
    v *= Math.exp(-dt / 300);
    const hitEnd = Math.abs(scrollPos() - want) > 1e-3;
    glideRaf = Math.abs(v) > 0.02 && !hitEnd ? requestAnimationFrame(step) : 0;
  };
  glideRaf = requestAnimationFrame(step);
}

/**
 * Touch: drag pans (with glide), pinch zooms, long-press shows the crosshair (then drag moves it,
 * tap hides it), double-tap resets, tap opens a marker. Axis, dividers and ink reuse the mouse code.
 */
const LONG_PRESS_MS = 350;
const TAP_SLOP = 8;
const touch = { mode: '', draw: false, x0: 0, y0: 0, mx0: 0, my0: 0, moved: false, timer: 0, trail: [], tapT: 0, tapX: 0, tapY: 0, d0: 1, px: 0, vis0: 0 };

const touchEvt = (t) => ({
  touch: true,
  button: 0,
  clientX: t.clientX,
  clientY: t.clientY,
  target: cv,
  preventDefault() {},
});

function pinchOf(e) {
  const [a, b] = e.touches;
  return {
    d: Math.max(20, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)),
    x: (a.clientX + b.clientX) / 2 - cv.getBoundingClientRect().left,
  };
}

function setCrosshair(on) {
  showXH = on;
  prevShowXH = on;
  scheduleRedraw();
}

function beginOneFinger(t, isTapCandidate) {
  touch.x0 = t.clientX;
  touch.y0 = t.clientY;
  touch.moved = !isTapCandidate;
  touch.trail = [{ x: t.clientX, t: performance.now() }];
  touch.draw = false;
  if (showXH && !drawings.toolActive()) {
    touch.mode = 'cross';
    touch.mx0 = mouseX;
    touch.my0 = mouseY;
    return;
  }
  touch.mode = 'drag';
  // The finger left over from a pinch pans; it must not start or move a drawing.
  onPointerDown({ ...touchEvt(t), noDraw: !isTapCandidate });
  touch.draw = drawCaptured;
  if (!isDrag || !isTapCandidate) return;
  touch.timer = setTimeout(() => {
    onPointerUp();
    const r = cv.getBoundingClientRect();
    touch.mode = 'cross';
    touch.moved = true;
    touch.mx0 = mouseX = touch.x0 - r.left;
    touch.my0 = mouseY = touch.y0 - r.top;
    setCrosshair(true);
  }, LONG_PRESS_MS);
}

cv.addEventListener(
  'touchstart',
  (e) => {
    e.preventDefault(); // also stops the browser from synthesising mouse events
    if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
    clearTimeout(touch.timer);
    stopGlide();
    if (e.touches.length === 1) {
      beginOneFinger(e.touches[0], true);
    } else if (e.touches.length === 2) {
      drawings.cancelGesture();
      onPointerUp();
      const p = pinchOf(e);
      touch.mode = 'pinch';
      touch.moved = true;
      touch.d0 = p.d;
      touch.px = p.x;
      touch.vis0 = vis;
    }
  },
  { passive: false }
);

cv.addEventListener(
  'touchmove',
  (e) => {
    e.preventDefault();
    if (touch.mode === 'pinch') {
      if (e.touches.length < 2) return;
      const p = pinchOf(e);
      setScrollPos(scrollPos() + (p.x - touch.px) / pxPerBar());
      touch.px = p.x;
      zoomVisAnchored((touch.vis0 * touch.d0) / p.d, p.x);
      return;
    }
    const t = e.touches[0];
    if (!t || !touch.mode) return;
    if (!touch.moved) {
      // Drawing follows the finger from the first pixel; panning waits until it is clearly not a tap.
      if (!touch.draw && Math.hypot(t.clientX - touch.x0, t.clientY - touch.y0) < TAP_SLOP) return;
      touch.moved = true;
      clearTimeout(touch.timer);
    }
    if (touch.mode === 'cross') {
      // Move relative to the finger so it does not cover the point being read.
      mouseX = Math.max(pL, Math.min(W - pR - CHART_PAD_R, touch.mx0 + t.clientX - touch.x0));
      mouseY = Math.max(pT, Math.min(H - pB, touch.my0 + t.clientY - touch.y0));
      scheduleRedraw();
      return;
    }
    touch.trail.push({ x: t.clientX, t: performance.now() });
    if (touch.trail.length > 6) touch.trail.shift();
    onPointerMove(touchEvt(t));
    showXH = false;
    prevShowXH = false;
  },
  { passive: false }
);

function endTouch(e) {
  clearTimeout(touch.timer);
  if (e.touches.length) {
    // One finger left after a pinch: carry on panning from where it is.
    if (e.touches.length === 1 && touch.mode === 'pinch') beginOneFinger(e.touches[0], false);
    return;
  }
  const { mode, moved, trail, draw: drew } = touch;
  touch.draw = false;
  if (e.type === 'touchcancel') drawings.cancelGesture();
  const panned = mode === 'drag' && isDrag && moved;
  touch.mode = '';
  onPointerUp();
  if (e.type === 'touchcancel') return;

  const now = performance.now();
  if (panned) {
    const from = trail.find((p) => now - p.t < 100);
    const lastPt = trail[trail.length - 1];
    if (from && lastPt.t > from.t && now - lastPt.t < 60) {
      const v = (lastPt.x - from.x) / (lastPt.t - from.t);
      if (Math.abs(v) > 0.2) glide(Math.max(-4, Math.min(4, v)));
    }
    return;
  }
  if (moved || drew) return;

  if (mode !== 'cross') {
    const r0 = cv.getBoundingClientRect();
    if (drawings.tap(touch.x0 - r0.left, touch.y0 - r0.top)) {
      touch.tapT = 0;
      return;
    }
  }

  if (now - touch.tapT < 300 && Math.hypot(touch.x0 - touch.tapX, touch.y0 - touch.tapY) < 30) {
    touch.tapT = 0;
    setCrosshair(false);
    resetView();
    return;
  }
  touch.tapT = now;
  touch.tapX = touch.x0;
  touch.tapY = touch.y0;
  if (mode === 'cross') {
    setCrosshair(false);
    return;
  }
  const r = cv.getBoundingClientRect();
  if (!toggleTipAt(touch.x0 - r.left, touch.y0 - r.top, touch.x0, touch.y0)) unpinTips();
}
cv.addEventListener('touchend', endTouch);
cv.addEventListener('touchcancel', endTouch);

function unpinTips() {
  mirrorlyTipPinned = false;
  mirrorlyTipPinnedKey = '';
  newsTipPinned = false;
  newsTipPinnedKey = '';
  hideMirrorlyTip();
  hideNewsTip();
}

let sbD = false,
  sbX0 = 0,
  sbO0 = 0;
$sbt.addEventListener('pointerdown', (e) => {
  e.stopPropagation();
  stopGlide();
  $sbt.setPointerCapture(e.pointerId);
  sbD = true;
  sbX0 = e.clientX;
  sbO0 = scrollPos();
});
$sbt.addEventListener('pointermove', (e) => {
  if (!sbD) return;
  const t = displayBarCount();
  if (t <= vis) return;
  const travel = Math.max(1, $sbw.clientWidth - $sbt.clientWidth);
  setScrollPos(Math.max(0, sbO0 - ((e.clientX - sbX0) * (t - vis)) / travel));
});
for (const ev of ['pointerup', 'pointercancel']) $sbt.addEventListener(ev, () => (sbD = false));

function updSB() {
  const t = displayBarCount();
  if (t <= vis) {
    $sbt.style.display = 'none';
    return;
  }
  $sbt.style.display = 'block';
  const ww = $sbw.clientWidth;
  const tw = Math.max(20, (vis / t) * ww);
  const ml = ww - tw;
  const mo = t - vis;
  $sbt.style.width = tw + 'px';
  $sbt.style.left = (mo > 0 ? (1 - scrollOff / mo) * ml : 0) + 'px';
}

/** Right: price labels + gap so last candle / wick is not flush to the axis */
const pR = 64;
const CHART_PAD_R = 14;
const pL = 4;
const pT = 6;
/** Time labels; on wider screens the scrollbar sits below them. */
let pB = 18;

/** Smallest 1/2/5 x 10^n that is at least `raw`. */
function niceStep(raw) {
  const p = 10 ** Math.floor(Math.log10(raw));
  return ([1, 2, 5].find((m) => m * p >= raw) ?? 10) * p;
}

function fmtHM(d) {
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function draw() {
  if (!cv.clientWidth) return;
  ctx.fillStyle = chartTheme.bg;
  ctx.fillRect(0, 0, W, H);
  const ext1m = ext1mSeries();
  const all = displayAllFromExt(ext1m);
  if (!all.length) {
    ctx.fillStyle = chartTheme.loading;
    ctx.font = "500 12px -apple-system,BlinkMacSystemFont,'Segoe UI','Trebuchet MS',Roboto,Ubuntu,sans-serif";
    ctx.textAlign = 'center';
    const wsOpen = ws && ws.readyState === 1;
    let msg;
    if (!chartHistoryLoaded) msg = 'Loading history…';
    else if (!wsOpen) msg = 'Connecting WebSocket…';
    else msg = 'No history from API — waiting for live bars';
    ctx.fillText(msg, W / 2, H / 2);
    return;
  }

  const totalH = H - pT - pB;
  const subs = [];
  if (ind.netlongs) subs.push('netlongs');
  if (ind.netshorts) subs.push('netshorts');
  if (ind.uplongs) subs.push('uplongs');
  if (ind.upshorts) subs.push('upshorts');
  if (ind.oi) subs.push('oi');
  if (ind.osc) subs.push('osc');
  if (ind.hdnet && hyperdashBook.length) subs.push('hdnet');
  const gap = PANEL_GAP;
  const nSub = subs.length;
  let ohlcH = nSub ? totalH * ohlcFrac : totalH;
  let indBlock = nSub ? totalH - ohlcH - gap : 0;
  const minInd = nSub
    ? nSub * MIN_IND_BLOCK_PER_ROW + (nSub > 1 ? (nSub - 1) * gap : 0)
    : 0;
  if (nSub && indBlock < minInd) {
    indBlock = minInd;
    ohlcH = totalH - gap - indBlock;
    ohlcFrac = ohlcH / totalH;
  }
  const indBody = nSub ? indBlock - (nSub > 1 ? (nSub - 1) * gap : 0) : 0;
  if (panelFracs.length !== nSub) {
    panelFracs = Array.from({ length: nSub }, () => (nSub ? 1 / nSub : 1));
  }
  const sumF = panelFracs.reduce((a, b) => a + b, 0) || 1;
  const normF = panelFracs.map((f) => f / sumF);
  let eachHeights = normF.map((f) => f * indBody);
  const totRows = eachHeights.reduce((a, b) => a + b, 0);
  if (totRows > 0 && indBody > 0) eachHeights = eachHeights.map((h) => (h / totRows) * indBody);
  panelDividerY = pT + ohlcH;

  const v = Math.min(all.length, vis);
  let end = all.length - scrollOff;
  if (end < 1) end = all.length;
  const st = Math.max(0, end - v);
  const shown = all.slice(st, end);
  if (!shown.length) {
    return;
  }

  scheduleTapeWallsFetch(shown);

  let oiPanelHud = null;

  if (ind.osc || ind.rev || ind.vrng) ensureOscDerived(all, tf);

  const activeEx = [...exOn];
  const xRight = W - pR - CHART_PAD_R;
  /** Clip width for stacked indicators: includes right gutter so drawLine hi/lo labels survive clipping. */
  const indClipW = W - pL - 2;

  let hi = -Infinity;
  let lo = Infinity;
  for (const c of shown) {
    hi = Math.max(hi, c.h);
    lo = Math.min(lo, c.l);
  }
  const useLog = logScale && lo > 0;
  if (useLog) {
    const lh = Math.log(hi);
    const ll = Math.log(lo);
    const mg = (lh - ll || 0.001) * 0.05 * priceYZoom;
    hi = Math.exp(lh + mg);
    lo = Math.exp(ll - mg);
  } else {
    const rn = hi - lo || hi * 0.001 || 1;
    const mg = rn * 0.05 * priceYZoom;
    hi += mg;
    lo -= mg;
  }
  const pRn = hi - lo;
  const logLo = useLog ? Math.log(lo) : 0;
  const logRn = useLog ? Math.log(hi) - logLo : 1;
  const cW = xRight - pL;
  const cw = cW / v;
  const bW = Math.max(1, Math.min(cw * 0.78, 15.5));
  const wkW = Math.max(1.2, Math.min(bW * 0.19, 2.35));
  const toX = (i) => pL + i * cw + cw / 2 + plotShiftX;
  const toY = useLog
    ? (p) => pT + (1 - (Math.log(Math.max(p, 1e-12)) - logLo) / logRn) * ohlcH
    : (p) => pT + (1 - (p - lo) / pRn) * ohlcH;
  /** Price at a canvas y in the price pane. */
  const toP = useLog
    ? (y) => Math.exp(logLo + (1 - (y - pT) / ohlcH) * logRn)
    : (y) => hi - ((y - pT) / ohlcH) * pRn;
  /** Bar under the crosshair, or -1. */
  let xhI = showXH && !isDrag && mouseX >= pL && mouseX <= xRight ? Math.floor((mouseX - pL - plotShiftX) / cw) : -1;
  if (xhI >= shown.length) xhI = -1;

  // Price axis at round numbers, skipping any label the live-price tag would cover.
  const ticks = [];
  if (useLog) {
    // Round prices spaced evenly on screen; the step follows the price level.
    const rel = logRn / Math.max(2, ohlcH / 62);
    for (let y = pT + ohlcH - 16; y > pT + 8; y -= 62) {
      const raw = toP(y);
      const step = niceStep((raw * rel) / 2);
      const val = Math.round(raw / step) * step;
      if (val > 0 && ticks[ticks.length - 1] !== val) ticks.push(val);
    }
  } else {
    const tick = niceStep(pRn / Math.max(2, ohlcH / 62));
    for (let k = Math.ceil(lo / tick); k * tick <= hi; k++) ticks.push(k * tick);
  }
  const tagY = lastP != null ? toY(lastP) : -99;
  ctx.font = "10px -apple-system,BlinkMacSystemFont,'Segoe UI','Trebuchet MS',Roboto,Ubuntu,sans-serif";
  ctx.textAlign = 'left';
  ctx.lineWidth = 1;
  for (const tickP of ticks) {
    const y = toY(tickP);
    ctx.strokeStyle = chartTheme.grid;
    ctx.beginPath();
    ctx.moveTo(pL, y);
    ctx.lineTo(xRight, y);
    ctx.stroke();
    if (y < pT + 5 || y > pT + ohlcH - 3 || Math.abs(y - tagY) < 13) continue;
    ctx.fillStyle = chartTheme.gridText;
    ctx.fillText(fP(tickP), xRight + 3, y + 3);
  }
  drawVerticalGrid(ctx, pL, xRight, pT, pT + ohlcH);

  ctx.fillStyle = chartTheme.gridText;
  ctx.font = "10px -apple-system,BlinkMacSystemFont,'Segoe UI','Trebuchet MS',Roboto,Ubuntu,sans-serif";
  ctx.textAlign = 'center';
  // Label step: the smallest round interval that leaves room for the text.
  const stepMin = [5, 15, 30, 60, 120, 240, 480, 720, 1440, 2880, 5760, 10080].find((s) => ((s * 60) / tf) * cw >= 58) ?? 20160;
  const tzMs = new Date(shown[shown.length - 1].t).getTimezoneOffset() * 60000;
  const slotOf = (t) => Math.floor((t - tzMs) / (stepMin * 60000));
  let lastX = -Infinity;
  for (let i = 1; i < shown.length; i++) {
    if (slotOf(shown[i].t) === slotOf(shown[i - 1].t)) continue;
    const x = toX(i);
    if (x < pL + 14 || x > xRight || x - lastX < 40) continue;
    lastX = x;
    const d = new Date(shown[i].t);
    const day = slotOf(shown[i].t) * stepMin % 1440 === 0;
    ctx.fillText(day ? `${d.getMonth() + 1}/${d.getDate()}` : fmtHM(d), x, H - pB + 11);
  }

  ctx.save();
  ctx.beginPath();
  ctx.rect(pL, pT, xRight - pL, ohlcH);
  ctx.clip();

  if (ind.volume && ohlcH > 24) {
    let mx = 0;
    for (const c of shown) mx = Math.max(mx, c.v || 0);
    if (mx > 0) {
      const volDepth = Math.min(Math.max(ohlcH * 0.24, 10), ohlcH * 0.4);
      ctx.save();
      ctx.globalAlpha = 0.38;
      for (let i = 0; i < shown.length; i++) {
        const c = shown[i];
        const x = toX(i);
        const vv = c.v || 0;
        const volH = (vv / mx) * volDepth;
        ctx.fillStyle = c.c >= c.o ? chartTheme.volBarBull : chartTheme.volBarBear;
        ctx.fillRect(x - bW / 2, pT + ohlcH - volH, bW, volH);
      }
      ctx.restore();
    }
  }

  ctx.lineCap = 'round';
  for (let i = 0; i < shown.length; i++) {
    const c = shown[i];
    const x = toX(i);
    ctx.strokeStyle = c.c >= c.o ? chartTheme.wickBull : chartTheme.wickBear;
    ctx.lineWidth = wkW;
    ctx.beginPath();
    ctx.moveTo(x, toY(c.h));
    ctx.lineTo(x, toY(c.l));
    ctx.stroke();
  }

  ctx.fillStyle = chartTheme.bear;
  ctx.beginPath();
  for (let i = 0; i < shown.length; i++) {
    const c = shown[i];
    if (c.c >= c.o) continue;
    const x = toX(i);
    const top = toY(c.o);
    const bot = toY(c.c);
    ctx.rect(x - bW / 2, top, bW, Math.max(bot - top, 1));
  }
  ctx.fill();
  ctx.strokeStyle = chartTheme.bearBorder;
  ctx.lineWidth = 1;
  ctx.lineJoin = 'miter';
  for (let i = 0; i < shown.length; i++) {
    const c = shown[i];
    if (c.c >= c.o) continue;
    const x = toX(i);
    const top = toY(c.o);
    const bot = toY(c.c);
    ctx.strokeRect(x - bW / 2 + 0.5, top + 0.5, bW - 1, Math.max(bot - top - 1, 1));
  }

  ctx.fillStyle = chartTheme.bull;
  ctx.beginPath();
  for (let i = 0; i < shown.length; i++) {
    const c = shown[i];
    if (c.c < c.o) continue;
    const x = toX(i);
    const top = toY(c.c);
    const bot = toY(c.o);
    ctx.rect(x - bW / 2, top, bW, Math.max(bot - top, 1));
  }
  ctx.fill();

  ctx.strokeStyle = chartTheme.bodyLine;
  ctx.lineWidth = 1.05;
  ctx.beginPath();
  for (let i = 0; i < shown.length; i++) {
    const c = shown[i];
    if (c.c < c.o) continue;
    const x = toX(i);
    const top = toY(c.c);
    const bot = toY(c.o);
    ctx.rect(x - bW / 2 + 0.5, top + 0.5, bW - 1, Math.max(bot - top - 1, 0.5));
  }
  ctx.stroke();

  const overlayLegend = [];
  if (compareSym) {
    const cmp = compareSeries(all);
    // Both start from the same point at the left edge, so the gap between them is the difference in % moved.
    let i0 = 0;
    while (i0 < shown.length && !(cmp[st + i0] > 0)) i0++;
    if (i0 < shown.length) {
      const k = shown[i0].c / cmp[st + i0];
      ctx.save();
      ctx.strokeStyle = COMPARE_COL;
      ctx.lineWidth = 1.4;
      ctx.lineJoin = 'round';
      ctx.beginPath();
      let pen = false;
      let lastI = i0;
      for (let i = i0; i < shown.length; i++) {
        const val = cmp[st + i];
        if (!(val > 0)) continue;
        if (pen) ctx.lineTo(toX(i), toY(val * k));
        else ctx.moveTo(toX(i), toY(val * k));
        pen = true;
        lastI = i;
      }
      ctx.stroke();
      ctx.restore();
      const at = xhI >= i0 && cmp[st + xhI] > 0 ? xhI : lastI;
      const pc = (a, b) => fmtChg((a / b - 1) * 100);
      overlayLegend.push([`${symName(sym)} ${pc(shown[at].c, shown[i0].c)}`, chartTheme.crosshairLabelText]);
      overlayLegend.push([`vs ${symText(compareSym)} ${pc(cmp[st + at], cmp[st + i0])}`, COMPARE_COL]);
    }
  }

  if (ind.osc) drawPctArrows(ctx, shown, st, toX, toY);

  if (ind.sniper)
    try {
      const extNeed = Math.min(all.length, Math.max(SNIPER_MIN, v));
      const extSt = Math.max(0, end - extNeed);
      const sniperBars = all.slice(extSt, end);
      if (sniperBars.length >= SNIPER_MIN) {
        const sk = 'sn:' + tf + ':' + extSt + ':' + end + ':' + scrollOff + ':' + (sniperBars[0]?.t || 0);
        if (sk !== sniperCache.k) {
          sniperCache.k = sk;
          sniperCache.sig = computeSniper(sniperBars, getOIDisp(ext1m, all).agg.slice(extSt, end));
          sniperCache.extSt = extSt;
        }
        const sig = sniperCache.sig;
        const off = st - sniperCache.extSt;
        const sC = chartTheme.sniper;
        for (let i = 0; i < shown.length; i++) {
          const s = sig[i + off];
          if (!s) continue;
          const bar = shown[i];
          const x = toX(i);
          const types = [];
          if (s.vol) types.push('vol');
          if (s.rng) types.push('rng');
          if (s.oi) types.push('oi');
          for (let j = 0; j < types.length; j++) {
            const col = sC[types[j]];
            const rad = Math.max(3, Math.min(7, cw * 1.2));
            const sp = rad * 2.5;
            const ar = rad * 0.55;
            if (s.dir === 'up') {
              const y = toY(bar.l) + rad * 2.2 + j * sp;
              ctx.fillStyle = col;
              ctx.beginPath();
              ctx.arc(x, y, rad, 0, Math.PI * 2);
              ctx.fill();
              ctx.fillStyle = chartTheme.sniperGlyph;
              ctx.beginPath();
              ctx.moveTo(x, y - ar);
              ctx.lineTo(x - ar, y + ar * 0.5);
              ctx.lineTo(x + ar, y + ar * 0.5);
              ctx.closePath();
              ctx.fill();
            } else {
              const y = toY(bar.h) - rad * 2.2 - j * sp;
              ctx.fillStyle = col;
              ctx.beginPath();
              ctx.arc(x, y, rad, 0, Math.PI * 2);
              ctx.fill();
              ctx.fillStyle = chartTheme.sniperGlyph;
              ctx.beginPath();
              ctx.moveTo(x, y + ar);
              ctx.lineTo(x - ar, y - ar * 0.5);
              ctx.lineTo(x + ar, y - ar * 0.5);
              ctx.closePath();
              ctx.fill();
            }
          }
        }
      }
    } catch (_e) {}

  if (ind.rev)
    try {
      if (all.length >= SNIPER_MIN && oscCache.rsi.length === all.length) {
        const rk = 'rev:' + tf + ':' + all.length + ':' + (all[all.length - 1]?.t || 0);
        if (rk !== revCache.k) {
          revCache.k = rk;
          revCache.sig = computeReversionScreener(all, oscCache.rsi);
        }
        const sig = revCache.sig;
        const rad = Math.max(3, Math.min(6, cw * 1.0));
        const ar = rad * 0.9;
        for (let i = 0; i < shown.length; i++) {
          const gi = st + i;
          const d = sig[gi];
          if (!d) continue;
          const bar = shown[i];
          const x = toX(i);
          if (d === 'long') {
            const y = toY(bar.l) + rad * 2;
            ctx.fillStyle = chartTheme.revLong;
            ctx.beginPath();
            ctx.moveTo(x, y - ar);
            ctx.lineTo(x - ar, y + ar * 0.45);
            ctx.lineTo(x + ar, y + ar * 0.45);
            ctx.closePath();
            ctx.fill();
          } else {
            const y = toY(bar.h) - rad * 2;
            ctx.fillStyle = chartTheme.revShort;
            ctx.beginPath();
            ctx.moveTo(x, y + ar);
            ctx.lineTo(x - ar, y - ar * 0.45);
            ctx.lineTo(x + ar, y - ar * 0.45);
            ctx.closePath();
            ctx.fill();
          }
        }
      }
    } catch (_e) {}

  if (ind.vrng)
    try {
      const extNeed = Math.min(all.length, Math.max(SNIPER_MIN, v));
      const extSt = Math.max(0, end - extNeed);
      const sliceBars = all.slice(extSt, end);
      if (
        sliceBars.length >= SNIPER_MIN &&
        oscCache.rsi.length === all.length
      ) {
        const sk =
          'vr:' + tf + ':' + extSt + ':' + end + ':' + scrollOff + ':' + (sliceBars[0]?.t || 0);
        if (sk !== vrngCache.k) {
          vrngCache.k = sk;
          const rsiLoc = oscCache.rsi.slice(extSt, end);
          vrngCache.sig = computeVolRangeSniper(sliceBars, rsiLoc);
          vrngCache.extSt = extSt;
        }
        const sig = vrngCache.sig;
        const off = st - vrngCache.extSt;
        const rad = Math.max(2.5, Math.min(5.5, cw * 0.95));
        for (let i = 0; i < shown.length; i++) {
          const d = sig[i + off];
          if (!d) continue;
          const bar = shown[i];
          const x = toX(i);
          ctx.fillStyle = d === 'long' ? chartTheme.vrngLong : chartTheme.vrngShort;
          ctx.beginPath();
          if (d === 'long') ctx.arc(x, toY(bar.l) + rad * 2.2, rad * 0.85, 0, Math.PI * 2);
          else ctx.arc(x, toY(bar.h) - rad * 2.2, rad * 0.85, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    } catch (_e) {}

  newsHits.length = 0;
  if (ind.headlines && newsItems.length) {
    ctx.strokeStyle = chartTheme.newsLine;
    ctx.lineWidth = 1;
    ctx.setLineDash([2, 4]);
    const yTickTop = pT + 2;
    const yBotLn = pT + ohlcH - 2;
    const barMs = tf * 1000;
    const lastT = shown[shown.length - 1].t;
    const tLo = shown[0].t - barMs * TIME_X_EXTRAP_BARS;
    /** Wall-clock ceiling so Telegram “now” is not dropped when the last bar open lags real time. */
    const tHi = Math.max(lastT + barMs * TIME_X_EXTRAP_BARS, Date.now() + 60_000);
    const lineXs = [];
    for (const it of newsItems) {
      const tMs = Number(it.t);
      if (!Number.isFinite(tMs) || tMs < tLo || tMs > tHi) continue;
      const title = typeof it.title === 'string' ? it.title : '';
      if (!title) continue;
      const xU = mirrorlyXAt(tf, shown, tMs, toX, cw);
      if (xU == null) continue;
      const x = Math.max(pL, Math.min(xRight, xU));
      // Full-height lines only where there is room; on 1h a day of headlines would be a solid block.
      if (lineXs.every((v) => Math.abs(v - x) >= 12)) {
        lineXs.push(x);
        ctx.beginPath();
        ctx.moveTo(x, yTickTop);
        ctx.lineTo(x, yBotLn);
        ctx.stroke();
      }
      ctx.fillStyle = chartTheme.newsTick;
      ctx.beginPath();
      ctx.moveTo(x - 3, yTickTop);
      ctx.lineTo(x + 3, yTickTop);
      ctx.lineTo(x, yTickTop + 5);
      ctx.closePath();
      ctx.fill();
      const url = typeof it.url === 'string' ? it.url : '';
      newsHits.push({
        t: tMs,
        x,
        title,
        url: url || undefined,
        macro: !!it.macro,
        msgId: it.msgId,
      });
    }
    ctx.setLineDash([]);
  }

  const markRows = markerRows();
  mirrorlyHits.length = 0;
  if (markRows.length) {
    const cw = (xRight - pL) / Math.max(1, v);
    const xFor = (tMs) => mirrorlyXAt(tf, shown, tMs, toX, cw);
    const MR = 12;
    const bubGap = 5;
    const yClampM = (y) => Math.max(pT + MR + 5, Math.min(pT + ohlcH - MR - 5, y));
    const marks = [];
    for (const row of markRows) {
      const sideTint = row.side === 'short' ? chartTheme.mirrorlyShort : chartTheme.mirrorlyLong;
      const openMs = Date.parse(row.opened);
      if (Number.isNaN(openMs)) continue;
      // Shorts sit above the bar, longs below it.
      const up = row.side === 'short' ? -1 : 1;
      const yPriceE = toY(row.entryPrice);
      const xO = xFor(openMs);
      let yE = null;
      if (xO != null && xO >= pL && xO <= xRight) {
        const barE = mirrorlyBarForTime(tf, shown, openMs);
        const yLowE = barE ? toY(up < 0 ? barE.h : barE.l) : yPriceE;
        yE = yClampM(yLowE + up * (MR + bubGap + mirrorlySidJit(row.positionId, 'en') * 0.35));
        marks.push({ x: xO, y: yE, stemY: yClampM(yLowE), row, kind: 'entry', tint: sideTint });
      }
      if (!row.closed) continue;
      const closeMs = Date.parse(row.closed);
      if (Number.isNaN(closeMs)) continue;
      const xC = xFor(closeMs);
      if (xC == null || xC < pL || xC > xRight) continue;
      const pxC = mirrorlyPriceAtTime(shown, closeMs);
      const yPriceX = pxC != null ? toY(pxC) : yPriceE;
      const barX = mirrorlyBarForTime(tf, shown, closeMs);
      const yLowX = barX ? toY(up < 0 ? barX.h : barX.l) : yPriceX;
      let yX = yClampM(yLowX + up * (MR + bubGap + mirrorlySidJit(row.positionId, 'ex') * 0.35));
      if (yE != null && Math.abs(xO - xC) < 22 && Math.abs(yE - yX) < 12) yX = yClampM(yX + up * 14);
      marks.push({ x: xC, y: yX, stemY: yClampM(yLowX), row, kind: 'exit', tint: chartTheme.mirrorlyExit });
    }

    // Markers that would cover each other become one disc with a count; its tip lists them all.
    const clusters = [];
    const NEAR = MR * 1.1;
    for (const m of marks) {
      const c = clusters.find((q) => Math.abs(q.x - m.x) < NEAR && Math.abs(q.y - m.y) < NEAR);
      if (c) c.items.push(m);
      else clusters.push({ x: m.x, y: m.y, items: [m] });
    }
    ctx.save();
    for (const c of clusters) {
      const many = c.items.length > 1;
      // The largest position speaks for the group.
      const lead = c.items.reduce((a, m) => ((m.row.notionalUsd || 0) > (a.row.notionalUsd || 0) ? m : a));
      const isExit = lead.kind === 'exit';
      ctx.globalAlpha = many ? 0.85 : 0.62;
      ctx.strokeStyle = chartTheme.mirrorlyStem;
      ctx.lineWidth = 1;
      if (isExit) ctx.setLineDash([2, 3]);
      ctx.beginPath();
      ctx.moveTo(c.x, c.y);
      ctx.lineTo(c.x, c.items[0].stemY);
      ctx.stroke();
      ctx.setLineDash([]);
      if (lead.row.source === 'hyperdash') drawCohortDisc(ctx, c.x, c.y, lead.row.cohort, lead.tint, isExit, MR);
      else drawMirrorlyExchangeDisc(ctx, c.x, c.y, lead.row.exchangeRef, lead.tint, isExit, MR);
      if (many) {
        const label = c.items.length > 99 ? '99+' : String(c.items.length);
        ctx.globalAlpha = 1;
        ctx.font = "700 9px -apple-system,BlinkMacSystemFont,'Segoe UI','Trebuchet MS',Roboto,Ubuntu,sans-serif";
        const bw = Math.max(13, ctx.measureText(label).width + 7);
        const bx = c.x + MR * 0.55;
        const by = c.y - MR * 0.95;
        ctx.fillStyle = chartTheme.crosshairLabelBg;
        ctx.beginPath();
        if (ctx.roundRect) ctx.roundRect(bx, by - 6.5, bw, 13, 6.5);
        else ctx.rect(bx, by - 6.5, bw, 13);
        ctx.fill();
        ctx.fillStyle = chartTheme.crosshairLabelText;
        ctx.textAlign = 'center';
        ctx.fillText(label, bx + bw / 2, by + 3);
      }
      mirrorlyHits.push({ cx: c.x, cy: c.y, row: lead.row, kind: lead.kind, items: many ? c.items : null });
    }
    ctx.restore();
  }

  if (ind.hdliq && hyperdashLiqs.length) {
    // Cohort liquidation prices, summed per few pixels of price: bars grow left from the axis.
    const binPx = 4;
    const bins = new Map();
    let maxUsd = 0;
    for (const q of hyperdashLiqs) {
      if (!(q.px > lo && q.px < hi)) continue;
      const row = Math.round(toY(q.px) / binPx);
      const key = `${row}|${q.cohort}`;
      const usd = (bins.get(key) ?? 0) + q.usd;
      bins.set(key, usd);
      maxUsd = Math.max(maxUsd, usd);
    }
    if (maxUsd > 0) {
      const maxW = Math.min(110, cW * 0.16);
      ctx.save();
      ctx.globalAlpha = 0.6;
      for (const [key, usd] of bins) {
        const [row, cohort] = key.split('|');
        const wBar = Math.max(3, Math.sqrt(usd / maxUsd) * maxW);
        const win = cohort === 'very_profitable';
        ctx.fillStyle = win ? COHORT_WIN : COHORT_LOSE;
        // Winners' and losers' bars share a row: one above the line, one below.
        ctx.fillRect(xRight - wBar, row * binPx + (win ? -binPx / 2 : 0), wBar, binPx / 2 - 0.5);
      }
      ctx.restore();
    }
  }

  if (ind.obwalls && tapeWallsSegments.length) {
    const barMs = tf * 1000;
    const cwBar = (xRight - pL) / Math.max(1, v);
    ctx.save();
    ctx.lineCap = 'round';
    for (const seg of tapeWallsSegments) {
      if (
        seg.t1 < shown[0].t - barMs * TIME_X_EXTRAP_BARS ||
        seg.t0 > shown[shown.length - 1].t + barMs * TIME_X_EXTRAP_BARS
      )
        continue;
      const y = toY(seg.price);
      if (y < pT - 4 || y > pT + ohlcH + 4) continue;
      const tA = Math.max(seg.t0, shown[0].t);
      const tB = Math.min(seg.t1, shown[shown.length - 1].t + barMs);
      let x0 = mirrorlyXAt(tf, shown, tA, toX, cwBar);
      let x1 = mirrorlyXAt(tf, shown, tB, toX, cwBar);
      if (x0 == null) x0 = pL;
      if (x1 == null) x1 = xRight;
      x0 = Math.max(pL, Math.min(xRight, x0));
      x1 = Math.max(pL, Math.min(xRight, x1));
      if (x1 <= x0 + 0.25) continue;
      ctx.strokeStyle = seg.side === 'bid' ? chartTheme.wallBid : chartTheme.wallAsk;
      ctx.lineWidth = 1.85;
      ctx.globalAlpha = 0.76;
      ctx.beginPath();
      ctx.moveTo(x0, y);
      ctx.lineTo(x1, y);
      ctx.stroke();
    }
    ctx.restore();
  }

  ctx.restore();

  if (overlayLegend.length) {
    ctx.font = "600 10px -apple-system,BlinkMacSystemFont,'Segoe UI','Trebuchet MS',Roboto,Ubuntu,sans-serif";
    ctx.textAlign = 'left';
    let lx = pL + 6;
    for (const [text, col] of overlayLegend) {
      ctx.fillStyle = col;
      ctx.fillText(text, lx, pT + 28);
      lx += ctx.measureText(text).width + 10;
    }
  }

  if (lastP != null && lastP >= lo && lastP <= hi) {
    const y = toY(lastP);
    // Themes without a fixed tag colour tint it by the forming candle, as TradingView does.
    const lastBar = shown[shown.length - 1];
    const tagCol = lastBar && lastBar.c < lastBar.o ? chartTheme.bear : chartTheme.bull;
    ctx.strokeStyle = chartTheme.priceLine ?? tagCol;
    ctx.lineWidth = 0.5;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(pL, y);
    ctx.lineTo(xRight, y);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.font = "bold 10px -apple-system,BlinkMacSystemFont,'Segoe UI','Trebuchet MS',Roboto,Ubuntu,sans-serif";
    const tw = ctx.measureText(fP(lastP)).width + 2;
    ctx.fillStyle = chartTheme.priceTagBg ?? tagCol;
    ctx.fillRect(xRight, y - 7, tw + 3, 14);
    ctx.fillStyle = chartTheme.priceTagText;
    ctx.textAlign = 'left';
    ctx.fillText(fP(lastP), xRight + 2, y + 3);
  }

  if (chartHistoryLoaded && bars1m.length && !Object.values(oiRaw).some((r) => r.length)) {
    ctx.fillStyle = chartTheme.gridText;
    ctx.font = "11px -apple-system,BlinkMacSystemFont,'Segoe UI','Trebuchet MS',Roboto,Ubuntu,sans-serif";
    ctx.textAlign = 'left';
    ctx.fillText('No open interest data for this market', pL + 8, pT + ohlcH - 10);
  }

  for (const a of alertsFor(sym)) {
    if (a.price < lo || a.price > hi) continue;
    const y = toY(a.price);
    ctx.strokeStyle = chartTheme.oscLine;
    ctx.lineWidth = 1;
    ctx.setLineDash([6, 4]);
    ctx.beginPath();
    ctx.moveTo(pL, y);
    ctx.lineTo(xRight, y);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = chartTheme.oscLine;
    ctx.font = "600 10px -apple-system,BlinkMacSystemFont,'Segoe UI','Trebuchet MS',Roboto,Ubuntu,sans-serif";
    ctx.textAlign = 'left';
    ctx.fillText(`ALERT ${fP(a.price)}`, pL + 4, y - 3);
  }

  const oscFull = ind.osc ? oscCache.arr : null;
  let py = pT + ohlcH + gap;
  const panelDividersY = [];
  for (let idx = 0; idx < subs.length; idx++) {
    const s = subs[idx];
    const rowH = eachHeights[idx];
    ctx.strokeStyle = chartTheme.panelRule;
    ctx.lineWidth = 0.5;
    ctx.beginPath();
    ctx.moveTo(pL, py - 1);
    ctx.lineTo(xRight, py - 1);
    ctx.stroke();
    const topPad = 9;
    const pH = Math.max(s === 'oi' ? 4 : 6, rowH - topPad);
    const dT = py + topPad;

    drawVerticalGrid(ctx, pL, xRight, dT, dT + pH);
    drawHorizontalGridBands(ctx, pL, xRight, dT, pH, pH < 32 ? 2 : 3);

    if (s === 'netlongs' || s === 'netshorts') {
      const mode = s === 'netlongs' ? 'longs' : 'shorts';
      const col = s === 'netlongs' ? GLOW : EMBER;
      const fill = s === 'netlongs' ? chartTheme.longFill : chartTheme.shortFill;
      ctx.fillStyle = col;
      ctx.font = "600 9px -apple-system,BlinkMacSystemFont,'Segoe UI','Trebuchet MS',Roboto,Ubuntu,sans-serif";
      ctx.textAlign = 'left';
      const title = s === 'netlongs' ? 'NET LONGS $' : 'NET SHORTS $';
      ctx.fillText(title, pL + 3, py + 7);
      // Counted from the left edge of the screen: what was added or closed over the bars in view.
      const inView = (full) => {
        const from = st > 0 ? full[st - 1] : 0;
        return full.slice(st, end).map((val) => val - from);
      };
      if (xhI >= 0) {
        const at = ind.split
          ? activeEx.map((ex) => `${EX_SHORT[ex]} ${fSignedN(inView(getNetLS(ext1m, all, mode, ex))[xhI])}`).join('  ')
          : fSignedN(inView(getNetLS(ext1m, all, mode))[xhI]);
        ctx.fillStyle = chartTheme.crosshairLabelText;
        ctx.fillText(at, pL + 9 + ctx.measureText(title).width, py + 7);
      }

      ctx.save();
      ctx.beginPath();
      ctx.rect(pL, dT, indClipW, pH);
      ctx.clip();

      if (ind.split) {
        const series = [];
        for (const ex of activeEx) {
          const vals = inView(getNetLS(ext1m, all, mode, ex));
          const { toY: ty, last: lst } = linePanelScale(vals, dT, pH);
          let ly = Math.max(dT + 8, Math.min(dT + pH - 2, ty(lst) + 3));
          series.push({ ex, vals, ly });
        }
        const fixed = staggerEndLabelYs(
          series.map((r) => r.ly),
          dT,
          pH
        );
        for (let i = 0; i < series.length; i++) {
          const m = series[i];
          drawLine(
            ctx,
            m.vals,
            dT,
            pH,
            pL,
            xRight,
            toX,
            EX_COLORS[m.ex] || chartTheme.splitMuted,
            'transparent',
            0.75,
            EX_SHORT[m.ex] || m.ex,
            fixed[i]
          );
        }
      } else {
        const vals = inView(getNetLS(ext1m, all, mode));
        drawLine(ctx, vals, dT, pH, pL, xRight, toX, col, fill, 0.8);
      }
      ctx.restore();
    }

    if (s === 'uplongs' || s === 'upshorts') {
      const isLong = s === 'uplongs';
      const col = isLong ? GLOW : EMBER;
      // The share of the market's open interest the tracked wallets hold on this side.
      const cov = upnl.sym === sym && upnl.coverage ? upnl.coverage[isLong ? 'long' : 'short'] : null;
      const label = (isLong ? 'LONGS uPNL · HL' : 'SHORTS uPNL · HL') + (cov != null ? ` · ${Math.round(cov * 100)}% OF OI` : '');
      const full = getUpnlVals(all)[isLong ? 'long' : 'short'];
      ctx.fillStyle = col;
      ctx.font = "600 9px -apple-system,BlinkMacSystemFont,'Segoe UI','Trebuchet MS',Roboto,Ubuntu,sans-serif";
      ctx.textAlign = 'left';
      ctx.fillText(label, pL + 3, py + 7);
      const labelW = ctx.measureText(label).width;
      if (xhI >= 0 && Number.isFinite(full[st + xhI])) {
        ctx.fillStyle = chartTheme.crosshairLabelText;
        ctx.fillText(fSignedN(full[st + xhI]), pL + 9 + labelW, py + 7);
      }
      const vals = full.slice(st, end);
      // Bars older than the first recorded value have none: the line starts where the data does.
      const first = vals.findIndex(Number.isFinite);
      if (first >= 0) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(pL, dT, indClipW, pH);
        ctx.clip();
        drawLine(
          ctx,
          vals.slice(first),
          dT,
          pH,
          pL,
          xRight,
          (i) => toX(i + first),
          col,
          isLong ? chartTheme.longFill : chartTheme.shortFill,
          0.8
        );
        ctx.restore();
      } else {
        ctx.fillStyle = chartTheme.gridText;
        ctx.font = "10px -apple-system,BlinkMacSystemFont,'Segoe UI','Trebuchet MS',Roboto,Ubuntu,sans-serif";
        ctx.fillText(upnl.sym !== sym ? 'Loading…' : upnlNote(upnl), pL + 9 + labelW, py + 7);
      }
    }

    if (s === 'oi') {
      const disp = getOIDisp(ext1m, all);
      // The feed is in coins: value each bar at its close. The panel shows the change since the left edge.
      const inUsd = (rows) =>
        rows.slice(st, end).map((b, i) => {
          const px = shown[i].c;
          return { oiO: b.oiO * px, oiH: b.oiH * px, oiL: b.oiL * px, oiC: b.oiC * px, oi: b.oiC * px };
        });
      const oiAgg = inUsd(disp.agg);
      const oiBase = oiAgg[0]?.oiO ?? 0;
      ctx.fillStyle = chartTheme.oiLine;
      ctx.font = "600 9px -apple-system,BlinkMacSystemFont,'Segoe UI','Trebuchet MS',Roboto,Ubuntu,sans-serif";
      ctx.textAlign = 'left';
      ctx.fillText('OPEN INTEREST $', pL + 3, py + 7);
      ctx.save();
      ctx.beginPath();
      ctx.rect(pL, dT, indClipW, pH);
      ctx.clip();
      if (ind.split) {
        const series = [];
        for (const ex of activeEx) {
          const exOi = inUsd(disp.perEx[ex]);
          const col = EX_COLORS[ex] || chartTheme.splitMuted;
          series.push({ exOi, ex, col });
        }
        const nex = series.length;
        const obW = Math.max(1, Math.min(bW * 0.55, cw / Math.max(nex + 1.2, 2)));
        const owk = Math.max(1, Math.min(obW * 0.22, 2.1));
        for (let ei = 0; ei < series.length; ei++) {
          const m = series[ei];
          const xOff = (ei - (nex - 1) / 2) * Math.min(9, cw * 0.11);
          const toXEx = (i) => toX(i) + xOff;
          drawOiCandlesPanel(
            ctx,
            m.exOi,
            dT,
            pH,
            pL,
            xRight,
            toXEx,
            obW,
            owk,
            m.exOi[0]?.oiO ?? 0,
            {
              wickBull: m.col,
              wickBear: m.col,
              bull: m.col,
              bear: chartTheme.bear,
              bodyLine: m.col,
              bearBorder: chartTheme.bearBorder,
            },
            '',
            undefined,
            ei === nex - 1,
            undefined,
            false
          );
        }
      } else {
        const scale = drawOiCandlesPanel(ctx, oiAgg, dT, pH, pL, xRight, toX, bW, wkW, oiBase, null, '', undefined, true, undefined, true);
        if (scale) oiPanelHud = { dT, pH, base: oiBase, hi: scale.hi, lo: scale.lo, agg: oiAgg };
      }
      ctx.restore();
    }

    if (s === 'osc' && oscFull) {
      ctx.fillStyle = chartTheme.oscLine;
      ctx.font = "600 9px -apple-system,BlinkMacSystemFont,'Segoe UI','Trebuchet MS',Roboto,Ubuntu,sans-serif";
      ctx.textAlign = 'left';
      ctx.fillText('PCT', pL + 3, py + 7);
      if (xhI >= 0 && Number.isFinite(oscFull[st + xhI])) {
        ctx.fillStyle = chartTheme.crosshairLabelText;
        ctx.fillText(oscFull[st + xhI].toFixed(0), pL + 30, py + 7);
      }
      const oscVals = [];
      const p95Vals = [];
      for (let i = 0; i < shown.length; i++) {
        const gi = st + i;
        oscVals.push(oscFull[gi]);
        p95Vals.push(oscCache.p95[gi]);
      }
      ctx.save();
      ctx.beginPath();
      ctx.rect(pL, dT, indClipW, pH);
      ctx.clip();
      drawOscPanel(ctx, oscVals, p95Vals, dT, pH, pL, xRight, toX);
      ctx.restore();
    }

    if (s === 'hdnet') {
      const net = getCohortNet(all);
      // Positions are only tracked for about a week; before that the line would be a guess.
      const from = Date.now() - COHORT_NET_DAYS * 86400000;
      let i0 = 0;
      while (i0 < shown.length - 1 && shown[i0].t + tf * 1000 < from) i0++;
      let mx = 1;
      for (let i = i0; i < shown.length; i++) mx = Math.max(mx, Math.abs(net.win[st + i]), Math.abs(net.lose[st + i]));
      const half = pH / 2 - 2;
      const yv = (val) => dT + pH / 2 - (val / mx) * half;
      const at = st + (xhI >= i0 ? xhI : shown.length - 1);
      ctx.font = "600 9px -apple-system,BlinkMacSystemFont,'Segoe UI','Trebuchet MS',Roboto,Ubuntu,sans-serif";
      ctx.textAlign = 'left';
      let lx = pL + 3;
      for (const [text, col] of [
        ['COHORT NET ≥$100K', chartTheme.gridText],
        [`Winners ${fSignedN(net.win[at])}`, COHORT_WIN],
        [`Losers ${fSignedN(net.lose[at])}`, COHORT_LOSE],
      ]) {
        ctx.fillStyle = col;
        ctx.fillText(text, lx, py + 7);
        lx += ctx.measureText(text).width + 10;
      }
      ctx.save();
      ctx.beginPath();
      ctx.rect(pL, dT, xRight - pL, pH);
      ctx.clip();
      ctx.strokeStyle = chartTheme.gridText;
      ctx.globalAlpha = 0.55;
      ctx.lineWidth = 0.5;
      ctx.beginPath();
      ctx.moveTo(pL, yv(0));
      ctx.lineTo(xRight, yv(0));
      ctx.stroke();
      ctx.globalAlpha = 1;
      ctx.lineWidth = 1.4;
      ctx.lineJoin = 'round';
      for (const [vals, col] of [
        [net.lose, COHORT_LOSE],
        [net.win, COHORT_WIN],
      ]) {
        ctx.strokeStyle = col;
        ctx.beginPath();
        for (let i = i0; i < shown.length; i++) {
          const y = yv(vals[st + i]);
          if (i === i0) ctx.moveTo(toX(i), y);
          else {
            // A position opens or closes at once: step, do not slope.
            ctx.lineTo(toX(i), yv(vals[st + i - 1]));
            ctx.lineTo(toX(i), y);
          }
        }
        ctx.stroke();
      }
      ctx.restore();
      ctx.fillStyle = chartTheme.gridText;
      ctx.font = "9px -apple-system,BlinkMacSystemFont,'Segoe UI','Trebuchet MS',Roboto,Ubuntu,sans-serif";
      ctx.textAlign = 'left';
      if (pH > 26) {
        ctx.fillText(fSignedN(mx), xRight + 3, dT + 8);
        ctx.fillText(fSignedN(-mx), xRight + 3, dT + pH - 1);
      }
    }

    py += rowH + gap;
    if (idx < subs.length - 1) panelDividersY.push(py - gap / 2);
  }

  lastLayout = {
    ohlcTop: pT,
    ohlcBottom: pT + ohlcH,
    pL,
    xRight,
    priceOhlcH: ohlcH,
    panelDividers: panelDividersY,
    indBody,
    subsLen: subs.length,
    plot: { all, st, cw, shift: plotShiftX, hi, pRn, yOf: toY, pOf: toP },
    oiPanel: oiPanelHud,
  };

  if (showXH && !isDrag && mouseX >= pL && mouseX <= xRight) {
    ctx.strokeStyle = chartTheme.crosshair;
    ctx.lineWidth = 0.5;
    ctx.beginPath();
    ctx.moveTo(mouseX, pT);
    ctx.lineTo(mouseX, H - pB);
    ctx.stroke();
    if (mouseY >= pT && mouseY <= pT + ohlcH) {
      ctx.beginPath();
      ctx.moveTo(pL, mouseY);
      ctx.lineTo(xRight, mouseY);
      ctx.stroke();
      const poh = lastLayout.priceOhlcH;
      if (mouseY <= pT + poh) {
        const pr = toP(mouseY);
        if (ind.hdliq && hyperdashLiqs.length) {
          const pLo = toP(mouseY + 4);
          const pHi = toP(mouseY - 4);
          let w = 0;
          let l = 0;
          for (const q of hyperdashLiqs)
            if (q.px >= pLo && q.px <= pHi) {
              if (q.cohort === 'very_profitable') w += q.usd;
              else l += q.usd;
            }
          if (w || l) {
            const txt = `Liquidations here  winners $${fN(w)}  losers $${fN(l)}`;
            ctx.font = "600 10px -apple-system,BlinkMacSystemFont,'Segoe UI','Trebuchet MS',Roboto,Ubuntu,sans-serif";
            const tw = ctx.measureText(txt).width + 10;
            ctx.fillStyle = chartTheme.hudBg;
            ctx.fillRect(xRight - tw - 4, mouseY - 19, tw, 15);
            ctx.fillStyle = chartTheme.hudText;
            ctx.textAlign = 'left';
            ctx.fillText(txt, xRight - tw + 1, mouseY - 8);
          }
        }
        ctx.fillStyle = chartTheme.crosshairLabelBg;
        ctx.fillRect(xRight, mouseY - 7, pR, 14);
        ctx.fillStyle = chartTheme.crosshairLabelText;
        ctx.font = "10px -apple-system,BlinkMacSystemFont,'Segoe UI','Trebuchet MS',Roboto,Ubuntu,sans-serif";
        ctx.textAlign = 'left';
        ctx.fillText(fP(pr), xRight + 3, mouseY + 3);
      }
    }
    const opHud = lastLayout.oiPanel;
    if (
      opHud &&
      ind.oi &&
      mouseY >= opHud.dT &&
      mouseY <= opHud.dT + opHud.pH &&
      mouseX >= pL &&
      mouseX <= xRight
    ) {
      ctx.beginPath();
      ctx.moveTo(pL, mouseY);
      ctx.lineTo(xRight, mouseY);
      ctx.stroke();
      const t = (mouseY - opHud.dT) / opHud.pH;
      const vDelta = opHud.hi - t * (opHud.hi - opHud.lo);
      const vAbs = vDelta + opHud.base;
      ctx.fillStyle = chartTheme.crosshairLabelBg;
      ctx.fillRect(xRight, mouseY - 7, pR, 14);
      ctx.fillStyle = chartTheme.crosshairLabelText;
      ctx.font = "10px -apple-system,BlinkMacSystemFont,'Segoe UI','Trebuchet MS',Roboto,Ubuntu,sans-serif";
      ctx.textAlign = 'left';
      ctx.fillText(`$${fN(vAbs)}`, xRight + 3, mouseY + 3);
    }
    const ci = Math.floor((mouseX - pL - plotShiftX) / cw);
    if (ci >= 0 && ci < shown.length) {
      const d = new Date(shown[ci].t);
      const dayTxt = `${d.getMonth() + 1}/${d.getDate()}`;
      const tl = tf >= 86400 ? `${dayTxt}/${String(d.getFullYear()).slice(2)}` : tf >= 900 ? `${dayTxt} ${fmtHM(d)}` : fmtHM(d);
      ctx.font = "10px -apple-system,BlinkMacSystemFont,'Segoe UI','Trebuchet MS',Roboto,Ubuntu,sans-serif";
      const tw2 = ctx.measureText(tl).width + 6;
      ctx.fillStyle = chartTheme.crosshairLabelBg;
      const tlX = Math.max(pL + tw2 / 2, Math.min(W - tw2 / 2, mouseX));
      ctx.fillRect(tlX - tw2 / 2, H - pB, tw2, 14);
      ctx.fillStyle = chartTheme.crosshairLabelText;
      ctx.font = "10px -apple-system,BlinkMacSystemFont,'Segoe UI','Trebuchet MS',Roboto,Ubuntu,sans-serif";
      ctx.textAlign = 'center';
      ctx.fillText(tl, tlX, H - pB + 11);
      const c = shown[ci];
      ctx.font = "10px -apple-system,BlinkMacSystemFont,'Segoe UI','Trebuchet MS',Roboto,Ubuntu,sans-serif";
      ctx.textAlign = 'left';
      const pct = c.o ? ((c.c - c.o) / c.o) * 100 : 0;
      const info = `O ${fP(c.o)} H ${fP(c.h)} L ${fP(c.l)} C ${fP(c.c)} ${fmtChg(pct)}`;
      let oiHud = '';
      const opX = lastLayout.oiPanel;
      if (
        opX &&
        ind.oi &&
        mouseY >= opX.dT &&
        mouseY <= opX.dT + opX.pH
      ) {
        const ob = opX.agg[ci];
        if (ob) {
          const dBody = ob.oiC - ob.oiO;
          oiHud = `OI $  O ${fN(ob.oiO)} H ${fN(ob.oiH)} L ${fN(ob.oiL)} C ${fN(ob.oiC)}  ${fSignedN(dBody)} this bar  ${fSignedN(ob.oiC - opX.base)} in view`;
        }
      }
      const iw = Math.max(
        ctx.measureText(info).width + 8,
        oiHud ? ctx.measureText(oiHud).width + 8 : 0
      );
      const ih = oiHud ? 29 : 15;
      ctx.fillStyle = chartTheme.hudBg;
      ctx.fillRect(pL + 2, pT, iw, ih);
      ctx.fillStyle = chartTheme.hudText;
      ctx.fillText(info, pL + 6, pT + 11);
      if (oiHud) ctx.fillText(oiHud, pL + 6, pT + 25);
    }
  }

  drawings.paint(ctx);
}

/** Timeframe the loaded rows were fetched for, and where each row resolution starts (oldest first). */
let loadedTf = 60;
let segments = [];

/** Rows coarser than the timeframe cannot be shown on it (a 1h row is not a 1m candle). */
function dropCoarserThanTf() {
  if (tf >= loadedTf) return;
  const i = segments.findIndex((s) => s.res <= tf);
  loadedTf = tf;
  if (i <= 0) return;
  const from = segments[i].t;
  segments = segments.slice(i);
  bars1m = bars1m.filter((b) => b.t >= from);
  for (const ex of Object.keys(oiRaw)) oiRaw[ex] = oiRaw[ex].filter((r) => r.t * 1000 >= from);
}

let chartReq = 0;
/** Fetch and swap in chart data. Resolves false if a newer request replaced this one. */
async function fetchChartData() {
  const req = ++chartReq;
  const reqTf = tf;
  const q = new URLSearchParams({ symbol: sym, tf: String(reqTf), perVenueOi: ind.split ? '1' : '0' });
  if (!ind.split) q.set('venues', KNOWN_EX.filter((x) => exOn.has(x)).join(','));
  const res = await fetch(`/api/chart?${q}`);
  if (req !== chartReq) return false;
  if (res.status === 401) location.reload(); // login expired: the server answers with the login page
  if (!res.ok) throw new Error(String(res.status));
  const data = await res.json();
  if (req !== chartReq) return false;
  // Minutes drawn from live prices that the data feed has not published yet stay on the chart.
  const fresh = data.bars || [];
  const lastFresh = fresh.length ? fresh[fresh.length - 1].t : -Infinity;
  const held = bars1m.filter((b) => b.t > lastFresh && b.t > Date.now() - 5 * 60_000);
  bars1m = held.length ? fresh.concat(held) : fresh;
  oiRaw = data.oiByEx || {};
  segments = data.segments || [];
  loadedTf = reqTf;
  if (bars1m.length > 0 && !(curBar && curBar.t >= bars1m[bars1m.length - 1].t)) lastP = bars1m[bars1m.length - 1].c;
  invalidateOICaches();
  return true;
}

/** Re-pull bars + OI and keep the current view (the socket only updates price). */
async function reloadChartData(quiet = false) {
  if (!chartHistoryLoaded) return loadChart();
  try {
    if (!(await fetchChartData())) return;
    fitVis();
    if (lastP != null) patchSidebarLivePrice(sym, lastP);
    updSB();
    scheduleRedraw();
    void refreshUpnl();
  } catch (e) {
    console.warn('chart refresh', e);
    if (!quiet) toast('Could not load chart data');
  }
}

function refreshChartSilent() {
  if (document.visibilityState !== 'visible') return;
  void reloadChartData(true);
  if (compareSym) void loadCompare();
}

function ensureLiveWs() {
  if (document.visibilityState !== 'visible') return;
  if (!ws || ws.readyState === WebSocket.CLOSED) connectWS();
}

async function loadChart() {
  chartHistoryLoaded = false;
  scheduleRedraw();
  try {
    if (!(await fetchChartData())) return; // another market or timeframe was picked meanwhile
  } catch (e) {
    console.error(e);
    toast('Could not load chart data');
  }
  chartHistoryLoaded = true;
  invalidateOICaches();
  fitVis();
  if (bars1m.length > 0 && lastP != null) patchSidebarLivePrice(sym, lastP);
  updSB();
  scheduleRedraw();
  void refreshUpnl();
}

async function switchSym(s) {
  if (s === sym && bars1m.length) return;
  stopGlide();
  showXH = false;
  bars1m = [];
  oiRaw = {};
  curBar = null;
  lastP = null;
  plotShiftX = 0;
  scrollOff = 0;
  autoScr = true;
  vis = targetVis = defaultVis();
  invalidateOICaches();
  sym = s;
  mirrorlyTipPinned = false;
  mirrorlyTipPinnedKey = '';
  hideMirrorlyTip();
  newsTipPinned = false;
  newsTipPinnedKey = '';
  hideNewsTip();
  tapeWallsLoadedKey = '';
  tapeWallsSegments = [];
  tapeWallsFetchGen++;
  if (tapeWallsDeb) {
    clearTimeout(tapeWallsDeb);
    tapeWallsDeb = null;
  }
  priceYZoom = 1;
  priceZoomDrag = null;
  hyperdashRows = [];
  hyperdashUntimed = [];
  mirrorlyRows = [];
  renderPositions();
  hyperdashBook = [];
  hyperdashNetHistory = [];
  hyperdashLiqs = [];
  if (compareSym === s) setCompare('');
  else if (compareSym) compareBars = [];
  $pl.textContent = symPair(s);
  updHeaderQuote();
  document.title = DOC_TITLE_PAIR($pl.textContent);
  hlT(s);
  resub();
  await loadChart();
  if (ind.mirrorly) void refreshMirrorly();
  void refreshHyperdash();
  if (compareSym) void loadCompare();
  updSB();
  scheduleSaveUiConfig();
}

let tickers = [];
let tF = '';
let tSort = 'vol';

const UI_CONFIG_KEY = 'heatrip-ui-v1';

function saveUiConfig() {
  try {
    const payload = {
      ind: { ...ind },
      indV: IND_DEFAULTS_VERSION,
      exOn: [...exOn].sort(),
      tf,
      sym,
      vis,
      targetVis,
      ohlcFrac,
      priceYZoom,
      logScale,
      xCol,
      compareSym,
      panelFracs: [...panelFracs],
      tSort,
      kind,
      tF,
    };
    localStorage.setItem(UI_CONFIG_KEY, JSON.stringify(payload));
  } catch (_e) {
    /* quota / private mode */
  }
}

let saveUiTimer = null;
function scheduleSaveUiConfig() {
  if (saveUiTimer) clearTimeout(saveUiTimer);
  saveUiTimer = setTimeout(() => {
    saveUiTimer = null;
    saveUiConfig();
  }, 200);
}

function loadUiConfig() {
  try {
    const raw = localStorage.getItem(UI_CONFIG_KEY);
    if (!raw) return;
    const c = JSON.parse(raw);
    if (!c || typeof c !== 'object') return;
    if (c.indV === IND_DEFAULTS_VERSION && c.ind && typeof c.ind === 'object') {
      for (const key of Object.keys(ind)) {
        if (typeof c.ind[key] === 'boolean') ind[key] = c.ind[key];
      }
    }
    if (Array.isArray(c.exOn) && c.exOn.length > 0) {
      const next = new Set();
      for (const x of c.exOn) {
        if (KNOWN_EX.includes(x)) next.add(x);
      }
      if (next.size > 0) {
        exOn.clear();
        for (const x of next) exOn.add(x);
      }
    }
    if (TIMEFRAMES.includes(c.tf)) tf = c.tf;
    if (typeof c.sym === 'string' && /^([A-Za-z0-9]+USDT|[a-z]+:[A-Za-z0-9]+)$/.test(c.sym)) sym = c.sym;
    if (typeof c.vis === 'number' && c.vis >= 10 && c.vis <= MAX_BARS) {
      vis = c.vis | 0;
      targetVis =
        typeof c.targetVis === 'number'
          ? Math.min(MAX_BARS, Math.max(10, c.targetVis | 0))
          : vis;
      // 1000 was the default on every screen; on phones that is unreadable.
      if (vis === 1000) vis = targetVis = defaultVis();
    }
    if (
      typeof c.ohlcFrac === 'number' &&
      c.ohlcFrac >= OHLC_FRAC_MIN &&
      c.ohlcFrac <= OHLC_FRAC_MAX
    )
      ohlcFrac = c.ohlcFrac;
    if (
      typeof c.priceYZoom === 'number' &&
      Number.isFinite(c.priceYZoom) &&
      c.priceYZoom >= PRICE_Y_ZOOM_MIN &&
      c.priceYZoom <= PRICE_Y_ZOOM_MAX
    )
      priceYZoom = c.priceYZoom;
    logScale = c.logScale === true;
    if (Array.isArray(c.panelFracs)) {
      const ok = c.panelFracs.filter((n) => typeof n === 'number' && n > 0 && Number.isFinite(n));
      if (ok.length > 0) panelFracs = ok;
    }
    if (['list', 'vol', 'chg', 'alpha', 'hd', 'x'].includes(c.tSort)) tSort = c.tSort;
    if (X_COLS[c.xCol]) xCol = c.xCol;
    if (typeof c.compareSym === 'string' && /^([A-Za-z0-9]+USDT|[a-z]+:[A-Za-z0-9]+)$/.test(c.compareSym)) compareSym = c.compareSym;
    if (c.kind === '@crypto' || c.kind === '@stocks') kind = c.kind;
    if (typeof c.tF === 'string' && c.tF.length <= 160) tF = c.tF;
    if (ind.split) {
      exOn.delete('deribit');
    }
  } catch (_e) {
    /* corrupt */
  }
}

function syncToolbarFromState() {
  document.querySelectorAll('input[data-ind]').forEach((inp) => {
    const k = inp.dataset.ind;
    if (ind[k] !== undefined) inp.checked = !!ind[k];
  });
  document.querySelectorAll('[data-ex]').forEach((b) => b.classList.toggle('on', exOn.has(b.dataset.ex)));
  document.querySelectorAll('[data-tf]').forEach((b) => b.classList.toggle('on', Number(b.dataset.tf) === tf));
  const sortRoot = document.getElementById('sort-exg');
  if (sortRoot) {
    sortRoot.querySelectorAll('[data-tsort]').forEach((b) =>
      b.classList.toggle('on', b.dataset.tsort === tSort),
    );
  }
  if (tSort === 'list' && !activeList()) tSort = 'vol';
  renderListPicker();
  const si = document.getElementById('si');
  if (si) si.value = tF;
  if ($pl) {
    $pl.textContent = symPair(sym);
    document.title = DOC_TITLE_PAIR($pl.textContent);
  }
  syncVisLabel();
  syncLogBtn();
  syncXCol();
  const $cmp = $('cmp-in');
  if ($cmp) $cmp.value = compareSym ? symName(compareSym) : '';
  $('cmp-clear').hidden = !compareSym;
  $('cohort-alerts').checked = cohortAlerts.on;
  $('cohort-alert-min').value = String(cohortAlerts.minUsd);
}
/** Compare box: a ticker typed or picked from the list of markets. */
function fillCompareList() {
  const $dl = $('cmp-list');
  if (!$dl || $dl.childElementCount === tickers.length) return;
  $dl.replaceChildren(...tickers.map((t) => new Option(symText(t.symbol), symName(t.symbol))));
}
$('cmp-in')?.addEventListener('focus', fillCompareList);
$('cmp-in')?.addEventListener('change', (e) => {
  const q = e.target.value.trim().toUpperCase();
  if (!q) return setCompare('');
  const hit =
    tickers.find((t) => symName(t.symbol).toUpperCase() === q && !isStock(t.symbol)) ??
    tickers.find((t) => symName(t.symbol).toUpperCase() === q) ??
    tickers.find((t) => symName(t.symbol).toUpperCase().startsWith(q));
  if (!hit) {
    toast(`No market called ${q}`);
    e.target.value = compareSym ? symName(compareSym) : '';
    return;
  }
  if (hit.symbol === sym) toast('That is the market on the chart');
  setCompare(hit.symbol);
});
$('cmp-clear')?.addEventListener('click', () => setCompare(''));
function saveCohortAlerts() {
  try {
    localStorage.setItem(COHORT_ALERT_KEY, JSON.stringify(cohortAlerts));
  } catch (_e) {
    /* lasts until the page closes */
  }
}
$('cohort-alerts')?.addEventListener('change', (e) => {
  cohortAlerts.on = e.target.checked;
  if (cohortAlerts.on) {
    armAlertOutputs();
    void refreshHdNet();
    void refreshHyperdash();
  }
  saveCohortAlerts();
});
$('cohort-alert-min')?.addEventListener('change', (e) => {
  cohortAlerts.minUsd = Number(e.target.value) || 1_000_000;
  saveCohortAlerts();
});
function syncLogBtn() {
  const b = $('log-btn');
  if (!b) return;
  b.classList.toggle('on', logScale);
  b.setAttribute('aria-pressed', logScale ? 'true' : 'false');
}
$('log-btn')?.addEventListener('click', () => {
  logScale = !logScale;
  syncLogBtn();
  scheduleSaveUiConfig();
  scheduleRedraw();
});
async function fetchT() {
  try {
    const r = await fetch('/api/tickers', { cache: 'no-store' });
    if (!r.ok) throw new Error(String(r.status));
    const j = await r.json();
    if (!Array.isArray(j)) throw new Error('tickers');
    tickers = j;
    for (const s of new Set(allAlerts().map((a) => a.sym))) {
      const p = parseFloat(tickers.find((t) => t.symbol === s)?.lastPrice);
      if (p > 0) fireAlerts(takeCrossed(s, p));
    }
    renT();
  } catch (e) {}
}
function orderedFl(list) {
  const a = [...list];
  if (tSort === 'alpha') a.sort((x, y) => symName(x.symbol).localeCompare(symName(y.symbol)));
  else if (tSort === 'chg')
    a.sort((x, y) => parseFloat(y.priceChangePercent) - parseFloat(x.priceChangePercent));
  // Biggest disagreement between the cohorts first, whichever way round it is.
  else if (tSort === 'hd') a.sort((x, y) => Math.abs(hdSplit(y.symbol)) - Math.abs(hdSplit(x.symbol)));
  else if (tSort === 'x') {
    // Markets without the figure go last, whichever way the column is sorted.
    const val = (t) => (Number.isFinite(xVal(t)) ? xVal(t) : tDir * -Infinity);
    a.sort((x, y) => val(y) - val(x));
  }
  else a.sort((x, y) => parseFloat(y.quoteVolume) - parseFloat(x.quoteVolume));
  if (tDir < 0) a.reverse();
  return a;
}
/** Star button: add to or remove from the open watchlist (or the one used last). */
function toggleStar(s) {
  const l = targetList() ?? createList('Watchlist');
  const before = [...l.syms];
  const added = toggleInList(l.id, s);
  const msg = `${isSection(s) ? `Section ${s.slice(3)}` : symText(s)} ${added ? 'added to' : 'removed from'} ${l.name}`;
  if (added) toast(msg);
  else
    toast(msg, 6000, () => {
      updateList(l.id, { syms: before });
      renderListPicker();
      renT(true);
    });
  renderListPicker();
  renT(!added && !!activeList());
}

const rowEls = new Map();
let listOrder = '';
/** 1 = the sort's usual direction, -1 = reversed (tap the active sort button again). */
let tDir = 1;
const isSection = (s) => s.startsWith('###');
const secEls = new Map();
/** Built-in filter when no watchlist is open: '' (all), '@crypto' or '@stocks'. */
let kind = '';
/** Row being dragged in a watchlist. */
let rowDrag = null;
let draggedAt = -1e9;
/** While the list is being touched, scrolled or pointed at, rows keep their place so taps land. */
let listBusyUntil = 0;
for (const ev of ['pointerdown', 'pointermove', 'touchmove', 'scroll', 'wheel'])
  $tl.addEventListener(ev, () => (listBusyUntil = performance.now() + 1500), { passive: true });

function setText(el, s) {
  if (el.textContent !== s) el.textContent = s;
}

function makeRow(symbol) {
  const row = document.createElement('div');
  row.className = 'ti-row';
  row.tabIndex = -1;
  row.setAttribute('role', 'button');
  row.dataset.sym = symbol;
  row.title = symbol;
  const fav = document.createElement('button');
  fav.type = 'button';
  fav.className = 'ti-fav';
  fav.tabIndex = -1;
  fav.textContent = '★';
  const grip = document.createElement('span');
  grip.className = 'ti-grip';
  grip.textContent = '⠿';
  grip.setAttribute('aria-hidden', 'true');
  row.append(grip, fav);
  const [name, price, abs, chg] = ['ti-sym', 'ti-price', 'ti-abs', 'ti-ch'].map((c) => {
    const s = document.createElement('span');
    s.className = c;
    row.append(s);
    return s;
  });
  const logo = document.createElement('span');
  logo.className = 'ti-logo';
  logo.textContent = symName(symbol).replace(/^1000/, '').slice(0, 1);
  logo.style.setProperty('--h', String(hueOf(symName(symbol))));
  const img = new Image();
  img.alt = '';
  img.loading = 'lazy';
  img.decoding = 'async';
  img.referrerPolicy = 'no-referrer';
  // Hyperliquid's coin art; a coin it does not have keeps the letter.
  // Kept in the row (invisible) so the browser only fetches it when the row scrolls near the screen.
  img.addEventListener('load', () => logo.classList.add('has-img'));
  logo.append(img);
  img.src = `https://app.hyperliquid.xyz/coins/${encodeURIComponent(isStock(symbol) ? symbol : symName(symbol).replace(/^1000/, 'k'))}.svg`;
  const label = document.createElement('span');
  label.className = 'ti-name';
  label.textContent = symName(symbol);
  name.append(logo, label);
  if (isStock(symbol)) {
    const tag = document.createElement('small');
    tag.textContent = symDex(symbol);
    name.append(tag);
  }
  const hd = document.createElement('i');
  hd.className = 'ti-hd';
  hd.hidden = true;
  name.append(hd);
  return { row, price, abs, chg, fav, hd };
}

function hueOf(str) {
  let h = 0;
  for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) | 0;
  return Math.abs(h) % 360;
}

/** The market list's extra column: the day's price change, or a Hyperliquid figure. */
const X_COLS = {
  abs: { head: 'Chg', title: 'Price change over 24h' },
  fr: { head: 'Fund/h', title: 'Hyperliquid funding rate per hour. Positive: longs pay shorts.' },
  oi1h: { head: 'OI 1h', title: 'Change in Hyperliquid open interest over the last hour' },
  oi24h: { head: 'OI 24h', title: 'Change in Hyperliquid open interest over the last 24 hours' },
  oiUsd: { head: 'OI', title: 'Hyperliquid open interest in USD' },
};
let xCol = 'abs';
function xVal(t) {
  if (xCol === 'abs') {
    const ch = parseFloat(t.priceChangePercent);
    const last = parseFloat(t.lastPrice);
    return last - last / (1 + ch / 100);
  }
  const v = t[xCol];
  return v == null ? NaN : Number(v);
}
function xText(t, v) {
  if (!Number.isFinite(v)) return '—';
  if (xCol === 'abs') return fmtAbsChg(v, parseFloat(t.lastPrice));
  if (xCol === 'fr') return `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(4)}%`;
  if (xCol === 'oiUsd') return `$${fN(v)}`;
  return `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(Math.abs(v) >= 100 ? 0 : 1)}%`;
}
function syncXCol() {
  const $x = $('x-col');
  if (!$x) return;
  $x.value = xCol;
  $x.title = X_COLS[xCol].title;
  $('ti-head')?.querySelectorAll('[data-hsort]').forEach((b) => {
    const on = b.dataset.hsort === tSort;
    b.dataset.dir = on ? (tDir < 0 ? 'up' : 'down') : '';
  });
  $('tp').classList.toggle('sort-x', tSort === 'x');
}

/** Signed price change with the precision the price itself is shown at. */
function fmtAbsChg(d, price) {
  const a = Math.abs(d);
  const txt = price >= 1000 ? a.toFixed(2) : price >= 1 ? a.toFixed(price >= 100 ? 2 : 3) : a.toPrecision(2);
  return `${d < 0 ? '−' : '+'}${txt}`;
}

function makeSection(key) {
  const row = document.createElement('div');
  row.className = 'ti-sec';
  row.tabIndex = -1;
  row.dataset.sym = key;
  const grip = document.createElement('span');
  grip.className = 'ti-grip';
  grip.textContent = '⠿';
  grip.setAttribute('aria-hidden', 'true');
  const name = document.createElement('span');
  name.className = 'ti-sec-name';
  name.textContent = key.slice(3);
  const x = document.createElement('button');
  x.type = 'button';
  x.className = 'ti-fav';
  x.tabIndex = -1;
  x.setAttribute('aria-label', `Remove section ${key.slice(3)}`);
  row.append(grip, name, x);
  return row;
}

function fmtChg(ch) {
  return `${ch >= 0 ? '+' : ''}${ch.toFixed(2)}%`;
}

function renT(force = false) {
  const f = tF.trim().toUpperCase();
  // Searching always looks through every market, so it doubles as "add to this list".
  const list = activeList();
  const inList = list && !f;
  let fl;
  let keys;
  if (inList) {
    const bySym = new Map(tickers.map((t) => [t.symbol, t]));
    // Sections stay where they are; sorting applies inside each one.
    fl = [];
    keys = [];
    let group = [];
    const flush = () => {
      if (tSort !== 'list') group = orderedFl(group);
      fl.push(...group);
      keys.push(...group.map((t) => t.symbol));
      group = [];
    };
    for (const s of list.syms) {
      if (isSection(s)) {
        flush();
        keys.push(s);
        if (!secEls.has(s)) secEls.set(s, makeSection(s));
      } else if (bySym.has(s)) group.push(bySym.get(s));
    }
    flush();
  } else if (f) fl = orderedFl(tickers.filter((t) => t.symbol.toUpperCase().includes(f)));
  else fl = orderedFl(kind ? tickers.filter((t) => isStock(t.symbol) === (kind === '@stocks')) : tickers);
  keys ??= fl.map((t) => t.symbol);
  const star = targetList();
  const starred = new Set(star?.syms);
  $tl.classList.toggle('can-drag', !!inList);
  $('keep-order').hidden = !inList || tSort === 'list';
  $tl.classList.toggle('in-list', !!inList); // rows show × (remove) instead of ★
  for (const t of fl) {
    let el = rowEls.get(t.symbol);
    if (!el) rowEls.set(t.symbol, (el = makeRow(t.symbol)));
    const ch = parseFloat(t.priceChangePercent);
    // The open symbol's price comes from the live feed, which is fresher than this snapshot.
    if (t.symbol !== sym || lastP == null) setText(el.price, fP(parseFloat(t.lastPrice)));
    setText(el.chg, fmtChg(ch));
    const xv = xVal(t);
    setText(el.abs, xText(t, xv));
    const xcol = xCol === 'oiUsd' || !Number.isFinite(xv) ? 'var(--muted)' : xv >= 0 ? 'var(--green)' : 'var(--red)';
    if (el.xcol !== xcol) el.abs.style.color = el.xcol = xcol;
    // Cohort badge: winners and losers of $100K+ wallets on opposite sides of this market.
    const net = cohortsOn() ? hdNet[t.symbol] : null;
    const split = net && net[0] && net[1] && Math.sign(net[0]) !== Math.sign(net[1]) ? Math.sign(net[0]) : 0;
    const hdKey = net ? `${split}|${net[0]}|${net[1]}` : '';
    if (el.hdKey !== hdKey) {
      el.hdKey = hdKey;
      el.hd.hidden = !split;
      el.hd.dataset.dir = split > 0 ? 'up' : 'down';
      el.hd.textContent = split > 0 ? '▲' : '▼';
      el.hd.title = net
        ? `Hyperdash cohorts, positions of $100K+: winners net ${fSignedN(net[0])}, losers net ${fSignedN(net[1])}`
        : '';
    }
    const on = starred.has(t.symbol);
    const label = `${on ? 'Remove' : 'Add'} ${symText(t.symbol)} ${on ? 'from' : 'to'} ${star?.name ?? 'Watchlist'}`;
    if (el.label !== label) {
      el.label = label;
      el.fav.setAttribute('aria-pressed', on ? 'true' : 'false');
      el.fav.setAttribute('aria-label', label);
      el.fav.title = label;
    }
    const col = ch >= 0 ? 'var(--green)' : 'var(--red)';
    if (el.col !== col) el.chg.style.color = el.col = col;
    el.row.classList.toggle('active', t.symbol === sym);
    el.row.tabIndex = t.symbol === sym ? 0 : -1;
  }
  const order = keys.join() || `none:${f}:${list?.id ?? kind}`;
  if (order !== listOrder && !rowDrag && (force || !listOrder || performance.now() > listBusyUntil)) {
    listOrder = order;
    const top = $tl.scrollTop;
    $tl.replaceChildren(...keys.map((k) => (isSection(k) ? secEls.get(k) : rowEls.get(k).row)));
    $tl.scrollTop = force ? 0 : top;
    if (!keys.length && tickers.length) {
      const empty = document.createElement('div');
      empty.className = 'ti-empty';
      empty.textContent = f ? `No market matches “${tF.trim()}”` : 'This list is empty. Tap + to add tickers.';
      $tl.append(empty);
    }
  }
  if (sym && lastP != null && Number.isFinite(Number(lastP))) patchSidebarLivePrice(sym, lastP);
  else updHeaderQuote();
}

function updHeaderQuote() {
  const t = tickers.find((x) => x.symbol === sym);
  const p = lastP ?? (t ? parseFloat(t.lastPrice) : null);
  setText($('hdr-price'), p == null ? '' : fP(Number(p)));
  // Live price in the browser tab, so it can be watched from another tab.
  const title = DOC_TITLE_PAIR(p == null ? $pl.textContent : `${fP(Number(p))} ${$pl.textContent}`);
  if (document.title !== title) document.title = title;
  const ch = t ? parseFloat(t.priceChangePercent) : NaN;
  const $c = $('hdr-chg');
  setText($c, Number.isFinite(ch) ? fmtChg(ch) : '');
  $c.style.color = ch >= 0 ? 'var(--green)' : 'var(--red)';
}

/** Keep sidebar row in sync with live trades / forming bar for the active chart symbol. */
function patchSidebarLivePrice(symbol, price) {
  if (!symbol || price == null || !Number.isFinite(Number(price))) return;
  const n = Number(price);
  const t = tickers.find((x) => x.symbol === symbol);
  if (t) t.lastPrice = String(n);
  fireAlerts(takeCrossed(symbol, n));
  const el = rowEls.get(symbol);
  if (el) setText(el.price, fP(n));
  if (symbol === sym) updHeaderQuote();
}

function hlT(s) {
  document.querySelectorAll('.ti-row').forEach((el) => el.classList.toggle('active', el.dataset.sym === s));
}
$tl.addEventListener('click', (e) => {
  if (performance.now() - draggedAt < 300 || e.target.closest('.can-drag .ti-grip')) return;
  const it = e.target.closest('[data-sym]');
  if (it && e.target.closest('.ti-fav')) toggleStar(it.dataset.sym);
  else if (it?.classList.contains('ti-row')) pickMarket(it.dataset.sym);
});

function pickMarket(s) {
  $si.blur();
  setView('chart');
  switchSym(s);
}
$tl.addEventListener('keydown', (e) => {
  const row = e.target.closest('[data-sym]');
  if (!row) return;
  const isRow = row.classList.contains('ti-row');
  if (isRow && (e.key === 'Enter' || e.key === ' ')) pickMarket(row.dataset.sym);
  else if (isRow && e.key === 'f') toggleStar(row.dataset.sym);
  else if (e.key === 'Delete' && $tl.classList.contains('in-list')) {
    const next = row.nextElementSibling ?? row.previousElementSibling;
    toggleStar(row.dataset.sym);
    next?.focus();
  }
  else if (e.altKey && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
    if ($tl.classList.contains('can-drag')) {
      if (e.key === 'ArrowDown') row.nextElementSibling?.after(row);
      else row.previousElementSibling?.before(row);
      saveRowOrder();
      row.focus();
    }
  }
  else if (e.key === 'ArrowDown') (row.nextElementSibling ?? row).focus();
  else if (e.key === 'ArrowUp') (row.previousElementSibling ?? $si).focus();
  else return;
  listBusyUntil = performance.now() + 1500;
  e.preventDefault();
});
// "/" jumps to the market search from anywhere.
document.addEventListener('keydown', (e) => {
  if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.target.closest?.('input, textarea, select, dialog')) return;
  e.preventDefault();
  setView('markets');
  $si.select();
});
cv.addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const mid = pL + plotWidth() / 2;
  if (e.key === 'ArrowLeft') setScrollPos(scrollPos() + vis * 0.1);
  else if (e.key === 'ArrowRight') setScrollPos(Math.max(0, scrollPos() - vis * 0.1));
  else if (e.key === '+' || e.key === '=') zoomVisAnchored(vis / 1.2, mid);
  else if (e.key === '-') zoomVisAnchored(vis * 1.2, mid);
  else if (e.key === '0') resetView();
  else return;
  e.preventDefault();
});
$si.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown') {
    $tl.querySelector('.ti-row')?.focus();
    e.preventDefault();
  }
  if (e.key !== 'Enter') return;
  const first = $tl.querySelector('.ti-row');
  if (first) pickMarket(first.dataset.sym);
});

/** Phones show either the chart or the market list (see #mtabs); wider screens always show both. */
const phoneMq = window.matchMedia('(max-width: 767px)');
function applyView(v) {
  document.body.dataset.view = v;
  document.querySelectorAll('#mtabs [data-goto]').forEach((b) => {
    const on = b.dataset.goto === v;
    b.classList.toggle('on', on);
    if (on) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  });
  if (v === 'markets') {
    unpinTips();
    void fetchT();
  }
}
function setView(v) {
  if (!phoneMq.matches || document.body.dataset.view === v) return;
  applyView(v);
  // The phone's back button should return to the chart, not leave the site.
  if (v === 'markets') history.pushState({ markets: 1 }, '');
  else if (history.state?.markets) history.back();
}
window.addEventListener('popstate', () => applyView(history.state?.markets && phoneMq.matches ? 'markets' : 'chart'));
if (history.state?.markets) history.replaceState(null, '');
$('mtabs').addEventListener('click', (e) => {
  const b = e.target.closest('[data-goto]');
  if (b) setView(b.dataset.goto);
});
$('pair-btn').addEventListener('click', () => {
  if (phoneMq.matches) setView(document.body.dataset.view === 'markets' ? 'chart' : 'markets');
  else $si.select();
});

const $layers = $('layers-dd');
/** Below this width the toolbar has no room for the venue buttons; they move into the indicators menu. */
const narrowMq = window.matchMedia('(max-width: 1179px)');
function placeVenues() {
  if (narrowMq.matches) $layers.querySelector('.layers-panel').append($('venues'));
  else document.querySelector('.toolbar-more').prepend($('venues'));
}
placeVenues();
narrowMq.addEventListener('change', placeVenues);

function closeLayersMenu() {
  $layers.open = false;
}
document.addEventListener('pointerdown', (e) => {
  if ($layers.open && !$layers.contains(e.target)) closeLayersMenu();
});
$layers.addEventListener('click', (e) => {
  if (e.target === $layers) closeLayersMenu(); // phone backdrop
});

const $dlg = $('alerts-dlg');
function renderAlerts() {
  const list = allAlerts();
  $('alert-count').hidden = !list.length;
  $('alert-count').textContent = String(list.length);
  $('alert-btn').setAttribute('aria-label', list.length ? `Price alerts (${list.length} set)` : 'Price alerts');
  $('alerts-list').replaceChildren(
    ...list.map((a) => {
      const li = document.createElement('li');
      const s = document.createElement('span');
      s.textContent = `${symText(a.sym)} ${a.dir === 'up' ? 'rises to' : 'falls to'} ${fP(a.price)}`;
      const x = document.createElement('button');
      x.type = 'button';
      x.className = 'dlg-x';
      x.textContent = '×';
      x.setAttribute('aria-label', `Delete alert: ${s.textContent}`);
      x.addEventListener('click', () => {
        removeAlert(a.sym, a.price);
        renderAlerts();
      });
      li.append(s, x);
      return li;
    }),
  );
  scheduleRedraw();
}
renderAlerts();

function fireAlerts(hits) {
  if (!hits.length) return;
  for (const a of hits) {
    const msg = `${symText(a.sym)} ${a.dir === 'up' ? 'rose to' : 'fell to'} ${fP(a.price)}`;
    toast(`Alert: ${msg}`, 10000);
    ringAlert(msg);
  }
  renderAlerts();
}

$('alert-btn').addEventListener('click', () => {
  renderAlerts();
  $('alert-err').textContent = '';
  $('alert-label').textContent = `Alert me when ${$pl.textContent} reaches`;
  $('alert-price').value = lastP == null ? '' : fP(Number(lastP));
  $dlg.showModal();
  $('alert-price').select();
});
$('alerts-close').addEventListener('click', () => $dlg.close());
$dlg.addEventListener('click', (e) => {
  if (e.target === $dlg) $dlg.close(); // backdrop
});
$('alerts-form').addEventListener('submit', (e) => {
  e.preventDefault();
  armAlertOutputs();
  const err = addAlert(sym, Number($('alert-price').value.trim().replace(',', '.')), Number(lastP ?? NaN));
  $('alert-err').textContent = err;
  if (!err) renderAlerts();
});

let toastTimer = 0;
function toast(msg, ms = 1800, undo = null) {
  const el = $('toast');
  el.textContent = msg;
  if (undo) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = 'Undo';
    b.addEventListener('click', () => {
      el.classList.remove('show');
      undo();
    });
    el.append(b);
  }
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), ms);
}
$si.addEventListener('input', (e) => {
  tF = e.target.value;
  scheduleSaveUiConfig();
  renT(true);
});

/** Watchlists: picker, create/edit dialog, drag to reorder. */
const $pick = $('list-pick');
const KINDS = [['@crypto', 'Crypto'], ['@stocks', 'Stocks, indices, commodities']];
function renderListPicker() {
  const a = activeList();
  $pick.replaceChildren(
    new Option('All markets', ''),
    ...KINDS.map(([id, label]) => new Option(label, id)),
    ...allLists().map((l) => new Option(`${l.name} (${l.syms.filter((s) => !isSection(s)).length})`, l.id)),
    new Option('+ New watchlist…', '@new'),
  );
  $pick.value = a?.id ?? kind;
  $('list-edit').hidden = $('list-add').hidden = !a;
  $('list-new').hidden = !!a;
  $('sort-mine').hidden = !a;
}

function openList(id) {
  kind = KINDS.some(([k]) => k === id) ? id : '';
  selectList(id);
  setSort(activeList() ? 'list' : tSort === 'list' ? 'vol' : tSort);
  tF = $si.value = '';
  renderListPicker();
  renT(true);
}
$pick.addEventListener('change', () => {
  if ($pick.value !== '@new') return openList($pick.value);
  renderListPicker(); // put the selection back
  openListDialog(null);
});
onListsChanged(() => {
  renderListPicker();
  renT();
});

const $listDlg = $('list-dlg');
let editingId = '';
/** Changes whenever the dialog opens or closes, so a slow wallet lookup cannot save into another one. */
let listDlgRun = 0;
$listDlg.addEventListener('close', () => {
  listDlgRun++;
  $('list-save').disabled = false;
});
function freeListName(base) {
  let name = base;
  for (let i = 2; nameError(name); i++) name = `${base} ${i}`;
  return name;
}
function openListDialog(list) {
  listDlgRun++;
  editingId = list?.id ?? '';
  $('list-h').textContent = list ? 'Edit watchlist' : 'New watchlist';
  $('list-name').value = list?.name ?? '';
  $('list-syms').value = list ? list.syms.map((s) => (isStock(s) || isSection(s) ? s : symName(s))).join(', ') : '';
  $('list-err').textContent = '';
  $('list-save').textContent = list ? 'Save' : 'Create list';
  $('list-del').hidden = $('list-copy').hidden = !list;
  $('list-del').textContent = 'Delete list';
  $listDlg.showModal();
  $('list-name').focus();
}
$('list-new').addEventListener('click', () => openListDialog(null));
$('list-edit').addEventListener('click', () => openListDialog(activeList()));
$('list-close').addEventListener('click', () => $listDlg.close());
$listDlg.addEventListener('click', (e) => {
  if (e.target === $listDlg) $listDlg.close(); // backdrop
});
$('list-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if ($('list-save').disabled) return;
  const text = $('list-syms').value;
  if (looksLikePrivateKey(text)) {
    $('list-syms').value = '';
    $('list-err').textContent =
      'That looks like a private key, so it was cleared and not sent anywhere. Paste your wallet address (0x and 40 characters).';
    return;
  }
  const { addresses, rest } = takeAddresses(text);
  let name = $('list-name').value;
  if (!name.trim() && addresses.length) name = $('list-name').value = freeListName('Traded');
  const err = nameError(name, editingId);
  $('list-err').textContent = err;
  if (err) return;
  const old = allLists().find((l) => l.id === editingId);
  // Markets already in the list stay known even if they are missing from the current ticker feed.
  const known = new Set([...tickers.map((t) => t.symbol), ...(old?.syms ?? [])]);
  const { found, unknown } = parseSymbols(rest, known);
  let trades = 0;
  if (addresses.length) {
    const run = listDlgRun;
    $('list-save').disabled = true;
    $('list-err').textContent = 'Reading your trades from Hyperliquid…';
    try {
      for (const a of addresses) {
        const r = await tradedCoins(a);
        trades += r.trades;
        for (const c of r.coins) {
          const s = coinToSymbol(c, known);
          if (!s) unknown.push(c);
          else if (!found.includes(s)) found.push(s);
        }
      }
    } catch (err) {
      if (run !== listDlgRun) return;
      $('list-save').disabled = false;
      $('list-err').textContent = err.message?.startsWith('Hyperliquid') ? err.message : 'Could not reach Hyperliquid. Try again.';
      return;
    }
    if (run !== listDlgRun) return; // closed while loading
    $('list-save').disabled = false;
    if (!trades) {
      $('list-err').textContent = 'No perp trades found for that address. Use your main wallet address, not an API wallet.';
      return;
    }
  }
  if (old) updateList(old.id, { name, syms: found });
  const id = old?.id ?? createList(name, found).id;
  $listDlg.close();
  openList(id);
  if (!old && !found.length) openAddDialog();
  const summary = trades ? `Imported from your last ${trades.toLocaleString('en-US')} trades. ` : '';
  if (summary && !unknown.length) toast(summary.trim(), 5000);
  if (unknown.length)
    toast(`${summary}Not on heat.rip, skipped: ${unknown.slice(0, 5).join(', ')}${unknown.length > 5 ? ` and ${unknown.length - 5} more` : ''}`, 6000);
});
$('list-del').addEventListener('click', (e) => {
  // Second tap confirms.
  if (e.currentTarget.textContent === 'Delete list') {
    e.currentTarget.textContent = 'Tap again to delete';
    return;
  }
  deleteList(editingId);
  $listDlg.close();
  openList('');
});
$('list-copy').addEventListener('click', async () => {
  const l = allLists().find((x) => x.id === editingId);
  try {
    await navigator.clipboard.writeText(exportSymbols(l));
    $('list-err').textContent = 'Copied. Paste it into heat.rip on another device, or TradingView (crypto only).';
  } catch {
    $('list-err').textContent = 'Copying is blocked here. Select the symbols above instead.';
  }
});

/** Store the on-screen order; listed symbols missing from the feed are kept at the end. */
function saveRowOrder() {
  const l = activeList();
  if (!l) return;
  const shown = [...$tl.querySelectorAll('[data-sym]')].map((r) => r.dataset.sym);
  updateList(l.id, { syms: [...shown, ...l.syms.filter((s) => !shown.includes(s))] });
  listOrder = shown.join();
  // Whatever sort was showing is now the list's own order.
  tDir = 1;
  if (tSort !== 'list') setSort('list');
  $('keep-order').hidden = true;
}

/** A mouse press on a row that becomes a drag once it moves. */
let dragWait = null;
function beginRowDrag(row, e) {
  rowDrag = { row, id: e.pointerId, y: e.clientY };
  row.classList.add('dragging');
  // Captured by the list: moving the row in the DOM would drop a capture held by the row itself.
  $tl.setPointerCapture(e.pointerId);
  const step = () => {
    if (!rowDrag) return;
    const box = $tl.getBoundingClientRect();
    if (rowDrag.y < box.top + 40) $tl.scrollTop -= 6;
    else if (rowDrag.y > box.bottom - 40) $tl.scrollTop += 6;
    const mid = (r) => r.getBoundingClientRect().top + r.offsetHeight / 2;
    let n;
    while ((n = row.previousElementSibling) && rowDrag.y < mid(n)) n.before(row);
    while ((n = row.nextElementSibling) && rowDrag.y > mid(n)) n.after(row);
    requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}
$tl.addEventListener('pointerdown', (e) => {
  if (rowDrag || e.button !== 0 || !$tl.classList.contains('can-drag')) return;
  const row = e.target.closest('[data-sym]');
  if (!row || e.target.closest('.ti-fav')) return;
  if (e.target.closest('.ti-grip')) {
    e.preventDefault();
    beginRowDrag(row, e);
  } else if (e.pointerType === 'mouse') dragWait = { row, id: e.pointerId, y: e.clientY }; // touch scrolls instead
});
$tl.addEventListener('pointermove', (e) => {
  if (dragWait && e.pointerId === dragWait.id && Math.abs(e.clientY - dragWait.y) > 5) {
    beginRowDrag(dragWait.row, e);
    dragWait = null;
  }
  if (rowDrag && e.pointerId === rowDrag.id) rowDrag.y = e.clientY;
});
for (const ev of ['pointerup', 'pointercancel'])
  $tl.addEventListener(ev, (e) => {
    dragWait = null;
    if (!rowDrag || e.pointerId !== rowDrag.id) return;
    rowDrag.row.classList.remove('dragging');
    rowDrag = null;
    saveRowOrder();
    draggedAt = performance.now();
  });
// A drag whose release never arrives must not freeze the list.
$tl.addEventListener('lostpointercapture', () => {
  dragWait = null;
  if (!rowDrag) return;
  rowDrag.row.classList.remove('dragging');
  rowDrag = null;
  saveRowOrder();
});
$('keep-order').addEventListener('click', saveRowOrder);

/** Add tickers one at a time, as in TradingView: search, click to add, keep going. */
const $addDlg = $('add-dlg');
let addKind = '';
function renderAdd() {
  const l = activeList();
  if (!l) return;
  const q = $('add-q').value.trim().toUpperCase();
  const has = new Set(l.syms);
  $('add-h').textContent = `Add to ${l.name} (${l.syms.filter((s) => !isSection(s)).length})`;
  const hits = tickers.filter(
    (t) => (!addKind || isStock(t.symbol) === (addKind === '@stocks')) && symName(t.symbol).toUpperCase().includes(q),
  );
  // Names that start with the search come first; the feed is already ordered by volume.
  if (q) hits.sort((a, b) => symName(b.symbol).toUpperCase().startsWith(q) - symName(a.symbol).toUpperCase().startsWith(q));
  $('add-res').replaceChildren(
    ...hits.slice(0, 80).map((t) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'add-row';
      b.dataset.sym = t.symbol;
      b.setAttribute('aria-pressed', has.has(t.symbol) ? 'true' : 'false');
      const cells = [symName(t.symbol), fP(parseFloat(t.lastPrice)), fmtChg(parseFloat(t.priceChangePercent)), ''].map((txt) => {
        const s = document.createElement('span');
        s.textContent = txt;
        b.append(s);
        return s;
      });
      if (isStock(t.symbol)) {
        const tag = document.createElement('small');
        tag.textContent = symDex(t.symbol);
        cells[0].append(tag);
      }
      cells[2].style.color = parseFloat(t.priceChangePercent) >= 0 ? 'var(--green)' : 'var(--red)';
      return b;
    }),
  );
  if (!hits.length) $('add-res').textContent = q ? `No market matches “${$('add-q').value.trim()}”` : '';
}
function openAddDialog() {
  if (!activeList()) return;
  $('add-q').value = $('add-sec').value = '';
  renderAdd();
  $addDlg.showModal();
  $('add-q').focus();
}
function addToggle(b) {
  const l = activeList();
  if (!l || !b) return;
  toggleInList(l.id, b.dataset.sym);
  const top = $('add-res').scrollTop;
  renderAdd();
  $('add-res').scrollTop = top;
}
$('list-add').addEventListener('click', openAddDialog);
$('add-q').addEventListener('input', renderAdd);
$('add-q').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  e.preventDefault();
  addToggle($('add-res').querySelector('.add-row'));
  $('add-q').select();
});
$('add-res').addEventListener('click', (e) => addToggle(e.target.closest('.add-row')));
$('add-kind').addEventListener('click', (e) => {
  const b = e.target.closest('[data-kind]');
  if (!b) return;
  addKind = b.dataset.kind;
  $('add-kind').querySelectorAll('[data-kind]').forEach((x) => x.classList.toggle('on', x === b));
  renderAdd();
});
$('add-sec-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const l = activeList();
  const name = $('add-sec').value.replace(/[,;#\n]/g, ' ').trim().slice(0, 30);
  if (!l || !name) return;
  updateList(l.id, { syms: [...l.syms, `###${name}`] });
  $('add-sec').value = '';
  $addDlg.close();
  toast(`Section ${name} added at the end. Drag it into place.`, 4000);
});
$('add-close').addEventListener('click', () => $addDlg.close());
$addDlg.addEventListener('click', (e) => {
  if (e.target === $addDlg) $addDlg.close(); // backdrop
});
$addDlg.addEventListener('close', () => {
  renderListPicker();
  renT(true);
});

function setSort(v) {
  tSort = v;
  syncXCol();
  $sortExg.querySelectorAll('[data-tsort]').forEach((x) => {
    const on = x.dataset.tsort === v;
    x.classList.toggle('on', on);
    x.dataset.dir = on && v !== 'list' ? (tDir < 0 ? 'up' : 'down') : '';
  });
  scheduleSaveUiConfig();
}

$('x-col')?.addEventListener('change', (e) => {
  if (!X_COLS[e.target.value]) return;
  xCol = e.target.value;
  // Choosing a figure sorts by it: that is what it was picked for.
  tDir = 1;
  setSort('x');
  renT(true);
});
$('ti-head')?.addEventListener('click', (e) => {
  const b = e.target.closest('[data-hsort]');
  if (!b) return;
  tDir = b.dataset.hsort === tSort ? -tDir : 1;
  setSort(b.dataset.hsort);
  renT(true);
});

const $sortExg = $('sort-exg');
$sortExg?.addEventListener('click', (e) => {
  const b = e.target.closest('[data-tsort]');
  if (!b) return;
  tDir = b.dataset.tsort === tSort && tSort !== 'list' ? -tDir : 1;
  setSort(b.dataset.tsort);
  renT(true);
});

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeLayersMenu();
});

const TF_NAMES = { 60: '1m', 300: '5m', 900: '15m', 3600: '1h', 14400: '4h', 86400: '1D' };
const IND_NAMES = {
  netlongs: 'Net longs',
  netshorts: 'Net shorts',
  uplongs: 'Longs uPnL',
  upshorts: 'Shorts uPnL',
  oi: 'Open interest',
  osc: 'PCT osc',
  sniper: 'Sniper',
  rev: 'Rev screener',
  vrng: 'R% vol sniper',
  volume: 'Volume',
  headlines: 'Headlines',
  mirrorly: 'Mirrorly',
  hdprofit: 'HD winners',
  hdloss: 'HD losers',
  hdnet: 'HD cohort net',
  hdliq: 'HD liquidations',
  obwalls: 'OB walls',
  split: 'Split by venue',
};

/**
 * The chart as an image, with what the page shows around it written on top: market, timeframe,
 * price and 24h change, the last bar, the time, and the indicators that are on.
 */
function chartImageBlob() {
  const scale = cv.width / W;
  const headH = 46;
  const out = document.createElement('canvas');
  out.width = cv.width;
  out.height = cv.height + Math.round(headH * scale);
  const c = out.getContext('2d');
  c.fillStyle = chartTheme.bg;
  c.fillRect(0, 0, out.width, out.height);
  c.drawImage(cv, 0, Math.round(headH * scale));
  c.scale(scale, scale);
  const ink = chartTheme.crosshairLabelText;
  const t = tickers.find((x) => x.symbol === sym);
  const price = lastP ?? (t ? parseFloat(t.lastPrice) : null);
  const ch = t ? parseFloat(t.priceChangePercent) : NaN;
  c.textBaseline = 'alphabetic';
  c.textAlign = 'left';
  let x = 10;
  const put = (text, font, col, gapAfter = 10) => {
    c.font = font;
    c.fillStyle = col;
    c.fillText(text, x, 19);
    x += c.measureText(text).width + gapAfter;
  };
  put(symPair(sym), `700 15px -apple-system,BlinkMacSystemFont,'Segoe UI','Trebuchet MS',Roboto,Ubuntu,sans-serif`, ink);
  put(TF_NAMES[tf] ?? '', `600 13px -apple-system,BlinkMacSystemFont,'Segoe UI','Trebuchet MS',Roboto,Ubuntu,sans-serif`, chartTheme.gridText, 14);
  if (price != null) put(fP(Number(price)), `700 15px -apple-system,BlinkMacSystemFont,'Segoe UI','Trebuchet MS',Roboto,Ubuntu,sans-serif`, ink);
  if (Number.isFinite(ch)) put(`${fmtChg(ch)} 24h`, `600 13px -apple-system,BlinkMacSystemFont,'Segoe UI','Trebuchet MS',Roboto,Ubuntu,sans-serif`, ch >= 0 ? chartTheme.bull : chartTheme.bear, 14);
  const all = displayAllFromExt(ext1mSeries());
  const b = all[all.length - 1];
  if (b && x < W - 520) put(`O ${fP(b.o)}  H ${fP(b.h)}  L ${fP(b.l)}  C ${fP(b.c)}`, `12px -apple-system,BlinkMacSystemFont,'Segoe UI','Trebuchet MS',Roboto,Ubuntu,sans-serif`, chartTheme.gridText);
  c.textAlign = 'right';
  c.font = `600 13px -apple-system,BlinkMacSystemFont,'Segoe UI','Trebuchet MS',Roboto,Ubuntu,sans-serif`;
  c.fillStyle = ink;
  c.fillText('heat.rip', W - 10, 19);
  c.font = `11px -apple-system,BlinkMacSystemFont,'Segoe UI','Trebuchet MS',Roboto,Ubuntu,sans-serif`;
  c.fillStyle = chartTheme.gridText;
  const d = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  c.fillText(`${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${fmtHM(d)}`, W - 10, 37);
  const stampW = c.measureText('0000-00-00 00:00').width + 24;
  c.textAlign = 'left';
  let line = Object.keys(IND_NAMES)
    .filter((k) => ind[k] && (k !== 'hdnet' || hyperdashBook.length))
    .map((k) => IND_NAMES[k])
    .join(' · ');
  if (compareSym) line += `${line ? ' · ' : ''}vs ${symText(compareSym)}`;
  if (logScale) line += `${line ? ' · ' : ''}log scale`;
  while (line && c.measureText(line).width > W - 20 - stampW) line = line.slice(0, -2).trimEnd() + '…';
  c.fillText(line, 10, 37);
  return new Promise((resolve, reject) => {
    out.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('toBlob'))), 'image/png', 1);
  });
}

const CHART_COPY_TITLE = 'Copy chart as PNG to clipboard';
const $chartCopy = $('chart-copy');
$chartCopy?.addEventListener('click', async () => {
  let blob;
  try {
    draw(); // without the crosshair of the pointer that is on the button
    blob = await chartImageBlob();
  } catch (e) {
    console.error(e);
    toast('Could not create the image');
    $chartCopy.title = 'Could not create PNG';
    setTimeout(() => {
      $chartCopy.title = CHART_COPY_TITLE;
    }, 2200);
    return;
  }
  const png =
    blob.type === 'image/png'
      ? blob
      : new Blob([await blob.arrayBuffer()], { type: 'image/png' });

  try {
    if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') {
      throw new Error('clipboard unsupported');
    }
    await navigator.clipboard.write([
      new ClipboardItem({
        'image/png': Promise.resolve(png),
      }),
    ]);
    toast('Chart copied');
    $chartCopy.title = 'Copied PNG';
    setTimeout(() => {
      $chartCopy.title = CHART_COPY_TITLE;
    }, 1600);
  } catch (e) {
    console.warn('clipboard:', e);
    toast('Copying is blocked here. Use download instead.');
    $chartCopy.title = 'Clipboard blocked';
    setTimeout(() => {
      $chartCopy.title = CHART_COPY_TITLE;
    }, 2200);
  }
});

const $chartDownload = $('chart-download');
$chartDownload?.addEventListener('click', () => {
  draw();
  chartImageBlob().catch(() => null).then((blob) => {
    if (!blob) {
      $chartDownload.title = 'Could not create PNG';
      setTimeout(() => { $chartDownload.title = 'Download chart as PNG'; }, 2200);
      return;
    }
    const d = new Date();
    const p2 = (n) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}_${p2(d.getHours())}${p2(d.getMinutes())}`;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `heatrip_${sym.replace(':', '-')}_${tf}s_${stamp}.png`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  });
});

(async () => {
  booted = true;
  resize();
  vis = targetVis = defaultVis();
  initTheme();
  loadUiConfig();
  document.fonts?.ready.then(scheduleRedraw);
  syncToolbarFromState();
  $('theme-toggle')?.addEventListener('click', toggleTheme);
  $('tf-exg')?.addEventListener('click', (e) => {
    const b = e.target.closest('[data-tf]');
    if (!b) return;
    setTf(Number(b.dataset.tf));
  });
  connectWS();
  await Promise.all([loadExchangeLogoManifest(), fetchT(), loadChart()]);
  // The market saved last time may no longer be listed.
  if (tickers.length && !tickers.some((t) => t.symbol === sym)) await switchSym('BTCUSDT');
  updSB();
  scheduleRedraw();
  // The full list is only polled fast while it is on screen; otherwise it just feeds the 24h change.
  let tick = 0;
  setInterval(() => {
    const watching = allAlerts().length > 0;
    if (document.visibilityState !== 'visible' && !watching) return;
    const listShown = !phoneMq.matches || document.body.dataset.view === 'markets';
    if (listShown || ++tick % (watching ? 2 : 8) === 0) void fetchT();
  }, 2000);
  setInterval(refreshChartSilent, 60_000);
  setInterval(() => {
    if (ind.mirrorly) void refreshMirrorly();
    if (document.visibilityState === 'visible' || cohortAlerts.on) void refreshHyperdash();
  }, 45_000);
  setInterval(() => {
    if (document.visibilityState !== 'visible') return;
    if (ind.headlines) void fetchNews(ind.headlines);
  }, 120_000);
  if (ind.headlines) void fetchNews(ind.headlines);
  if (ind.mirrorly) void refreshMirrorly();
  void refreshHyperdash();
  void refreshHdNet();
  if (compareSym) void loadCompare();
  setInterval(() => {
    if (document.visibilityState === 'visible' || cohortAlerts.on) void refreshHdNet();
  }, 150_000);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    void fetchT();
    if (ind.headlines) void fetchNews(ind.headlines);
    refreshChartSilent();
    ensureLiveWs();
  });
  window.addEventListener('pageshow', (e) => {
    if (e.persisted) {
      void fetchT();
      refreshChartSilent();
      ensureLiveWs();
    }
  });
})();
