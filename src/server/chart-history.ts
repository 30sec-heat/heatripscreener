import {
  ALL_EXCHANGES,
  buildCompoundOISymbol,
  buildPerVenueOISymbol,
  fetchVeloRows,
} from '../shared/velo.js';
import { fetchHlRows } from '../shared/hyperliquid.js';
import { getMarket } from '../shared/markets.js';

/**
 * Chart history, built from the finest data Velo still has for each period.
 *
 * Velo keeps ~2000 bars per resolution (1m ≈ 33h, 5m ≈ 7d, 15m ≈ 20d, 1h ≈ 83d, 4h ≈ 330d; it has
 * no daily rows, so the 1D chart is built from 4h ones). For a chart
 * timeframe we load every resolution up to it and join them: 1m for the recent part, then coarser
 * rows going back. The client computes net L/S on these rows and aggregates them to the timeframe.
 */
const TIER_MINUTES = [1, 5, 15, 60, 240];
const BARS_PER_TIER = 1990;
const MIN = 60_000;
/** A coarser tier runs this far into the finer one, so cached tiers still meet as time moves on. */
const TIER_OVERLAP_MS = 2 * 60 * MIN;

type Row = number[];
export interface HistorySegment { t: number; res: number; }

const cache = new Map<string, { at: number; ttl: number; rows: Promise<Row[]> }>();

type Fetcher = typeof fetchVeloRows;

function fetchTier(veloSymbol: string, tier: number, now: number, fetchRows: Fetcher): Promise<Row[]> {
  const res = TIER_MINUTES[tier];
  const key = `${fetchRows.name}|${veloSymbol}|${res}`;
  const hit = cache.get(key);
  if (hit && now - hit.at < hit.ttl) return hit.rows;

  for (const [k, v] of cache) if (now - v.at >= v.ttl) cache.delete(k);

  const begin = now - BARS_PER_TIER * res * MIN;
  const end = tier === 0 ? now : now - BARS_PER_TIER * TIER_MINUTES[tier - 1] * MIN + TIER_OVERLAP_MS;
  const entry = {
    at: now,
    ttl: tier === 0 ? 15_000 : 10 * MIN,
    rows: fetchRows(veloSymbol, res, begin, end).then(({ rows, complete }) => {
      if (!complete) cache.delete(key); // do not keep a series with holes
      return rows;
    }),
  };
  cache.set(key, entry);
  return entry.rows;
}

/** Join tiers (finest first) into one ascending series without overlaps. */
export function joinTiers(tiers: Row[][]): { rows: Row[]; segments: HistorySegment[] } {
  let rows = tiers[0] ?? [];
  let segments: HistorySegment[] = rows.length ? [{ t: rows[0][0] * 1000, res: TIER_MINUTES[0] * 60 }] : [];
  for (let i = 1; i < tiers.length; i++) {
    const sec = TIER_MINUTES[i] * 60;
    if (!rows.length) {
      rows = tiers[i];
    } else {
      // Finer rows must start on a coarse bar boundary, or that bar would be counted twice.
      const start = Math.ceil(rows[0][0] / sec) * sec;
      const older = tiers[i].filter((r) => r[0] + sec <= start);
      if (!older.length) continue;
      rows = older.concat(rows.filter((r) => r[0] >= start));
      segments[0] = { ...segments[0], t: start * 1000 };
    }
    if (rows.length) segments = [{ t: rows[0][0] * 1000, res: sec }, ...segments];
  }
  return { rows, segments };
}

const fetchVeloHlRows: Fetcher = (symbol, res, begin, end) => fetchVeloRows(symbol, res, begin, end, 'hyperliquid');

/** Velo carries some Hyperliquid stocks; asking it first saves Hyperliquid's request limit. */
async function fetchHlPrice(coin: string, tierCount: number, now: number) {
  if (coin.includes(':')) {
    const recent = await fetchTier(coin, 0, now, fetchVeloHlRows);
    if (recent.length && now - recent[recent.length - 1][0] * 1000 < 5 * MIN)
      return fetchJoined(coin, tierCount, now, fetchVeloHlRows);
  }
  return fetchJoined(coin, tierCount, now, fetchHlRows);
}

async function fetchJoined(veloSymbol: string, tierCount: number, now: number, fetchRows: Fetcher = fetchVeloRows) {
  return joinTiers(await Promise.all(TIER_MINUTES.slice(0, tierCount).map((_, i) => fetchTier(veloSymbol, i, now, fetchRows))));
}

/** `venues`: null skips open interest altogether. */
export async function buildChartHistory(symbol: string, tfSec: number, perVenueOi: boolean, venues: string[] | null) {
  const now = Date.now();
  const tierCount = Math.max(1, TIER_MINUTES.filter((m) => m * 60 <= tfSec).length);
  const market = getMarket(symbol);
  const oiSymbol = market?.oi ?? symbol;
  const usable = market?.hlOiOnly ? ['hyperliquid'] : ALL_EXCHANGES;
  const picked = ALL_EXCHANGES.filter((ex) => venues?.includes(ex));
  const oiVenues = (picked.length ? picked : ALL_EXCHANGES).filter((ex) => usable.includes(ex));

  const oiByEx: Record<string, { t: number; o: number; h: number; l: number; c: number }[]> = {};
  for (const ex of ALL_EXCHANGES) oiByEx[ex] = [];
  const put = (ex: string, rows: Row[]) => {
    oiByEx[ex] = rows.map((r) => ({ t: r[0], o: r[1], h: r[2], l: r[3], c: r[4] }));
  };

  const [price] = await Promise.all([
    market?.hl ? fetchHlPrice(market.hl, tierCount, now) : fetchJoined(symbol, tierCount, now),
    ...(!venues
      ? []
      : perVenueOi
      ? usable.map(async (ex) => put(ex, (await fetchJoined(buildPerVenueOISymbol(oiSymbol, ex), tierCount, now)).rows))
      : // One summed series for the selected venues, stored under the first of them.
        oiVenues.length
        ? [fetchJoined(buildCompoundOISymbol(oiSymbol, oiVenues), tierCount, now).then((j) => put(oiVenues[0], j.rows))]
        : []),
  ]);

  const last = price.rows[price.rows.length - 1];
  if (!last || price.segments[price.segments.length - 1].res !== 60) {
    throw new Error(`No recent 1m data for ${symbol}`);
  }
  const bars = price.rows.map((r) => ({ t: r[0] * 1000, o: r[1], h: r[2], l: r[3], c: r[4], v: r[5] ?? 0 }));
  return { bars, oiByEx, segments: price.segments };
}
