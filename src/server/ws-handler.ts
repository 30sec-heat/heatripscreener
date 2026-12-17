import { WebSocketServer, WebSocket } from 'ws';
import { isAuthed } from './auth.js';
import type { IncomingMessage, Server } from 'http';
import { barEvents, getCurrentBar } from '../ingestion/bar-aggregator.js';
import { getVeloLiveFormingBar } from '../ingestion/velo-live-bars.js';
import { setChartSymbolsGetter } from '../shared/active-subscriptions.js';
import type { Bar } from '../shared/types.js';

interface ClientState {
  symbols: Set<string>;
  timeframes: Set<number>;
  /** Last forming bar sent per symbol+timeframe, to skip repeats. */
  sent: Map<string, string>;
}

const clients = new Map<WebSocket, ClientState>();

setChartSymbolsGetter(() => {
  const out = new Set<string>();
  for (const st of clients.values()) for (const s of st.symbols) out.add(s);
  return out;
});

const MAX_SYMBOLS = 4;
const ALLOWED_TF = [1, 5, 15, 60, 300];

export function setupWebSocket(server: Server, isKnownSymbol: (s: string) => boolean) {
  const wss = new WebSocketServer({
    server,
    maxPayload: 4096,
    verifyClient: (info: { req: IncomingMessage }) => isAuthed(info.req),
  });

  wss.on('connection', (ws) => {
    clients.set(ws, { symbols: new Set(), timeframes: new Set([60]), sent: new Map() });
    // Without a listener a malformed frame would crash the process; 'close' follows and cleans up.
    ws.on('error', () => ws.terminate());

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        const state = clients.get(ws);
        if (!state) return;
        // Every subscribed symbol is polled upstream, so accept only real markets, and few of them.
        if (Array.isArray(msg.subscribe)) {
          state.symbols = new Set(msg.subscribe.filter(isKnownSymbol).slice(0, MAX_SYMBOLS));
          state.sent.clear();
        }
        if (Array.isArray(msg.timeframes)) {
          state.timeframes = new Set(msg.timeframes.filter((t: number) => ALLOWED_TF.includes(t)));
        }
      } catch {}
    });

    ws.on('close', () => clients.delete(ws));
  });

  function broadcast(symbol: string, data: any, tfFilter?: number) {
    const msg = JSON.stringify(data);
    for (const [ws, state] of clients) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      if (!state.symbols.has(symbol)) continue;
      if (tfFilter !== undefined && !state.timeframes.has(tfFilter)) continue;
      ws.send(msg);
    }
  }

  barEvents.on('bar', (b: Bar) => {
    broadcast(b.symbol, { type: 'bar', symbol: b.symbol, tf: b.tfSeconds, bar: b }, b.tfSeconds);
  });

  setInterval(() => {
    for (const [ws, state] of clients) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      for (const symbol of state.symbols) {
        for (const tf of state.timeframes) {
          const bar = tf === 60 ? getVeloLiveFormingBar(symbol) : getCurrentBar(symbol, tf);
          if (!bar) continue;
          const out = JSON.stringify({ type: 'bar_update', symbol, tf, bar });
          const key = `${symbol}|${tf}`;
          if (state.sent.get(key) === out) continue;
          state.sent.set(key, out);
          ws.send(out);
        }
      }
    }
  }, 1000);
}
