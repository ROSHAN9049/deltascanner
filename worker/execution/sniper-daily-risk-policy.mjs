export function evaluateSniperDailyRisk({
  entryCap = 1,
  entriesUsed = 0,
  lossLimitPct = 2,
  startEquity = 0,
  realizedPnl = 0
} = {}) {
  const cap = Number(entryCap);
  const used = Number(entriesUsed);
  const lossPct = Number(lossLimitPct);
  const equity = Number(startEquity);
  const pnl = Number(realizedPnl);

  if (!Number.isInteger(cap) || cap < 1 || cap > 20) {
    return { allowed: false, reason: 'SNIPER_DAILY_ENTRY_CAP_INVALID' };
  }
  if (!Number.isSafeInteger(used) || used < 0) {
    return { allowed: false, reason: 'SNIPER_DAILY_ENTRY_COUNT_UNKNOWN' };
  }
  if (!Number.isFinite(lossPct) || lossPct <= 0 || lossPct > 2) {
    return { allowed: false, reason: 'SNIPER_DAILY_LOSS_LIMIT_INVALID' };
  }
  if (!Number.isFinite(equity) || equity <= 0 || !Number.isFinite(pnl)) {
    return { allowed: false, reason: 'SNIPER_DAILY_EQUITY_OR_PNL_UNKNOWN' };
  }

  const lossLimitUsd = equity * lossPct / 100;
  if (used >= cap) {
    return {
      allowed: false,
      reason: 'SNIPER_DAILY_ENTRY_CAP_REACHED',
      entriesUsed: used,
      entryCap: cap,
      realizedPnl: pnl,
      startEquity: equity,
      lossLimitPct: lossPct,
      lossLimitUsd
    };
  }
  if (pnl <= -lossLimitUsd) {
    return {
      allowed: false,
      reason: 'SNIPER_DAILY_LOSS_LIMIT_REACHED',
      entriesUsed: used,
      entryCap: cap,
      realizedPnl: pnl,
      startEquity: equity,
      lossLimitPct: lossPct,
      lossLimitUsd
    };
  }

  return {
    allowed: true,
    reason: null,
    entriesUsed: used,
    entryCap: cap,
    realizedPnl: pnl,
    startEquity: equity,
    lossLimitPct: lossPct,
    lossLimitUsd
  };
}
