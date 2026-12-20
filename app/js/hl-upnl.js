/** Hyperliquid longs' and shorts' unrealized PnL: per-minute values placed on the chart's bars. */

/**
 * For each bar, the latest value taken up to its close: { long: number[], short: number[] }.
 * `points` are [t, long, short] ascending by t (ms). Bars before the first point get NaN.
 */
export function alignUpnl(points, bars, tfMs) {
  const long = new Array(bars.length).fill(NaN);
  const short = new Array(bars.length).fill(NaN);
  let j = -1;
  for (let i = 0; i < bars.length; i++) {
    const close = bars[i].t + tfMs;
    while (j + 1 < points.length && points[j + 1][0] <= close) j++;
    if (j >= 0) {
      long[i] = points[j][1];
      short[i] = points[j][2];
    }
  }
  return { long, short };
}

/** Add newer points to the ones held; the last held point is the live one and is replaced. */
export function mergeUpnl(held, newer) {
  if (!newer.length) return held;
  const from = newer[0][0];
  let n = held.length;
  while (n > 0 && held[n - 1][0] >= from) n--;
  return held.slice(0, n).concat(newer);
}

/** What to show in place of the line. */
export function upnlNote(u) {
  if (u.loading) return 'Loading…';
  if (u.status === 'starting') return `Reading Hyperliquid wallets… ${Math.round((u.progress ?? 0) * 100)}%`;
  if (u.status === 'untracked') return 'Only crypto perps are tracked';
  if (u.status === 'unreachable') return 'Could not load';
  return 'No tracked positions yet';
}
