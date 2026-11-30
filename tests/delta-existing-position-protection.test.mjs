import test from 'node:test';
import assert from 'node:assert/strict';
import { createDeltaExecutor } from '../worker/execution/delta-executor.mjs';

function fixture({ failProtection = false, existingStop = false } = {}) {
  let position = {
    id: 77, product_id: 1, product_symbol: 'BTCUSD', symbol: 'BTCUSD',
    size: 2, entry_price: 100, mark_price: 101, state: 'open'
  };
  let nextId = 500;
  const orders = new Map();
  const activeOrders = [];
  let postCount = 0;
  if (existingStop) {
    const stop = {
      id: 450, product_id: 1, product_symbol: 'BTCUSD', symbol: 'BTCUSD',
      side: 'sell', size: 2, unfilled_size: 2, state: 'open',
      reduce_only: true, stop_order_type: 'stop_loss_order', stop_price: '95',
      client_order_id: 'existing-stop'
    };
    orders.set(stop.id, stop);
    activeOrders.push(stop);
  }
  const dbOrders = new Map();
  const dbPositions = new Map();
  const database = {
    async log() {},
    async upsert(table, row) {
      if (table === 'dd_orders') dbOrders.set(row.client_order_id, { ...row });
    },
    async update(table, query, patch) {
      if (table === 'dd_orders') {
        const key = decodeURIComponent(query.match(/client_order_id=eq\.([^&]+)/)?.[1] || '');
        const row = dbOrders.get(key);
        if (row) dbOrders.set(key, { ...row, ...patch });
      }
      if (table === 'dd_positions') {
        const key = decodeURIComponent(query.match(/execution_id=eq\.([^&]+)/)?.[1] || '');
        dbPositions.set(key, { ...(dbPositions.get(key) || {}), ...patch });
      }
    },
    async select(table, query) {
      if (table === 'dd_orders') {
        const key = decodeURIComponent(query.match(/client_order_id=eq\.([^&]+)/)?.[1] || '');
        const row = dbOrders.get(key);
        return row ? [{ ...row }] : [];
      }
      if (table === 'dd_positions') {
        const key = decodeURIComponent(query.match(/execution_id=eq\.([^&]+)/)?.[1] || '');
        const row = dbPositions.get(key);
        return row ? [{ ...row }] : [];
      }
      return [];
    }
  };
  const fetchImpl = async (url, options = {}) => {
    const parsed = new URL(url);
    const path = parsed.pathname;
    const method = options.method || 'GET';
    const reply = (result, status = 200) => new Response(JSON.stringify(
      status >= 400 ? { success: false, error: { code: 'test_failure', message: 'fixture failure' } }
        : { success: true, result }
    ), { status, headers: { 'content-type': 'application/json' } });

    if (method === 'GET' && path === '/v2/products') {
      return reply([{ id: 1, symbol: 'BTCUSD', contract_type: 'perpetual_futures', state: 'live', tick_size: 0.1 }]);
    }
    if (method === 'GET' && path === '/v2/positions/margined') {
      return reply(position ? [position] : []);
    }
    if (method === 'GET' && path === '/v2/orders') {
      return reply(activeOrders);
    }
    if (method === 'GET' && /^\/v2\/orders\/\d+$/.test(path)) {
      const row = orders.get(Number(path.split('/').at(-1)));
      return row ? reply(row) : reply({ error: 'not found' }, 404);
    }
    if (method === 'POST' && path === '/v2/orders') {
      postCount += 1;
      const body = JSON.parse(options.body || '{}');
      if (failProtection && body.stop_order_type) return reply(null, 400);
      const id = ++nextId;
      const emergency = body.reduce_only === true && body.order_type === 'market_order' && !body.stop_order_type;
      const row = {
        id, product_id: body.product_id, product_symbol: 'BTCUSD', symbol: 'BTCUSD',
        side: body.side, order_type: body.order_type, size: body.size, unfilled_size: emergency ? 0 : body.size,
        state: emergency ? 'filled' : 'open', reduce_only: body.reduce_only === true,
        stop_order_type: body.stop_order_type || null, stop_price: body.stop_price || null,
        client_order_id: body.client_order_id
      };
      orders.set(id, row);
      if (!emergency) activeOrders.push(row);
      else position = null;
      return reply(row);
    }
    if (method === 'DELETE' && /^\/v2\/orders\/\d+$/.test(path)) {
      const id = Number(path.split('/').at(-1));
      orders.delete(id);
      return reply({ id, state: 'cancelled' });
    }
    throw new Error('Unexpected fixture request: ' + method + ' ' + path);
  };
  const executor = createDeltaExecutor({
    env: {
      DELTA_EXECUTION_MODE: 'testnet',
      DELTA_TESTNET_API_KEY: 'demo-key',
      DELTA_TESTNET_API_SECRET: 'demo-secret',
      DELTA_TESTNET_REST_BASE: 'https://cdn-ind.testnet.deltaex.org',
      DELTA_TESTNET_WS_URL: 'wss://socket-ind.testnet.deltaex.org'
    },
    fetchImpl, database
  });
  return { executor, dbPositions, getPosition: () => position, orders, getPostCount: () => postCount };
}

const recovered = {
  symbol: 'BTCUSD', product_id: 1, side: 'BUY', qty: 2,
  entry_price: 100, stop_price: 95, tp_price: 110,
  execution_id: 'recovered-position-77', client_order_id: 'DDM-recovered-77',
  strategy: 'MOMENTUM'
};

test('recovered position is protected only after exchange read-back of both reduce-only children', async () => {
  const f = fixture();
  const result = await f.executor.ensureExistingPositionProtection(recovered);
  assert.equal(result.state, 'PROTECTED');
  assert.equal(result.protection_verified, true);
  assert.ok(result.stop_loss_order_id);
  assert.ok(result.take_profit_order_id);
  const persisted = f.dbPositions.get(recovered.execution_id);
  assert.equal(persisted.protection_verified, true);
  assert.equal(persisted.protection_order_id, result.stop_loss_order_id);
  assert.equal(persisted.tp_order_id, result.take_profit_order_id);
  const children = [...f.orders.values()].filter(order => order.stop_order_type);
  assert.equal(children.length, 2);
  assert.ok(children.every(order => order.reduce_only === true && order.size === 2));
});


test('recovered position reuses a verified existing SL and creates only the missing TP', async () => {
  const f = fixture({ existingStop: true });
  const result = await f.executor.ensureExistingPositionProtection(recovered);
  assert.equal(result.state, 'PROTECTED');
  assert.equal(result.protection_verified, true);
  assert.equal(f.getPostCount(), 1);
  assert.equal(result.stop_loss_order_id, '450');
  assert.ok(result.take_profit_order_id);
});

test('recovered position with failed protection is emergency-closed and confirmed flat', async () => {
  const f = fixture({ failProtection: true });
  const result = await f.executor.ensureExistingPositionProtection(recovered);
  assert.equal(result.state, 'CLOSED');
  assert.equal(result.protection_verified, false);
  assert.equal(result.exchange_position_flat, true);
  assert.equal(f.getPosition(), null);
  assert.equal([...f.orders.values()].filter(order => order.reduce_only === true && order.order_type === 'market_order' && !order.stop_order_type).length, 1);
  assert.notEqual(f.dbPositions.get(recovered.execution_id)?.protection_verified, true);
});
