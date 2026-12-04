import test from 'node:test';
import assert from 'node:assert/strict';
import { DeltaEngine } from '../worker/engine.mjs';

const engine = new DeltaEngine();
// The repository .env selects Testnet during local runs. Supply a verified
// execution product so these unit tests exercise sizing rather than the
// intentional Testnet product-eligibility interlock.
engine.productMap.set('BABABUSD', {
  id: 90001,
  executionProductAvailable: true,
  contract_value: '1',
  notional_type: 'vanilla'
});
const account = { equity: 1000, available: 1000 };
const settings = { risk_pct: 1, max_leverage: 3 };

function validSignal(overrides = {}) {
  return {
    symbol: 'BABABUSD',
    stage: 'CONFIRMED',
    ready: true,
    side: 'BUY',
    price: 100,
    sl: 90,
    tp: 120,
    contractValue: 1,
    notionalType: 'vanilla',
    ...overrides
  };
}

test('position sizing only accepts CONFIRMED and ready=true signals', () => {
  for (const stage of ['SETUP', 'WATCH', 'UNKNOWN']) {
    assert.equal(
      engine.positionSizing(validSignal({ stage }), account, settings),
      null,
      stage + ' must not be sized'
    );
  }
  assert.equal(
    engine.positionSizing(validSignal({ ready: false }), account, settings),
    null,
    'ready=false must not be sized'
  );
});

test('position sizing fails closed on zero, missing, NaN or non-numeric SL', () => {
  for (const sl of [0, null, undefined, NaN, 'not-a-number']) {
    assert.equal(
      engine.positionSizing(validSignal({ sl }), account, settings),
      null,
      'invalid SL must not produce a position size: ' + String(sl)
    );
  }
});

test('position sizing fails closed on invalid TP', () => {
  for (const tp of [0, null, undefined, NaN, 'not-a-number']) {
    assert.equal(
      engine.positionSizing(validSignal({ tp }), account, settings),
      null,
      'invalid TP must not produce a position size: ' + String(tp)
    );
  }
});

test('valid CONFIRMED and ready signal still receives a positive risk-based size', () => {
  const size = engine.positionSizing(validSignal(), account, settings);
  assert.ok(size);
  assert.equal(size.qty, 1);
});

function withNotionalMultiplier(value, callback) {
  const previous = process.env.DD_MAX_NOTIONAL_EQUITY_MULTIPLIER;
  if (value === null) delete process.env.DD_MAX_NOTIONAL_EQUITY_MULTIPLIER;
  else process.env.DD_MAX_NOTIONAL_EQUITY_MULTIPLIER = String(value);
  try {
    return callback();
  } finally {
    if (previous === undefined) delete process.env.DD_MAX_NOTIONAL_EQUITY_MULTIPLIER;
    else process.env.DD_MAX_NOTIONAL_EQUITY_MULTIPLIER = previous;
  }
}

test('position sizing caps each entry at 10% of available margin for the liquidation buffer', () => {
  const size = withNotionalMultiplier(2, () => engine.positionSizing(
    validSignal({ price: 100, sl: 99, contractValue: 1 }),
    { equity: 100000, available: 1000 },
    { risk_pct: 1, max_leverage: 3 }
  ));

  assert.ok(size);
  assert.equal(size.maxQtyByMargin, 3);
  assert.equal(size.qty, 3);
  assert.equal(size.maxMarginPerTrade, 100);
  assert.ok(size.marginEstimate <= 100);
  assert.ok(size.marginEstimate <= 1000);
});

test('position sizing applies a default 2x-equity notional cap', () => {
  const size = withNotionalMultiplier(2, () => engine.positionSizing(
    validSignal({ price: 100, sl: 99, contractValue: 1 }),
    { equity: 1000, available: 100000 },
    { risk_pct: 10, max_leverage: 3 }
  ));

  assert.ok(size);
  assert.equal(size.notionalCap, 2000);
  assert.equal(size.maxQtyByNotional, 20);
  assert.equal(size.qty, 20);
  assert.ok(size.notional <= 2000);
});

test('position sizing honours an explicitly configured equity notional multiplier', () => {
  const size = withNotionalMultiplier(1, () => engine.positionSizing(
    validSignal({ price: 100, sl: 99, contractValue: 1 }),
    { equity: 1000, available: 100000 },
    { risk_pct: 10, max_leverage: 3 }
  ));

  assert.ok(size);
  assert.equal(size.maxNotionalEquityMultiplier, 1);
  assert.equal(size.notionalCap, 1000);
  assert.equal(size.qty, 10);
});

test('position sizing preserves the exchange product notional cap', () => {
  const size = withNotionalMultiplier(2, () => engine.positionSizing(
    validSignal({ price: 100, sl: 99, contractValue: 1, maxLeverageNotional: 150 }),
    { equity: 1000, available: 100000 },
    { risk_pct: 10, max_leverage: 3 }
  ));

  assert.ok(size);
  assert.equal(size.maxQtyByNotional, 1);
  assert.equal(size.qty, 1);
  assert.ok(size.notional <= 150);
});

test('position sizing never bypasses the risk cap for a one-contract fallback', () => {
  const size = withNotionalMultiplier(2, () => engine.positionSizing(
    validSignal({ price: 100, sl: 90, contractValue: 1 }),
    { equity: 1000, available: 1000 },
    { risk_pct: 0.1, max_leverage: 3 }
  ));

  assert.equal(size, null, 'riskQty=0 must not be promoted to one contract');
});

test('position sizing fails closed when available margin is zero', () => {
  const size = withNotionalMultiplier(2, () => engine.positionSizing(
    validSignal({ price: 100, sl: 99, contractValue: 1 }),
    { equity: 1000, available: 0 },
    { risk_pct: 1, max_leverage: 3 }
  ));

  assert.equal(size, null);
});


test('refreshProducts preserves the production scanner universe and overlays only verified Testnet metadata', async () => {
  const engine = new DeltaEngine();
  engine.adapter = {
    async products() {
      return [
        {
          id: 27, symbol: 'BTCUSD', contract_type: 'perpetual_futures',
          state: 'live', trading_status: 'operational',
          contract_value: '0.001', tick_size: '0.5'
        },
        {
          id: 3136, symbol: 'ETHUSD', contract_type: 'perpetual_futures',
          state: 'live', trading_status: 'operational',
          contract_value: '0.01', tick_size: '0.05'
        },
        {
          id: 131253, symbol: 'XAUTUSD', contract_type: 'perpetual_futures',
          state: 'live', trading_status: 'operational',
          contract_value: '0.001', tick_size: '0.01'
        }
      ];
    },
    async executionProducts() {
      return [
        {
          id: 181689, symbol: 'XAUTUSD', contract_type: 'perpetual_futures',
          state: 'live', trading_status: 'operational',
          only_reduce_only_orders_allowed: false,
          contract_value: '0.001', tick_size: '0.01',
          notional_type: 'vanilla', max_leverage_notional: '1250000'
        },
        {
          id: 3136, symbol: 'ETHUSD', contract_type: 'perpetual_futures',
          state: 'live', trading_status: 'operational',
          only_reduce_only_orders_allowed: true,
          contract_value: '0.01', tick_size: '0.05'
        },
        {
          id: 999, symbol: 'UNKNOWNUSD', contract_type: 'perpetual_futures',
          state: 'live', trading_status: 'operational',
          contract_value: '1'
        }
      ];
    }
  };
  engine.log = async () => {};

  await engine.refreshProducts({ executionMode: 'testnet' });

  assert.deepEqual([...engine.productMap.keys()].sort(), ['BTCUSD', 'ETHUSD', 'XAUTUSD']);
  const xaut = engine.productMap.get('XAUTUSD');
  assert.equal(xaut.id, 181689);
  assert.equal(xaut.marketDataProductId, 131253);
  assert.equal(xaut.executionProductAvailable, true);
  assert.equal(xaut.contract_value, '0.001');
  assert.equal(xaut.max_leverage_notional, '1250000');

  const btc = engine.productMap.get('BTCUSD');
  assert.equal(btc.id, null);
  assert.equal(btc.executionProductAvailable, false);
  assert.equal(btc.contract_value, 0);

  const eth = engine.productMap.get('ETHUSD');
  assert.equal(eth.id, null, 'reduce-only Testnet products cannot become entry routes');
  assert.equal(eth.executionProductAvailable, false);
});

test('position sizing falls back to verified product metadata when a signal omits contractValue', () => {
  const localEngine = new DeltaEngine();
  localEngine.productMap.set('AINUSD', {
    executionProductAvailable: true,
    marketDataProductId: 9001,
    id: 9002,
    contract_value: '0.001',
    notional_type: 'vanilla'
  });
  const size = localEngine.positionSizing(
    validSignal({ symbol: 'AINUSD', contractValue: undefined }),
    { equity: 1000, available: 1000 },
    settings
  );
  assert.ok(size);
  assert.ok(size.qty > 0);
  assert.equal(size.notionalPerContract, 0.1);
});

test('position sizing fails closed with explicit product-unverified reason when Testnet metadata is absent', () => {
  const localEngine = new DeltaEngine();
  const result = localEngine.positionSizing(
    validSignal({ symbol: 'AINUSD', contractValue: undefined }),
    { equity: 1000, available: 1000 },
    settings
  );
  assert.equal(result, null);
});

test('position sizing does not treat unverified Testnet catalogue placeholders as contract value', () => {
  const localEngine = new DeltaEngine();
  localEngine.productMap.set('AINUSD', {
    executionProductAvailable: false,
    marketDataProductId: 9001,
    id: null,
    contract_value: 0
  });
  const result = localEngine.positionSizing(
    validSignal({ symbol: 'AINUSD', contractValue: undefined }),
    { equity: 1000, available: 1000 },
    settings
  );
  assert.equal(result, null);
});
