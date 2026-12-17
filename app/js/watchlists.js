/** Named watchlists, kept in this browser. */
const KEY = 'heatrip-lists-v1';
const MAX_NAME = 40;

let state = load();

function load() {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) || 'null');
    const lists = (Array.isArray(s?.lists) ? s.lists : [])
      .filter((l) => typeof l?.id === 'string' && typeof l.name === 'string' && Array.isArray(l.syms))
      .map((l) => ({ id: l.id, name: l.name, syms: l.syms.filter((x) => typeof x === 'string') }));
    const has = (id) => lists.some((l) => l.id === id);
    return { lists, active: has(s?.active) ? s.active : '', target: has(s?.target) ? s.target : (lists[0]?.id ?? '') };
  } catch {
    return { lists: [], active: '', target: '' };
  }
}

/** False once storage refuses a write (private mode); lists then last until the page closes. */
let canStore = true;
function save() {
  try {
    localStorage.setItem(KEY, JSON.stringify(state));
  } catch {
    canStore = false;
  }
}

let onExternalChange = () => {};
export function onListsChanged(fn) {
  onExternalChange = fn;
}
window.addEventListener('storage', (e) => {
  if (e.key !== KEY) return;
  refresh();
  onExternalChange();
});

/**
 * Take the lists as stored. Another tab may have changed them without this one hearing about it
 * (browsers pause background tabs), and saving an old copy would wipe that tab's lists.
 */
function refresh() {
  if (!canStore) return;
  const { active } = state; // each tab keeps its own selected list
  state = load();
  state.active = state.lists.some((l) => l.id === active) ? active : '';
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  refresh();
  onExternalChange();
});

export const allLists = () => state.lists;
export const activeList = () => state.lists.find((l) => l.id === state.active) ?? null;
/** The list that the star adds to: the open one, else the one used last. */
export const targetList = () => activeList() ?? state.lists.find((l) => l.id === state.target) ?? null;

export function selectList(id) {
  refresh();
  state.active = state.lists.some((l) => l.id === id) ? id : '';
  if (state.active) state.target = state.active;
  save();
}

const cleanName = (name) => name.trim().slice(0, MAX_NAME);

/** Error message for a list name, or ''. */
export function nameError(name, exceptId = '') {
  const n = cleanName(name).toLowerCase();
  if (!n) return 'Give the list a name';
  if (state.lists.some((l) => l.id !== exceptId && l.name.toLowerCase() === n)) return 'You already have a list with that name';
  return '';
}

export function createList(name, syms = []) {
  refresh();
  const list = { id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, name: cleanName(name), syms: [...new Set(syms)] };
  state.lists = [...state.lists, list];
  state.target = list.id;
  save();
  return list;
}

export function updateList(id, patch) {
  refresh();
  const l = state.lists.find((x) => x.id === id);
  if (!l) return;
  if (patch.name != null) l.name = cleanName(patch.name);
  if (patch.syms) l.syms = [...new Set(patch.syms)];
  save();
}

export function deleteList(id) {
  refresh();
  state.lists = state.lists.filter((l) => l.id !== id);
  if (state.active === id) state.active = '';
  if (state.target === id) state.target = state.lists[0]?.id ?? '';
  save();
}

/** Add or remove a symbol; returns true when it is now in the list. */
export function toggleInList(id, sym) {
  refresh();
  const l = state.lists.find((x) => x.id === id);
  if (!l) return false;
  const i = l.syms.indexOf(sym);
  if (i >= 0) l.syms.splice(i, 1);
  else l.syms.push(sym);
  save();
  return i < 0;
}

/**
 * Read symbols from free text, including TradingView exports
 * ("###Majors,BINANCE:BTCUSDT.P,BYBIT:ETHUSDT.P"). `known` is the set of symbols on this site.
 */
export function parseSymbols(text, known) {
  const found = [];
  const unknown = [];
  const upper = new Map([...known].map((s) => [s.toUpperCase(), s]));
  const stocks = new Map();
  for (const s of known) if (s.includes(':')) stocks.set(s.split(':')[1].toUpperCase(), s);
  for (const part of text.split(/[,;\n\r]+/)) {
    if (part.trim().startsWith('###')) {
      // TradingView section title
      const sec = `###${part.trim().slice(3).trim().slice(0, 30)}`;
      if (sec.length > 3 && !found.includes(sec)) found.push(sec);
      continue;
    }
    for (const raw of part.trim().split(/\s+/)) {
      if (!raw) continue;
      const s = raw.toUpperCase().replace(/^.*:/, '').replace(/\.P$/, '').replace(/[/\-_]/g, '');
      const base = s.replace(/(USDT|USDC|USD|PERP)$/, '');
      const crypto = [s, `${s}USDT`, `${base}USDT`, `1000${base}USDT`, `1000${base.replace(/^K/, '')}USDT`]
        .map((x) => upper.get(x))
        .find(Boolean);
      const stock = stocks.get(s) ?? stocks.get(base);
      // STX is both a coin and Seagate: an exchange prefix such as NASDAQ: decides, else the coin wins.
      const isExchange = /^(NASDAQ|NYSE|AMEX|BATS|CBOE|TVC|COMEX|NYMEX|SP|DJ|KRX|HKEX|TSE):/i.test(raw);
      const hit = upper.get(raw.toUpperCase()) ?? (isExchange ? stock : (crypto ?? stock));
      if (!hit) unknown.push(raw);
      else if (!found.includes(hit)) found.push(hit);
    }
  }
  return { found, unknown };
}

export const exportSymbols = (list) => list.syms.map((s) => (s.includes(':') || s.startsWith('###') ? s : `BINANCE:${s}.P`)).join(',');
