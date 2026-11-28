import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  resolveInitialPositionRisk,
  calculateFavorableTrailingStop
} from '../worker/execution/momentum-trailing-stop.mjs';

test('initial risk remains immutable after the live stop moves to breakeven', () => {
  const initialRisk = resolveInitialPositionRisk({
    entryPrice: 100,
    initialRisk: null,
    initialStopPrice: 95
  });
  assert.equal(initialRisk, 5);
  assert.equal(resolveInitialPositionRisk({
    entryPrice: 100,
    initialRisk,
    initialStopPrice: 100
  }), 5);
});

test('long trailing stop advances by one initial R and never loosens', () => {
  assert.equal(calculateFavorableTrailingStop({
    side: 'BUY', markPrice: 112, initialRisk: 5, currentStopPrice: 100
  }), 107);
  assert.equal(calculateFavorableTrailingStop({
    side: 'BUY', markPrice: 103, initialRisk: 5, currentStopPrice: 100
  }), null);
});

test('short trailing stop advances by one initial R and never loosens', () => {
  assert.equal(calculateFavorableTrailingStop({
    side: 'SELL', markPrice: 88, initialRisk: 5, currentStopPrice: 100
  }), 93);
  assert.equal(calculateFavorableTrailingStop({
    side: 'SELL', markPrice: 97, initialRisk: 5, currentStopPrice: 100
  }), null);
});

test('trailing helper fails closed for invalid side, prices, or missing risk', () => {
  for (const input of [
    { side: 'BUY', markPrice: 110, initialRisk: 0, currentStopPrice: 100 },
    { side: 'BUY', markPrice: 0, initialRisk: 5, currentStopPrice: 100 },
    { side: 'SIDEWAYS', markPrice: 110, initialRisk: 5, currentStopPrice: 100 },
    { side: 'SELL', markPrice: 110, initialRisk: 5, currentStopPrice: 0 }
  ]) assert.equal(calculateFavorableTrailingStop(input), null);
});

test('initial-risk migration is registered and schema declares the nullable field', async () => {
  const [migration, runner, schema] = await Promise.all([
    readFile(new URL('../db/migrations/20261128000200_persist_initial_position_risk.sql', import.meta.url), 'utf8'),
    readFile(new URL('../scripts/apply-all-migrations.mjs', import.meta.url), 'utf8'),
    readFile(new URL('../db/schema.sql', import.meta.url), 'utf8')
  ]);
  assert.match(migration, /^BEGIN;/);
  assert.match(migration, /ADD COLUMN IF NOT EXISTS initial_risk NUMERIC NULL/i);
  assert.match(migration, /NOTIFY pgrst/i);
  assert.match(migration, /COMMIT;/);
  assert.ok(runner.indexOf('20261128000200_persist_initial_position_risk.sql') >
    runner.indexOf('20261128000100_guarded_auto.sql'));
  assert.match(schema, /initial_risk numeric/i);
});

test('engine persists original risk before breakeven and uses it for trailing', async () => {
  const engine = await readFile(new URL('../worker/engine.mjs', import.meta.url), 'utf8');
  assert.match(engine, /resolveInitialPositionRisk\(/);
  assert.match(engine, /initial_risk: originalRisk/);
  assert.match(engine, /calculateFavorableTrailingStop\(/);
  assert.doesNotMatch(engine, /const originalRisk = Math\.abs\(entryPrice - n\(row\.stop_price\)\)/);
});
