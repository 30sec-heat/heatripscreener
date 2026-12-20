import WebSocket from 'ws';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

/**
 * Hyperliquid market list, live prices and candles.
 * REST is limited per IP, so it is only used for the market list (every 10 min) and history;
 * live prices and the forming candle come from one websocket.
 */
const INFO = 'https://api.hyperliquid.xyz/info';
const WS_URL = 'wss://api.hyperliquid.xyz/ws';
const UNIVERSE_TTL_MS = 10 * 60_000;
const MIN = 60_000;
const INTERVAL: Record<number, string> = { 1: '1m', 5: '5m', 15: '15m', 60: '1h', 240: '4h' };

export interface HlMarket {
  coin: string;
  dex: string;
  price: number;
  prevDay: number;
  volume: number;
  /** Hourly funding rate as a fraction, and open interest in USD. */
  funding: number;
  oiUsd: number;
}

async function info<T>(body: unknown): Promise<T> {
  const r = await fetch(INFO, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  if (!r.ok) throw new Error(`Hyperliquid ${r.status}`);
  return (await r.json()) as T;
}

type Ctx = { markPx?: string; prevDayPx?: string; dayNtlVlm?: string; funding?: string; openInterest?: string };
const live = new Map<string, HlMarket>();
/** Coin names per dex in Hyperliquid's own order, which is how the live feed lists its prices. */
let namesByDex = new Map<string, string[]>();
let listed: string[] = [];
let universeAt = 0;

function applyCtxs(dex: string, names: string[], ctxs: Ctx[]) {
  if (names.length !== ctxs.length) {
    universeAt = 0; // a market was added: the order is unknown until the list is reloaded
    return;
  }
  ctxs.forEach((c, i) => {
    const price = Number(c.markPx);
    if (price > 0)
      live.set(names[i], {
        coin: names[i],
        dex,
        price,
        prevDay: Number(c.prevDayPx),
        volume: Number(c.dayNtlVlm) || 0,
        funding: Number(c.funding) || 0,
        oiUsd: (Number(c.openInterest) || 0) * price,
      });
  });
}

/** Every perp that is not delisted, on the main exchange ('') and all builder dexes (stocks etc.). */
export async function getHlMarkets(): Promise<HlMarket[]> {
  if (Date.now() - universeAt > UNIVERSE_TTL_MS) {
    const dexs = await info<({ name: string } | null)[]>({ type: 'perpDexs' });
    const names = new Map<string, string[]>();
    const open: string[] = [];
    for (const d of dexs) {
      const dex = d?.name ?? '';
      const [meta, ctxs] = await info<[{ universe: { name: string; isDelisted?: boolean }[] }, Ctx[]]>({
        type: 'metaAndAssetCtxs',
        dex,
      });
      names.set(dex, meta.universe.map((u) => u.name));
      applyCtxs(dex, names.get(dex)!, ctxs);
      for (const u of meta.universe) if (!u.isDelisted) open.push(u.name);
    }
    namesByDex = names;
    listed = open;
    universeAt = Date.now();
  }
  return listed.map((c) => live.get(c)).filter((m): m is HlMarket => !!m);
}

/**
 * Open interest sampled every few minutes, so the screener can show its change over 1h and 24h.
 * Kept on disk (DATA_DIR) so a deploy does not empty it.
 */
const OI_SAMPLE_MS = 5 * MIN;
const OI_KEEP_MS = 25 * 60 * MIN;
const OI_FILE = path.join(process.env.DATA_DIR || path.join(path.dirname(fileURLToPath(import.meta.url)), '../../data'), 'oi-history.json');
const oiHist = new Map<string, [number, number][]>();

function sampleOi() {
  const now = Date.now();
  for (const m of live.values()) {
    if (!(m.oiUsd > 0)) continue;
    let rows = oiHist.get(m.coin);
    if (!rows) oiHist.set(m.coin, (rows = []));
    rows.push([now, Math.round(m.oiUsd)]);
    while (rows.length && rows[0][0] < now - OI_KEEP_MS) rows.shift();
  }
  fs.promises
    .mkdir(path.dirname(OI_FILE), { recursive: true })
    .then(() => fs.promises.writeFile(OI_FILE, JSON.stringify(Object.fromEntries(oiHist))))
    .catch(() => {
      /* read-only disk */
    });
}

function loadOiHistory() {
  try {
    const d = JSON.parse(fs.readFileSync(OI_FILE, 'utf8')) as Record<string, [number, number][]>;
    const from = Date.now() - OI_KEEP_MS;
    for (const [coin, rows] of Object.entries(d))
      if (Array.isArray(rows)) oiHist.set(coin, rows.filter((r) => r[0] >= from));
  } catch {
    /* first run */
  }
}

/** Percent change of open interest over `ms`, or null until there is a sample about that old. */
function oiChange(coin: string, ms: number, nowUsd: number): number | null {
  const rows = oiHist.get(coin);
  if (!rows?.length || !(nowUsd > 0)) return null;
  const at = Date.now() - ms;
  let best: [number, number] | null = null;
  for (const r of rows) {
    if (r[0] > at) break;
    best = r;
  }
  best ??= rows[0];
  // The oldest sample only stands in when it is nearly old enough.
  if (Math.abs(best[0] - at) > Math.max(10 * MIN, ms * 0.15) || !(best[1] > 0)) return null;
  return (nowUsd / best[1] - 1) * 100;
}

/** Screener figures of one Hyperliquid coin: funding (% per hour), OI (USD) and its change (%). */
export function getHlStats(coin: string) {
  const m = live.get(coin);
  if (!m) return null;
  const r2 = (v: number | null) => (v == null ? null : Math.round(v * 100) / 100);
  return {
    fr: Math.round(m.funding * 1e6) / 1e4,
    oiUsd: Math.round(m.oiUsd),
    oi1h: r2(oiChange(coin, 60 * MIN, m.oiUsd)),
    oi24h: r2(oiChange(coin, 24 * 60 * MIN, m.oiUsd)),
  };
}

/** Latest price and open interest, without asking for the fast price poll. */
export const getHlCtx = (coin: string) => live.get(coin);

let pricesWantedAt = 0;
/** Called whenever someone reads the prices; the fast price poll only runs while that happens. */
export const getHlLive = (coin: string) => {
  pricesWantedAt = Date.now();
  return live.get(coin);
};

/**
 * The websocket only sends the full market table every 10 to 15 seconds, so mid prices are also
 * polled. One small request per dex; Hyperliquid allows far more than this uses.
 */
const MIDS_POLL_MS = 10_000;
async function pollMids() {
  try {
    if (Date.now() - pricesWantedAt < 20_000) {
      const dexes = new Set(listed.map((c) => (c.includes(':') ? c.slice(0, c.indexOf(':')) : '')));
      await Promise.all(
        [...dexes].map(async (dex) => {
          const mids = await info<Record<string, string>>({ type: 'allMids', dex });
          for (const [coin, px] of Object.entries(mids)) {
            const m = live.get(coin);
            const price = Number(px);
            if (m && price > 0) m.price = price;
          }
        }),
      );
    }
  } catch {
    /* next round */
  }
  setTimeout(pollMids, MIDS_POLL_MS);
}

/** Minutes without a trade have no candle; repeat the last close so the time axis stays even. */
function fillGaps(rows: number[][], stepSec: number, untilSec = 0): number[][] {
  const out: number[][] = [];
  const flat = (upTo: number) => {
    while (out.length && out[out.length - 1][0] + stepSec < upTo) {
      const [t, , , , c] = out[out.length - 1];
      out.push([t + stepSec, c, c, c, c, 0]);
    }
  };
  for (const r of rows) {
    flat(r[0]);
    out.push(r);
  }
  flat(untilSec);
  return out;
}

type Candle = { t: number; s: string; o: string; h: string; l: string; c: string; v: string };
const toRow = (k: Candle) => [k.t / 1000, +k.o, +k.h, +k.l, +k.c, +k.v];

/** Candles as [openSec, o, h, l, c, v], the same shape Velo returns. */
export async function fetchHlRows(coin: string, resolution: number, begin: number, end: number) {
  try {
    const a = await info<Candle[]>({
      type: 'candleSnapshot',
      req: { coin, interval: INTERVAL[resolution], startTime: Math.floor(begin), endTime: Math.floor(end) },
    });
    const step = resolution * 60;
    return { rows: fillGaps(a.map(toRow), step, Math.min(end, Date.now()) / 1000), complete: true };
  } catch (e: any) {
    console.warn('[hyperliquid] candles', coin, e?.message ?? e);
    return { rows: [] as number[][], complete: false };
  }
}

let ws: WebSocket | null = null;
let lastMsgAt = 0;
const candles = new Map<string, Map<number, number[]>>();

function send(method: 'subscribe' | 'unsubscribe', subscription: object) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ method, subscription }));
}

function putCandle(coin: string, row: number[], onlyIfMissing = false) {
  const m = candles.get(coin);
  if (!m || (onlyIfMissing && m.has(row[0]))) return;
  m.set(row[0], row);
  if (m.size > 30) m.delete(Math.min(...m.keys()));
}

async function seed(coin: string) {
  const { rows } = await fetchHlRows(coin, 1, Date.now() - 20 * MIN, Date.now());
  for (const r of rows) putCandle(coin, r, true);
}

/** Follow only the coins that are open on a chart. */
export function watchHlCandles(coins: Set<string>) {
  for (const c of candles.keys())
    if (!coins.has(c)) {
      candles.delete(c);
      send('unsubscribe', { type: 'candle', coin: c, interval: '1m' });
    }
  for (const c of coins)
    if (!candles.has(c)) {
      candles.set(c, new Map());
      send('subscribe', { type: 'candle', coin: c, interval: '1m' });
      void seed(c);
    }
}

/** Recent 1m rows including the forming one; empty while the feed is down. */
export function recentHlRows(coin: string): number[][] {
  if (ws?.readyState !== WebSocket.OPEN || Date.now() - lastMsgAt > MIN) return [];
  const rows = [...(candles.get(coin)?.values() ?? [])].sort((a, b) => a[0] - b[0]);
  return fillGaps(rows, 60, Date.now() / 1000);
}

export function startHyperliquidWs() {
  function connect() {
    const sock = new WebSocket(WS_URL);
    ws = sock;
    lastMsgAt = Date.now();
    sock.on('open', () => {
      send('subscribe', { type: 'allDexsAssetCtxs' });
      for (const c of candles.keys()) {
        send('subscribe', { type: 'candle', coin: c, interval: '1m' });
        void seed(c); // candles missed while disconnected
      }
    });
    sock.on('message', (buf) => {
      lastMsgAt = Date.now();
      try {
        const m = JSON.parse(buf.toString());
        if (m.channel === 'candle') putCandle(m.data.s, toRow(m.data));
        else if (m.channel === 'allDexsAssetCtxs')
          for (const [dex, ctxs] of m.data.ctxs as [string, Ctx[]][]) {
            const names = namesByDex.get(dex);
            if (names) applyCtxs(dex, names, ctxs);
          }
      } catch {
        /* ignore */
      }
    });
    // Hyperliquid drops idle sockets, and a dead one may never report 'close'.
    const beat = setInterval(() => {
      if (Date.now() - lastMsgAt > 90_000) sock.terminate();
      else if (sock.readyState === WebSocket.OPEN) sock.send('{"method":"ping"}');
    }, 30_000);
    sock.on('close', () => {
      clearInterval(beat);
      setTimeout(connect, 2500);
    });
    sock.on('error', () => sock.terminate());
  }
  connect();
  loadOiHistory();
  setInterval(sampleOi, OI_SAMPLE_MS).unref();
  void pollMids();
  console.log('[hyperliquid] live prices and candles');
}
