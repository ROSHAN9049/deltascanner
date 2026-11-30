import test from 'node:test';
import assert from 'node:assert/strict';
import { analyse } from '../worker/strategy.mjs';

function candles(rows) {
  return [
    ...rows,
    { ...rows.at(-1), time: rows.at(-1).time + 60_000 }
  ];
}

function risingFiveMinuteCandles() {
  return candles(Array.from({ length: 55 }, (_, i) => {
    const close = 100 + i * 0.2;
    return {
      time: 1_700_000_000_000 + i * 300_000,
      open: close - 0.1,
      high: close + 0.2,
      low: close - 0.2,
      close,
      volume: 100
    };
  }));
}

function oneMinuteCandles({ sweep }) {
  const rows = Array.from({ length: 20 }, (_, i) => ({
    time: 1_700_000_000_000 + i * 60_000,
    open: 100.0,
    high: 100.5,
    low: 99.5,
    close: 100.1,
    volume: 100
  }));

  rows.push(sweep
    ? {
        time: 1_700_001_200_000,
        open: 101.2,
        high: 102.0,
        low: 98.5,
        close: 101.8,
        volume: 300
      }
    : {
        time: 1_700_001_200_000,
        open: 100.0,
        high: 100.6,
        low: 99.8,
        close: 100.4,
        volume: 120
      });

  return candles(rows);
}

function runSniper(sweep) {
  const c1 = oneMinuteCandles({ sweep });
  const c5 = risingFiveMinuteCandles();
  const ticker = {
    symbol: 'BTCUSD',
    mark_price: 101.8,
    close: 101.8,
    ltp_change_24h: 0,
    turnover_usd: 1_000_000,
    quotes: { best_bid: 101.79, best_ask: 101.81 }
  };
  const product = {
    id: 27,
    marketDataProductId: 27,
    tick_size: 0.01,
    taker_commission_rate: 0.0005,
    maker_commission_rate: 0.0002,
    contract_value: 1,
    executionProductAvailable: true
  };

  return analyse(ticker, product, c1, c5, c5, c5, c5, 'SCALPING', {
    normalizedScore: 95
  });
}

test('ordinary 1m candle does not trigger Sniper Scalping', () => {
  const signal = runSniper(false);
  assert.equal(signal.side, '');
  assert.notEqual(signal.stage, 'CONFIRMED');
  assert.equal(signal.ready, false);
});

test('liquidity sweep + high reclaim close + >2.5x volume triggers BUY', () => {
  const signal = runSniper(true);
  assert.equal(signal.side, 'BUY');
  assert.equal(signal.stage, 'CONFIRMED');
  assert.equal(signal.ready, true);
  assert.ok(signal.sweepLow < signal.previous20Low);
  assert.ok(signal.price > signal.previous20Low);
  assert.ok(signal.volumeRatio > 2.5);
  assert.ok(signal.closeLocation >= 0.70);
  assert.equal(signal.trailingEnabled, false);
  assert.equal(signal.managementMode, 'FIXED_3R_NO_TRAILING');

  const expectedStop = signal.sweepLow * 0.999;
  assert.ok(Math.abs(signal.sl - expectedStop) <= 0.01);
  const oneR = signal.price - signal.sl;
  assert.ok(Math.abs(signal.tp - (signal.price + 3 * oneR)) <= 0.01);
});
