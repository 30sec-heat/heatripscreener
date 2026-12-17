import crypto from 'crypto';
import type { IncomingMessage, ServerResponse } from 'http';

/** Site-wide password gate. Disabled unless SITE_PASSWORD is set. */
const PASSWORD = process.env.SITE_PASSWORD?.trim() ?? '';
const COOKIE = 'heat_auth';
const MAX_AGE_S = 30 * 24 * 3600;

export const authEnabled = PASSWORD.length > 0;

// Token is derived from the password, so changing SITE_PASSWORD logs everyone out.
const TOKEN = crypto.createHmac('sha256', 'heat.rip-auth-v1').update(PASSWORD).digest('hex');

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

function readCookie(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers.cookie;
  if (!raw) return undefined;
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    // The token is plain hex, so no decoding (decodeURIComponent throws on malformed input).
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

export function isAuthed(req: IncomingMessage): boolean {
  if (!authEnabled) return true;
  const c = readCookie(req, COOKIE);
  return !!c && safeEqual(c, TOKEN);
}

/** Wrong passwords per client address; after MAX_FAILS the address waits out the window. */
const MAX_FAILS = 10;
const FAIL_WINDOW_MS = 15 * 60_000;
const fails = new Map<string, { n: number; until: number }>();

function clientAddress(req: IncomingMessage): string {
  return String(req.headers['x-real-ip'] ?? req.socket.remoteAddress ?? '');
}

function isBlocked(addr: string): boolean {
  const f = fails.get(addr);
  return !!f && f.until > Date.now() && f.n >= MAX_FAILS;
}

function noteFail(addr: string) {
  const now = Date.now();
  for (const [k, f] of fails) if (f.until <= now) fails.delete(k);
  const f = fails.get(addr) ?? { n: 0, until: now + FAIL_WINDOW_MS };
  f.n++;
  fails.set(addr, f);
}

function loginPage(error: string): string {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>heat.rip</title>
<style>
  html,body{height:100%;margin:0;background:#0b0d10;color:#e6e8eb;font-family:ui-sans-serif,system-ui,-apple-system,Segoe UI,sans-serif}
  body{display:flex;align-items:center;justify-content:center}
  form{display:flex;flex-direction:column;gap:12px;width:280px}
  h1{font-size:20px;font-weight:600;margin:0 0 4px;letter-spacing:.02em}
  input{background:#14171c;border:1px solid #262b33;color:#e6e8eb;border-radius:8px;padding:11px 12px;font-size:16px;outline:none}
  input:focus{border-color:#4b5563}
  button{background:#e6e8eb;color:#0b0d10;border:0;border-radius:8px;padding:11px;font-size:15px;font-weight:600;cursor:pointer}
  .err{color:#f87171;font-size:13px;margin:0}
</style></head><body>
<form method="POST" action="/login">
  <h1>heat.rip</h1>
  <input type="password" name="password" placeholder="Password" aria-label="Password" autofocus autocomplete="current-password" required>
  ${error ? `<p class="err" role="alert">${error}</p>` : ''}
  <button type="submit">Enter</button>
</form></body></html>`;
}

function readBody(req: IncomingMessage, limit = 4096): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > limit) { reject(new Error('too large')); req.destroy(); }
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

/**
 * Returns true when the request was handled here (login page, login POST, or rejection)
 * and the caller must stop. Returns false when the request is authenticated and may proceed.
 */
export async function handleAuth(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<boolean> {
  if (!authEnabled) return false;

  if (pathname === '/login' && req.method === 'POST') {
    const addr = clientAddress(req);
    if (isBlocked(addr)) {
      res.writeHead(429, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Retry-After': '900' });
      res.end(loginPage('Too many attempts. Try again in 15 minutes.'));
      return true;
    }
    let pw = '';
    try { pw = new URLSearchParams(await readBody(req)).get('password') ?? ''; } catch { /* treat as wrong */ }
    if (safeEqual(pw, PASSWORD)) {
      fails.delete(addr);
      const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
      res.writeHead(303, {
        'Set-Cookie': `${COOKIE}=${TOKEN}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${MAX_AGE_S}${secure}`,
        Location: '/',
      });
      res.end();
    } else {
      noteFail(addr);
      res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(loginPage('Wrong password'));
    }
    return true;
  }

  if (pathname === '/logout') {
    res.writeHead(303, { 'Set-Cookie': `${COOKIE}=; Path=/; Max-Age=0`, Location: '/' });
    res.end();
    return true;
  }

  if (isAuthed(req)) return false;

  if (pathname.startsWith('/api/')) {
    res.writeHead(401, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end('{"error":"unauthorized"}');
  } else {
    res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(loginPage(''));
  }
  return true;
}
