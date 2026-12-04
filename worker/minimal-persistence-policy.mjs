// Persistence policy only. Strategy decisions continue to use live in-memory data.
export function isActionableSignalRow(row) {
  return String(row?.stage || '').toUpperCase() === 'CONFIRMED' &&
    ['BUY', 'SELL'].includes(String(row?.side || '').toUpperCase()) &&
    row?.ready === true;
}

export function selectActionableSignalRows(rows) {
  return (Array.isArray(rows) ? rows : []).filter(isActionableSignalRow);
}

// Dashboard caches are state snapshots, not execution history. Keep WATCH and
// SETUP rows visible so the UI can distinguish "no setup" from "no snapshot".
// Refresh unchanged snapshots at most every 15 minutes to bound Supabase writes.
const SIGNAL_SNAPSHOT_REFRESH_MS = 15 * 60 * 1000;

export function selectChangedSignalRows(rows, fingerprints) {
  const state = fingerprints instanceof Map ? fingerprints : new Map();
  const changed = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const key = String(row.cache_key || [row.symbol, row.strategy].join(':'));
    const capturedAt = Date.parse(row.cached_at || row.captured_at || '');
    const refreshBucket = Number.isFinite(capturedAt)
      ? Math.floor(capturedAt / SIGNAL_SNAPSHOT_REFRESH_MS)
      : null;
    const signature = JSON.stringify([
      String(row.stage || '').toUpperCase(),
      String(row.side || '').toUpperCase(),
      row.ready === true,
      row.blocked_reasons || [],
      refreshBucket
    ]);
    if (state.get(key) === signature) continue;
    state.set(key, signature);
    changed.push(row);
  }
  // Bound process-local dedup state if a broad market universe is scanned.
  while (state.size > 2000) state.delete(state.keys().next().value);
  return changed;
}

// Remove a cached symbol/strategy only when it disappears from the current
// analysis universe. WATCH/SETUP are valid current snapshots, not inactive keys.
export function selectInactiveSignalCacheKeys(rows, fingerprints) {
  const state = fingerprints instanceof Map ? fingerprints : new Map();
  const currentKeys = new Set((Array.isArray(rows) ? rows : []).map(row =>
    String(row.cache_key || [row.symbol, row.strategy].join(':'))
  ));
  const inactive = [];
  for (const key of state.keys()) {
    if (!currentKeys.has(key)) {
      inactive.push(key);
      state.delete(key);
    }
  }
  return inactive;
}

// Ignore high-frequency quote/volume fields when deciding whether product metadata changed.
export function marketMetadataFingerprint(row) {
  return JSON.stringify([
    row?.product_id, row?.contract_type, row?.state, row?.trading_status,
    row?.underlying_asset, row?.tick_size, row?.contract_value,
    row?.notional_type, row?.max_leverage, row?.max_leverage_notional,
    row?.position_notional_limit, row?.active, row?.details
  ]);
}
