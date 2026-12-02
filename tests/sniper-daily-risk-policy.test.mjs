import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateSniperDailyRisk } from '../worker/execution/sniper-daily-risk-policy.mjs';

test('Sniper allows the first entry when daily limits are healthy', () => {
  const result = evaluateSniperDailyRisk({
    entryCap: 1, entriesUsed: 0, lossLimitPct: 2,
    startEquity: 10_000, realizedPnl: -50
  });
  assert.equal(result.allowed, true);
  assert.equal(result.lossLimitUsd, 200);
});

test('Sniper blocks a second entry when the one-entry daily cap is reached', () => {
  const result = evaluateSniperDailyRisk({
    entryCap: 1, entriesUsed: 1, lossLimitPct: 2,
    startEquity: 10_000, realizedPnl: 0
  });
  assert.equal(result.allowed, false);
  assert.equal(result.reason, 'SNIPER_DAILY_ENTRY_CAP_REACHED');
});

test('Sniper blocks entries when realized loss reaches the daily equity limit', () => {
  const result = evaluateSniperDailyRisk({
    entryCap: 2, entriesUsed: 0, lossLimitPct: 2,
    startEquity: 10_000, realizedPnl: -200
  });
  assert.equal(result.allowed, false);
  assert.equal(result.reason, 'SNIPER_DAILY_LOSS_LIMIT_REACHED');
});

test('Sniper fails closed when the daily equity baseline is unavailable', () => {
  const result = evaluateSniperDailyRisk({
    entryCap: 1, entriesUsed: 0, lossLimitPct: 2,
    startEquity: 0, realizedPnl: 0
  });
  assert.equal(result.allowed, false);
  assert.equal(result.reason, 'SNIPER_DAILY_EQUITY_OR_PNL_UNKNOWN');
});

test('Sniper fails closed on invalid or excessive daily limits', () => {
  assert.equal(evaluateSniperDailyRisk({
    entryCap: 3, entriesUsed: 0, lossLimitPct: 2,
    startEquity: 10_000, realizedPnl: 0
  }).reason, 'SNIPER_DAILY_ENTRY_CAP_INVALID');
  assert.equal(evaluateSniperDailyRisk({
    entryCap: 1, entriesUsed: 0, lossLimitPct: 2.1,
    startEquity: 10_000, realizedPnl: 0
  }).reason, 'SNIPER_DAILY_LOSS_LIMIT_INVALID');
});
