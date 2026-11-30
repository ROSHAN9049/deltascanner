import test from 'node:test';
import assert from 'node:assert/strict';
import { analyse } from '../worker/strategy.mjs';

function candles(count) {
  return Array.from({ length: count + 1 }, (_, i) => {
    const close = 100 + i * 0.1 + 0.9 * Math.sin((i - count) * 0.5);
    return {
      time: 1_790_000_000_000 + i * 60_000,
      open: close - 0.05,
      high: close + 0.15,
      low: close - 0.15,
      close,
      volume: 10
    };
  });
}

function analyseWithClosedCandles(closedCount, strategy) {
  const series = candles(closedCount);
  const price = series.at(-2).close;
  const ticker = {
    symbol: 'TESTUSD',
    mark_price: price,
    close: price,
    ltp_change_24h: 0,
    quotes: { best_bid: price - 0.01, best_ask: price + 0.01 }
  };
  const product = {
    id: 1,
    tick_size: 0.01,
    taker_commission_rate: 0.0001,
    maker_commission_rate: 0.0001,
    contract_value: 1,
    notional_type: 'vanilla',
    max_leverage_notional: 1_000_000
  };
  return analyse(ticker, product, series, series, series, series, series, strategy, {
    normalizedScore: 100,
    volumeMin: 0.75,
    antiChasePct: 15,
    rangeAtrMax: 4,
    emaDistanceMax: 3.5,
    spreadMaxPct: 0.35,
    costGateRatio: 0.25,
    minStopPct: 0.75,
    rr: 2,
    pullbackAllowanceAtr: 1,
    btcOverrideScoreMin: 90,
    btcOverrideVolumeMin: 1.5
  });
}

for (const strategy of ['MOMENTUM', 'SCALPING']) {
  test(strategy + ' rejects 30 closed candles while EMA50 is warming up', () => {
    const signal = analyseWithClosedCandles(30, strategy);
    assert.equal(signal.trend, 'INSUFFICIENT_DATA');
    assert.equal(signal.confirmTrend, 'INSUFFICIENT_DATA');
    assert.equal(signal.candlesFresh, false);
    assert.equal(signal.ready, false);
    assert.notEqual(signal.stage, 'CONFIRMED');
    assert.ok(signal.blocked.includes(
      'INSUFFICIENT_DATA: EMA50 warmup requires at least 50 closed candles'
    ));
  });
}
