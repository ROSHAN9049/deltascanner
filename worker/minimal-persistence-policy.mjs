// Persistence policy only. Strategy decisions continue to use live in-memory data.
export function isActionableSignalRow(row) {
  return String(row?.stage || '').toUpperCase() === 'CONFIRMED' &&
    ['BUY', 'SELL'].includes(String(row?.side || '').toUpperCase()) &&
    row?.ready === true;
}

export function selectActionableSignalRows(rows) {
  return (Array.isArray(rows) ? rows : []).filter(isActionableSignalRow);
}

// Persist only a new signal or a meaningful state transition. Price/indicator
// churn is intentionally excluded so an unchanged confirmed signal is not
// rewritten on every scan cycle.
export function selectChangedSignalRows(rows, fingerprints) {
  const state = fingerprints instanceof Map ? fingerprints : new Map();
  const changed = [];
  for (const row of selectActionableSignalRows(rows)) {
    const key = String(row.cache_key || [row.symbol, row.strategy].join(':'));
    const signature = JSON.stringify([
      String(row.stage || '').toUpperCase(),
      String(row.side || '').toUpperCase(),
      row.ready === true
    ]);
    if (state.get(key) === signature) continue;
    state.set(key, signature);
    changed.push(row);
  }
  // Bound process-local dedup state if a broad market universe is scanned.
  while (state.size > 2000) state.delete(state.keys().next().value);
  return changed;
}

// Dashboard market cache is event-driven and only stores symbols with a newly
// actionable signal. Ignore high-frequency quote/volume fields when deciding
// whether product metadata itself changed.
export function marketMetadataFingerprint(row) {
  return JSON.stringify([
    row?.product_id, row?.contract_type, row?.state, row?.trading_status,
    row?.underlying_asset, row?.tick_size, row?.contract_value,
    row?.notional_type, row?.max_leverage, row?.max_leverage_notional,
    row?.position_notional_limit, row?.active, row?.details
  ]);
}

export function selectInactiveSignalCacheKeys(rows, fingerprints) {
  const state = fingerprints instanceof Map ? fingerprints : new Map();
  const current = new Map((Array.isArray(rows) ? rows : []).map(row => [
    String(row.cache_key || [row.symbol, row.strategy].join(':')), row
  ]));
  const inactive = [];
  for (const key of state.keys()) {
    const row = current.get(key);
    if (!row || !isActionableSignalRow(row)) {
      inactive.push(key);
      state.delete(key);
    }
  }
  return inactive;
}
