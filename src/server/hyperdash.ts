/**
 * Hyperdash PnL cohorts on the chart: positions of the "Very Profitable" (+$100K to +$1M all-time PnL)
 * and "Very Unprofitable" (-$100K to -$1M) Hyperliquid wallets, shown like the Mirrorly markers.
 *
 * Hyperdash lists each cohort wallet's open positions but not when they were opened, so:
 *  - a position that appears between two polls is "opened now" (then refined from the wallet's fills);
 *  - a position that was already there on the first poll gets its open time from Hyperliquid fills;
 *  - a position that disappears is closed, with the exit taken from the fills.
 * Only positions of at least MIN_NOTIONAL are tracked; smaller ones are noise on a chart.
 *
 * Built to cost nothing while nobody is looking: the cohorts are polled only while a chart is asking
 * for them, and Hyperliquid is asked about a wallet only for markets someone has open.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { assetKey, chartAssetKey } from './mirrorly.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
/** DATA_DIR points at a mounted volume in production, so state survives deploys. */
const DATA_PATH = path.join(process.env.DATA_DIR || path.join(__dirname, '../../data'), 'hyperdash.json');

const GRAPHQL = process.env.HYPERDASH_GRAPHQL_URL ?? 'https://api.hyperdash.com/graphql';
const HL_INFO = 'https://api.hyperliquid.xyz/info';
const MIN_NOTIONAL = Math.max(1000, Number(process.env.HYPERDASH_MIN_NOTIONAL) || 100_000);
const POLL_MS = Math.max(60_000, Number(process.env.HYPERDASH_POLL_MS) || 300_000);
/** No chart has asked for this long: stop polling, and stop looking up a market's wallets. */
const IDLE_MS = 12 * 60_000;
const PAGE = 100; // the API's maximum
const PAGE_GAP_MS = 300;
const MAX_PAGES = 60;
/** Hyperliquid allows 1200 weight a minute per IP; a fills call costs 20 to ~120. Stay far below. */
const HL_GAP_MS = 4000;
const DAY = 86_400_000;
const DISPLAY_CLOSED_MS = 7 * DAY;
const PRUNE_CLOSED_AFTER_MS = 8 * DAY;
/** How far back fills are read, and so how old a position can be and still get a marker. */
const FILLS_WINDOW_MS = 10 * DAY;
const FILLS_CAP = 2000;
const REVERIFY_MS = 15 * 60_000;
const SAVE_DEBOUNCE_MS = 60_000;
/** Liquidation prices move with margin and funding; re-read them this often while a market is open. */
const LIQ_REFRESH_MS = 30 * 60_000;
/** A wallet-state call is cheap for Hyperliquid (weight 2), so those may go faster than fills. */
const HL_STATE_GAP_MS = 1200;
const HISTORY_MS = 7.5 * DAY;
const HISTORY_CAP = 3000;

export const HYPERDASH_COHORTS = {
  very_profitable: { label: 'Very profitable', range: '+$100K to +$1M all-time PnL' },
  very_unprofitable: { label: 'Very unprofitable', range: '-$100K to -$1M all-time PnL' },
} as const;
export type HyperdashCohort = keyof typeof HYPERDASH_COHORTS;
const COHORT_IDS = Object.keys(HYPERDASH_COHORTS) as HyperdashCohort[];

export type HyperdashPosition = {
  id: string;
  wallet: string;
  coin: string;
  cohort: HyperdashCohort;
  side: 'long' | 'short';
  entryPrice: number;
  /** Price of the fill that opened the position, once known. */
  firstEntryPrice: number | null;
  exitPrice: number | null;
  /** USD notional, at its largest while tracked (a position being scaled out keeps its headline size). */
  notional: number;
  name: string;
  /** The wallet's all-time perp PnL, which is what puts it in the cohort. */
  traderPnl: number | null;
  /** When the wallet last traded, by Hyperdash's count; orders the look-ups. */
  lastTradeMs: number;
  /** null: opened before we started watching and not found in the wallet's recent fills. */
  openedMs: number | null;
  /** The open time came from a fill rather than from the time we first saw the position. */
  openExact: boolean;
  /** Fills were checked for the open (and, once closed, for the exit). */
  openChecked: boolean;
  exitChecked: boolean;
  firstSeenMs: number;
  lastSeenMs: number;
  closedMs: number | null;
  unrealizedPnl: number | null;
  realizedPnl: number | null;
  /** The wallet was missing from the last cohort pages (shrank, or left the cohort): unconfirmed. */
  absent: boolean;
  verifiedMs: number;
  /** Liquidation price from Hyperliquid, and when it was read (0: never). */
  liqPx?: number | null;
  liqMs?: number;
};

type CohortTrader = {
  address: string;
  perpPnl: number | string | null;
  displayName: string | null;
  label: string | null;
  totalNotional: number;
  lastTradeAt: number | null;
  positions: { coin: string; size: number; notionalSize: number; unrealizedPnl: number; entryPrice: number }[];
};

const QUERY = `query GetPnlCohort($id: String!, $limit: Int!, $offset: Int!, $sortBy: CohortTraderSortInput) {
  analytics {
    pnlCohort(id: $id) {
      topTraders(limit: $limit, offset: $offset, sortBy: $sortBy) {
        hasMore
        traders {
          address
          perpPnl
          displayName
          label
          totalNotional
          lastTradeAt
          positions { coin size notionalSize unrealizedPnl entryPrice }
        }
      }
    }
  }
}`;

const store = new Map<string, HyperdashPosition>();
/** Per asset: [time, winners' net USD, losers' net USD] at each poll where it changed. */
const history = new Map<string, [number, number, number][]>();
/** Cohorts polled without a gap since; before that, anything new may have opened at any time. */
const baselined = new Set<HyperdashCohort>();
/** Markets a chart asked for, and when: the only ones worth Hyperliquid look-ups. */
const wanted = new Map<string, number>();
let lastDemandMs = 0;
let polling = false;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
const status = { lastPollMs: 0, lastOkMs: 0, lastError: '' };

const keyOf = (wallet: string, coin: string) => `${wallet.toLowerCase()}|${coin}`;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const num = (v: unknown): number | null => {
  const n = Number(v);
  return v != null && Number.isFinite(n) ? n : null;
};

/* ---------- disk ---------- */

function loadDisk() {
  try {
    const d = JSON.parse(fs.readFileSync(DATA_PATH, 'utf8')) as {
      positions?: HyperdashPosition[];
      history?: Record<string, [number, number, number][]>;
    };
    for (const [k, rows] of Object.entries(d.history ?? {})) if (Array.isArray(rows)) history.set(k, rows);
    for (const p of d.positions ?? []) {
      if (!p?.wallet || !p.coin || !(p.cohort in HYPERDASH_COHORTS)) continue;
      p.lastTradeMs ??= 0;
      p.absent ??= false;
      store.set(p.closedMs ? p.id : keyOf(p.wallet, p.coin), p);
    }
  } catch {
    /* first run */
  }
}

function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    fs.promises
      .mkdir(path.dirname(DATA_PATH), { recursive: true })
      .then(() => fs.promises.writeFile(DATA_PATH, JSON.stringify({ positions: [...store.values()], history: Object.fromEntries(history) }), 'utf8'))
      .catch(() => {
        /* read-only disk */
      });
  }, SAVE_DEBOUNCE_MS);
  saveTimer.unref?.();
}

function prune() {
  const cutoff = Date.now() - PRUNE_CLOSED_AFTER_MS;
  for (const [k, p] of store) if (p.closedMs != null && p.closedMs < cutoff) store.delete(k);
}

/** Closed positions move to their own key so the wallet can open the same coin again. */
function close(p: HyperdashPosition, closedMs: number) {
  store.delete(keyOf(p.wallet, p.coin));
  p.closedMs = closedMs;
  p.unrealizedPnl = null;
  p.absent = false;
  // Never charted (open time unknown and not worth asking): nothing to show an exit for.
  if (p.openedMs == null && p.openChecked) return;
  store.set(p.id, p);
}

/* ---------- Hyperliquid look-ups (one slow queue, only for markets on screen) ---------- */

/** `rank`: higher goes first. */
type Job = { wallet: string; kind: 'fills' | 'state'; rank: number };
const queue: Job[] = [];
let working = false;

function enqueue(wallet: string, kind: Job['kind'], rank: number) {
  const i = queue.findIndex((j) => j.wallet === wallet && j.kind === kind);
  if (i >= 0) {
    if (queue[i].rank >= rank) return;
    queue.splice(i, 1);
  }
  let at = queue.findIndex((j) => j.rank < rank);
  if (at < 0) at = queue.length;
  queue.splice(at, 0, { wallet, kind, rank });
  void work();
}

const isWanted = (coin: string, now: number) => now - (wanted.get(assetKey(coin)) ?? 0) < IDLE_MS;

/** Queue what the markets on screen still need: open times, exits, and wallets that dropped off the pages. */
function requestLookups() {
  const now = Date.now();
  for (const p of store.values()) {
    const needsFills = !p.openChecked || (p.closedMs != null && !p.exitChecked);
    const needsState = p.closedMs == null && p.absent && now - p.verifiedMs > REVERIFY_MS;
    const needsLiq = p.closedMs == null && now - (p.liqMs ?? 0) > LIQ_REFRESH_MS;
    if ((!needsFills && !needsState && !needsLiq) || !isWanted(p.coin, now)) continue;
    if (needsState) enqueue(p.wallet, 'state', now);
    // Liquidation prices come last, biggest positions first.
    else if (needsLiq) enqueue(p.wallet, 'state', p.notional);
    if (!needsFills) continue;
    // Seen opening or closing: recent for certain, so first. The rest by how recently the wallet traded.
    const live = p.openedMs != null || p.closedMs != null;
    if (!live && !p.lastTradeMs) continue; // not polled since loading: wait for the wallet's last trade time
    if (!live && now - p.lastTradeMs > FILLS_WINDOW_MS) p.openChecked = true; // too old to find, or to chart
    else enqueue(p.wallet, 'fills', live ? now : p.lastTradeMs);
  }
}

async function hlInfo(body: unknown): Promise<unknown> {
  const r = await fetch(HL_INFO, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  if (!r.ok) throw new Error(`hyperliquid ${r.status}`);
  return r.json();
}

async function work() {
  if (working) return;
  working = true;
  try {
    let lastKind: Job['kind'] = 'state';
    for (;;) {
      // Take turns between the two kinds, so liquidation prices do not wait behind every fills look-up.
      const turn = queue.findIndex((j) => j.kind !== lastKind);
      const job = queue.splice(turn < 0 ? 0 : turn, 1)[0];
      if (!job) break;
      lastKind = job.kind;
      try {
        if (job.kind === 'fills') await resolveFromFills(job.wallet);
        else await verifyState(job.wallet);
      } catch {
        /* asked for again while the market stays on screen */
      }
      await sleep(job.kind === 'state' ? HL_STATE_GAP_MS : HL_GAP_MS);
    }
  } finally {
    working = false;
  }
}

type Fill = { coin: string; px: string; sz: string; side: 'B' | 'A'; time: number; startPosition: string; closedPnl: string };

const positionsOf = (wallet: string) => [...store.values()].filter((p) => p.wallet === wallet);

/** The wallet's fills of the last days; for a wallet too busy for that to fit one page, its latest page. */
async function recentFills(wallet: string): Promise<Fill[] | null> {
  let raw = await hlInfo({
    type: 'userFillsByTime',
    user: wallet,
    startTime: Date.now() - FILLS_WINDOW_MS,
    aggregateByTime: true,
  });
  if (Array.isArray(raw) && raw.length >= FILLS_CAP) {
    await sleep(HL_GAP_MS);
    raw = await hlInfo({ type: 'userFills', user: wallet, aggregateByTime: true });
  }
  return Array.isArray(raw) ? (raw as Fill[]).slice().sort((a, b) => a.time - b.time) : null;
}

/** Open time, first fill price, exit and realized PnL from the wallet's recent fills. */
async function resolveFromFills(wallet: string) {
  const todo = positionsOf(wallet).filter((p) => !p.openChecked || (p.closedMs != null && !p.exitChecked));
  if (!todo.length) return;
  const fills = await recentFills(wallet);
  if (!fills) return;

  for (const p of todo) {
    const sign = p.side === 'long' ? 1 : -1;
    // Each stretch from flat (or from the other side) back to flat is one position.
    const runs: { open: Fill; close: Fill | null; pnl: number }[] = [];
    let run: (typeof runs)[number] | null = null;
    for (const f of fills) {
      if (f.coin !== p.coin) continue;
      const before = Number(f.startPosition);
      const after = before + (f.side === 'B' ? 1 : -1) * Number(f.sz);
      const flat = Math.abs(after) < 1e-9 * Math.max(1, Math.abs(before));
      if (run && !run.close) {
        run.pnl += Number(f.closedPnl) || 0;
        if (flat || Math.sign(after) === -sign) run.close = f;
      }
      const opens = !flat && Math.sign(after) === sign && (Math.abs(before) < 1e-12 || Math.sign(before) === -sign);
      if (opens) {
        run = { open: f, close: null, pnl: 0 };
        runs.push(run);
      }
    }

    if (p.closedMs == null) {
      const cur = runs[runs.length - 1];
      p.openChecked = true;
      if (cur && !cur.close) {
        p.openedMs = cur.open.time;
        p.openExact = true;
        p.firstEntryPrice = num(cur.open.px);
      }
      continue;
    }

    // Closed: the finished stretch that started when ours did, else the last one that ended by now.
    const done = runs.filter((r) => r.close);
    const mineRun =
      (p.openExact ? done.find((r) => r.open.time === p.openedMs) : undefined) ??
      [...done].reverse().find((r) => r.close!.time <= p.closedMs! + POLL_MS);
    p.openChecked = true;
    p.exitChecked = true;
    if (!mineRun) {
      if (p.openedMs == null) store.delete(p.id); // nothing to chart
      continue;
    }
    if (!p.openExact) {
      p.openedMs = mineRun.open.time;
      p.openExact = true;
      p.firstEntryPrice = num(mineRun.open.px);
    }
    p.closedMs = mineRun.close!.time;
    p.exitPrice = num(mineRun.close!.px);
    p.realizedPnl = mineRun.pnl;
  }
  scheduleSave();
}

/** The wallet dropped off the cohort pages: ask Hyperliquid whether its tracked positions still exist. */
async function verifyState(wallet: string) {
  const open = positionsOf(wallet).filter((p) => p.closedMs == null);
  if (!open.length) return;
  const dexes = new Set(open.map((p) => (p.coin.includes(':') ? p.coin.split(':')[0] : '')));
  const live = new Map<string, { szi: number; upnl: number | null; liq: number | null }>();
  for (const dex of dexes) {
    const st = (await hlInfo({ type: 'clearinghouseState', user: wallet, ...(dex ? { dex } : {}) })) as {
      assetPositions?: { position?: { coin?: string; szi?: string; unrealizedPnl?: string; liquidationPx?: string | null } }[];
    };
    if (!Array.isArray(st?.assetPositions)) return; // unknown answer: leave everything as it is
    for (const a of st.assetPositions) {
      const c = a.position;
      if (c?.coin) live.set(c.coin, { szi: Number(c.szi), upnl: num(c.unrealizedPnl), liq: num(c.liquidationPx) });
    }
  }
  const now = Date.now();
  for (const p of open) {
    const l = live.get(p.coin);
    if (l && Math.sign(l.szi) === (p.side === 'long' ? 1 : -1)) {
      p.verifiedMs = now;
      p.lastSeenMs = now;
      p.unrealizedPnl = l.upnl;
      p.liqPx = l.liq;
      p.liqMs = now;
    } else close(p, now);
  }
  scheduleSave();
}

/* ---------- Hyperdash polling (only while a chart is asking) ---------- */

async function fetchPage(cohort: HyperdashCohort, offset: number): Promise<{ traders: CohortTrader[]; hasMore: boolean }> {
  const r = await fetch(GRAPHQL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      query: QUERY,
      variables: { id: cohort, limit: PAGE, offset, sortBy: { field: 'positionValue', order: 'desc' } },
    }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!r.ok) throw new Error(`hyperdash ${r.status}`);
  const j = (await r.json()) as {
    errors?: { message?: string }[];
    data?: { analytics?: { pnlCohort?: { topTraders?: { traders?: CohortTrader[]; hasMore?: boolean } } } };
  };
  const tt = j.data?.analytics?.pnlCohort?.topTraders;
  if (!tt || !Array.isArray(tt.traders)) throw new Error(j.errors?.[0]?.message ?? 'hyperdash: unexpected answer');
  return { traders: tt.traders, hasMore: !!tt.hasMore };
}

/** Every wallet of the cohort that could hold a position of MIN_NOTIONAL (pages are sorted by position value). */
async function fetchCohort(cohort: HyperdashCohort): Promise<CohortTrader[]> {
  const out: CohortTrader[] = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const { traders, hasMore } = await fetchPage(cohort, page * PAGE);
    out.push(...traders);
    const last = traders[traders.length - 1];
    if (!hasMore || !last || !(last.totalNotional >= MIN_NOTIONAL)) break;
    await sleep(PAGE_GAP_MS);
  }
  return out;
}

function applyCohort(cohort: HyperdashCohort, traders: CohortTrader[]) {
  const now = Date.now();
  const isBaseline = !baselined.has(cohort);
  const walletsSeen = new Set<string>();
  const keysSeen = new Set<string>();

  for (const t of traders) {
    const wallet = String(t.address || '').toLowerCase();
    if (!wallet) continue;
    walletsSeen.add(wallet);
    for (const pos of t.positions ?? []) {
      const size = Number(pos.size);
      const notional = Math.abs(Number(pos.notionalSize));
      if (!pos.coin || !size || !Number.isFinite(notional)) continue;
      const key = keyOf(wallet, pos.coin);
      keysSeen.add(key);
      const side = size > 0 ? 'long' : 'short';
      let p = store.get(key);
      if (p && p.side !== side) {
        // Flipped between polls: the old position is over.
        close(p, now);
        p = undefined;
      }
      if (!p) {
        if (notional < MIN_NOTIONAL) continue;
        p = {
          id: `hd:${wallet}:${pos.coin}:${now}`,
          wallet,
          coin: pos.coin,
          cohort,
          side,
          entryPrice: Number(pos.entryPrice) || 0,
          firstEntryPrice: null,
          exitPrice: null,
          notional,
          name: '',
          traderPnl: null,
          lastTradeMs: 0,
          // Seen appearing between two polls: opened just now. Otherwise only the fills can tell.
          openedMs: isBaseline ? null : now,
          openExact: false,
          openChecked: false,
          exitChecked: false,
          firstSeenMs: now,
          lastSeenMs: now,
          closedMs: null,
          unrealizedPnl: null,
          realizedPnl: null,
          absent: false,
          verifiedMs: 0,
        };
        store.set(key, p);
      }
      p.cohort = cohort;
      p.entryPrice = Number(pos.entryPrice) || p.entryPrice;
      p.notional = Math.max(p.notional, notional);
      p.unrealizedPnl = num(pos.unrealizedPnl);
      p.name = t.displayName || t.label || '';
      p.traderPnl = num(t.perpPnl);
      p.lastTradeMs = Number(t.lastTradeAt) || p.lastTradeMs;
      p.lastSeenMs = now;
      p.absent = false;
    }
  }

  for (const p of [...store.values()]) {
    if (p.cohort !== cohort || p.closedMs != null || keysSeen.has(keyOf(p.wallet, p.coin))) continue;
    if (walletsSeen.has(p.wallet)) close(p, now);
    // Not on the pages at all: it shrank below the page cut-off or left the cohort. Unconfirmed until
    // its market is on screen and Hyperliquid is asked.
    else p.absent = true;
  }

  baselined.add(cohort);
}

function netByAsset(): Map<string, [number, number]> {
  const out = new Map<string, [number, number]>();
  for (const p of store.values()) {
    if (p.closedMs != null) continue;
    const k = assetKey(p.coin);
    let v = out.get(k);
    if (!v) out.set(k, (v = [0, 0]));
    v[p.cohort === 'very_profitable' ? 0 : 1] += p.side === 'long' ? p.notional : -p.notional;
  }
  return out;
}

/** After a complete poll: note each asset's cohort net exposure, if it moved since the last note. */
function recordHistory() {
  const now = Date.now();
  const net = netByAsset();
  for (const k of new Set([...net.keys(), ...history.keys()])) {
    const [w, l] = net.get(k) ?? [0, 0];
    let rows = history.get(k);
    const last = rows?.[rows.length - 1];
    if (last ? Math.round(last[1]) === Math.round(w) && Math.round(last[2]) === Math.round(l) : !w && !l) continue;
    if (!rows) history.set(k, (rows = []));
    rows.push([now, Math.round(w), Math.round(l)]);
    while (rows.length > HISTORY_CAP || (rows.length > 1 && rows[1][0] < now - HISTORY_MS)) rows.shift();
  }
}

async function pollOnce() {
  status.lastPollMs = Date.now();
  let ok = true;
  for (const cohort of COHORT_IDS) {
    try {
      // A partial list would look like mass closures, so a cohort is applied only when every page arrived.
      applyCohort(cohort, await fetchCohort(cohort));
    } catch (e) {
      ok = false;
      baselined.delete(cohort); // a missed round is a gap: what shows up next may not be new
      status.lastError = `${cohort}: ${(e as Error)?.message ?? e}`;
    }
  }
  if (ok) {
    status.lastOkMs = Date.now();
    status.lastError = '';
    recordHistory();
  }
  prune();
  requestLookups();
  scheduleSave();
}

async function pollWhileWatched() {
  if (polling) return;
  polling = true;
  try {
    // After a pause, positions that appear were opened at some unknown point during it.
    if (Date.now() - status.lastPollMs > POLL_MS * 2) baselined.clear();
    while (Date.now() - lastDemandMs < IDLE_MS) {
      try {
        await pollOnce();
      } catch {
        /* next round */
      }
      await sleep(POLL_MS);
    }
  } finally {
    polling = false;
  }
}

export function hyperdashProfileUrl(wallet: string): string {
  return /^0x[0-9a-f]{40}$/i.test(wallet) ? `https://hyperdash.com/address/${wallet}` : 'https://hyperdash.com/explore/cohorts';
}

/**
 * Chartable positions of one market: open ones with a known open time, and those closed in the last week.
 * Asking is what keeps the tracker awake and what queues this market's look-ups.
 */
export function getHyperdashForChartSymbol(chartSymbol: string): HyperdashPosition[] {
  if (process.env.HYPERDASH_DISABLE === '1') return [];
  const want = chartAssetKey(chartSymbol);
  const now = Date.now();
  const fresh = now - (wanted.get(want) ?? 0) > IDLE_MS;
  lastDemandMs = now;
  wanted.set(want, now);
  if (wanted.size > 200) for (const [k, t] of wanted) if (now - t > IDLE_MS) wanted.delete(k);
  if (fresh) requestLookups();
  void pollWhileWatched();

  const minClosed = now - DISPLAY_CLOSED_MS;
  const out: HyperdashPosition[] = [];
  for (const p of store.values()) {
    if (p.openedMs == null || assetKey(p.coin) !== want) continue;
    if (p.closedMs != null && p.closedMs < minClosed) continue;
    out.push(p);
  }
  return out.sort((a, b) => (b.openedMs ?? 0) - (a.openedMs ?? 0));
}

/** Open positions of a market whose opening time has not been looked up yet: listed, but not on the chart. */
export function getHyperdashUntimed(chartSymbol: string): HyperdashPosition[] {
  if (process.env.HYPERDASH_DISABLE === '1') return [];
  const want = chartAssetKey(chartSymbol);
  const out: HyperdashPosition[] = [];
  for (const p of store.values())
    if (p.openedMs == null && p.closedMs == null && assetKey(p.coin) === want) out.push(p);
  return out;
}

export type HyperdashBookRow = { cohort: HyperdashCohort; side: 'long' | 'short'; notional: number; openedMs: number | null; closedMs: number | null };

/** Every tracked position of one market, dated or not: enough to chart each cohort's net exposure. */
export function getHyperdashBook(chartSymbol: string): HyperdashBookRow[] {
  const want = chartAssetKey(chartSymbol);
  const out: HyperdashBookRow[] = [];
  for (const p of store.values())
    if (assetKey(p.coin) === want)
      out.push({ cohort: p.cohort, side: p.side, notional: p.notional, openedMs: p.openedMs, closedMs: p.closedMs });
  return out;
}

/**
 * Net open exposure (longs minus shorts, USD) of each cohort per asset: [winners, losers].
 * Reading it keeps the cohort poll awake, but queues no Hyperliquid look-ups.
 */
export function getHyperdashNetByAsset(): Map<string, [number, number]> {
  if (process.env.HYPERDASH_DISABLE === '1') return new Map();
  lastDemandMs = Date.now();
  void pollWhileWatched();
  return netByAsset();
}

/** Recorded cohort net exposure of one market: [time, winners, losers], oldest first. */
export function getHyperdashNetHistory(chartSymbol: string): [number, number, number][] {
  return history.get(chartAssetKey(chartSymbol)) ?? [];
}

/** Liquidation prices of the open cohort positions of one market, where Hyperliquid has been asked. */
export function getHyperdashLiqs(chartSymbol: string) {
  const want = chartAssetKey(chartSymbol);
  const out: { px: number; usd: number; side: 'long' | 'short'; cohort: HyperdashCohort }[] = [];
  for (const p of store.values())
    if (p.closedMs == null && p.liqPx != null && p.liqPx > 0 && assetKey(p.coin) === want)
      out.push({ px: p.liqPx, usd: Math.round(p.notional), side: p.side, cohort: p.cohort });
  return out;
}

export function hyperdashStatus() {
  let open = 0;
  let dated = 0;
  for (const p of store.values()) {
    if (p.closedMs != null) continue;
    open++;
    if (p.openedMs != null) dated++;
  }
  return { ...status, polling, minNotional: MIN_NOTIONAL, tracked: store.size, open, openWithKnownTime: dated, lookupsQueued: queue.length };
}

/** Loads what was tracked before; polling starts with the first chart that asks. */
export function startHyperdashIngestion() {
  if (process.env.HYPERDASH_DISABLE === '1') return;
  loadDisk();
  prune();
}
