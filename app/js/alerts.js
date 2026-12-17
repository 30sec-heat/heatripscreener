/**
 * Price alerts, kept in this browser. They fire when the price crosses the level while the site is
 * open (or on the next visit, if it is past the level by then).
 */
const KEY = 'heatrip-alerts-v1';
const MAX_ALERTS = 50;

let alerts = load();
let audio = null;

function load() {
  try {
    const a = JSON.parse(localStorage.getItem(KEY) || '[]');
    return Array.isArray(a)
      ? a.filter((x) => typeof x?.sym === 'string' && x.price > 0 && (x.dir === 'up' || x.dir === 'down'))
      : [];
  } catch {
    return [];
  }
}

function save() {
  try {
    localStorage.setItem(KEY, JSON.stringify(alerts));
  } catch {
    /* private mode: alerts last until the page closes */
  }
}

// Another tab changed the list.
window.addEventListener('storage', (e) => {
  if (e.key === KEY) alerts = load();
});

export const allAlerts = () => alerts;
export const alertsFor = (sym) => alerts.filter((a) => a.sym === sym);

/** Returns an error message, or '' when added. */
export function addAlert(sym, price, now) {
  if (!Number.isFinite(price) || price <= 0) return 'Enter a price above 0';
  if (!Number.isFinite(now)) return 'No live price yet, try again in a moment';
  if (price === now) return 'That is the current price';
  if (alerts.some((a) => a.sym === sym && a.price === price)) return 'You already have that alert';
  if (alerts.length >= MAX_ALERTS) return `Limit of ${MAX_ALERTS} alerts reached`;
  alerts = [...alerts, { sym, price, dir: price > now ? 'up' : 'down', at: Date.now() }];
  save();
  return '';
}

export function removeAlert(sym, price) {
  alerts = alerts.filter((a) => !(a.sym === sym && a.price === price));
  save();
}

/** Remove and return the alerts crossed by a price range (`hi`/`lo` equal for a single price). */
export function takeCrossed(sym, hi, lo = hi, since = Infinity) {
  if (!alerts.length) return [];
  const hit = alerts.filter(
    (a) => a.sym === sym && a.at <= since && (a.dir === 'up' ? hi >= a.price : lo <= a.price),
  );
  if (hit.length) {
    alerts = alerts.filter((a) => !hit.includes(a));
    save();
  }
  return hit;
}

/** Browsers only allow sound and the notification prompt after a click, so call this from one. */
export function armAlertOutputs() {
  try {
    audio ??= new AudioContext();
    void audio.resume();
  } catch {
    /* no audio */
  }
  if ('Notification' in window && Notification.permission === 'default') void Notification.requestPermission();
}

export function ringAlert(text) {
  try {
    if (audio) {
      const t = audio.currentTime;
      for (const [i, f] of [880, 1175, 880].entries()) {
        const o = audio.createOscillator();
        const g = audio.createGain();
        o.frequency.value = f;
        g.gain.setValueAtTime(0.15, t + i * 0.18);
        g.gain.exponentialRampToValueAtTime(0.001, t + i * 0.18 + 0.16);
        o.connect(g).connect(audio.destination);
        o.start(t + i * 0.18);
        o.stop(t + i * 0.18 + 0.17);
      }
    }
  } catch {
    /* no audio */
  }
  try {
    if (document.hidden && 'Notification' in window && Notification.permission === 'granted')
      new Notification('heat.rip', { body: text, icon: '/heat-logo-192.png' });
  } catch {
    /* Android Chrome only allows notifications from a service worker */
  }
}
