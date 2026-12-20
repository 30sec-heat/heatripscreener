import http from 'http';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { SERVER_PORT, SYMBOLS, TIMEFRAMES } from '../shared/config.js';
import { fetchMarketRows, getMarket, getMarkets, setMarkets, withHlPrices, type Market } from '../shared/markets.js';
import { startHyperliquidWs } from '../shared/hyperliquid.js';
import { getHlUpnl, startHlUpnlTracker } from '../ingestion/hl-upnl-tracker.js';
import { BUNDLED_TICKERS } from '../data/bundled-tickers.gen.js';
import { setupWebSocket } from './ws-handler.js';
import { startOIPoller, isBanned, checkBanResponse } from '../ingestion/oi-poller.js';
import { startVeloLivePoller } from '../ingestion/velo-live-bars.js';
import { applyLiveTickerOverlay, startBinanceMiniTickerWs } from '../ingestion/binance-mini-ticker-ws.js';
import { getNewsItems, startNewsTelegramPoller } from '../ingestion/news-telegram.js';
import { ALL_EXCHANGES } from '../shared/velo.js';
import { buildChartHistory } from './chart-history.js';
import {
  startMirrorlyIngestion,
  getMirrorlyForChartSymbol,
  mirrorlyProfileUrl,
  chartAssetKey,
} from './mirrorly.js';
import {
  startHyperdashIngestion,
  getHyperdashForChartSymbol,
  getHyperdashBook,
  getHyperdashNetHistory,
  getHyperdashLiqs,
  getHyperdashNetByAsset,
  hyperdashProfileUrl,
  getHyperdashUntimed,
  type HyperdashPosition,
  hyperdashStatus,
  HYPERDASH_COHORTS,
} from './hyperdash.js';
import { fetchWallSegments } from './tapesurf-walls.js';
import { handleAuth } from './auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR = path.resolve(__dirname, '../../app');

const MIME: Record<string, string> = {
  '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css',
  '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg',
};

/** Send text/JSON, gzipped when the client accepts it. */
function sendCompressed(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  headers: Record<string, string>,
  body: string | Buffer,
) {
  const h: Record<string, string> = { ...headers, Vary: 'Accept-Encoding' };
  if (body.length < 1024 || !/\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''))) {
    res.writeHead(200, h);
    res.end(body);
    return;
  }
  zlib.gzip(body, { level: 5 }, (err, out) => {
    if (!err) h['Content-Encoding'] = 'gzip';
    res.writeHead(200, h);
    res.end(err ? body : out);
  });
}

/**
 * Production build (`npm run build`): the scripts as one minified file. It and the stylesheet are
 * then served under a content hash and cached by browsers for good; the page itself is never cached,
 * so a deploy still shows up on the next load. Without a build (local work) the modules are served as they are.
 */
const BUNDLE = path.join(APP_DIR, 'dist/main.js');
const hashOf = (file: string) => crypto.createHash('sha1').update(fs.readFileSync(file)).digest('hex').slice(0, 12);
function buildIndexHtml(): string | null {
  try {
    const built = fs.statSync(BUNDLE).mtimeMs;
    const jsDir = path.join(APP_DIR, 'js');
    // A bundle older than the sources is left over from an earlier build: ignore it.
    if (fs.readdirSync(jsDir).some((f) => fs.statSync(path.join(jsDir, f)).mtimeMs > built)) return null;
    return fs
      .readFileSync(path.join(APP_DIR, 'index.html'), 'utf8')
      .replace(/^<link rel="modulepreload"[^>]*>\r?\n/gm, '')
      .replace('src="/js/main.js"', `src="/dist/main.js?v=${hashOf(BUNDLE)}"`)
      .replace('href="/styles.css"', `href="/styles.css?v=${hashOf(path.join(APP_DIR, 'styles.css'))}"`);
  } catch {
    return null;
  }
}
const INDEX_HTML = buildIndexHtml();
console.log(INDEX_HTML ? '[static] serving the minified bundle' : '[static] serving source modules (no current build)');

/** Gzipped static files, kept so each is compressed once and not on every request. */
const gzCache = new Map<string, Buffer>();
function sendStatic(req: http.IncomingMessage, res: http.ServerResponse, headers: Record<string, string>, body: Buffer) {
  const h: Record<string, string> = { ...headers, Vary: 'Accept-Encoding' };
  if (body.length < 1024 || !/\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''))) {
    res.writeHead(200, h);
    res.end(body);
    return;
  }
  const key = headers.ETag;
  let gz = gzCache.get(key);
  if (!gz) {
    gz = zlib.gzipSync(body, { level: 9 });
    if (gzCache.size > 200) gzCache.clear();
    gzCache.set(key, gz);
  }
  h['Content-Encoding'] = 'gzip';
  res.writeHead(200, h);
  res.end(gz);
}

const TICKERS_SNAPSHOT = path.join(APP_DIR, 'tickers.json');

function readTickerSnapshot(): Market[] {
  if (BUNDLED_TICKERS.length > 0) return BUNDLED_TICKERS.map((t) => ({ ...t }));
  try {
    const raw = fs.readFileSync(TICKERS_SNAPSHOT, 'utf8');
    const d = JSON.parse(raw);
    if (Array.isArray(d) && d.length > 0) return d;
  } catch {
    /* missing */
  }
  return [];
}

setMarkets(readTickerSnapshot());

async function refreshTickers() {
  if (!isBanned()) {
    const rows = await fetchMarketRows();
    if (rows && rows.length > 0) {
      setMarkets(rows);
      try {
        fs.mkdirSync(path.dirname(TICKERS_SNAPSHOT), { recursive: true });
        fs.writeFileSync(TICKERS_SNAPSHOT, JSON.stringify(rows));
      } catch {
        /* read-only fs */
      }
    } else {
      try {
        const r = await fetch('https://fapi.binance.com/fapi/v1/ticker/24hr');
        const d = await r.json();
        if (Array.isArray(d)) checkBanResponse(d);
      } catch {
        /* ignore */
      }
    }
  }

  // Nobody on the site: the list only needs to stay roughly current.
  setTimeout(refreshTickers, Date.now() - tickersWantedAt < 60_000 ? 12_000 : 120_000);
}
let tickersWantedAt = Date.now();

function isKnownSymbol(s: unknown): s is string {
  return typeof s === 'string' && getMarket(s) !== undefined;
}

/** One bad request must never take the server down. */
const server = http.createServer((req, res) => {
  handleRequest(req, res).catch((e) => {
    console.error('[http]', req.method, e?.message ?? e);
    if (!res.headersSent) res.writeHead(500);
    res.end();
  });
});

async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse) {
  let url: URL;
  try {
    url = new URL(req.url ?? '/', `http://localhost:${SERVER_PORT}`);
  } catch {
    res.writeHead(400); res.end('Bad Request');
    return;
  }
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');

  /** Railway/orchestrator probes — no disk, finishes before static routes (unblocks queued deploys). */
  if (url.pathname === '/health' || url.pathname === '/healthz') {
    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end('ok');
    return;
  }

  if (await handleAuth(req, res, url.pathname)) return;

  // Returns { bars, oiByEx, segments }: the finest rows available for the timeframe (see chart-history.ts).
  // The client computes net L/S on them and aggregates to the timeframe.
  if (url.pathname === '/api/chart') {
    const symbol = url.searchParams.get('symbol') ?? 'BTCUSDT';
    const tfSec = Number(url.searchParams.get('tf')) || 60;
    const perVenueOi = url.searchParams.get('perVenueOi') === '1';
    // `oi=0`: price only (the compare overlay).
    const venues = url.searchParams.get('oi') === '0' ? null : (url.searchParams.get('venues') ?? '').split(',');
    if (!isKnownSymbol(symbol)) {
      res.writeHead(404); res.end('Unknown symbol');
      return;
    }
    try {
      const payload = await buildChartHistory(symbol, tfSec, perVenueOi, venues);
      sendCompressed(
        req,
        res,
        { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' },
        JSON.stringify(payload),
      );
    } catch (e: any) {
      res.writeHead(502); res.end(e.message);
    }
    return;
  }

  if (url.pathname === '/api/exchanges') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify(ALL_EXCHANGES)); return;
  }
  if (url.pathname === '/api/symbols') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify(SYMBOLS)); return;
  }
  if (url.pathname === '/api/tickers' || url.pathname === '/tickers.json') {
    tickersWantedAt = Date.now();
    sendCompressed(
      req,
      res,
      {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'public, max-age=2',
      },
      JSON.stringify(withHlPrices(applyLiveTickerOverlay(getMarkets()))),
    );
    return;
  }

  if (url.pathname === '/api/news') {
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'public, max-age=15',
    });
    res.end(JSON.stringify({ items: getNewsItems() }));
    return;
  }

  if (url.pathname === '/api/tapesurf-walls') {
    const symbol = url.searchParams.get('symbol') ?? 'BTCUSDT';
    const fromMs = parseInt(url.searchParams.get('fromMs') ?? '', 10);
    const toMs = parseInt(url.searchParams.get('toMs') ?? '', 10);
    const topPerSide = parseInt(url.searchParams.get('top') ?? '4', 10);
    const minNotionalUsd = parseInt(url.searchParams.get('minUsd') ?? '350000', 10);

    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs || !isKnownSymbol(symbol)) {
      res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify({ error: 'known symbol, fromMs and toMs required', segments: [] }));
      return;
    }

    if (getMarket(symbol)?.hl) {
      // The walls feed only covers Binance markets.
      res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify({ segments: [] }));
      return;
    }

    try {
      const { segments, error } = await fetchWallSegments({
        symbol,
        fromMs,
        toMs,
        topPerSide: Number.isFinite(topPerSide) ? topPerSide : 4,
        minNotionalUsd: Number.isFinite(minNotionalUsd) ? minNotionalUsd : 350_000,
      });
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'public, max-age=25',
      });
      res.end(JSON.stringify(error ? { segments, error } : { segments }));
    } catch (e: any) {
      res.writeHead(500, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify({ segments: [], error: e?.message ?? String(e) }));
    }
    return;
  }

  if (url.pathname === '/api/mirrorly') {
    const symbol = url.searchParams.get('symbol') ?? 'BTCUSDT';
    const positions = getMirrorlyForChartSymbol(symbol).map((p) => ({
      positionId: p.positionId,
      symbol: p.symbol,
      side: p.side,
      entryPrice: p.entryPrice,
      firstEntryPrice: p.firstEntryPrice,
      exitPrice: p.exitPrice,
      notionalUsd: p.positionSize,
      name: p.name,
      opened: new Date(p.openedMs).toISOString(),
      closed: p.closedMs != null ? new Date(p.closedMs).toISOString() : null,
      exchangeRef: p.exchangeRef,
      exchangeIdentifier: p.exchangeIdentifier,
      unrealizedPnl: p.unrealizedPnl,
      realizedPnl: p.realizedPnl,
      profileUrl: mirrorlyProfileUrl(p.exchangeIdentifier),
    }));
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'public, max-age=8',
    });
    res.end(JSON.stringify({ positions }));
    return;
  }

  // Same row shape as /api/mirrorly, so the chart draws both kinds of marker the same way.
  if (url.pathname === '/api/hyperdash') {
    const symbol = url.searchParams.get('symbol') ?? 'BTCUSDT';
    const toRow = (p: HyperdashPosition) => ({
      source: 'hyperdash',
      positionId: p.id,
      symbol: p.coin,
      side: p.side,
      entryPrice: p.entryPrice,
      firstEntryPrice: p.firstEntryPrice,
      exitPrice: p.exitPrice,
      notionalUsd: p.notional,
      name: p.name || `${p.wallet.slice(0, 6)}…${p.wallet.slice(-4)}`,
      opened: p.openedMs != null ? new Date(p.openedMs).toISOString() : null,
      openedExact: p.openExact,
      liqPx: p.liqPx ?? null,
      closed: p.closedMs != null ? new Date(p.closedMs).toISOString() : null,
      exchangeRef: 'Hyperliquid',
      exchangeIdentifier: p.wallet,
      unrealizedPnl: p.unrealizedPnl,
      realizedPnl: p.realizedPnl,
      cohort: p.cohort,
      cohortLabel: HYPERDASH_COHORTS[p.cohort].label,
      traderPnl: p.traderPnl,
      profileUrl: hyperdashProfileUrl(p.wallet),
    });
    const positions = getHyperdashForChartSymbol(symbol).map(toRow);
    const untimed = getHyperdashUntimed(symbol).map(toRow);
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'public, max-age=8',
    });
    res.end(JSON.stringify({
        positions,
        untimed,
        book: getHyperdashBook(symbol),
        netHistory: getHyperdashNetHistory(symbol),
        liqs: getHyperdashLiqs(symbol),
        status: hyperdashStatus(),
      }));
    return;
  }

  // Unrealized PnL of the tracked Hyperliquid longs and shorts in the market, per minute: { points: [[t, long, short]], coverage?, status? }.
  if (url.pathname === '/api/hl-upnl') {
    const symbol = url.searchParams.get('symbol') ?? 'BTCUSDT';
    const from = Number(url.searchParams.get('from'));
    const coin = isKnownSymbol(symbol) ? getMarket(symbol)?.hc : undefined;
    if (!Number.isFinite(from) || from <= 0 || !isKnownSymbol(symbol)) {
      res.writeHead(400); res.end('known symbol and from (ms) required');
      return;
    }
    sendCompressed(
      req,
      res,
      { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      JSON.stringify(coin ? getHlUpnl(coin, from) : { points: [], status: 'untracked' }),
    );
    return;
  }

  // Per market: [winners' net USD, losers' net USD] over open positions; markets with none are left out.
  if (url.pathname === '/api/hyperdash-net') {
    const byAsset = getHyperdashNetByAsset();
    const net: Record<string, [number, number]> = {};
    for (const m of getMarkets()) {
      const v = byAsset.get(chartAssetKey(m.symbol));
      if (v && (v[0] || v[1])) net[m.symbol] = [Math.round(v[0]), Math.round(v[1])];
    }
    sendCompressed(
      req,
      res,
      { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=30' },
      JSON.stringify({ net, status: hyperdashStatus() }),
    );
    return;
  }

  let filePath = path.join(APP_DIR, url.pathname === '/' ? 'index.html' : url.pathname);
  const ext = path.extname(filePath);
  try {
    const st = fs.statSync(filePath);
    const isImage = ext === '.png' || ext === '.svg' || ext === '.jpg';
    const headers: Record<string, string> = {
      'Content-Type': MIME[ext] ?? 'application/octet-stream',
      // Code is revalidated on every load so a deploy shows up at once; images are reused for a day.
      // A hashed address never changes its content, so it can be kept for a year.
      'Cache-Control': url.searchParams.has('v')
        ? 'public, max-age=31536000, immutable'
        : isImage
          ? 'private, max-age=86400'
          : 'private, no-cache',
      ETag: `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`,
    };
    if (req.headers['if-none-match'] === headers.ETag) { res.writeHead(304, headers); res.end(); return; }
    const data = url.pathname === '/' && INDEX_HTML ? Buffer.from(INDEX_HTML) : fs.readFileSync(filePath);
    if (isImage && ext !== '.svg') { res.writeHead(200, headers); res.end(data); }
    else sendStatic(req, res, headers, data);
  } catch { res.writeHead(404); res.end('Not Found'); }
}

setupWebSocket(server, isKnownSymbol);

server.listen(SERVER_PORT, '0.0.0.0', () => {
  console.log(`[heat.rip] listening on :${SERVER_PORT}`);
  void refreshTickers();
  startBinanceMiniTickerWs();
  startHyperliquidWs();
  startHlUpnlTracker();
  startNewsTelegramPoller();
  startMirrorlyIngestion();
  startHyperdashIngestion();
  startVeloLivePoller();
  startOIPoller(TIMEFRAMES, 60000);
});
