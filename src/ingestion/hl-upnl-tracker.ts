import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { getHlCtx } from '../shared/hyperliquid.js';

/**
 * Unrealized PnL of Hyperliquid longs and shorts per coin, once a minute, from Hyperliquid's free API.
 *
 * Hyperliquid only reports positions per wallet, so the largest wallets of its public leaderboard
 * are read in rotation (size and entry price of every position). Positions change slowly but their
 * PnL moves with price, so every minute all stored positions are valued at the live mark price:
 * that needs no request. Only main-exchange perps are covered, and only the tracked wallets; the
 * share of open interest they hold is reported with the series.
 *
 * History starts when the server first runs. It is kept as long as the charts reach back (1-minute
 * values for two days, then coarser ones, 4-hour values for 330 days) and is stored in HISTORY_FILE:
 * one line is appended per minute, so a restart loses nothing.
 */
const INFO = 'https://api.hyperliquid.xyz/info';
const LEADERBOARD = 'https://stats-data.hyperliquid.xyz/Mainnet/leaderboard';
const MIN = 60_000;
const num = (v: string | undefined, d: number) => Number(v) || d;
/** Wallets followed, largest account value first. */
const WALLET_COUNT = num(process.env.HL_UPNL_WALLETS, 5000);
/**
 * Wallets read per minute. One read weighs 2 of the 1200 per minute Hyperliquid allows an address,
 * and the charts and the cohort markers need part of that.
 */
const READS_PER_MIN = num(process.env.HL_UPNL_READS_PER_MIN, 240);
/** Wallets with the largest positions are read every minute; the rest take turns. */
const HOT_COUNT = Math.min(100, Math.floor(READS_PER_MIN / 3));
const LEADERBOARD_TTL_MS = 24 * 60 * MIN;
/** Each minute is stored; older values only at coarser steps, like the chart history (see server/chart-history.ts). */
const TIER_STEPS: [stepMin: number, keepPoints: number][] = [
  [240, 1990],
  [60, 90 * 24],
  [15, 21 * 24 * 4],
  [5, 8 * 24 * 12],
  [1, 48 * 60],
];
const COMPACT_EVERY_MS = 24 * 60 * MIN;
/** DATA_DIR points at a mounted volume in production, so the history survives deploys. */
const HISTORY_FILE = path.join(
  process.env.DATA_DIR || path.join(path.dirname(fileURLToPath(import.meta.url)), '../../data'),
  'hl-upnl.jsonl',
);

type Position = { coin: string; size: number; entry: number }; // size < 0 is a short
const positions = new Map<string, Position[]>();
const notional = new Map<string, number>(); // per wallet, at its last read
let wallets: string[] = [];
let walletsAt = 0;
let nextWallet = 0;
/** Wallets still unread since start; nothing is recorded before each was read once. */
let unread = Infinity;

/** One series per coin; `t` is when the value was taken (ms), rows are [long, short] in USD. Coarsest first. */
interface Tier { step: number; keep: number; t: number[]; coins: Map<string, [number[], number[]]>; }
const tiers: Tier[] = TIER_STEPS.map(([m, keep]) => ({ step: m * MIN, keep, t: [], coins: new Map() }));
type Values = Record<string, [long: number, short: number]>;

interface Totals { long: number; short: number; longNtl: number; shortNtl: number; }

/** Value every stored position at the current mark price. */
function valueAll(): Map<string, Totals> {
  const out = new Map<string, Totals>();
  const px = new Map<string, number>();
  for (const list of positions.values())
    for (const p of list) {
      let mark = px.get(p.coin);
      if (mark === undefined) px.set(p.coin, (mark = getHlCtx(p.coin)?.price ?? 0));
      if (!(mark > 0)) continue;
      let a = out.get(p.coin);
      if (!a) out.set(p.coin, (a = { long: 0, short: 0, longNtl: 0, shortNtl: 0 }));
      const pnl = p.size * (mark - p.entry);
      if (p.size > 0) (a.long += pnl), (a.longNtl += p.size * mark);
      else (a.short += pnl), (a.shortNtl -= p.size * mark);
    }
  return out;
}

function push(tier: Tier, t: number, values: Values) {
  if (t <= (tier.t[tier.t.length - 1] ?? 0)) return;
  const n = tier.t.length;
  for (const coin in values) {
    let rows = tier.coins.get(coin);
    // A coin first seen now has no value for the earlier times.
    if (!rows) tier.coins.set(coin, (rows = [new Array(n).fill(null), new Array(n).fill(null)]));
    rows[0].push(values[coin][0]);
    rows[1].push(values[coin][1]);
  }
  tier.t.push(t);
  const full = tier.t.length > tier.keep;
  for (const [coin, rows] of tier.coins) {
    if (rows[0].length <= n) (rows[0].push(null as any), rows[1].push(null as any)); // no tracked position left
    if (full) (rows[0].shift(), rows[1].shift());
    if (rows[0].every((v) => v == null)) tier.coins.delete(coin);
  }
  if (full) tier.t.shift();
}

/** A value taken at `t` belongs to every tier whose step `t` falls on. */
function store(t: number, values: Values, onlyStep?: number) {
  for (const tier of tiers) if (onlyStep ? tier.step === onlyStep : t % tier.step === 0) push(tier, t, values);
}

let writing: Promise<unknown> = Promise.resolve();
const write = (job: () => Promise<unknown>) =>
  (writing = writing.then(job).catch((e) => console.warn('[hl-upnl] history file', e?.message ?? e)));

function record() {
  if (unread > 0) return;
  const t = Math.round(Date.now() / MIN) * MIN;
  const values: Values = {};
  for (const [coin, a] of valueAll()) values[coin] = [Math.round(a.long), Math.round(a.short)];
  store(t, values);
  write(() => fs.promises.appendFile(HISTORY_FILE, JSON.stringify({ t, c: values }) + '\n'));
}

/** Lines of the history file: { t, c: { coin: [long, short] }, k? }; `k` is the tier step of a compacted line. */
function load() {
  let lines: string[];
  try {
    lines = fs.readFileSync(HISTORY_FILE, 'utf8').split('\n');
  } catch {
    return; // first run
  }
  for (const line of lines) {
    if (!line) continue;
    try {
      const d = JSON.parse(line);
      if (d.t > 0 && d.c) store(d.t, d.c, d.k);
    } catch {
      /* a line cut short by a crash */
    }
  }
  const finest = tiers[tiers.length - 1];
  console.log(`[hl-upnl] loaded history: ${tiers[0].t.length} hours, ${finest.t.length} minutes`);
}

/** Rewrite the file with just what is still kept, so it stops growing. */
function compact() {
  write(async () => {
    const tmp = HISTORY_FILE + '.tmp';
    const out = fs.createWriteStream(tmp);
    for (const tier of tiers)
      for (let i = 0; i < tier.t.length; i++) {
        const c: Values = {};
        for (const [coin, rows] of tier.coins) if (rows[0][i] != null) c[coin] = [rows[0][i], rows[1][i]];
        if (!out.write(JSON.stringify({ t: tier.t[i], k: tier.step, c }) + '\n'))
          await new Promise((r) => out.once('drain', r));
      }
    await new Promise((ok, fail) => out.on('error', fail).end(ok));
    await fs.promises.rename(tmp, HISTORY_FILE);
  });
}

async function info<T>(body: unknown): Promise<T> {
  const r = await fetch(INFO, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  if (!r.ok) throw Object.assign(new Error(`Hyperliquid ${r.status}`), { status: r.status });
  return (await r.json()) as T;
}

async function loadWallets() {
  const r = await fetch(LEADERBOARD, { signal: AbortSignal.timeout(120_000) });
  if (!r.ok) throw new Error(`leaderboard ${r.status}`);
  const d = (await r.json()) as { leaderboardRows: { ethAddress: string; accountValue: string }[] };
  const top = d.leaderboardRows
    .map((x) => ({ a: x.ethAddress, v: Number(x.accountValue) || 0 }))
    .sort((x, y) => y.v - x.v)
    .slice(0, WALLET_COUNT)
    .map((x) => x.a);
  if (!top.length) throw new Error('leaderboard is empty');
  const keep = new Set(top);
  for (const w of positions.keys()) if (!keep.has(w)) (positions.delete(w), notional.delete(w));
  // Only the first pass holds recording back; wallets that join later are simply read in turn.
  unread = unread > 0 ? top.filter((w) => !positions.has(w)).length : 0;
  wallets = top;
  walletsAt = Date.now();
  console.log(`[hl-upnl] following ${top.length} wallets`);
}

type State = { assetPositions: { position: { coin: string; szi: string; entryPx: string; positionValue: string } }[] };

async function readWallet(w: string) {
  const s = await info<State>({ type: 'clearinghouseState', user: w });
  let ntl = 0;
  const list: Position[] = [];
  for (const { position: p } of s.assetPositions ?? []) {
    const size = Number(p.szi);
    const entry = Number(p.entryPx);
    if (!size || !(entry > 0)) continue;
    list.push({ coin: p.coin, size, entry });
    ntl += Math.abs(Number(p.positionValue)) || 0;
  }
  if (unread > 0 && !positions.has(w)) unread--;
  positions.set(w, list);
  notional.set(w, ntl);
}

/** This minute's wallets: the largest holders, then the next ones in turn. */
function pickWallets(): string[] {
  const hot = unread > 0 ? [] : [...notional].sort((a, b) => b[1] - a[1]).slice(0, HOT_COUNT).map(([w]) => w);
  const picked = new Set(hot);
  for (let i = 0; i < wallets.length && picked.size < READS_PER_MIN; i++) {
    picked.add(wallets[nextWallet]);
    nextWallet = (nextWallet + 1) % wallets.length;
  }
  return [...picked];
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function run() {
  for (;;) {
    const started = Date.now();
    try {
      if (started - walletsAt > LEADERBOARD_TTL_MS) await loadWallets();
    } catch (e: any) {
      console.warn('[hl-upnl] leaderboard', e?.message ?? e);
      walletsAt = wallets.length ? started - LEADERBOARD_TTL_MS + 10 * MIN : 0; // retry in 10 min, or next minute if none yet
    }
    const queue = pickWallets();
    const gap = MIN / READS_PER_MIN;
    let limited = false;
    const pending: Promise<void>[] = [];
    for (const w of queue) {
      if (limited) break;
      pending.push(
        readWallet(w).catch((e) => {
          if (e?.status === 429) limited = true;
        }),
      );
      await sleep(gap);
    }
    await Promise.all(pending);
    if (limited) {
      console.warn('[hl-upnl] rate limited, pausing');
      await sleep(MIN);
    }
    await sleep(Math.max(0, MIN - (Date.now() - started)));
  }
}

export type UpnlRow = [t: number, long: number, short: number];
export interface UpnlAnswer {
  points: UpnlRow[];
  /** Share of the coin's open interest held by the tracked longs and shorts (0 to 1). */
  coverage?: { long: number; short: number };
  /** Set while there is nothing to show: 'starting' (first pass over the wallets, `progress` 0 to 1) or 'untracked'. */
  status?: 'starting' | 'untracked';
  progress?: number;
}

/** Longs' and shorts' unrealized PnL of `coin` since `fromMs`: the finest values kept for each period, then now. */
export function getHlUpnl(coin: string, fromMs: number): UpnlAnswer {
  if (coin.includes(':')) return { points: [], status: 'untracked' };
  const points: UpnlRow[] = [];
  for (let k = 0; k < tiers.length; k++) {
    const tier = tiers[k];
    const rows = tier.coins.get(coin);
    if (!rows) continue;
    // A coarser tier only fills the time before the next finer one starts.
    const until = tiers.slice(k + 1).find((x) => x.t.length)?.t[0] ?? Infinity;
    for (let i = 0; i < tier.t.length; i++) {
      const t = tier.t[i];
      if (t >= until) break;
      if (t >= fromMs && rows[0][i] != null) points.push([t, rows[0][i], rows[1][i]]);
    }
  }
  if (unread > 0) {
    const progress = wallets.length ? 1 - unread / wallets.length : 0;
    return points.length ? { points } : { points, status: 'starting', progress };
  }
  const now = valueAll().get(coin);
  const ctx = getHlCtx(coin);
  if (!now) return { points };
  points.push([Date.now(), Math.round(now.long), Math.round(now.short)]);
  const oiUsd = ctx?.oiUsd ?? 0;
  return oiUsd > 0 ? { points, coverage: { long: now.longNtl / oiUsd, short: now.shortNtl / oiUsd } } : { points };
}

export function startHlUpnlTracker() {
  if (process.env.HL_UPNL_DISABLE === '1') return;
  fs.mkdirSync(path.dirname(HISTORY_FILE), { recursive: true });
  load();
  compact();
  setInterval(compact, COMPACT_EVERY_MS);
  void run();
  // Just after each minute closes.
  setTimeout(() => {
    record();
    setInterval(record, MIN);
  }, MIN - (Date.now() % MIN) + 500);
  console.log(`[hl-upnl] tracking ${WALLET_COUNT} wallets, ${READS_PER_MIN} reads a minute, history in ${HISTORY_FILE}`);
}
