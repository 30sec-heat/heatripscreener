import { fetchPerpUsdtTickerRows, type SlimTicker } from './binance-markets.js';
import { getHlLive, getHlMarkets, getHlStats, type HlMarket } from './hyperliquid.js';

/**
 * The site lists what trades as a perp on Hyperliquid:
 *  - crypto, charted from Binance where Binance has the same coin ("BTCUSDT");
 *  - crypto only Hyperliquid has, charted from Hyperliquid ("PURRUSDT");
 *  - stocks, indices, commodities and FX from builder dexes ("xyz:NVDA").
 */
export interface Market extends SlimTicker {
  /** Hyperliquid coin to chart; unset when the chart uses Binance. */
  hl?: string;
  /** Symbol to ask Velo for open interest, when it is not `symbol`. */
  oi?: string;
  /** A crypto coin shares this name, so open interest from other venues would be the wrong asset. */
  hlOiOnly?: boolean;
  /** The Hyperliquid coin behind this market, for funding and open interest in the screener. */
  hc?: string;
}

/** When several dexes list the same stock, show the first of these only. Unknown dexes come last. */
const DEX_ORDER = ['xyz', 'io', 'para', 'mkts'];
const dexRank = (d: string) => (DEX_ORDER.indexOf(d) + 1 || 99);

const near = (a: number, b: number, tol: number) => a > 0 && b > 0 && Math.abs(a / b - 1) < tol;

const stats = (m: HlMarket) => ({
  lastPrice: String(m.price),
  priceChangePercent: String(m.prevDay > 0 ? (m.price / m.prevDay - 1) * 100 : 0),
  quoteVolume: String(m.volume),
});

export async function fetchMarketRows(): Promise<Market[] | null> {
  const [binance, hl] = await Promise.all([
    fetchPerpUsdtTickerRows(),
    getHlMarkets().catch((e) => {
      console.warn('[markets] Hyperliquid list', e?.message ?? e);
      return [] as HlMarket[];
    }),
  ]);
  if (!binance?.length || !hl.length) return null;
  const bySym = new Map(binance.map((t) => [t.symbol, t]));
  const out = new Map<string, Market>();

  for (const m of hl.filter((x) => !x.dex)) {
    // Hyperliquid's kPEPE is Binance's 1000PEPE. The price must agree: some tickers are reused.
    const tries: [string, number][] = /^k[A-Z]/.test(m.coin)
      ? [[`1000${m.coin.slice(1)}USDT`, 1]]
      : [[`${m.coin}USDT`, 1], [`1000${m.coin}USDT`, 1000]];
    const hit = tries.find(([s, k]) => near(Number(bySym.get(s)?.lastPrice), m.price * k, 0.1) && !bySym.get(s)!.tradfi);
    if (hit) {
      const { tradfi: _, ...row } = bySym.get(hit[0])!;
      out.set(hit[0], { ...row, hc: m.coin });
    } else {
      const symbol = `${m.coin}USDT`;
      out.set(symbol, { symbol, ...stats(m), hl: m.coin, hc: m.coin });
    }
  }

  const seen = new Set<string>();
  for (const m of hl.filter((x) => x.dex).sort((a, b) => dexRank(a.dex) - dexRank(b.dex))) {
    const name = m.coin.slice(m.dex.length + 1);
    if (seen.has(name)) continue;
    seen.add(name);
    const twin = bySym.get(`${name}USDT`);
    const row: Market = { symbol: m.coin, ...stats(m), hl: m.coin, hc: m.coin };
    if (twin && !twin.tradfi) row.hlOiOnly = true;
    else if (twin && near(Number(twin.lastPrice), m.price, 0.05)) row.oi = twin.symbol;
    out.set(m.coin, row);
  }
  return [...out.values()].sort((a, b) => Number(b.quoteVolume) - Number(a.quoteVolume));
}

let rows: Market[] = [];
let index = new Map<string, Market>();

export function setMarkets(next: Market[]) {
  rows = next;
  index = new Map(next.map((m) => [m.symbol, m]));
}
export const getMarkets = () => rows;
export const getMarket = (symbol: string) => index.get(symbol);

/** Latest Hyperliquid prices on the rows that use them. */
export function withHlPrices(list: Market[]): Market[] {
  return list.map((r) => {
    const m = r.hl && getHlLive(r.hl);
    const extra = r.hc ? getHlStats(r.hc) : null;
    return m || extra ? { ...r, ...(m ? stats(m) : null), ...extra } : r;
  });
}
