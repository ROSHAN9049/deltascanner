import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isActionableSignalRow, selectActionableSignalRows,
  selectChangedSignalRows, selectInactiveSignalCacheKeys, marketMetadataFingerprint
} from '../worker/minimal-persistence-policy.mjs';

test('only ready confirmed directional signals are included in execution history', () => {
  const rows = [
    { stage: 'WATCH', side: 'BUY', ready: true },
    { stage: 'CONFIRMED', side: '', ready: true },
    { stage: 'CONFIRMED', side: 'BUY', ready: false },
    { stage: 'CONFIRMED', side: 'SELL', ready: true }
  ];
  assert.equal(isActionableSignalRow(rows[3]), true);
  assert.deepEqual(selectActionableSignalRows(rows), [rows[3]]);
});

test('dashboard snapshots include WATCH and SETUP and deduplicate unchanged states', () => {
  const fingerprints = new Map();
  const watch = {
    cache_key: 'BTCUSD:MOMENTUM', stage: 'WATCH', side: '', ready: false,
    blocked_reasons: ['Insufficient setup'], cached_at: '2026-12-04T02:00:00.000Z'
  };
  assert.deepEqual(selectChangedSignalRows([watch], fingerprints), [watch]);
  assert.deepEqual(selectChangedSignalRows([{ ...watch, cached_at: '2026-12-04T02:05:00.000Z' }], fingerprints), []);
  const setup = { ...watch, stage: 'SETUP', side: 'BUY', cached_at: '2026-12-04T02:06:00.000Z' };
  assert.deepEqual(selectChangedSignalRows([setup], fingerprints), [setup]);
});

test('unchanged dashboard snapshots refresh no more than once per 15-minute bucket', () => {
  const fingerprints = new Map();
  const row = {
    cache_key: 'BTCUSD:MOMENTUM', stage: 'WATCH', side: '', ready: false,
    cached_at: '2026-12-04T02:00:00.000Z'
  };
  assert.deepEqual(selectChangedSignalRows([row], fingerprints), [row]);
  const withinBucket = { ...row, cached_at: '2026-12-04T02:14:59.000Z' };
  assert.deepEqual(selectChangedSignalRows([withinBucket], fingerprints), []);
  const nextBucket = { ...row, cached_at: '2026-12-04T02:15:00.000Z' };
  assert.deepEqual(selectChangedSignalRows([nextBucket], fingerprints), [nextBucket]);
});

test('cache snapshots remain active for WATCH and SETUP; only missing keys are removed', () => {
  const state = new Map([
    ['BTCUSD:MOMENTUM', 'watch'],
    ['ETHUSD:SCALPING', 'setup'],
    ['SOLUSD:MOMENTUM', 'confirmed']
  ]);
  const inactive = selectInactiveSignalCacheKeys([
    { cache_key: 'BTCUSD:MOMENTUM', stage: 'WATCH', side: '', ready: false },
    { cache_key: 'ETHUSD:SCALPING', stage: 'SETUP', side: 'BUY', ready: false }
  ], state);
  assert.deepEqual(inactive, ['SOLUSD:MOMENTUM']);
  assert.equal(state.has('BTCUSD:MOMENTUM'), true);
  assert.equal(state.has('ETHUSD:SCALPING'), true);
  assert.equal(state.has('SOLUSD:MOMENTUM'), false);
});

test('market metadata fingerprint ignores changing quote fields', () => {
  const a = { product_id: 1, state: 'live', price: 100, volume: 20, details: { tags: ['perp'] } };
  const b = { ...a, price: 101, volume: 30 };
  assert.equal(marketMetadataFingerprint(a), marketMetadataFingerprint(b));
  assert.notEqual(marketMetadataFingerprint(a), marketMetadataFingerprint({ ...b, state: 'suspended' }));
});
