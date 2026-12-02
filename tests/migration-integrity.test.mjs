import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const runner = read('../scripts/apply-all-migrations.mjs');

test('migration runner registers every SQL migration on disk exactly once in filename order', () => {
  const disk = readdirSync(new URL('../db/migrations/', import.meta.url))
    .filter(name => name.endsWith('.sql'))
    .sort();
  const registered = [...runner.matchAll(/'db\/migrations\/([^']+\.sql)'/g)]
    .map(match => match[1]);
  assert.equal(new Set(registered).size, registered.length, 'migration list must not contain duplicates');
  assert.deepEqual(registered, disk, 'migration runner must include every on-disk SQL migration in order');
  assert.ok(registered.includes('20261130000000_pbt_strategy_constraint.sql'));
});

test('base schema contains exactly the documented 15 base tables', () => {
  const schema = read('../db/schema.sql');
  const tables = [...schema.matchAll(/CREATE TABLE(?: IF NOT EXISTS)?\s+(?:public\.)?([a-zA-Z0-9_]+)/gi)]
    .map(match => match[1]);
  assert.deepEqual(tables, [
    'dd_settings', 'dd_engine_lease', 'dd_positions', 'dd_orders', 'dd_trades',
    'dd_fills', 'dd_signals', 'dd_market_cache', 'dd_signal_cache',
    'dd_option_cache', 'dd_daily_pnl', 'dd_rotation_ledger', 'dd_counters',
    'dd_engine_logs', 'dd_sniper_daily_risk'
  ]);
});

test('retention cron has a closed allowlist and never targets financial ledgers or IV history', () => {
  const retention = read('../db/migrations/20261127000100_free_tier_retention_cron.sql');
  assert.ok(retention.includes("SELECT p_table IN ('dd_signals', 'dd_engine_logs', 'dd_option_cache')"));
  for (const protectedTable of ['dd_trades', 'dd_fills', 'dd_delta_positions', 'dd_iv_history']) {
    assert.ok(retention.includes("retention_target_allowed('" + protectedTable + "')"));
    assert.doesNotMatch(retention, new RegExp('DELETE\\s+FROM\\s+public\\.' + protectedTable, 'i'));
  }
  assert.ok(retention.includes("interval '14 days'"));
  assert.ok(retention.includes("interval '3 days'"));
});

test('P&L migration deletes only derived reporting rows, never protected trade/fill/position ledgers', () => {
  const migration = read('../db/migrations/20261106000100_exchange_authoritative_pnl_ledger.sql');
  const deleteTargets = [...migration.matchAll(/DELETE\s+FROM\s+([a-zA-Z0-9_.]+)/gi)]
    .map(match => match[1].toLowerCase());
  assert.deepEqual(deleteTargets, [
    'public.dd_rotation_ledger', 'public.dd_rotation_ledger',
    'public.dd_daily_pnl', 'public.dd_daily_pnl'
  ]);
  for (const protectedTable of ['dd_trades', 'dd_fills', 'dd_delta_positions']) {
    assert.doesNotMatch(migration, new RegExp('DELETE\\s+FROM\\s+public\\.' + protectedTable, 'i'));
  }
});

test('PBT constraint migration only extends the Delta position strategy check', () => {
  const migration = read('../db/migrations/20261130000000_pbt_strategy_constraint.sql');
  assert.match(migration, /DROP CONSTRAINT IF EXISTS dd_delta_positions_strategy_check/i);
  assert.match(migration, /CHECK \(strategy IN \('MOMENTUM', 'SCALPING', 'GRID', 'PBT'\)\)/i);
  assert.doesNotMatch(migration, /DELETE\s+FROM/i);
});

test('engine routes recovered futures through Delta executor and Options through Options exit monitor', () => {
  const engine = read('../worker/engine.mjs');
  assert.match(engine, /deltaExecutor\.ensureExistingPositionProtection\(/);
  assert.match(engine, /return deltaExecutor\.monitorOptionsExits\(\)/);
  assert.doesNotMatch(engine, /this\.adapter\.(placeOrder|placeBracket|editBracket|cancelOrder|setOrderLeverage)\s*\(/);
});
