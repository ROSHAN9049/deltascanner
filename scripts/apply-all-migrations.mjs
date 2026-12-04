import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');

// Keep this list explicit and in dependency order. The base schema must run first.
const MIGRATIONS = [
  'db/schema.sql',
  'db/migrations/20261011055500_secure_open_positions_summary_view.sql',
  'db/migrations/20261016000000_postgrest_schema_refresh.sql',
  'db/migrations/20261017043000_api_derived_trade_strategy.sql',
  'db/migrations/20261017090000_dd_orders_failure_diagnostics.sql',
  'db/migrations/20261024100000_delta_testnet_positions.sql',
  'db/migrations/20261026120000_delta_position_external_close.sql',
  'db/migrations/20261029100000_worker_lease_ownership.sql',
  'db/migrations/20261029110000_delta_position_close_details.sql',
  'db/migrations/20261029120000_estop_release_challenge.sql',
  'db/migrations/20261029163000_delta_fill_ledger.sql',
  'db/migrations/20261103000100_add_per_strategy_position_limits.sql',
  'db/migrations/20261105000100_enable_testnet_multi_symbol_grid.sql',
  'db/migrations/20261106000100_exchange_authoritative_pnl_ledger.sql',
  'db/migrations/20261107000100_add_trailing_grid_settings.sql',
  'db/migrations/20261109000100_adaptive_volatility_shadow_and_exit_reason.sql',
  'db/migrations/20261109000200_options_cache_usd_market_data.sql',
  'db/migrations/20261109000300_regime_based_options_strategy.sql',
  'db/migrations/20261110000100_regime_options_iv_and_loss_settings.sql',
  'db/migrations/20261110000200_options_iv_history_and_canonical_pnl.sql',
  'db/migrations/20261110000300_iv_rank_grouping.sql',
  'db/migrations/20261112120000_exit_lifecycle_enrollment_boundary.sql',
  'db/migrations/20261114000100_options_iv_percentile_metrics.sql',
  'db/migrations/20261120000100_engine_log_message_latest_idx.sql',
  'db/migrations/20261121000100_position_fk_indexes.sql',
  'db/migrations/20261121000200_iv_history_observed_at_idx.sql',
  'db/migrations/20261123000100_optimize_options_iv_group_metrics.sql',
  'db/migrations/20261123000200_allow_unknown_options_market_regime.sql',
  'db/migrations/20261124000100_options_paper_trades.sql',
  'db/migrations/20261124000200_options_paper_spread_columns.sql',
  'db/migrations/20261127000100_free_tier_retention_cron.sql',
  'db/migrations/20261128000100_guarded_auto.sql',
  'db/migrations/20261130000000_pbt_strategy_constraint.sql',
  'db/migrations/20261201000100_two_day_history_retention.sql',
  'db/migrations/20261202000100_sniper_scalping_daily_risk.sql',
  'db/migrations/20261203000100_testnet_multi_strategy_guarded_auto.sql',
  'db/migrations/20261204000100_restrict_internal_rpc_execution.sql',
  'db/migrations/20261204000200_pin_internal_function_search_paths.sql'
];

// These are the four "already exists" SQLSTATEs explicitly approved for skipping.
// Do not broaden this set to generic SQL or connection errors.
const ALREADY_EXISTS_CODES = new Set(['42P07', '42710', '42P06', '42701']);

const EXPECTED_TABLES = [
  'dd_settings',
  'dd_signals',
  'dd_positions',
  'dd_orders',
  'dd_delta_positions',
  'dd_trades',
  'dd_fills',
  'dd_delta_fill_sync_state',
  'dd_wallet_transactions',
  'dd_wallet_transaction_sync_state',
  'dd_signal_cache',
  'dd_market_cache',
  'dd_option_cache',
  'dd_option_positions',
  'dd_paper_trades',
  'dd_engine_logs',
  'dd_engine_lease',
  'system_meta',
  'dd_shadow_signals',
  'dd_guarded_auto_reservations',
  'dd_sniper_daily_risk'
];

function sanitizeError(error) {
  let message = error instanceof Error
    ? error.message
    : String(error ?? 'Unknown error');

  // Never allow a connection string or common credential assignment into logs.
  for (const secret of [
    process.env.DATABASE_URL,
    process.env.SUPABASE_DB_URL
  ]) {
    if (secret) message = message.split(secret).join('[REDACTED]');
  }

  return message
    .replace(/postgres(?:ql)?:\/\/[^\s"'\x60]+/gi, '[REDACTED DATABASE URL]')
    .replace(/\b(password|passwd|secret|token|api[_-]?key)\s*[:=]\s*("[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1=[REDACTED]')
    .replace(/[\r\n\t]+/g, ' ')
    .slice(0, 400);
}

function hasInternalTransaction(sql) {
  // In the repository's SQL files, an explicit transaction starts with a
  // standalone BEGIN; statement. The match is case-insensitive.
  return /^\s*BEGIN\s*;/im.test(sql);
}

async function applyMigration(pool, relativePath, sql) {
  const client = await pool.connect();
  const hasOwnTransaction = hasInternalTransaction(sql);

  try {
    if (!hasOwnTransaction) {
      await client.query('BEGIN');
    }

    await client.query(sql);

    if (!hasOwnTransaction) {
      await client.query('COMMIT');
    }

    return 'success';
  } catch (error) {
    // Ensure the same connection is usable for subsequent migrations.
    try {
      await client.query('ROLLBACK');
    } catch {
      // Rollback can itself fail if the connection was lost; retain the
      // original, sanitized migration error.
    }

    if (ALREADY_EXISTS_CODES.has(error?.code)) {
      return 'skipped';
    }

    const safeError = new Error(sanitizeError(error));
    if (typeof error?.code === 'string' && /^[0-9A-Z]{5}$/.test(error.code)) {
      safeError.code = error.code;
    }
    safeError.migrationPath = relativePath;
    throw safeError;
  } finally {
    client.release();
  }
}

async function main() {
  let closePool;

  try {
    if (!process.env.DATABASE_URL) {
      console.error('❌ DATABASE_URL is required. Add the DATABASE_URL repository secret.');
      process.exitCode = 1;
      return;
    }

    // Load the adapter only after the environment guard: its module validates
    // DATABASE_URL during initialization.
    const adapter = await import('./supabase-pg-adapter.mjs');
    const { pool } = adapter;
    closePool = adapter.closePool;

    console.log(`Applying ${MIGRATIONS.length} SQL migrations in dependency order.\n`);

    for (let index = 0; index < MIGRATIONS.length; index += 1) {
      const relativePath = MIGRATIONS[index];
      const fullPath = path.join(REPO_ROOT, relativePath);

      console.log(`[${index + 1}/${MIGRATIONS.length}] Applying ${relativePath}...`);

      let sql;
      try {
        sql = fs.readFileSync(fullPath, 'utf8');
      } catch (error) {
        console.error(`  ❌ Failed: Could not read migration file (${sanitizeError(error)})`);
        process.exitCode = 1;
        return;
      }

      try {
        const result = await applyMigration(pool, relativePath, sql);
        if (result === 'skipped') {
          console.log('  ⚠️ Skipped (already exists)');
        } else {
          console.log('  ✅ Success');
        }
      } catch (error) {
        const code = typeof error?.code === 'string' && /^[0-9A-Z]{5}$/.test(error.code)
          ? ` (SQLSTATE ${error.code})`
          : '';
        console.error(`  ❌ Failed: ${sanitizeError(error)}${code}`);
        process.exitCode = 1;
        return;
      }
    }

    await pool.query(
      "NOTIFY pgrst, 'reload schema'"
    );
    console.log("✅ PostgREST schema cache reload notification sent.\n");

    const result = await pool.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name"
    );

    console.log(`\nPublic tables verified (${result.rows.length} total):`);
    for (const row of result.rows) {
      console.log(`  - ${row.table_name}`);
    }

    const existingTables = new Set(result.rows.map(row => row.table_name));
    const missingTables = EXPECTED_TABLES.filter(tableName => !existingTables.has(tableName));

    if (missingTables.length > 0) {
      console.warn(
        `\n⚠️ Expected table(s) missing (non-fatal): ${missingTables.join(', ')}`
      );
    } else {
      console.log('\n✅ All expected minimum tables are present.');
    }

    console.log('\nMigration application finished.');
  } catch (error) {
    console.error(`❌ Migration runner failed: ${sanitizeError(error)}`);
    process.exitCode = 1;
  } finally {
    if (typeof closePool === 'function') {
      try {
        await closePool();
      } catch (error) {
        console.error(`❌ Failed to close database pool: ${sanitizeError(error)}`);
        process.exitCode = 1;
      }
    }
  }
}

await main();
