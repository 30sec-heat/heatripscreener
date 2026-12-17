const VELO_API = 'https://velo.xyz/api/m/range';

export const ALL_EXCHANGES = ['binance-futures', 'bybit', 'okex-swap', 'deribit', 'hyperliquid'];

/**
 * Velo `symbol` for OI OHLC: `BASE#ex1#ex2#…#open_interest#aggregated#USD#Candles`.
 * - Several venues in the chain → **one** response row per minute (sum across those venues).
 * - **Per-venue series** → one `/api/m/range` call per venue with `exchanges.length === 1`.
 */
export function buildCompoundOISymbol(base: string, exchanges: readonly string[]): string {
  return `${base}#${exchanges.join('#')}#open_interest#aggregated#USD#Candles`;
}

/** Single-venue compound chain — split view uses one of these per exchange (parallel requests). */
export function buildPerVenueOISymbol(base: string, exchange: string): string {
  return buildCompoundOISymbol(base, [exchange]);
}

/** All tracked linear venues in one chain — aggregated OI (one HTTP request). */
export function buildAggregatedOISymbol(base: string): string {
  return buildCompoundOISymbol(base, ALL_EXCHANGES);
}

export interface VeloBar { t: number; o: number; h: number; l: number; c: number; v: number; }

const VELO_FETCH_MS = Math.max(8000, Number(process.env.VELO_FETCH_MS) || 40_000);

const VELO_FETCH_HEADERS = {
  Accept: 'application/json',
  'User-Agent': 'heat.rip-chart/1 (+https://heat.rip)',
};

function veloFetchSignal(): AbortSignal {
  const to = (AbortSignal as unknown as { timeout: (ms: number) => AbortSignal }).timeout;
  if (typeof to === 'function') return to(VELO_FETCH_MS);
  const c = new AbortController();
  setTimeout(() => c.abort(), VELO_FETCH_MS);
  return c.signal;
}

/**
 * Velo `/m/range` returns **400** (empty body) when `resolution=1` and the ms span is too large
 * (~≥460 minutes of 1m bars). Chunk and merge so long history works from any host (not a “cloud IP” issue).
 */
const DEFAULT_MAX_CHUNK_MS = 450 * 60 * 1000;
const VELO_MAX_CHUNK_MS = Math.max(120 * 60 * 1000, Number(process.env.VELO_MAX_CHUNK_MS) || DEFAULT_MAX_CHUNK_MS);

/** Cap parallel Velo calls; a deep chart needs a few dozen requests. */
const MAX_PARALLEL = 12;
let running = 0;
const waiting: (() => void)[] = [];
async function limited<T>(fn: () => Promise<T>): Promise<T> {
  if (running >= MAX_PARALLEL) await new Promise<void>((r) => waiting.push(r));
  else running++;
  try {
    return await fn();
  } finally {
    const next = waiting.shift();
    if (next) next(); // hand this slot over
    else running--;
  }
}

/** Velo sometimes stalls on a single request; past this, ask again and use whichever answers first. */
const HEDGE_MS = 1500;

/** Rows, or null when Velo rejects the range. Throws on network/server errors. */
async function getRows(url: string): Promise<number[][] | null> {
  const res = await fetch(url, { signal: veloFetchSignal(), headers: VELO_FETCH_HEADERS });
  if (res.status === 400) return null;
  if (!res.ok) throw new Error(`Velo ${res.status}`);
  return (await res.json()).arr ?? [];
}

async function getRowsHedged(url: string): Promise<number[][] | null> {
  const first = getRows(url);
  first.catch(() => {}); // handled below; avoids an unhandled rejection while waiting
  const slow = Symbol('slow');
  const r = await Promise.race([first, sleep(HEDGE_MS).then(() => slow)]);
  if (r !== slow) return r as number[][] | null;
  return new Promise((resolve, reject) => {
    let failed = 0;
    const fail = (e: unknown) => { if (++failed === 2) reject(e); };
    first.then(resolve, fail);
    getRows(url).then(resolve, fail);
  });
}

/** One request; null when it failed. Retries once unless Velo rejected the range (400). */
async function fetchVeloRawOnce(
  symbol: string,
  resolution: number,
  begin: number,
  end: number,
  exchange: string,
): Promise<number[][] | null> {
  const url = `${VELO_API}?exchange=${exchange}&symbol=${encodeURIComponent(symbol)}&resolution=${resolution}&begin=${begin}&end=${end}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await sleep(300);
    try {
      return await limited(() => getRowsHedged(url));
    } catch {
      /* retry */
    }
  }
  return null;
}

/** Fetch any span by splitting it into requests Velo accepts (~450 bars each). */
export async function fetchVeloRows(symbol: string, resolution: number, begin: number, end: number, exchange = 'binance-futures') {
  const step = VELO_MAX_CHUNK_MS * resolution;
  const windows: { b: number; e: number }[] = [];
  for (let b = begin; b < end; b += step) windows.push({ b, e: Math.min(end, b + step) });
  const parts = await Promise.all(windows.map(({ b, e }) => fetchVeloRawOnce(symbol, resolution, b, e, exchange)));
  const byOpenSec = new Map<number, number[]>();
  for (const rows of parts) for (const row of rows ?? []) byOpenSec.set(row[0], row);
  return {
    rows: [...byOpenSec.values()].sort((a, b) => a[0] - b[0]),
    complete: parts.every((p) => p !== null),
  };
}

export async function fetchVeloRaw(symbol: string, resolution: number, begin: number, end: number): Promise<number[][]> {
  return (await fetchVeloRows(symbol, resolution, begin, end)).rows;
}

export async function fetchVelo(symbol: string, resolution: number, begin: number, end: number): Promise<VeloBar[]> {
  const arr = await fetchVeloRaw(symbol, resolution, begin, end);
  return arr.map((r: number[]) => ({ t: r[0] * 1000, o: r[1], h: r[2], l: r[3], c: r[4], v: r[5] ?? 0 }));
}

export function sleep(ms: number) { return new Promise(r => setTimeout(r, ms)); }
