import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createGuardedAuto,
  normalizeEmergencyStopStrategy,
  assertExchangeOrderQuantity,
  assertKnownMargin,
  assertAttachedBracket,
  buildGuardedEntryBracketFields,
  verifyAttachedBracketOrEmergencyClose,
  resolveExchangeMinimumOrderSize,
  resolveExchangeOrderSizeIncrement
} from '../worker/execution/guarded-auto.mjs';


test('emergency stop preserves GRID strategy attribution instead of relabeling it Momentum', () => {
  assert.equal(normalizeEmergencyStopStrategy('GRID'), 'GRID');
  assert.equal(normalizeEmergencyStopStrategy('SCALPING'), 'SCALPING');
  assert.equal(normalizeEmergencyStopStrategy('MOMENTUM'), 'MOMENTUM');
  assert.equal(normalizeEmergencyStopStrategy('UNKNOWN_STRATEGY'), 'UNKNOWN');
});

function fixtures(overrides = {}) {
  const state = {
    lastSettingsSelect: '',
    enabled: true, auto_trade: true, emergency_stop: false,
    guarded_auto_enabled: true, guarded_estop_active: false, options_execution_enabled: true,
    momentum_enabled: true, scalping_enabled: true, grid_enabled: true, options_enabled: true,
    max_open_positions: 16, max_momentum_positions: 4, max_scalping_positions: 4,
    max_grid_positions: 4, max_options_positions: 4,
    last_tick_at: new Date(1_700_000_000_000).toISOString()
  };
  Object.assign(state, overrides.settings || {});
  const activeReservations = [];
  const logs = [];
  const db = {
    async select(table, query) {
      if (table === 'dd_settings') { state.lastSettingsSelect = query; return [state]; }
      if (table === 'dd_guarded_auto_reservations') {
        return activeReservations.map(row => ({ client_order_id: row.clientOrderId }));
      }
      return [];
    },
    async update(_table, _query, patch) { Object.assign(state, patch); return [state]; },
    async log(level, message, details) { logs.push({ level, message, details }); },
    async reserveGuardedAutoEntry({ strategy, clientOrderId }) {
      const strategyKey = String(strategy).toLowerCase();
      const strategyCap = Number(state['max_' + strategyKey + '_positions']);
      if (activeReservations.length >= Number(state.max_open_positions) ||
          activeReservations.filter(row => row.strategy === strategy).length >= strategyCap) return false;
      activeReservations.push({ strategy, clientOrderId });
      return true;
    },
    async releaseGuardedAutoEntry({ clientOrderId }) {
      const index = activeReservations.findIndex(row => row.clientOrderId === clientOrderId);
      if (index < 0) return false;
      activeReservations.splice(index, 1);
      return true;
    },
    get activeReservation() { return activeReservations[0]?.clientOrderId ?? null; },
    get activeReservations() { return [...activeReservations]; },
    get logs() { return [...logs]; }
  };
  const exchange = {
    orders: [{ id: 11, symbol: 'XAUTUSD' }],
    positions: [{ symbol: 'XAUTUSD', qty: 1, side: 'BUY', product_id: 9001, order_id: 'entry-1' }],
    async getOpenOrders() { return [...this.orders]; },
    async cancelOrderById(id) { this.orders = this.orders.filter(row => row.id !== id); },
    async getOpenPositions() { return [...this.positions]; },
    async closePosition(symbol) {
      this.positions = this.positions.filter(row => row.symbol !== symbol);
      return { id: 22 };
    }
  };
  const auto = createGuardedAuto({
    database: db,
    executor: exchange,
    env: {
      DELTA_ENVIRONMENT: 'TESTNET',
      DELTA_EXECUTION_MODE: 'testnet',
      DELTA_TESTNET_REST_BASE: 'https://cdn-ind.testnet.deltaex.org'
    },
    now: () => 1_700_000_000_000
  });
  return { state, db, exchange, auto };
}

test('Guarded Auto accepts verified Testnet symbols and all four enabled strategies', async () => {
  const { auto, state } = fixtures();
  for (const [strategy, symbol] of [
    ['MOMENTUM', 'BTCUSD'], ['SCALPING', 'LINKUSD'],
    ['GRID', 'AVAXUSD'], ['OPTIONS', 'C-BTC-90000-010127']
  ]) {
    const result = await auto.assertEntryAllowed({ strategy, symbol, stage: 'CONFIRMED' });
    assert.equal(result.strategy, strategy);
    assert.equal(result.symbol, symbol);
    assert.equal(result.settings.max_open_positions, 16);
  }
  assert.match(state.lastSettingsSelect, /grid_enabled/);
  assert.match(state.lastSettingsSelect, /options_enabled/);
  await assert.rejects(auto.assertEntryAllowed({
    strategy: 'MOMENTUM', symbol: 'NVDAXUSD', stage: 'CONFIRMED'
  }), /GUARDED_SYMBOL_NOT_ALLOWED/);
});

test('Guarded Auto honors four database slots per strategy and the sixteen-position global cap', async () => {
  const { auto, db } = fixtures();
  const symbols = { MOMENTUM: 'BTCUSD', SCALPING: 'LINKUSD', GRID: 'AVAXUSD', OPTIONS: 'C-BTC-90000-010127' };
  for (const strategy of ['MOMENTUM', 'SCALPING', 'GRID', 'OPTIONS']) {
    for (let index = 1; index <= 4; index += 1) {
      await auto.reserve({
        strategy, symbol: symbols[strategy], stage: 'CONFIRMED',
        clientOrderId: strategy + '-' + index
      });
    }
    await assert.rejects(auto.reserve({
      strategy, symbol: symbols[strategy], stage: 'CONFIRMED',
      clientOrderId: strategy + '-5'
    }), /GUARDED_GLOBAL_POSITION_SLOT_UNAVAILABLE/);
  }
  assert.equal(db.activeReservations.length, 16);
  assert.equal(db.logs.at(-1).details.globalPositionCap, 16);
  assert.equal(db.logs.at(-1).details.strategyPositionCap, 4);
});

test('unknown exchange minimum remains blocked unless a LIVE operational perpetual proves integer contract sizing', () => {
  assert.throws(() => resolveExchangeMinimumOrderSize({ id: 9001, tick_size: '0.1' }), /GUARDED_EXCHANGE_MINIMUM_SIZE_UNKNOWN/);
  assert.equal(resolveExchangeMinimumOrderSize({ minimum_order_size: 1 }), 1);
  const verified = {
    id: 9001, contract_type: 'perpetual_futures', state: 'live',
    trading_status: 'operational', only_reduce_only_orders_allowed: false
  };
  assert.equal(resolveExchangeMinimumOrderSize(verified), 1);
  assert.equal(resolveExchangeOrderSizeIncrement(verified), 1);
  assert.throws(() => resolveExchangeMinimumOrderSize({ ...verified, only_reduce_only_orders_allowed: true }), /GUARDED_EXCHANGE_MINIMUM_SIZE_UNKNOWN/);
});

test('valid integer contract quantities at or above the exchange minimum are accepted', () => {
  assert.equal(assertExchangeOrderQuantity(1, 1, 1), 1);
  assert.equal(assertExchangeOrderQuantity(67, 1, 1), 67);
  assert.equal(assertExchangeOrderQuantity(10, 2, 2), 10);
  assert.throws(() => assertExchangeOrderQuantity(0, 1, 1), /GUARDED_QUANTITY_BELOW_MINIMUM_OR_INVALID_INCREMENT/);
  assert.throws(() => assertExchangeOrderQuantity(3, 2, 2), /GUARDED_QUANTITY_BELOW_MINIMUM_OR_INVALID_INCREMENT/);
  assert.throws(() => assertExchangeOrderQuantity(1.5, 1, 1), /GUARDED_QUANTITY_BELOW_MINIMUM_OR_INVALID_INCREMENT/);
});

test('missing and stale margin are rejected', () => {
  assert.throws(() => assertKnownMargin({ available: null, observedAt: 1000, now: 1000 }), /GUARDED_MARGIN_UNKNOWN_OR_STALE/);
  assert.throws(() => assertKnownMargin({ available: 10, observedAt: 1, now: 60_000 }), /GUARDED_MARGIN_UNKNOWN_OR_STALE/);
  assert.equal(assertKnownMargin({ available: 10, observedAt: 59_000, now: 60_000 }), 10);
});

test('missing attached SL/TP causes fail-closed bracket verification', () => {
  assert.equal(assertAttachedBracket({ id: 1, bracket_order: false, bracket_stop_loss_price: '95', bracket_take_profit_price: '110' }, 95, 110), true);
  assert.throws(() => assertAttachedBracket({ id: 1, bracket_order: true, bracket_stop_loss_price: '95' }, 95, 110), /GUARDED_ATTACHED_SL_TP_NOT_VERIFIED/);
  assert.equal(assertAttachedBracket({
    id: 1, bracket_order: true,
    bracket_stop_loss_price: '95', bracket_take_profit_price: '110'
  }, 95, 110), true);
});

test('LIVE host/profile forces auto_trade off and rejects entry', async () => {
  const { state } = fixtures();
  const liveAuto = createGuardedAuto({
    database: { ...fixtures().db, update: async (_t, _q, patch) => Object.assign(state, patch), log: async () => {} },
    executor: fixtures().exchange,
    env: { DELTA_ENVIRONMENT: 'LIVE', DELTA_EXECUTION_MODE: 'live', DELTA_TESTNET_REST_BASE: 'https://api.india.delta.exchange' },
    now: () => 1_700_000_000_000
  });
  await assert.rejects(liveAuto.assertEntryAllowed({
    strategy: 'MOMENTUM', symbol: 'XAUTUSD', stage: 'CONFIRMED'
  }), /GUARDED_TESTNET_ROUTE_REQUIRED/);
  assert.equal(state.auto_trade, false);
});

test('SETUP is never eligible for order dispatch', async () => {
  const { auto } = fixtures();
  await assert.rejects(auto.assertEntryAllowed({
    strategy: 'MOMENTUM', symbol: 'XAUTUSD', stage: 'SETUP'
  }), /GUARDED_REQUIRES_CONFIRMED_SIGNAL/);
});

test('E-STOP disables entries, cancels orders, closes positions, releases slot and reconciles flat', async () => {
  const { auto, state, exchange, db } = fixtures({
    settings: {
      enabled: true, auto_trade: true, emergency_stop: false,
      guarded_auto_enabled: true, guarded_estop_active: false,
      momentum_enabled: true, last_tick_at: new Date(1_700_000_000_000).toISOString()
    }
  });
  await auto.reserve({
    strategy: 'MOMENTUM', symbol: 'XAUTUSD', stage: 'CONFIRMED', clientOrderId: 'estop-slot'
  });
  const result = await auto.emergencyStop({ reason: 'TEST' });
  assert.equal(state.auto_trade, false);
  assert.equal(state.enabled, false);
  assert.equal(state.guarded_estop_active, true);
  assert.equal(exchange.orders.length, 0);
  assert.equal(exchange.positions.length, 0);
  assert.equal(db.activeReservation, null);
  assert.equal(result.reconciledFlat, true);
  assert.equal(result.reconciledOrdersClear, true);
  assert.equal(result.complete, true);
});

test('guarded entry payload pre-attaches both SL and TP before POST', () => {
  assert.deepEqual(buildGuardedEntryBracketFields(95, 110), {
    bracket_stop_loss_price: '95',
    bracket_take_profit_price: '110',
    bracket_stop_trigger_method: 'mark_price'
  });
  assert.throws(() => buildGuardedEntryBracketFields(0, 110), /GUARDED_ATTACHED_SL_TP_INVALID/);
});

test('post-fill bracket verification failure invokes emergency close and remains a failure', async () => {
  let emergencyCloseCalled = false;
  await assert.rejects(verifyAttachedBracketOrEmergencyClose({
    order: { id: 1, bracket_stop_loss_price: '95', bracket_take_profit_price: null },
    stopLossPrice: 95,
    takeProfitPrice: 110,
    emergencyClose: async () => { emergencyCloseCalled = true; }
  }), /GUARDED_ATTACHED_SL_TP_NOT_VERIFIED/);
  assert.equal(emergencyCloseCalled, true);
});

test('engine disabled or auto_trade OFF blocks guarded entry before reservation', async () => {
  for (const settings of [{ enabled: false }, { auto_trade: false }]) {
    const { auto } = fixtures({ settings });
    await assert.rejects(auto.assertEntryAllowed({
      strategy: 'MOMENTUM', symbol: 'XAUTUSD', stage: 'CONFIRMED'
    }), /GUARDED_AUTO_DISABLED_OR_ESTOP_ACTIVE/);
  }
});

test('invalid pre-attach SL/TP prevents entry submission entirely', async () => {
  let postCalls = 0;
  const submit = async payload => { postCalls += 1; return payload; };
  await assert.rejects(async () => {
    const bracketFields = buildGuardedEntryBracketFields(0, 110);
    return submit({ product_id: 123, size: 1, ...bracketFields });
  }, /GUARDED_ATTACHED_SL_TP_INVALID/);
  assert.equal(postCalls, 0);
});
