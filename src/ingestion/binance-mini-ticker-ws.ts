import WebSocket from 'ws';
import type { SlimTicker } from '../shared/binance-markets.js';

// Binance moved its market streams under /market; the old /ws path still connects but stays silent.
const MINI_URL = process.env.BINANCE_MINI_WS_URL ?? 'wss://fstream.binance.com/market/ws/!miniTicker@arr';
const PRICE_URL = 'https://fapi.binance.com/fapi/v2/ticker/price';
/** With no stream message for this long, prices are polled instead. */
const SILENT_MS = 8000;
const POLL_MS = 2000;
let lastMsgAt = 0;
let lastPollAt = 0;
let wantedAt = 0;

/** If the stream goes quiet again, keep prices moving from the REST price list (cheap: weight 2). */
async function pollWhileSilent() {
  try {
    if (Date.now() - lastMsgAt > SILENT_MS && Date.now() - wantedAt < 20_000) {
      const r = await fetch(PRICE_URL, { signal: AbortSignal.timeout(5000) });
      const arr = r.ok ? await r.json() : null;
      if (Array.isArray(arr)) lastPollAt = Date.now();
      if (Array.isArray(arr))
        for (const x of arr) {
          const c = parseFloat(x?.price);
          if (!x?.symbol || !Number.isFinite(c)) continue;
          const prev = bySym.get(x.symbol);
          bySym.set(x.symbol, { c, o: prev?.o ?? NaN, q: prev?.q ?? NaN });
        }
    }
  } catch {
    /* next round */
  }
  setTimeout(pollWhileSilent, POLL_MS);
}

type Live = { c: number; o: number; q: number };
const bySym = new Map<string, Live>();

/** Merge live all-markets mini tickers into REST snapshot rows (prices + 24h % from o/c + quote vol). */
export function applyLiveTickerOverlay<T extends SlimTicker>(rows: T[]): T[] {
  wantedAt = Date.now();
  wake?.();
  return rows.map((r) => {
    const L = bySym.get(r.symbol);
    if (!L || !Number.isFinite(L.c)) return r;
    const pct =
      Number.isFinite(L.o) && L.o !== 0 ? ((L.c - L.o) / L.o) * 100 : parseFloat(r.priceChangePercent) || 0;
    return {
      ...r,
      lastPrice: String(L.c),
      priceChangePercent: String(pct),
      quoteVolume:
        Number.isFinite(L.q) && L.q >= 0 ? String(L.q) : r.quoteVolume,
    };
  });
}

/** Latest price of one market from the stream; asking keeps the stream open. */
export function getBinanceLivePrice(symbol: string): number | null {
  wantedAt = Date.now();
  wake?.();
  const c = bySym.get(symbol)?.c;
  return c != null && Number.isFinite(c) && Date.now() - Math.max(lastMsgAt, lastPollAt) < 15_000 ? c : null;
}

/** The stream carries every market every second; with nobody on the site it is closed. */
const IDLE_CLOSE_MS = 3 * 60_000;
let wake: (() => void) | null = null;

export function startBinanceMiniTickerWs() {
  let sock: WebSocket | null = null;
  function connect() {
    if (sock) return;
    const ws = new WebSocket(MINI_URL);
    sock = ws;
    ws.on('message', (buf) => {
      lastMsgAt = Date.now();
      try {
        const arr = JSON.parse(buf.toString());
        if (!Array.isArray(arr)) return;
        for (const x of arr) {
          if (!x?.s || x.c == null || x.o == null) continue;
          const c = parseFloat(String(x.c));
          const o = parseFloat(String(x.o));
          const q = x.q != null ? parseFloat(String(x.q)) : NaN;
          if (!Number.isFinite(c)) continue;
          bySym.set(String(x.s).toUpperCase(), {
            c,
            o: Number.isFinite(o) ? o : c,
            q: Number.isFinite(q) ? q : 0,
          });
        }
      } catch {
        /* ignore */
      }
    });
    ws.on('close', () => {
      sock = null;
      if (Date.now() - wantedAt < IDLE_CLOSE_MS) setTimeout(connect, 2500);
    });
    ws.on('error', () => {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    });
  }

  wake = connect;
  wantedAt = Date.now();
  connect();
  setInterval(() => {
    if (sock && Date.now() - wantedAt > IDLE_CLOSE_MS) sock.close();
  }, 30_000).unref();
  void pollWhileSilent();
  console.log('[binance-mini] !miniTicker@arr → live sidebar prices');
}
