import { fetchVeloRaw } from '../shared/velo.js';
import { recentHlRows, watchHlCandles } from '../shared/hyperliquid.js';
import { getMarket } from '../shared/markets.js';
import type { Bar } from '../shared/types.js';
import { getActiveChartSymbols } from '../shared/active-subscriptions.js';
import { barEvents } from './bar-aggregator.js';
import { updatePrice } from './oi-poller.js';
import { getBinanceLivePrice } from './binance-mini-ticker-ws.js';

const PRICE_RES = 1;
const BUCKET_MS = 60_000;

/** How often to refetch the tail of 1m bars from Velo (forming candle = Velo’s last open bucket). */
export const VELO_LIVE_POLL_MS = Math.max(2000, Number(process.env.VELO_LIVE_POLL_MS) || 4000);
const LOOKBACK_MS = 3 * 3600000;
/** Once a market is being followed, each poll only needs the bars since the last one. */
const TAIL_MS = 20 * 60_000;

const IDLE_MS = 8000;

const lastClosedEmittedTs = new Map<string, number>();
const initDone = new Map<string, boolean>();
const formingCache = new Map<string, Bar | null>();
/**
 * Velo publishes a 1m bar only after it has closed, a while after. Until then the candle is built here
 * from the live Binance price, once a second; Velo's bar replaces it when it arrives.
 */
const liveBars = new Map<string, Bar>();
function sampleLive(active: Set<string>) {
  const now = Date.now();
  const bucket = Math.floor(now / BUCKET_MS) * BUCKET_MS;
  for (const k of [...liveBars.keys()]) if (!active.has(k)) liveBars.delete(k);
  for (const symbol of active) {
    if (getMarket(symbol)?.hl) continue; // Hyperliquid markets have their own live candles
    const px = getBinanceLivePrice(symbol);
    if (px == null) continue;
    let b = liveBars.get(symbol);
    if (!b || b.ts !== bucket) {
      // The minute rolled over: hand out the finished candle now unless Velo already has.
      if (b && b.ts === bucket - BUCKET_MS && (lastClosedEmittedTs.get(symbol) ?? 0) < b.ts) barEvents.emit('bar', { ...b });
      b = rowToBar(symbol, [bucket / 1000, b?.close ?? px, px, px, px, 0]);
      liveBars.set(symbol, b);
    }
    b.high = Math.max(b.high, px);
    b.low = Math.min(b.low, px);
    b.close = px;
    updatePrice(symbol, px);
  }
}

function pruneInactiveState(active: Set<string>) {
  for (const k of [...lastClosedEmittedTs.keys()])
    if (!active.has(k)) {
      lastClosedEmittedTs.delete(k);
      initDone.delete(k);
    }
  for (const k of [...formingCache.keys()]) if (!active.has(k)) formingCache.delete(k);
}

function rowToBar(symbol: string, row: number[]): Bar {
  const t = row[0] * 1000;
  const o = row[1],
    h = row[2],
    l = row[3],
    c = row[4];
  const v = row[5] ?? 0;
  return {
    ts: t,
    symbol,
    exchange: 'binance',
    tfSeconds: 60,
    open: o,
    high: h,
    low: l,
    close: c,
    volume: v,
    buyVolume: 0,
    sellVolume: 0,
    tradeCount: 0,
    cvd: 0,
    vwap: c,
    netLongs: 0,
    netShorts: 0,
    oiOpen: 0,
    oiClose: 0,
  };
}

async function pollSymbol(symbol: string) {
  const now = Date.now();
  const hl = getMarket(symbol)?.hl;
  const back = initDone.get(symbol) ? TAIL_MS : LOOKBACK_MS;
  const raw = hl ? recentHlRows(hl) : await fetchVeloRaw(symbol, PRICE_RES, now - back, now);
  if (!raw.length) return;

  const sorted = [...raw].sort((a, b) => a[0] - b[0]);
  const currentBucketOpen = Math.floor(now / BUCKET_MS) * BUCKET_MS;
  const closedRows = sorted.filter((r) => r[0] * 1000 < currentBucketOpen);

  if (!initDone.get(symbol)) {
    initDone.set(symbol, true);
    if (closedRows.length)
      lastClosedEmittedTs.set(symbol, closedRows[closedRows.length - 1][0] * 1000);
    else lastClosedEmittedTs.set(symbol, 0);
  }

  let lastEm = lastClosedEmittedTs.get(symbol) ?? 0;
  for (const row of closedRows) {
    const tOpen = row[0] * 1000;
    if (tOpen > lastEm) {
      barEvents.emit('bar', rowToBar(symbol, row));
      lastEm = tOpen;
      lastClosedEmittedTs.set(symbol, tOpen);
    }
  }

  const formingRow = sorted.find((r) => r[0] * 1000 === currentBucketOpen);
  if (formingRow) {
    const b = rowToBar(symbol, formingRow);
    formingCache.set(symbol, b);
    updatePrice(symbol, b.close);
  } else {
    formingCache.set(symbol, null);
    if (closedRows.length) {
      const last = closedRows[closedRows.length - 1];
      updatePrice(symbol, last[4]);
    }
  }
}

/** Open 1m bar as Velo last returned it (same cadence as Velo updates). */
export function getVeloLiveFormingBar(symbol: string): Bar | null {
  const live = liveBars.get(symbol);
  if (live && live.ts === Math.floor(Date.now() / BUCKET_MS) * BUCKET_MS) return live;
  return formingCache.get(symbol) ?? null;
}

export function startVeloLivePoller() {
  let running = false;
  async function tick() {
    if (running) return;
    running = true;
    const active = getActiveChartSymbols();
    const delay = active.size ? VELO_LIVE_POLL_MS : IDLE_MS;
    try {
      pruneInactiveState(active);
      watchHlCandles(new Set([...active].map((s) => getMarket(s)?.hl).filter((c): c is string => !!c)));
      if (active.size) {
        for (const s of active) {
          try {
            await pollSymbol(s);
          } catch {}
          await new Promise((r) => setTimeout(r, 120));
        }
      }
    } finally {
      running = false;
    }
    setTimeout(tick, delay);
  }
  setInterval(() => {
    try {
      sampleLive(getActiveChartSymbols());
    } catch {
      /* next second */
    }
  }, 1000);
  console.log(`[velo-live] 1m candles only while a chart tab is open (Velo ${VELO_LIVE_POLL_MS}ms when active)`);
  tick();
}
