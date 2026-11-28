import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isActionableSignalRow, selectActionableSignalRows,
  selectChangedSignalRows, marketMetadataFingerprint
} from '../worker/minimal-persistence-policy.mjs';

test('only ready confirmed directional signals are persisted', () => {
  const rows = [
    { stage: 'WATCH', side: 'BUY', ready: true },
    { stage: 'CONFIRMED', side: '', ready: true },
    { stage: 'CONFIRMED', side: 'BUY', ready: false },
    { stage: 'CONFIRMED', side: 'SELL', ready: true }
  ];
  assert.equal(isActionableSignalRow(rows[3]), true);
  assert.deepEqual(selectActionableSignalRows(rows), [rows[3]]);
});

test('unchanged confirmed signal is persisted once, transitions are persisted', () => {
  const fingerprints = new Map();
  const row = { cache_key: 'BTCUSD:MOMENTUM', stage: 'CONFIRMED', side: 'BUY', ready: true, price: 100 };
  assert.deepEqual(selectChangedSignalRows([row], fingerprints), [row]);
  assert.deepEqual(selectChangedSignalRows([{ ...row, price: 101 }], fingerprints), []);
  const changed = { ...row, side: 'SELL' };
  assert.deepEqual(selectChangedSignalRows([changed], fingerprints), [changed]);
});

test('market metadata fingerprint ignores changing quote fields', () => {
  const a = { product_id: 1, state: 'live', price: 100, volume: 20, details: { tags: ['perp'] } };
  const b = { ...a, price: 101, volume: 30 };
  assert.equal(marketMetadataFingerprint(a), marketMetadataFingerprint(b));
  assert.notEqual(marketMetadataFingerprint(a), marketMetadataFingerprint({ ...b, state: 'suspended' }));
});

test('inactive signals are removed from the process-local cache state', async () => {
  const { selectInactiveSignalCacheKeys } = await import('../worker/minimal-persistence-policy.mjs');
  const state = new Map([['BTCUSD:MOMENTUM', 'confirmed'], ['ETHUSD:SCALPING', 'confirmed']]);
  const inactive = selectInactiveSignalCacheKeys([
    { cache_key: 'BTCUSD:MOMENTUM', stage: 'CONFIRMED', side: 'BUY', ready: true },
    { cache_key: 'ETHUSD:SCALPING', stage: 'SETUP', side: 'BUY', ready: false }
  ], state);
  assert.deepEqual(inactive, ['ETHUSD:SCALPING']);
  assert.equal(state.has('BTCUSD:MOMENTUM'), true);
  assert.equal(state.has('ETHUSD:SCALPING'), false);
});
