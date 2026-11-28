/**
 * Futures trailing-stop helpers.
 *
 * initialRisk is captured once from the entry and original protective stop.
 * It must never be recomputed from the moving stop after breakeven.
 */
export function resolveInitialPositionRisk({ entryPrice, initialRisk, initialStopPrice } = {}) {
  const persisted = Number(initialRisk);
  if (Number.isFinite(persisted) && persisted > 0) return persisted;

  const entry = Number(entryPrice);
  const stop = Number(initialStopPrice);
  if (!Number.isFinite(entry) || entry <= 0 || !Number.isFinite(stop) || stop <= 0) return 0;

  const risk = Math.abs(entry - stop);
  return Number.isFinite(risk) && risk > 0 ? risk : 0;
}

/**
 * Return a tighter one-R trailing stop, or null when the candidate is invalid
 * or would loosen the existing stop. Caller is responsible for tick rounding
 * and exchange-side verification.
 */
export function calculateFavorableTrailingStop({
  side, markPrice, initialRisk, currentStopPrice
} = {}) {
  const direction = String(side || '').toUpperCase();
  const mark = Number(markPrice);
  const risk = Number(initialRisk);
  const stop = Number(currentStopPrice);
  if (!['BUY', 'SELL'].includes(direction) ||
      !Number.isFinite(mark) || mark <= 0 ||
      !Number.isFinite(risk) || risk <= 0 ||
      !Number.isFinite(stop) || stop <= 0) return null;

  const candidate = direction === 'BUY' ? mark - risk : mark + risk;
  if (!Number.isFinite(candidate) || candidate <= 0) return null;

  const tightens = direction === 'BUY' ? candidate > stop : candidate < stop;
  return tightens ? candidate : null;
}
