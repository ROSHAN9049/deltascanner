import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const deltaMigrationRunner = readFileSync(
  fileURLToPath(new URL('../scripts/apply-all-migrations.mjs', import.meta.url)),
  'utf8'
);

test('multi-symbol Grid settings migration is registered and adds per-symbol configuration', async () => {
  const migration = readFileSync(
    fileURLToPath(new URL('../db/migrations/20261105000100_enable_testnet_multi_symbol_grid.sql', import.meta.url)),
    'utf8'
  );
  assert.match(migration, /^BEGIN;/);
  assert.match(migration, /ADD COLUMN IF NOT EXISTS grid_symbol_configs JSONB NOT NULL DEFAULT '\{\}'::jsonb/i);
  assert.match(migration, /NOTIFY pgrst/i);
  assert.match(migration, /COMMIT;/);
  assert.ok(deltaMigrationRunner.indexOf('20261105000100_enable_testnet_multi_symbol_grid.sql') >
    deltaMigrationRunner.indexOf('20261103000100_add_per_strategy_position_limits.sql'));
});

test('Trailing Grid preference migration adds a safe default-off dashboard setting', () => {
  const path = fileURLToPath(new URL('../db/migrations/20261107000100_add_trailing_grid_settings.sql', import.meta.url));
  const migration = readFileSync(path, 'utf8');
  assert.match(migration, /^BEGIN;/);
  assert.match(migration, /ADD COLUMN IF NOT EXISTS grid_trailing_enabled BOOLEAN NOT NULL DEFAULT FALSE/i);
  assert.match(migration, /COMMENT ON COLUMN public\.dd_settings\.grid_trailing_enabled/i);
  assert.match(migration, /NOTIFY pgrst/i);
  assert.match(migration, /COMMIT;/);
  assert.ok(deltaMigrationRunner.indexOf('20261107000100_add_trailing_grid_settings.sql') >
    deltaMigrationRunner.indexOf('20261106000100_exchange_authoritative_pnl_ledger.sql'));
});

test('Delta position-close migration stays between worker lease and E-STOP safety migrations', () => {
  const leaseIndex = deltaMigrationRunner.indexOf('20261029100000_worker_lease_ownership.sql');
  const closeDetailsIndex = deltaMigrationRunner.indexOf('20261029110000_delta_position_close_details.sql');
  const estopIndex = deltaMigrationRunner.indexOf('20261029120000_estop_release_challenge.sql');

  assert.ok(leaseIndex >= 0, 'worker lease migration must remain registered');
  assert.ok(closeDetailsIndex > leaseIndex, 'position close details must follow worker lease ownership');
  assert.ok(estopIndex > closeDetailsIndex, 'E-STOP release challenge must remain after position close details');
});


const deltaFillMigrationPath = fileURLToPath(new URL('../db/migrations/20261029163000_delta_fill_ledger.sql', import.meta.url));
const deltaFillMigration = readFileSync(deltaFillMigrationPath, 'utf8');
const migrationRunner = readFileSync(fileURLToPath(new URL('../scripts/apply-all-migrations.mjs', import.meta.url)), 'utf8');

describe('Delta Testnet fill ledger migration SQL structure', () => {
  test('fill ledger migration is transactional and preserves unknown amounts as NULL', () => {
    assert.ok(deltaFillMigration.includes('BEGIN;'));
    assert.ok(deltaFillMigration.includes('COMMIT;'));
    assert.match(deltaFillMigration, /ADD COLUMN IF NOT EXISTS client_order_id TEXT NULL/i);
    assert.match(deltaFillMigration, /ADD COLUMN IF NOT EXISTS timestamp_us BIGINT NULL/i);
    assert.match(deltaFillMigration, /ADD COLUMN IF NOT EXISTS commission_currency TEXT NULL/i);
    assert.match(deltaFillMigration, /ADD COLUMN IF NOT EXISTS commission_currency TEXT NULL/i);
    assert.match(deltaFillMigration, /ADD COLUMN IF NOT EXISTS close_source TEXT NULL/i);
    assert.match(deltaFillMigration, /ADD COLUMN IF NOT EXISTS entry_order_id TEXT NULL/i);
    assert.match(deltaFillMigration, /ADD COLUMN IF NOT EXISTS fees_verified BOOLEAN NOT NULL DEFAULT FALSE/i);
    assert.match(deltaFillMigration, /ADD COLUMN IF NOT EXISTS gross_pnl_verified BOOLEAN NOT NULL DEFAULT FALSE/i);
    assert.match(deltaFillMigration, /ADD COLUMN IF NOT EXISTS net_pnl_verified BOOLEAN NOT NULL DEFAULT FALSE/i);
    assert.match(deltaFillMigration, /ADD COLUMN IF NOT EXISTS realized_pnl_verified BOOLEAN NOT NULL DEFAULT FALSE/i);
    assert.match(deltaFillMigration, /CREATE TABLE IF NOT EXISTS public\.dd_delta_fill_sync_state/i);
    assert.match(deltaFillMigration, /ALTER COLUMN gross_pnl DROP NOT NULL/i);
    assert.match(deltaFillMigration, /ALTER COLUMN fees DROP DEFAULT/i);
    assert.match(deltaFillMigration, /ALTER COLUMN gross_pnl DROP DEFAULT/i);
    assert.match(deltaFillMigration, /ALTER COLUMN net_pnl DROP DEFAULT/i);
    assert.match(deltaFillMigration, /ALTER COLUMN net_pnl DROP NOT NULL/i);
    assert.match(deltaFillMigration, /REVOKE ALL ON TABLE public\.dd_delta_fill_sync_state FROM anon, authenticated/i);
    assert.match(deltaFillMigration, /GRANT ALL ON TABLE public\.dd_delta_fill_sync_state TO service_role/i);
  });

  test('migration runner registers the fill ledger after prior safety migrations', () => {
    const estopIndex = migrationRunner.indexOf('20261029120000_estop_release_challenge.sql');
    const fillIndex = migrationRunner.indexOf('20261029163000_delta_fill_ledger.sql');
    assert.ok(estopIndex >= 0 && fillIndex > estopIndex);
    assert.match(migrationRunner, /'dd_delta_fill_sync_state'/);
  });
});


const exchangePnlMigrationPath = fileURLToPath(
  new URL('../db/migrations/20261106000100_exchange_authoritative_pnl_ledger.sql', import.meta.url)
);
const exchangePnlMigration = readFileSync(exchangePnlMigrationPath, 'utf8');

test('exchange-authoritative P&L migration adds private wallet history and verified daily rollups', () => {
  assert.match(exchangePnlMigration, /^BEGIN;/);
  assert.match(exchangePnlMigration, /CREATE TABLE IF NOT EXISTS public\.dd_wallet_transactions/i);
  assert.match(exchangePnlMigration, /CREATE TABLE IF NOT EXISTS public\.dd_wallet_transaction_sync_state/i);
  assert.match(exchangePnlMigration, /ADD COLUMN IF NOT EXISTS history_start_us BIGINT NULL/i);
  assert.match(exchangePnlMigration, /ADD COLUMN IF NOT EXISTS exchange_realized_pnl NUMERIC NULL/i);
  assert.match(exchangePnlMigration, /ADD COLUMN IF NOT EXISTS realized_funding NUMERIC NULL/i);
  assert.match(exchangePnlMigration, /ADD COLUMN IF NOT EXISTS funding_verified BOOLEAN NOT NULL DEFAULT FALSE/i);
  assert.match(exchangePnlMigration, /ADD COLUMN IF NOT EXISTS fee_currency TEXT NULL/i);
  assert.match(exchangePnlMigration, /ALTER TABLE public\.dd_wallet_transactions ENABLE ROW LEVEL SECURITY/i);
  assert.match(exchangePnlMigration, /REVOKE ALL ON TABLE public\.dd_wallet_transactions FROM anon, authenticated/i);
  assert.match(exchangePnlMigration, /GRANT ALL ON TABLE public\.dd_wallet_transactions TO service_role/i);
  assert.match(exchangePnlMigration, /result = 'SUPERSEDED'/i);
  assert.match(exchangePnlMigration, /CREATE TRIGGER dd_trades_daily_pnl_sync/i);
  assert.match(exchangePnlMigration, /net_pnl_verified IS TRUE/i);
  assert.match(exchangePnlMigration, /NOTIFY pgrst/i);
  assert.match(exchangePnlMigration, /COMMIT;/);
  const gridIndex = migrationRunner.indexOf('20261105000100_enable_testnet_multi_symbol_grid.sql');
  const pnlIndex = migrationRunner.indexOf('20261106000100_exchange_authoritative_pnl_ledger.sql');
  assert.ok(gridIndex >= 0 && pnlIndex > gridIndex, 'exchange P&L migration must run after the Grid settings migration');
  assert.match(migrationRunner, /'dd_wallet_transactions'/);
  assert.match(migrationRunner, /'dd_wallet_transaction_sync_state'/);
});


test('regime-based Options migration adds fail-closed regime and IV Rank cache fields plus private exit ledger', () => {
  const migration = readFileSync(
    fileURLToPath(new URL('../db/migrations/20261109000300_regime_based_options_strategy.sql', import.meta.url)),
    'utf8'
  );
  assert.match(migration, /^BEGIN;/);
  assert.match(migration, /ADD COLUMN IF NOT EXISTS market_regime TEXT NOT NULL DEFAULT 'UNKNOWN'/i);
  assert.match(migration, /ADD COLUMN IF NOT EXISTS iv_rank NUMERIC NULL/i);
  assert.match(migration, /CREATE TABLE IF NOT EXISTS public\.dd_option_positions/i);
  assert.match(migration, /REVOKE ALL ON TABLE public\.dd_option_positions FROM anon, authenticated/i);
  assert.match(migration, /GRANT ALL ON TABLE public\.dd_option_positions TO service_role/i);
  assert.match(migration, /CHECK \(market_regime IN \('TRENDING', 'SIDEWAYS', 'UNKNOWN'\)\)/i);
  assert.match(migration, /NOTIFY pgrst/i);
  assert.match(migration, /COMMIT;/);
  assert.ok(
    migrationRunner.indexOf('20261109000300_regime_based_options_strategy.sql') >
    migrationRunner.indexOf('20261109000100_adaptive_volatility_shadow_and_exit_reason.sql')
  );
});


test('regime Options settings migration adds IV and a hard-capped daily loss control', () => {
  const path = fileURLToPath(new URL('../db/migrations/20261110000100_regime_options_iv_and_loss_settings.sql', import.meta.url));
  const migration = readFileSync(path, 'utf8');
  assert.match(migration, /^BEGIN;/);
  assert.match(migration, /ADD COLUMN IF NOT EXISTS iv_current NUMERIC NULL/i);
  assert.match(migration, /options_iv_rank_buy_max NUMERIC NOT NULL DEFAULT 40/i);
  assert.match(migration, /options_iv_rank_sell_min NUMERIC NOT NULL DEFAULT 50/i);
  assert.match(migration, /options_daily_loss_limit_pct NUMERIC NOT NULL DEFAULT 2\.0/i);
  assert.match(migration, /options_daily_loss_limit_pct <= 2\.0/i);
  assert.match(migration, /NOTIFY pgrst/i);
  assert.match(migration, /COMMIT;/);
  assert.ok(deltaMigrationRunner.indexOf('20261110000100_regime_options_iv_and_loss_settings.sql') >
    deltaMigrationRunner.indexOf('20261109000300_regime_based_options_strategy.sql'));
});


test('rolling IV history and canonical Options P&L migration is private and linked', () => {
  const path = fileURLToPath(new URL('../db/migrations/20261110000200_options_iv_history_and_canonical_pnl.sql', import.meta.url));
  const migration = readFileSync(path, 'utf8');
  assert.match(migration, /^BEGIN;/);
  assert.match(migration, /CREATE TABLE IF NOT EXISTS public\.dd_iv_history/i);
  assert.match(migration, /symbol TEXT NOT NULL/i);
  assert.match(migration, /iv_current NUMERIC NOT NULL/i);
  assert.match(migration, /observed_at TIMESTAMPTZ NOT NULL/i);
  assert.match(migration, /REVOKE ALL ON TABLE public\.dd_iv_history FROM anon, authenticated/i);
  assert.match(migration, /GRANT ALL ON TABLE public\.dd_iv_history TO service_role/i);
  assert.match(migration, /ADD COLUMN IF NOT EXISTS delta_position_id BIGINT NULL/i);
  assert.match(migration, /ADD COLUMN IF NOT EXISTS exit_price NUMERIC NULL/i);
  assert.match(migration, /ADD COLUMN IF NOT EXISTS close_reason TEXT NULL/i);
  assert.match(migration, /'OPTIONS_BUY', 'OPTIONS_SELL'/i);
  assert.match(migration, /NOTIFY pgrst/i);
  assert.match(migration, /COMMIT;/);
  assert.ok(deltaMigrationRunner.indexOf('20261110000200_options_iv_history_and_canonical_pnl.sql') >
    deltaMigrationRunner.indexOf('20261110000100_regime_options_iv_and_loss_settings.sql'));
});


test('Guarded Auto migration is registered, globally serialized, and defaults to OFF', () => {
  const migration = readFileSync(
    fileURLToPath(new URL('../db/migrations/20261128000100_guarded_auto.sql', import.meta.url)),
    'utf8'
  );
  assert.match(migration, /^begin;/i);
  assert.match(migration, /create unique index[^;]+where state = 'ACTIVE'/i);
  assert.match(migration, /pg_advisory_xact_lock/i);
  assert.match(migration, /reserve_guarded_auto_entry/i);
  assert.match(migration, /release_guarded_auto_entry/i);
  assert.match(migration, /auto_trade = false/i);
  assert.match(migration, /guarded_auto_enabled = false/i);
  assert.match(migration, /enable row level security/i);
  assert.match(migration, /grant all on public\.dd_guarded_auto_reservations to service_role/i);
  assert.ok(deltaMigrationRunner.indexOf('20261128000100_guarded_auto.sql') >
    deltaMigrationRunner.indexOf('20261124000200_options_paper_spread_columns.sql'));
});
