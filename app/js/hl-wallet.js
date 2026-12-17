import { symName } from './format.js';

/** Perp markets a Hyperliquid wallet traded. Asked from the browser, so the address never reaches our server. */
const INFO = 'https://api.hyperliquid.xyz/info';
const PAGE = 2000; // most fills Hyperliquid returns per request
const MAX_OLDER_PAGES = 5; // it keeps the latest 10,000

const ADDRESS = /(?<![0-9a-z])0x[0-9a-f]{40}(?![0-9a-z])/gi;
const PRIVATE_KEY = /(?<![0-9a-z])(0x)?[0-9a-f]{64}(?![0-9a-z])/i;

export const looksLikePrivateKey = (text) => PRIVATE_KEY.test(text);

/** Split pasted text into wallet addresses and everything else. */
export function takeAddresses(text) {
  const addresses = [...new Set((text.match(ADDRESS) ?? []).map((a) => a.toLowerCase()))];
  return { addresses, rest: text.replace(ADDRESS, ' ') };
}

async function info(body) {
  const r = await fetch(INFO, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  if (r.status === 429) throw new Error('Hyperliquid is limiting requests. Try again in a minute.');
  if (!r.ok) throw new Error('Hyperliquid did not answer. Try again.');
  return r.json();
}

const isPerp = (f) => !f.coin.startsWith('@') && !f.coin.includes('/');
const orderCount = (fills) => new Set(fills.map((f) => f.oid)).size;

/**
 * Coins in the last `limit` perp trades, most traded first. One order is one trade, however many
 * fills it took.
 */
export async function tradedCoins(user, limit = 1000) {
  const recent = await info({ type: 'userFills', user });
  let fills = recent.filter(isPerp);
  if (recent.length >= PAGE && orderCount(fills) < limit) {
    // Older fills can only be read forwards from the oldest one kept.
    const until = recent[recent.length - 1].time;
    let from = 0;
    for (let i = 0; i < MAX_OLDER_PAGES; i++) {
      const page = await info({ type: 'userFillsByTime', user, startTime: from, endTime: until });
      fills = fills.concat(page.filter(isPerp));
      if (page.length < PAGE) break;
      from = page[page.length - 1].time + 1;
    }
  }
  fills.sort((a, b) => b.time - a.time);
  const orders = new Map();
  for (const f of fills) {
    if (orders.has(f.oid)) continue;
    if (orders.size >= limit) break;
    orders.set(f.oid, f.coin);
  }
  const counts = new Map();
  for (const c of orders.values()) counts.set(c, (counts.get(c) ?? 0) + 1);
  return { trades: orders.size, coins: [...counts].sort((a, b) => b[1] - a[1]).map(([c]) => c) };
}

/** Hyperliquid coin name to the symbol listed here, or undefined (delisted). */
export function coinToSymbol(coin, known) {
  if (known.has(coin)) return coin;
  if (coin.includes(':')) {
    // The same stock on another dex is listed once.
    const name = symName(coin);
    return [...known].find((s) => s.includes(':') && symName(s) === name);
  }
  return [`${coin}USDT`, `1000${coin.replace(/^k(?=[A-Z])/, '')}USDT`].find((s) => known.has(s));
}
