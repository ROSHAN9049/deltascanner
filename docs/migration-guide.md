# Database Migration Guide

This guide describes the fresh-project PostgreSQL setup used by Delta Scanner. The only supported runtime infrastructure is GitHub, Hostless Cloud and Supabase. Apply schema changes through the manually triggered **Apply migrations** GitHub Actions workflow; do not paste database credentials into source, workflow inputs, issues, screenshots or chat.

## 1. Fresh Supabase setup

1. Create or select the intended Supabase project.
2. In GitHub repository **Settings → Secrets and variables → Actions**, set `DATABASE_URL` to that project's PostgreSQL connection string.
3. Verify the secret is scoped to the intended repository/environment. Never print or commit its value.
4. Open **Actions → Apply migrations → Run workflow**, type exactly `APPLY`, and start the run.
5. Review the ordered migration log and final public-table inventory. A failed migration stops the run; fix the underlying error before retrying.

The runner reads `db/schema.sql` first, then every SQL file in `db/migrations/` in ascending filename/timestamp order. Files with their own `BEGIN;` / `COMMIT;` retain their transaction; all other files are wrapped in a transaction by the runner. The runner does not modify application data outside the SQL statements in the checked-in migrations.

## 2. Base schema: exactly 14 tables

`db/schema.sql` creates the following 14 base tables:

1. `dd_settings`
2. `dd_engine_lease`
3. `dd_positions`
4. `dd_orders`
5. `dd_trades`
6. `dd_fills`
7. `dd_signals`
8. `dd_market_cache`
9. `dd_signal_cache`
10. `dd_option_cache`
11. `dd_daily_pnl`
12. `dd_rotation_ledger`
13. `dd_counters`
14. `dd_engine_logs`

Later migrations add execution ledgers, wallet sync state, Options/Paper tables, guarded-auto reservations, indexes, functions and other supporting objects. Therefore the final public table count is expected to be greater than 14; the 14-item list above is specifically the base schema inventory, not the complete post-migration inventory.

## 3. Complete migration order

The runner applies the base schema followed by all SQL migration files in this exact ascending order:

| Step | Migration |
|---:|---|
| 1 | `20261011055500_secure_open_positions_summary_view.sql` |
| 2 | `20261016000000_postgrest_schema_refresh.sql` |
| 3 | `20261017043000_api_derived_trade_strategy.sql` |
| 4 | `20261017090000_dd_orders_failure_diagnostics.sql` |
| 5 | `20261024100000_delta_testnet_positions.sql` |
| 6 | `20261026120000_delta_position_external_close.sql` |
| 7 | `20261029100000_worker_lease_ownership.sql` |
| 8 | `20261029110000_delta_position_close_details.sql` |
| 9 | `20261029120000_estop_release_challenge.sql` |
| 10 | `20261029163000_delta_fill_ledger.sql` |
| 11 | `20261103000100_add_per_strategy_position_limits.sql` |
| 12 | `20261105000100_enable_testnet_multi_symbol_grid.sql` |
| 13 | `20261106000100_exchange_authoritative_pnl_ledger.sql` |
| 14 | `20261107000100_add_trailing_grid_settings.sql` |
| 15 | `20261109000100_adaptive_volatility_shadow_and_exit_reason.sql` |
| 16 | `20261109000200_options_cache_usd_market_data.sql` |
| 17 | `20261109000300_regime_based_options_strategy.sql` |
| 18 | `20261110000100_regime_options_iv_and_loss_settings.sql` |
| 19 | `20261110000200_options_iv_history_and_canonical_pnl.sql` |
| 20 | `20261110000300_iv_rank_grouping.sql` |
| 21 | `20261112120000_exit_lifecycle_enrollment_boundary.sql` |
| 22 | `20261114000100_options_iv_percentile_metrics.sql` |
| 23 | `20261120000100_engine_log_message_latest_idx.sql` |
| 24 | `20261121000100_position_fk_indexes.sql` |
| 25 | `20261121000200_iv_history_observed_at_idx.sql` |
| 26 | `20261123000100_optimize_options_iv_group_metrics.sql` |
| 27 | `20261123000200_allow_unknown_options_market_regime.sql` |
| 28 | `20261124000100_options_paper_trades.sql` |
| 29 | `20261124000200_options_paper_spread_columns.sql` |
| 30 | `20261127000100_free_tier_retention_cron.sql` |
| 31 | `20261128000100_guarded_auto.sql` |
| 32 | `20261130000000_pbt_strategy_constraint.sql` |

This is 32 migration files plus the base `db/schema.sql` file (33 SQL files applied by the runner). The list must remain synchronized with the actual files in `db/migrations/`.

## 4. Retention and protected financial history

The scheduled retention function has a closed table allowlist:

- `dd_signals`: 14 days.
- `dd_engine_logs`: 3 days.
- `dd_option_cache`: 3 days.
- `dd_iv_history`: deferred; the retention migration does not delete it.

`dd_trades`, `dd_fills` and `dd_delta_positions` are never retention targets. The retention function deletes only the three allowlisted tables above; it does not use caller-provided or dynamically constructed table names. The separate P&L ledger migration may rebuild derived aggregates such as `dd_daily_pnl` and rotation reporting rows, but it does not apply retention to the protected trade, fill or position ledgers.

## 5. Duplicate-object handling

The runner skips only these explicitly allowed PostgreSQL SQLSTATE codes:

| SQLSTATE | Meaning |
|---|---|
| `42P07` | duplicate_table |
| `42710` | duplicate_object |
| `42P06` | duplicate_schema |
| `42701` | duplicate_column |

A skipped migration is rolled back on its current connection and reported as skipped. All other errors stop the workflow. Do not broaden this allowlist to hide genuine migration failures.

## 6. Verify the result

After the migration loop, the runner reloads the PostgREST schema cache and prints the public table inventory. The query is:

```sql
SELECT table_name
FROM information_schema.tables
WHERE table_schema = 'public'
ORDER BY table_name;
```

The script also checks the 14 base tables listed in section 2. Supporting tables introduced by migrations are expected in addition to those 14.

## 7. Troubleshooting

- **Missing `DATABASE_URL`:** add/update the GitHub Actions repository secret. Never include its value in logs or workflow inputs.
- **Authentication/connection failure:** confirm the secret points to the intended Supabase project's PostgreSQL endpoint and that GitHub Actions can reach it.
- **Migration SQLSTATE other than the four duplicate-object codes:** inspect the failed migration and sanitized workflow error. Correct the cause before rerunning.
- **Expected table warning:** compare the final inventory with the 14 base tables and the migration that should create each supporting table. A successful workflow does not make an application feature safe if a required object is missing.
- **Retention:** inspect the scheduled `dealdost-free-tier-retention` job and its function definition. Do not manually add `dd_trades`, `dd_fills`, `dd_delta_positions` or `dd_iv_history` to the retention allowlist.
