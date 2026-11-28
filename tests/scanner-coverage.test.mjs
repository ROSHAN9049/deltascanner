import test from 'node:test';
import assert from 'node:assert/strict';
import { DeltaEngine, OPTION_UNDERLYINGS, duplicatePositionBlocker } from '../worker/engine.mjs';

test('Options universe is restricted to BTC, ETH and Gold (XAUT)', () => {
  assert.deepEqual([...OPTION_UNDERLYINGS], ['BTC', 'ETH', 'XAUT']);
});

test('multiple distinct open positions do not trigger a global scanner cap', () => {
  const positions = Array.from({ length: 12 }, (_, index) => ({
    symbol: 'COIN' + index + 'USD',
    qty: 1,
    strategy: index % 2 ? 'SCALPING' : 'MOMENTUM'
  }));
  assert.equal(duplicatePositionBlocker(positions, 'NEWDISCOVERYUSD'), '');
});

test('same-symbol duplicate protection remains active with position caps removed', () => {
  assert.equal(duplicatePositionBlocker([
    { symbol: 'BTCUSD', qty: 1, origin: 'DELTA_TESTNET' },
    { symbol: 'ETHUSD', qty: 2, origin: 'TRADETRON' }
  ], 'BTCUSD'), 'Duplicate symbol');
  assert.equal(duplicatePositionBlocker([
    { symbol: 'BTCUSD', qty: 0, origin: 'TRADETRON' }
  ], 'BTCUSD'), '');
});

test('daily PnL does not create a scanner-side daily loss gate', async () => {
  const engine = new DeltaEngine();
  const settings = {
    enabled: true, auto_trade: true, emergency_stop: false, continuous_mode: true,
    risk_pct: 0.3, max_leverage: 3, score_min: 65
  };
  const gate = await engine.riskGate(
    { blocked: [], symbol: 'BTCUSD', stage: 'SETUP', side: null, candlesFresh: true },
    'MOMENTUM',
    { equity: 100, available: 100 },
    settings,
    [],
    [{ closed_at: new Date().toISOString(), net_pnl: -100 }]
  );
  assert.equal(gate.reasons.some(reason => /daily loss|daily trade/i.test(reason)), false);
});
