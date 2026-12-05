# Delta India Testnet Grid + Options enablement

This is the explicit Testnet-only environment profile. It does not weaken code-level
risk, product, quote freshness, bracket, position, daily-loss, E-STOP, or exchange
reconciliation checks. Never copy these values into a production/live environment.

## Worker environment

Set these values on the VyuhStack Worker only after the Delta India Testnet
credentials are verified and the current open position has been reconciled:

```env
DELTA_ENVIRONMENT=TESTNET
DELTA_EXECUTION_MODE=testnet
DELTA_TESTNET_REST_BASE=https://cdn-ind.testnet.deltaex.org
DELTA_TESTNET_WS_URL=wss://socket-ind.testnet.deltaex.org

GRID_EXECUTION_ALLOWED=true
GRID_AUTO_RANGE_ENABLED=true
GRID_TRAILING_ENABLED=false
GRID_ATR_MULTIPLIER=2.5
GRID_MIN_RANGE_PCT=2
GRID_MAX_RANGE_PCT=20
GRID_MAX_CONCURRENT_SYMBOLS=2

OPTIONS_EXECUTION_MODE=demo
OPTIONS_EXECUTION_ALLOWED=true
OPTIONS_EXIT_MONITOR_ENABLED=true
OPTIONS_REGIME_STRATEGY_ENABLED=true
OPTIONS_DEMO_AUTO_EXECUTE=true
AUTO_EXECUTE_OPTIONS=true
OPTIONS_AUTO_TRIGGER_API_URL=https://dd-scanner-api-01.hostless.app
OPTIONS_TESTNET_SHORT_IV_HISTORY_ENABLED=false
```

The existing `DELTA_TESTNET_API_KEY`, `DELTA_TESTNET_API_SECRET`,
`SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, and `ENGINE_SECRET` values
must remain secret and must not be committed to GitHub. The Options credential
diagnostic accepts the same Delta Testnet key pair as a fallback to the optional
`DELTA_DEMO_API_KEY` / `DELTA_DEMO_API_SECRET` aliases.

## API App environment

Set the shared execution profile on the API App as well:

```env
DELTA_ENVIRONMENT=TESTNET
DELTA_EXECUTION_MODE=testnet
DELTA_TESTNET_REST_BASE=https://cdn-ind.testnet.deltaex.org
OPTIONS_EXECUTION_MODE=demo
OPTIONS_EXECUTION_ALLOWED=true
OPTIONS_EXIT_MONITOR_ENABLED=true
GRID_EXECUTION_ALLOWED=true
GRID_AUTO_RANGE_ENABLED=true
GRID_TRAILING_ENABLED=false
OPTIONS_TESTNET_SHORT_IV_HISTORY_ENABLED=false
```

The API App must retain its own existing `ENGINE_SECRET`, Supabase credentials,
and Delta Testnet API credentials. Do not copy secrets into this document or Git.

## Database and runtime readiness

- Grid also requires the Grid strategy enabled in `dd_settings`, a verified
  Testnet product, completed daily-candle ATR snapshots, valid lower/upper
  ranges and 8–12 levels per configured symbol. Auto-range uses the previous
  completed UTC daily candle. If data is missing or stale, Grid remains blocked.
- Options requires `enabled=true`, `auto_trade=true`, `emergency_stop=false`,
  `options_enabled=true`, `options_execution_enabled=true`, and the relevant
  Buy/Sell strategy switches in `dd_settings`.
- Options auto-entry requires fresh candidate cache, valid IV Rank/Percentile,
  regime, spread, delta, expiry, liquidity and account-risk checks. The short
  IV-history bypass must remain false; existing `dd_iv_history` is preserved.
- The Options 60-second exit monitor must be healthy before entries can pass.
  Worker and API App signed-auth diagnostics must both pass.
- The global Testnet Futures position cap and all per-strategy caps remain in
  force. Do not increase them to force a Grid or Options entry.
- Keep trailing Grid disabled until ordinary Grid range execution is verified.

## Rollout order

1. Merge the code PR and deploy the same commit to Worker and API App.
2. Set the environment values above in both services; preserve all secrets.
3. Verify the Testnet API diagnostics, Options heartbeat, Grid ATR/ranges,
   DB flags, E-STOP, freshness, lease and position reconciliation.
4. Restart the Worker only after the checks are green. A configured flag alone
   is not proof that an order can or should be submitted.
