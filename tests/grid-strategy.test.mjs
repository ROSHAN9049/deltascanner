import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildGridLevels, createGridState, detectOneWayMomentum, evaluateGridTick, normalizeGridConfig, setGridVerifiedPool
} from '../worker/grid-strategy.mjs';

const baseSettings = {
  grid_enabled: true,
  grid_symbol: 'ETHUSD',
  grid_lower_price: 80,
  grid_upper_price: 110,
  grid_levels_count: 8,
  grid_max_positions: 3,
  grid_risk_per_trade_pct: 1,
  grid_daily_loss_pct: 2,
  grid_max_drawdown_pct: 5,
  grid_momentum_pause_pct: 2.5,
  grid_reduce_after_losses: true
};

test('Grid config accepts screener-qualified symbols while pool verification requires live Testnet product IDs', () => {
  const product = symbol => ({
    id: symbol === 'PAXGUSD' ? 701 : 702, symbol,
    contract_type: 'perpetual_futures', state: 'live',
    trading_status: 'operational', only_reduce_only_orders_allowed: false
  });
  const accepted = setGridVerifiedPool([
    { symbol: 'PAXGUSD', productId: 701, product: product('PAXGUSD'), screen: { qualified: true } },
    { symbol: 'NVDAXUSD', productId: 702, product: product('NVDAXUSD'), screen: { qualified: true } },
    { symbol: 'NOTREALUSD', productId: 0, product: {}, screen: { qualified: true } },
    { symbol: 'FAKEUSD', productId: 703, product: { ...product('FAKEUSD'), state: 'offline' }, screen: { qualified: true } }
  ]);
  assert.deepEqual(accepted.map(row => row.symbol), ['PAXGUSD', 'NVDAXUSD']);
  assert.equal(normalizeGridConfig({ ...baseSettings, grid_symbol: 'PAXGUSD' }).symbol, 'PAXGUSD');
  assert.equal(normalizeGridConfig({ ...baseSettings, grid_symbol: 'NVDAXUSD' }).symbol, 'NVDAXUSD');
  assert.equal(normalizeGridConfig({ ...baseSettings, grid_symbol: 'NOTREALUSD' }).symbol, 'NOTREALUSD');
  assert.equal(normalizeGridConfig({ ...baseSettings, grid_symbol: 'bad symbol' }).symbol, '');
  assert.equal(normalizeGridConfig({ ...baseSettings, grid_daily_loss_pct: 2.5 }).dailyLossPct, 2);
  setGridVerifiedPool([]);
});

test('neutral grid has asymmetric lower BUY and upper SELL spacing', () => {
  const levels = buildGridLevels(80, 110, 8);
  assert.equal(levels.length, 8);
  assert.equal(levels[0].price, 80);
  assert.equal(levels[7].price, 110);
  const lowerGapA = levels[1].price - levels[0].price;
  const lowerGapB = levels[2].price - levels[1].price;
  const upperGapA = levels[4].price - levels[3].price;
  const upperGapB = levels[5].price - levels[4].price;
  assert.ok(lowerGapA > upperGapA);
  assert.ok(lowerGapB > upperGapB);
  assert.ok(levels.every(level => level.entryEnabled));
  assert.equal(levels[0].targetIndex, 1);
  assert.equal(levels[7].targetIndex, 6);
});

test('grid configuration fails closed for invalid range and clamps user inputs', () => {
  assert.equal(normalizeGridConfig({ ...baseSettings, grid_upper_price: 70 }).valid, false);
  const cfg = normalizeGridConfig({ ...baseSettings, grid_levels_count: 30, grid_max_positions: 99 });
  assert.equal(cfg.levelCount, 12);
  assert.equal(cfg.maxPositions, 4);
});

test('grid configuration supports a single-position Tradetron netting mode', () => {
  const cfg = normalizeGridConfig({ ...baseSettings, grid_max_positions: 1 });
  assert.equal(cfg.maxPositions, 1);
});

test('first enabled tick establishes a baseline; a later downward cross enters one level', () => {
  const first = evaluateGridTick({
    settings: baseSettings, state: createGridState(), price: 111, equity: 5000,
    available: 5000, contractValue: 1, timestamp: Date.parse('2026-10-09T05:00:00Z')
  });
  assert.equal(first.entered.length, 0);

  const next = evaluateGridTick({
    settings: baseSettings, state: first.state, price: 104, equity: 5000,
    available: 5000, contractValue: 1, timestamp: Date.parse('2026-10-09T05:00:15Z')
  });
  assert.equal(next.entered.length, 1);
  assert.equal(next.entered[0].side, 'BUY');
  assert.equal(next.entered[0].entryPrice < 104, true);
  assert.ok(next.entered[0].targetPrice > next.entered[0].entryPrice);
  assert.ok(next.entered[0].qty >= 1);
});


test('neutral Grid opens a SELL on an upward cross and closes it at the next lower rung with positive short PnL', () => {
  const first = evaluateGridTick({ settings: baseSettings, state: createGridState(), price: 79,
    equity: 5000, available: 5000, contractValue: 1, timestamp: Date.parse('2026-10-09T05:00:00Z') });
  const opened = evaluateGridTick({ settings: baseSettings, state: first.state, price: 90,
    equity: 5000, available: 5000, contractValue: 1, timestamp: Date.parse('2026-10-09T05:00:15Z') });
  assert.equal(opened.entered.length, 1);
  assert.equal(opened.entered[0].side, 'SELL');
  assert.ok(opened.entered[0].targetPrice < opened.entered[0].entryPrice);
  const state = { ...opened.state, positions: [{ ...opened.entered[0], stopPrice: opened.entered[0].stopPrice }] };
  const closed = evaluateGridTick({ settings: baseSettings, state, price: opened.entered[0].targetPrice - 0.01,
    equity: 5000, available: 5000, contractValue: 1, timestamp: Date.parse('2026-10-09T05:01:00Z') });
  assert.equal(closed.exited.length, 1);
  assert.ok(closed.exited[0].netPnl > 0);
});

test('position exits at the next higher grid level and frees the level for a new entry', () => {
  const openedAt = '2026-10-09T05:00:15.000Z';
  const prior = {
    ...createGridState(),
    strategyStartEquity: 5000, highWaterEquity: 5000, dayStartEquity: 5000,
    tradeDate: '2026-10-09', wasEnabled: true, lastPrice: 104,
    positions: [{ id: 'test-position', levelIndex: 6, entryPrice: 105.714285714,
      targetPrice: 110, qty: 1, riskUsd: 26, openedAt }]
  };
  const exited = evaluateGridTick({
    settings: baseSettings, state: prior, price: 111, equity: 5000,
    available: 5000, contractValue: 1, timestamp: Date.parse('2026-10-09T05:01:00Z')
  });
  assert.equal(exited.exited.length, 1);
  assert.equal(exited.exited[0].reason, 'NEXT_GRID_LEVEL');
  assert.equal(exited.exited[0].exitPrice, 110);
  assert.equal(exited.state.positions.length, 0);
  assert.equal(exited.entered.length, 0);

  const reentered = evaluateGridTick({
    settings: baseSettings, state: exited.state, price: 104, equity: 5000,
    available: 5000, contractValue: 1, timestamp: Date.parse('2026-10-09T05:01:15Z')
  });
  assert.equal(reentered.entered.length, 1);
  assert.equal(reentered.entered[0].levelIndex, 5);
});

test('single price excursion does not liquidate the neutral grid; ATR-confirmed shifts are handled by execution engine', () => {
  const prior = {
    ...createGridState(), strategyStartEquity: 5000, highWaterEquity: 5000,
    dayStartEquity: 5000, tradeDate: '2026-10-09', wasEnabled: true, lastPrice: 82,
    positions: [{ id: 'p1', side: 'BUY', levelIndex: 0, entryPrice: 80, targetPrice: 84.285714,
      stopPrice: 78, qty: 1, riskUsd: 1, openedAt: '2026-10-09T05:00:00.000Z' }]
  };
  const result = evaluateGridTick({
    settings: { ...baseSettings, grid_max_positions: 1 }, state: prior, price: 79,
    equity: 5000, available: 5000, contractValue: 0.001,
    timestamp: Date.parse('2026-10-09T05:00:15Z')
  });
  assert.equal(result.state.positions.length, 1);
  assert.equal(result.state.pausedReason, null);
});

test('daily loss guard closes positions and blocks entries even if price remains inside range', () => {
  const prior = {
    ...createGridState(), strategyStartEquity: 1000, highWaterEquity: 1000,
    dayStartEquity: 1000, tradeDate: '2026-10-09', wasEnabled: true, lastPrice: 100,
    positions: [{ id: 'large-risk', levelIndex: 4, entryPrice: 100, targetPrice: 104,
      qty: 100, riskUsd: 10, openedAt: '2026-10-09T05:00:00.000Z' }]
  };
  const result = evaluateGridTick({
    settings: { ...baseSettings, grid_daily_loss_pct: 2, grid_max_positions: 4 },
    state: prior, price: 95, equity: 1000, available: 1000, contractValue: 1,
    timestamp: Date.parse('2026-10-09T05:00:15Z')
  });
  assert.equal(result.state.positions.length, 0);
  assert.equal(result.state.pausedReason, 'DAILY_LOSS_LIMIT');
});

test('overall drawdown stop remains independent of the tighter daily loss guard', () => {
  const prior = {
    ...createGridState(), strategyStartEquity: 1000, realizedPnl: -60, dayPnl: 0,
    highWaterEquity: 1000, dayStartEquity: 940, tradeDate: '2026-10-09',
    wasEnabled: true, lastPrice: 100,
    positions: [{ id: 'p1', levelIndex: 4, entryPrice: 100, targetPrice: 104,
      qty: 1, riskUsd: 1, openedAt: '2026-10-09T05:00:00.000Z' }]
  };
  const result = evaluateGridTick({
    settings: baseSettings, state: prior, price: 100, equity: 1000,
    available: 1000, contractValue: 0.001, timestamp: Date.parse('2026-10-09T05:00:15Z')
  });
  assert.equal(result.state.pausedReason, 'OVERALL_DRAWDOWN_STOP');
  assert.equal(result.state.positions.length, 0);
});

test('strong one-way momentum pauses new entries, not the live data scanner', () => {
  const candles = Array.from({ length: 16 }, (_, index) => ({
    close: 97 + index * 0.2, high: 97.05 + index * 0.2, low: 96.98 + index * 0.2
  }));
  const momentum = detectOneWayMomentum(candles, 2.5, 0.75);
  assert.equal(momentum.paused, true);
  const prior = { ...createGridState(), strategyStartEquity: 5000, highWaterEquity: 5000,
    dayStartEquity: 5000, tradeDate: '2026-10-09', wasEnabled: true, lastPrice: 100.5 };
  const result = evaluateGridTick({
    settings: baseSettings, state: prior, price: 97, equity: 5000, available: 5000,
    contractValue: 1, candles, timestamp: Date.parse('2026-10-09T05:00:15Z')
  });
  assert.equal(result.entered.length, 0);
  assert.equal(result.state.status, 'MOMENTUM_PAUSE');
});

test('emergency stop closes grid simulator positions and remains locked until reset', () => {
  const prior = { ...createGridState(), strategyStartEquity: 5000, highWaterEquity: 5000,
    dayStartEquity: 5000, tradeDate: '2026-10-09', wasEnabled: true, lastPrice: 100,
    positions: [{ id: 'p1', levelIndex: 4, entryPrice: 100, targetPrice: 104, qty: 1,
      riskUsd: 1, openedAt: '2026-10-09T05:00:00.000Z' }] };
  const result = evaluateGridTick({
    settings: baseSettings, state: prior, price: 101, equity: 5000,
    available: 5000, contractValue: 0.001, emergencyStop: true,
    timestamp: Date.parse('2026-10-09T05:00:15Z')
  });
  assert.equal(result.state.positions.length, 0);
  assert.equal(result.state.pausedReason, 'EMERGENCY_STOP');
});

test('minimum lot size blocks any entry that would exceed its risk budget', () => {
  const prior = { ...createGridState(), strategyStartEquity: 10, highWaterEquity: 10,
    dayStartEquity: 10, tradeDate: '2026-10-09', wasEnabled: true, lastPrice: 111 };
  const result = evaluateGridTick({
    settings: baseSettings, state: prior, price: 104, equity: 10, available: 10,
    contractValue: 1, timestamp: Date.parse('2026-10-09T05:00:15Z')
  });
  assert.equal(result.entered.length, 0);
  assert.ok(result.state.events.some(event => event.reason === 'RISK_BUDGET_BELOW_MINIMUM' || event.reason === 'MINIMUM_CONTRACT_SIZE'));
});


test('live-like ETH Grid sizing fits the shared 0.30% risk budget with a whole contract', () => {
  const settings = {
    ...baseSettings,
    grid_risk_per_trade_pct: 0.3,
    grid_lower_price: 2500,
    grid_upper_price: 2610,
    grid_levels_count: 10,
    grid_max_positions: 1
  };
  const levels = buildGridLevels(2500, 2610, 10);
  const level = levels[6];
  const first = evaluateGridTick({
    settings, state: createGridState(), price: level.price + 20, equity: 51.5,
    available: 51.5, contractValue: 0.01,
    timestamp: Date.parse('2026-10-09T05:00:00Z')
  });
  const entered = evaluateGridTick({
    settings, state: first.state, price: level.price + 1, equity: 51.5,
    available: 51.5, contractValue: 0.01,
    timestamp: Date.parse('2026-10-09T05:00:15Z')
  });

  assert.equal(entered.entered.length, 1);
  assert.equal(entered.entered[0].levelIndex, 6);
  assert.equal(entered.entered[0].stopPrice, levels[5].price);
  assert.ok(entered.entered[0].targetPrice >= levels[7].price);
  assert.ok(entered.entered[0].qty >= 1);
  assert.equal(entered.entered[0].qty, 1);
  assert.ok(entered.entered[0].riskUsd <= 51.5 * 0.3 / 100);
});

test('Grid stop closes at observed mark and blocks same-tick re-entry on the next rung', () => {
  const settings = {
    ...baseSettings,
    grid_lower_price: 2500,
    grid_upper_price: 2610,
    grid_levels_count: 10,
    grid_max_positions: 1
  };
  const levels = buildGridLevels(2500, 2610, 10);
  const level = levels[6];
  const first = evaluateGridTick({
    settings, state: createGridState(), price: level.price + 20, equity: 51.5,
    available: 51.5, contractValue: 0.01,
    timestamp: Date.parse('2026-10-09T05:00:00Z')
  });
  const opened = evaluateGridTick({
    settings, state: first.state, price: level.price + 1, equity: 51.5,
    available: 51.5, contractValue: 0.01,
    timestamp: Date.parse('2026-10-09T05:00:15Z')
  });
  assert.equal(opened.entered.length, 1);

  const mark = level.price - 13;
  const stopped = evaluateGridTick({
    settings, state: opened.state, price: mark,
    equity: 51.5, available: 51.5, contractValue: 0.01,
    timestamp: Date.parse('2026-10-09T05:00:30Z')
  });
  assert.equal(stopped.exited.length, 1);
  assert.equal(stopped.exited[0].reason, 'GRID_STOP');
  assert.equal(stopped.exited[0].exitPrice, mark);
  assert.equal(stopped.state.positions.length, 0);
  assert.equal(stopped.entered.length, 0);
});

test('lower-side market stages a SELL limit above mark with the next lower rung as target', () => {
  const settings = {
    ...baseSettings, grid_lower_price: 2500, grid_upper_price: 2610,
    grid_levels_count: 10, grid_max_positions: 1
  };
  const first = evaluateGridTick({ settings, state: createGridState(), price: 2501,
    equity: 51.5, available: 51.5, contractValue: 0.01,
    timestamp: Date.parse('2026-10-09T05:00:00Z') });
  const result = evaluateGridTick({ settings, state: first.state, price: 2500,
    equity: 51.5, available: 51.5, contractValue: 0.01,
    timestamp: Date.parse('2026-10-09T05:00:15Z') });
  assert.equal(result.entered.length, 1);
  assert.equal(result.entered[0].side, 'SELL');
  assert.ok(result.entered[0].entryPrice > 2500);
  assert.ok(result.entered[0].targetPrice < result.entered[0].entryPrice);
  assert.ok(result.entered[0].stopPrice > result.entered[0].entryPrice);
});


test('PAXG and NVDAX stage BUY limits below mark and widen TP when ATR stops exceed adjacent reward', () => {
  const fixtures = [
    {
      symbol: 'PAXGUSD', lower: 3813.50072376, upper: 4007.34000948,
      atr: 77.53571428571425, levelIndex: 4
    },
    {
      symbol: 'NVDAXUSD', lower: 150.007940647, upper: 178.281154933,
      atr: 11.309285714285718, levelIndex: 4
    },
    {
      symbol: 'NVDAXUSD', lower: 150.007940647, upper: 178.281154933,
      atr: 11.309285714285718, levelIndex: 5
    }
  ];

  for (const fixture of fixtures) {
    const levels = buildGridLevels(fixture.lower, fixture.upper, 10);
    const trigger = levels[fixture.levelIndex].price;
    const prior = {
      ...createGridState(),
      wasEnabled: true,
      lastPrice: trigger + 0.02
    };
    const result = evaluateGridTick({
      settings: {
        ...baseSettings,
        grid_symbol: fixture.symbol,
        grid_lower_price: fixture.lower,
        grid_upper_price: fixture.upper,
        grid_levels_count: 10,
        grid_max_positions: 1,
        grid_atr: fixture.atr
      },
      state: prior,
      price: trigger + 0.01,
      equity: 10000,
      available: 10000,
      contractValue: 0.01,
      timestamp: Date.parse('2026-11-13T05:00:15Z')
    });

    assert.equal(result.entered.length, 1, fixture.symbol + ' G' + (fixture.levelIndex + 1));
    assert.equal(result.entered[0].levelIndex, fixture.levelIndex);
    const expectedTarget = levels.slice(fixture.levelIndex + 1).map(level => level.price).find(target =>
      target - result.entered[0].entryPrice >= result.entered[0].entryPrice - result.entered[0].stopPrice
    );
    assert.equal(result.entered[0].targetPrice, expectedTarget);
    assert.deepEqual(result.entered[0].targetCandidates, levels.slice(fixture.levelIndex + 1).map(level => level.price));
    assert.ok(result.entered[0].targetPrice > levels[fixture.levelIndex + 1].price);
    assert.ok(result.entered[0].targetPrice - result.entered[0].entryPrice >=
      result.entered[0].entryPrice - result.entered[0].stopPrice - 1e-8);
  }
});

test('Grid default risk matches the futures scanner base risk and never clamps below 0.30%', () => {
  const config = normalizeGridConfig({ grid_lower_price: 2500, grid_upper_price: 2610, grid_levels_count: 10 });
  assert.equal(config.riskPerTradePct, 0.3);
  const low = normalizeGridConfig({
    grid_lower_price: 2500, grid_upper_price: 2610, grid_levels_count: 10,
    grid_risk_per_trade_pct: 0.1
  });
  assert.equal(low.riskPerTradePct, 0.3);
});


test('individual Grid stop includes a 0.1 ATR buffer below the next lower rung', () => {
  const settings = { ...baseSettings, grid_atr: 1, grid_levels_count: 8 };
  const first = evaluateGridTick({
    settings, state: createGridState(), price: 111, equity: 5000,
    available: 5000, contractValue: 1, timestamp: Date.parse('2026-10-09T05:00:00Z')
  });
  const next = evaluateGridTick({
    settings, state: first.state, price: 104, equity: 5000,
    available: 5000, contractValue: 1, timestamp: Date.parse('2026-10-09T05:00:15Z')
  });
  assert.equal(next.entered.length, 1);
  const lowerRung = next.config.levels[next.entered[0].levelIndex - 1].price;
  assert.ok(Math.abs(next.entered[0].stopPrice - (lowerRung - 0.1)) < 1e-8);
});
