import { fetchSupabaseText } from './supabase-egress-guard.mjs';
import { CONFIG } from './config.js';

function assertDb() {
  if (!CONFIG.supabaseUrl || !CONFIG.supabaseAdminKey) {
    throw new Error('SUPABASE_URL / Supabase server key missing');
  }
}
async function call(path, init) {
  assertDb();
  const key = CONFIG.supabaseAdminKey;
  const headers = {
    apikey: key,
    Accept: 'application/json',
    'Content-Type': 'application/json',
    ...(init && init.headers ? init.headers : {})
  };
  if (!key.startsWith('sb_secret_')) headers.Authorization = 'Bearer ' + key;
  const res = await fetchSupabaseText(CONFIG.supabaseUrl.replace(/\/$/, '') + '/rest/v1/' + path, {
    ...(init || {}),
    headers
  });
  const txt = res.text;
  if (!res.ok) throw new Error('Supabase ' + res.status + ': ' + txt.slice(0, 500));
  return txt ? JSON.parse(txt) : null;
}
export const select = (table, query) => call(table + '?' + (query || ''));
export function exactCountFromResponse(contentRange) {
  const value = String(contentRange || '').trim();
  if (value === '*/0') return 0;
  const match = value.match(/^\d+-\d+\/(\d+)$/);
  if (!match) return null;
  const total = Number(match[1]);
  return Number.isSafeInteger(total) && total >= 0 ? total : null;
}
export async function selectWithCount(table, query, maxRows = 1000) {
  assertDb();
  const limit = Number(maxRows);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
    throw new RangeError('selectWithCount maxRows must be an integer from 1 to 1000');
  }
  const key = CONFIG.supabaseAdminKey;
  const headers = {
    apikey: key,
    Accept: 'application/json',
    'Content-Type': 'application/json',
    Prefer: 'count=exact',
    Range: '0-' + (limit - 1)
  };
  if (!key.startsWith('sb_secret_')) headers.Authorization = 'Bearer ' + key;
  const path = table + '?' + (query || '');
  const baseUrl = CONFIG.supabaseUrl.endsWith('/') ? CONFIG.supabaseUrl.slice(0, -1) : CONFIG.supabaseUrl;
  const res = await fetchSupabaseText(baseUrl + '/rest/v1/' + path, { headers });
  const txt = res.text;
  if (!res.ok) throw new Error('Supabase selectWithCount ' + res.status + ': ' + txt.slice(0, 500));
  const rows = txt ? JSON.parse(txt) : [];
  const total = exactCountFromResponse(res.headers.get('content-range'));
  if (!Array.isArray(rows) || total === null) {
    throw new Error('Supabase exact row count was unavailable for ' + table);
  }
  return { rows, total };
}
export async function count(table, query) {
  assertDb();
  const key = CONFIG.supabaseAdminKey;
  const headers = {
    apikey: key,
    Accept: 'application/json',
    'Content-Type': 'application/json',
    Prefer: 'count=exact',
    Range: '0-0'
  };
  if (!key.startsWith('sb_secret_')) headers.Authorization = 'Bearer ' + key;
  const path = table + '?' + (query || 'select=id');
  const baseUrl = CONFIG.supabaseUrl.replace(/\/$/, '');
  const res = await fetchSupabaseText(baseUrl + '/rest/v1/' + path, { headers });
  const txt = res.text;
  if (!res.ok) throw new Error('Supabase count ' + res.status + ': ' + txt.slice(0, 500));
  const total = exactCountFromResponse(res.headers.get('content-range'));
  // Range 0-0 intentionally returns at most one row. If Supabase does not
  // provide an exact Content-Range total, the response body cannot prove the
  // table count; return unknown rather than falsely claiming a complete ledger.
  return total;
}
export const insert = (table, row) => call(table, { method: 'POST', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(row) });
// Insert a list of history rows in one PostgREST request. Use for a complete
// scanner analysis pass so hundreds of setup rows don't cause hundreds of
// serial network round-trips before the signal cache/entry decisions complete.
export const insertMany = (table, rows) => {
  const list = Array.isArray(rows) ? rows.filter(Boolean) : [];
  if (!list.length) return Promise.resolve([]);
  return call(table, {
    method: 'POST',
    headers: { Prefer: 'return=minimal' },
    body: JSON.stringify(list)
  });
};
export const insertManyIgnore = (table, rows, conflict) => {
  const list = Array.isArray(rows) ? rows.filter(Boolean) : [];
  if (!list.length) return Promise.resolve([]);
  return call(table + '?on_conflict=' + encodeURIComponent(conflict), {
    method: 'POST',
    headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' },
    body: JSON.stringify(list)
  });
};
// Insert a row once using the database's unique conflict target. The representation
// is non-empty for a new row and empty when the unique event ID already exists.
export const insertIgnore = (table, row, conflict) => call(table + '?on_conflict=' + encodeURIComponent(conflict), {
  method: 'POST',
  headers: { Prefer: 'resolution=ignore-duplicates,return=representation' },
  body: JSON.stringify(row)
});
export const updateReturning = (table, query, row) => call(table + '?' + query, {
  method: 'PATCH',
  headers: { Prefer: 'return=representation' },
  body: JSON.stringify(row)
});
export const upsert = (table, row, conflict) => call(table + '?on_conflict=' + encodeURIComponent(conflict), { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify(row) });
export const upsertMany = (table, rows, conflict) => {
  const list = Array.isArray(rows) ? rows.filter(Boolean) : [];
  if (!list.length) return Promise.resolve([]);
  return call(table + '?on_conflict=' + encodeURIComponent(conflict), {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify(list)
  });
};
export const update = (table, query, row) => call(table + '?' + query, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(row) });
export const remove = (table, query) => call(table + '?' + query, { method: 'DELETE', headers: { Prefer: 'return=minimal' } });
export const rpc = (name, args) => call('rpc/' + name, { method: 'POST', headers: { Prefer: 'return=representation' }, body: JSON.stringify(args || {}) });

// Atomic global slot reservation. The database function serializes competing
// strategies and enforces the single ACTIVE row with a partial unique index.
export async function reserveGuardedAutoEntry({ strategy, symbol, clientOrderId, metadata = {} } = {}) {
  const normalizedStrategy = String(strategy || '').toUpperCase();
  const normalizedSymbol = String(symbol || '').toUpperCase();
  const futuresSymbols = new Set([
    'BTCUSD', 'ETHUSD', 'SOLUSD', 'BNBUSD', 'XRPUSD', 'DOGEUSD',
    'LINKUSD', 'LTCUSD', 'AVAXUSD', 'ADAUSD', 'XAUTUSD', 'PAXGUSD'
  ]);
  const validOptionContract = /^[CP]-(BTC|ETH|XAUT)-[0-9]+-[0-9]{6}$/.test(normalizedSymbol);
  if (!['MOMENTUM', 'SCALPING', 'GRID', 'OPTIONS'].includes(normalizedStrategy) ||
      !(normalizedStrategy === 'OPTIONS' ? validOptionContract : futuresSymbols.has(normalizedSymbol)) ||
      !String(clientOrderId || '').trim()) {
    throw new Error('Invalid Guarded Auto reservation request');
  }
  const result = await rpc('reserve_guarded_auto_entry', {
    p_strategy: normalizedStrategy,
    p_symbol: normalizedSymbol,
    p_client_order_id: String(clientOrderId),
    p_metadata: metadata && typeof metadata === 'object' ? metadata : {}
  });
  if (result === true || (Array.isArray(result) && result[0] === true) ||
      (result && typeof result === 'object' && result.reserve_guarded_auto_entry === true)) return true;
  return false;
}

export async function releaseGuardedAutoEntry({ clientOrderId, state = 'RELEASED', exchangeOrderId = null, metadata = {} } = {}) {
  if (!String(clientOrderId || '').trim()) return false;
  const result = await rpc('release_guarded_auto_entry', {
    p_client_order_id: String(clientOrderId),
    p_state: String(state).toUpperCase(),
    p_exchange_order_id: exchangeOrderId === null ? null : String(exchangeOrderId),
    p_metadata: metadata && typeof metadata === 'object' ? metadata : {}
  });
  return result === true || (Array.isArray(result) && result[0] === true) ||
    (result && typeof result === 'object' && result.release_guarded_auto_entry === true);
}

// Persist warnings/errors, successful trade lifecycle events, and a compact
// Options auto-trigger heartbeat no more than once every 120 seconds. The
// dashboard health window is 150 seconds; this keeps the heartbeat fresh
// without turning every poll tick into a database write. Other polling,
// diagnostics and ordinary INFO/DEBUG remain console-only.
let lastOptionsAutoTriggerHeartbeatPersistedAt = 0;
export async function log(level, message, data) {
  const normalized = String(level || '').trim().toUpperCase();
  const text = String(message || '');
  const isImportantSeverity = ['WARN', 'WARNING', 'ERROR', 'FATAL'].includes(normalized);
  const isWorkerHeartbeat = normalized === 'INFO' && text.includes('Worker heartbeat scan');
  const isOptionsAutoTriggerHeartbeat = normalized === 'INFO' &&
    text === '[AUTO-TRIGGER] Worker heartbeat' &&
    Date.now() - lastOptionsAutoTriggerHeartbeatPersistedAt >= 120_000;
  const isSuccessfulTrade = normalized === 'INFO' && (
    data?.tradeSuccess === true ||
    /\b(TRADE_EXECUTED|TRADE_CLOSED|POSITION_OPENED|POSITION_CLOSED|ORDER_FILLED|FILL_CONFIRMED)\b/i.test(text)
  );
  if (!isImportantSeverity && !isSuccessfulTrade && !isWorkerHeartbeat && !isOptionsAutoTriggerHeartbeat) return;
  try {
    await insert('dd_engine_logs', { level: normalized || 'ERROR', message, data: data || null });
    if (isOptionsAutoTriggerHeartbeat) lastOptionsAutoTriggerHeartbeatPersistedAt = Date.now();
  } catch {}
}
