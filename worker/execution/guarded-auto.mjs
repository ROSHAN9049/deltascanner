const DELTA_TESTNET_REST_BASE = 'https://cdn-ind.testnet.deltaex.org';

import { isAllowedDeltaTestnetFutureSymbol } from './execution-route-policy.mjs';

export const GUARDED_AUTO_SYMBOLS = Object.freeze([
  'BTCUSD', 'ETHUSD', 'SOLUSD', 'BNBUSD', 'XRPUSD', 'DOGEUSD',
  'LINKUSD', 'LTCUSD', 'AVAXUSD', 'ADAUSD', 'XAUTUSD', 'PAXGUSD'
]);
export const GUARDED_AUTO_STRATEGIES = Object.freeze(['MOMENTUM', 'SCALPING', 'GRID', 'OPTIONS']);
export const GUARDED_AUTO_ORDER_TYPES = Object.freeze({
  MOMENTUM: 'IOC_LIMIT_WITH_ATTACHED_BRACKET',
  SCALPING: 'IOC_LIMIT_WITH_ATTACHED_BRACKET',
  GRID: 'IOC_LIMIT_WITH_ATTACHED_BRACKET',
  OPTIONS: 'DEFINED_RISK_SPREAD'
});

export function normalizeEmergencyStopStrategy(value) {
  const strategy = upper(value);
  return ['GRID', 'SCALPING', 'MOMENTUM', 'OPTIONS'].includes(strategy) ? strategy : 'UNKNOWN';
}

export function resolveExchangeMinimumOrderSize(product) {
  const raw = product?.minimum_order_size ?? product?.min_order_size ?? product?.product_specs?.minimum_order_size;
  const onlyReduceOnly = product?.only_reduce_only_orders_allowed ??
    product?.product_specs?.only_reduce_only_orders_allowed;
  // Delta's Futures order API accepts whole-number contract sizes. Some
  // perpetual product responses omit minimum_order_size; for an independently
  // verified LIVE/operational, order-enabled perpetual, one contract is the
  // conservative minimum. Never infer this for Options, expired, or reduce-only products.
  const verifiedPerpetual = String(product?.contract_type || '').toLowerCase() === 'perpetual_futures' &&
    Number.isSafeInteger(Number(product?.id ?? product?.product_id)) &&
    Number(product?.id ?? product?.product_id) > 0 &&
    String(product?.state || '').toLowerCase() === 'live' &&
    String(product?.trading_status || '').toLowerCase() === 'operational' &&
    onlyReduceOnly === false;
  const minimum = raw === undefined || raw === null || raw === ''
    ? (verifiedPerpetual ? 1 : null)
    : Number(raw);
  if (!Number.isSafeInteger(minimum) || minimum < 1) {
    throw new Error('GUARDED_EXCHANGE_MINIMUM_SIZE_UNKNOWN');
  }
  return minimum;
}

export function resolveExchangeOrderSizeIncrement(product) {
  const raw = product?.order_size_increment ?? product?.size_increment ??
    product?.product_specs?.order_size_increment;
  const verifiedPerpetual = String(product?.contract_type || '').toLowerCase() === 'perpetual_futures' &&
    Number.isSafeInteger(Number(product?.id ?? product?.product_id)) &&
    Number(product?.id ?? product?.product_id) > 0 &&
    String(product?.state || '').toLowerCase() === 'live' &&
    String(product?.trading_status || '').toLowerCase() === 'operational';
  const increment = raw === undefined || raw === null || raw === ''
    ? (verifiedPerpetual ? 1 : null)
    : Number(raw);
  if (!Number.isSafeInteger(increment) || increment < 1) {
    throw new Error('GUARDED_EXCHANGE_SIZE_INCREMENT_UNKNOWN');
  }
  return increment;
}

export function assertExchangeOrderQuantity(quantity, minimum, increment = 1) {
  const qty = Number(quantity), min = Number(minimum), step = Number(increment);
  if (!Number.isSafeInteger(min) || min < 1 ||
      !Number.isSafeInteger(step) || step < 1 ||
      !Number.isSafeInteger(qty) || qty < min || (qty - min) % step !== 0) {
    throw new Error('GUARDED_QUANTITY_BELOW_MINIMUM_OR_INVALID_INCREMENT');
  }
  return qty;
}

export function assertKnownMargin({ available, observedAt, now = Date.now(), maxAgeMs = 30_000 } = {}) {
  const value = Number(available);
  const age = now - Number(observedAt);
  if (!(Number.isFinite(value) && value > 0) ||
      !Number.isFinite(age) || age < -5_000 || age > maxAgeMs) {
    throw new Error('GUARDED_MARGIN_UNKNOWN_OR_STALE');
  }
  return value;
}

export function buildGuardedEntryBracketFields(stopLossPrice, takeProfitPrice) {
  const sl = Number(stopLossPrice), tp = Number(takeProfitPrice);
  if (!(Number.isFinite(sl) && sl > 0 && Number.isFinite(tp) && tp > 0) || sl === tp) {
    throw new Error('GUARDED_ATTACHED_SL_TP_INVALID');
  }
  return Object.freeze({
    bracket_stop_loss_price: String(sl),
    bracket_take_profit_price: String(tp),
    bracket_stop_trigger_method: 'mark_price'
  });
}

export function assertAttachedBracket(order, stopLossPrice, takeProfitPrice) {
  const sl = Number(order?.bracket_stop_loss_price);
  const tp = Number(order?.bracket_take_profit_price);
  // Delta documents bracket trigger fields on the entry order. The separate
  // bracket_order response flag may be false while those fields are attached.
  if (!Number.isFinite(sl) || !Number.isFinite(tp) ||
      Math.abs(sl - Number(stopLossPrice)) > 1e-8 ||
      Math.abs(tp - Number(takeProfitPrice)) > 1e-8) {
    throw new Error('GUARDED_ATTACHED_SL_TP_NOT_VERIFIED');
  }
  return true;
}

export async function verifyAttachedBracketOrEmergencyClose({
  order, stopLossPrice, takeProfitPrice, emergencyClose
} = {}) {
  try {
    assertAttachedBracket(order, stopLossPrice, takeProfitPrice);
    return true;
  } catch (error) {
    if (typeof emergencyClose !== 'function') throw error;
    await emergencyClose();
    throw error;
  }
}

const text = value => String(value ?? '').trim();
const upper = value => text(value).toUpperCase();

export function createGuardedAuto({
  database,
  executor,
  env = process.env,
  now = () => Date.now(),
  log = async (level, message, details) => database.log?.(level, message, details)
} = {}) {
  if (!database || !executor) throw new Error('Guarded Auto requires database and Delta executor dependencies');

  async function settings() {
    const rows = await database.select(
      'dd_settings',
      'id=eq.1&select=id,enabled,auto_trade,emergency_stop,last_tick_at,guarded_auto_enabled,momentum_enabled,scalping_enabled,grid_enabled,options_enabled,options_execution_enabled,guarded_estop_active,max_open_positions,max_momentum_positions,max_scalping_positions,max_grid_positions,max_options_positions'
    );
    if (!Array.isArray(rows) || rows.length !== 1) throw new Error('Guarded Auto settings unavailable');
    return rows[0];
  }

  async function isEnabled() {
    const row = await settings();
    return row.guarded_auto_enabled === true;
  }

  async function assertEntryAllowed({ strategy, symbol, stage, restBase } = {}) {
    const normalizedStrategy = upper(strategy);
    const normalizedSymbol = upper(symbol);
    if (!GUARDED_AUTO_STRATEGIES.includes(normalizedStrategy)) throw new Error('GUARDED_STRATEGY_NOT_ALLOWED');
    const validOptionContract = /^[CP]-(BTC|ETH|XAUT)-[0-9]+-[0-9]{6}$/.test(normalizedSymbol);
    const symbolAllowed = normalizedStrategy === 'OPTIONS'
      ? validOptionContract
      : isAllowedDeltaTestnetFutureSymbol(normalizedSymbol);
    if (!symbolAllowed) throw new Error('GUARDED_SYMBOL_NOT_ALLOWED');
    if (upper(stage) !== 'CONFIRMED') throw new Error('GUARDED_REQUIRES_CONFIRMED_SIGNAL');
    if (upper(env.DELTA_ENVIRONMENT) !== 'TESTNET' ||
        text(env.DELTA_EXECUTION_MODE).toLowerCase() !== 'testnet' ||
        text(restBase || env.DELTA_TESTNET_REST_BASE || DELTA_TESTNET_REST_BASE).replace(/\/+$/, '') !== DELTA_TESTNET_REST_BASE) {
      await forceAutoTradeOff('LIVE_OR_WRONG_ROUTE_DETECTED');
      throw new Error('GUARDED_TESTNET_ROUTE_REQUIRED');
    }
    const row = await settings();
    if (row.enabled !== true || row.auto_trade !== true ||
        row.emergency_stop !== false || row.guarded_auto_enabled !== true ||
        row.guarded_estop_active !== false) throw new Error('GUARDED_AUTO_DISABLED_OR_ESTOP_ACTIVE');
    if (normalizedStrategy === 'MOMENTUM' && row.momentum_enabled !== true) throw new Error('MOMENTUM_DISABLED');
    if (normalizedStrategy === 'SCALPING' && row.scalping_enabled !== true) throw new Error('SCALPING_DISABLED');
    if (normalizedStrategy === 'GRID' && row.grid_enabled !== true) throw new Error('GRID_DISABLED');
    if (normalizedStrategy === 'OPTIONS' && row.options_enabled !== true) throw new Error('OPTIONS_DISABLED');
    if (normalizedStrategy === 'OPTIONS' && row.options_execution_enabled !== true) throw new Error('OPTIONS_EXECUTION_DISABLED');
    const strategyLimitKey = ({ MOMENTUM: 'max_momentum_positions', SCALPING: 'max_scalping_positions', GRID: 'max_grid_positions', OPTIONS: 'max_options_positions' })[normalizedStrategy];
    const globalLimit = Number(row.max_open_positions);
    const strategyLimit = Number(row[strategyLimitKey]);
    if (!Number.isSafeInteger(globalLimit) || globalLimit < 1 || globalLimit > 100 ||
        !Number.isSafeInteger(strategyLimit) || strategyLimit < 1 || strategyLimit > 20) {
      throw new Error('GUARDED_POSITION_LIMITS_UNKNOWN_OR_INVALID');
    }
    const tick = Date.parse(String(row.last_tick_at || ''));
    if (!Number.isFinite(tick) || now() - tick < -30000 || now() - tick > 180000) {
      throw new Error('GUARDED_MARKET_TICK_STALE_OR_UNKNOWN');
    }
    return { strategy: normalizedStrategy, symbol: normalizedSymbol, settings: row };
  }

  async function reserve(input) {
    const allowed = await assertEntryAllowed(input);
    const clientOrderId = text(input.clientOrderId);
    if (!clientOrderId) throw new Error('GUARDED_CLIENT_ORDER_ID_REQUIRED');
    const result = await database.reserveGuardedAutoEntry({
      strategy: allowed.strategy,
      symbol: allowed.symbol,
      clientOrderId,
      metadata: { stage: 'CONFIRMED', reservedAt: new Date(now()).toISOString() }
    });
    if (result !== true) throw new Error('GUARDED_GLOBAL_POSITION_SLOT_UNAVAILABLE');
    await log('INFO', '[GuardedAuto] Global entry reservation acquired', {
      strategy: allowed.strategy, symbol: allowed.symbol, clientOrderId,
      globalPositionCap: Number(allowed.settings.max_open_positions),
      strategyPositionCap: Number(allowed.settings[({ MOMENTUM: 'max_momentum_positions', SCALPING: 'max_scalping_positions', GRID: 'max_grid_positions', OPTIONS: 'max_options_positions' })[allowed.strategy]]),
      stage: 'CONFIRMED'
    });
    return { strategy: allowed.strategy, symbol: allowed.symbol, clientOrderId };
  }

  async function release({ clientOrderId, state = 'RELEASED', exchangeOrderId = null, metadata = {} } = {}) {
    if (!text(clientOrderId)) return false;
    return database.releaseGuardedAutoEntry({ clientOrderId, state, exchangeOrderId, metadata });
  }

  async function forceAutoTradeOff(reason) {
    await database.update('dd_settings', 'id=eq.1', {
      auto_trade: false,
      guarded_auto_enabled: false,
      momentum_enabled: false,
      scalping_enabled: false,
      grid_enabled: false,
      options_enabled: false,
      updated_at: new Date(now()).toISOString()
    });
    await log('ERROR', '[GuardedAuto] Entries hard-disabled', {
      reason, environment: upper(env.DELTA_ENVIRONMENT),
      executionMode: text(env.DELTA_EXECUTION_MODE).toLowerCase()
    });
  }

  async function emergencyStop({ reason = 'OPERATOR_ESTOP' } = {}) {
    const activatedAt = new Date(now()).toISOString();
    // First close the entry gate in the database. Exit operations remain permitted.
    await database.update('dd_settings', 'id=eq.1', {
      enabled: false,
      auto_trade: false,
      emergency_stop: true,
      guarded_auto_enabled: false,
      momentum_enabled: false,
      scalping_enabled: false,
      grid_enabled: false,
      options_enabled: false,
      guarded_estop_active: true,
      guarded_estop_activated_at: activatedAt,
      updated_at: activatedAt
    });
    const results = { cancelledOrderIds: [], closeOrderIds: [], errors: [] };
    let orders = null;
    try {
      orders = await executor.getOpenOrders();
      if (!Array.isArray(orders)) throw new Error('OPEN_ORDERS_SNAPSHOT_INVALID');
    } catch (error) {
      results.errors.push({ phase: 'list-orders', reason: text(error?.message || error) });
    }
    for (const order of orders || []) {
      const id = Number(order?.id);
      if (!Number.isSafeInteger(id) || id <= 0) {
        results.errors.push({ phase: 'cancel', reason: 'OPEN_ORDER_ID_UNKNOWN' });
        continue;
      }
      try {
        await executor.cancelOrderById(id);
        results.cancelledOrderIds.push(id);
      } catch (error) {
        results.errors.push({ phase: 'cancel', orderId: id, reason: text(error?.message || error) });
      }
    }

    let positions = null;
    try {
      positions = await executor.getOpenPositions();
      if (!Array.isArray(positions)) throw new Error('OPEN_POSITIONS_SNAPSHOT_INVALID');
    } catch (error) {
      results.errors.push({ phase: 'list-positions', reason: text(error?.message || error) });
    }
    for (const position of positions || []) {
      try {
        const result = await executor.closePosition(position.symbol, position.qty, {
          positionId: text(position.order_id) || 'GUARDED-ESTOP-' + position.symbol + '-' + position.product_id,
          closeReason: 'TIMEOUT',
          expectedSide: position.side,
          expectedProductId: position.product_id,
          strategy: normalizeEmergencyStopStrategy(position.strategy)
        });
        if (result?.id) results.closeOrderIds.push(String(result.id));
      } catch (error) {
        results.errors.push({ phase: 'close', symbol: position.symbol, reason: text(error?.message || error) });
      }
    }

    // Re-read exchange state after all mutations; never infer flatness from acknowledgements.
    let remainingPositions = null;
    let remainingOrders = null;
    try {
      const snapshot = await Promise.all([executor.getOpenPositions(), executor.getOpenOrders()]);
      if (!Array.isArray(snapshot[0]) || !Array.isArray(snapshot[1])) throw new Error('FINAL_EXCHANGE_SNAPSHOT_INVALID');
      [remainingPositions, remainingOrders] = snapshot;
    } catch (error) {
      results.errors.push({ phase: 'reconcile', reason: text(error?.message || error) });
    }
    const reconciledFlat = Array.isArray(remainingPositions) && remainingPositions.length === 0;
    const reconciledOrdersClear = Array.isArray(remainingOrders) && remainingOrders.length === 0;
    if (Array.isArray(remainingPositions) && remainingPositions.length === 0 &&
        Array.isArray(remainingOrders) && remainingOrders.length === 0) {
      try {
        const activeReservations = await database.select(
          'dd_guarded_auto_reservations',
          'state=eq.ACTIVE&select=client_order_id&limit=10'
        );
        for (const row of Array.isArray(activeReservations) ? activeReservations : []) {
          if (text(row?.client_order_id)) {
            await release({
              clientOrderId: row.client_order_id,
              state: 'RELEASED',
              metadata: { reason: 'ESTOP_EXCHANGE_RECONCILED_FLAT' }
            });
          }
        }
      } catch (error) {
        results.errors.push({ phase: 'release-reservation', reason: text(error?.message || error) });
      }
    }

    const finalState = {
      reason, activatedAt, cancelledOrderIds: results.cancelledOrderIds,
      closeOrderIds: results.closeOrderIds, errors: results.errors,
      remainingPositions: (remainingPositions || []).map(p => ({ symbol: p.symbol, qty: p.qty, side: p.side })),
      remainingOrders: (remainingOrders || []).map(o => ({ id: o.id ?? null, symbol: o.product_symbol || o.symbol || null, state: o.state || null })),
      reconciledFlat, reconciledOrdersClear,
      complete: reconciledFlat && reconciledOrdersClear && results.errors.length === 0
    };
    await log(finalState.complete ? 'INFO' : 'FATAL', '[GuardedAuto] E-STOP exchange reconciliation complete', finalState);
    if (!finalState.complete) {
      const error = new Error('GUARDED_ESTOP_RECONCILIATION_INCOMPLETE');
      error.details = finalState;
      throw error;
    }
    return finalState;
  }

  return Object.freeze({ isEnabled, assertEntryAllowed, reserve, release, forceAutoTradeOff, emergencyStop });
}
