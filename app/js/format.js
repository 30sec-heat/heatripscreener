/** "BTCUSDT" is crypto; "xyz:NVDA" is a stock, index, commodity or FX perp on a Hyperliquid builder dex. */
export const isStock = (s) => s.includes(':');
export const symName = (s) => (isStock(s) ? s.slice(s.indexOf(':') + 1) : s.replace(/USDT$/, ''));
export const symDex = (s) => (isStock(s) ? s.slice(0, s.indexOf(':')) : '');
/** For messages, where a stock and a coin can share a name (STX). */
export const symText = (s) => (isStock(s) ? `${symName(s)} (${symDex(s)})` : symName(s));
export const symPair = (s) => (isStock(s) ? `${symName(s)} · ${symDex(s)}` : `${symName(s)}/USDT`);

export function fP(p) {
  if (p == null) return '--';
  if (p >= 1000) return p.toFixed(2);
  if (p >= 100) return p.toFixed(3);
  if (p >= 1) return p.toFixed(4);
  return p.toFixed(6);
}

export function fN(n) {
  if (n == null || Number.isNaN(n)) return '--';
  if (Math.abs(n) >= 1e9) return (n / 1e9).toFixed(1) + 'B';
  if (Math.abs(n) >= 1e6) return (n / 1e6).toFixed(1) + 'M';
  if (Math.abs(n) >= 1e3) return (n / 1e3).toFixed(0) + 'K';
  return n.toFixed(0);
}

/** Compact magnitude with explicit + for gains (OI Δ, PnL, etc.). */
export function fSignedN(n) {
  if (n == null || Number.isNaN(n)) return '--';
  if (n > 0) return '+' + fN(n);
  return fN(n);
}
