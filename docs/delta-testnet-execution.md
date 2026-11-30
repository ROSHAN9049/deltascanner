# Delta India Testnet Execution (Hostless)

Delta Scanner separates public market data from private execution. Public market data is read-only; authenticated futures and Options execution is hard-locked to the Delta India Demo/Testnet endpoint. Production/live order routing is not supported.

## Default safety profile

- `DELTA_ENVIRONMENT=SIGNAL_ONLY` keeps the scanner's public market-data profile independent from private execution.
- `DELTA_EXECUTION_MODE=disabled` is the default. Only `testnet` is accepted for private execution; `live` is rejected in configuration and at the executor boundary.
- Options execution is separately disabled by default. It requires the Demo/Testnet profile, dedicated Demo credentials, and its explicit execution interlocks.
- E-STOP, database execution gates, position caps, account checks, product eligibility, order verification and reduce-only exit checks remain mandatory.
- Do not enable any strategy or execution setting until the deployment has been separately reviewed and explicitly approved.

## Required Hostless Worker variables

Set these in the Hostless Worker service's environment. Never commit credentials or paste them into logs, screenshots or chat.

| Variable | Purpose |
|---|---|
| `DELTA_ENVIRONMENT` | `SIGNAL_ONLY` public-data profile |
| `DELTA_EXECUTION_MODE` | `disabled` by default; `testnet` only after approval |
| `DELTA_TESTNET_API_KEY` | Dedicated Delta Demo/Testnet API key |
| `DELTA_TESTNET_API_SECRET` | Dedicated Delta Demo/Testnet API secret |
| `DELTA_TESTNET_REST_BASE` | Must be `https://cdn-ind.testnet.deltaex.org` |
| `DELTA_TESTNET_WS_URL` | Must be `wss://socket-ind.testnet.deltaex.org` |
| `SUPABASE_URL` | Supabase project URL |
| `SUPABASE_SERVICE_ROLE_KEY` | Supabase service-role credential |
| `ENGINE_SECRET` | Authenticates protected worker/API operations |
| `WORKER_ID` | Stable worker identity; defaults to a process-specific value |

The API App and Site have their own service-specific variables. Configure `APP_ALLOWED_ORIGINS` on the API App and `VITE_API_BASE_URL` on the Site with the exact Hostless origins. Do not put worker-only exchange credentials in the Site.

## Futures order safety

- Every authenticated Futures request is signed and sent only to the hardcoded Delta India Testnet REST host.
- Product metadata is resolved from the Testnet perpetual catalog; an unverified, inactive or ineligible product is rejected.
- Entries use the guarded IOC/limit flow. The executor confirms actual filled quantity from the exchange order, cancels any unfilled remainder, and reconciles the exchange position before protection is accepted.
- Stop-loss and take-profit protection is reduce-only. A successful POST acknowledgement is not sufficient: the executor reads the exchange order back and verifies state, type, quantity and reduce-only status.
- If fill identity or protective-order verification fails, the executor attempts a reduce-only emergency close and verifies the exchange position is flat. An unverified close is logged as critical and remains blocked for operator reconciliation.
- Recovered positions are not marked protected until exchange position state and active SL/TP child orders have been read back and verified.
- Entries are blocked when E-STOP is active/unreadable, account equity or margin is unverified, product state is invalid, required order/position snapshots are incomplete, or configured risk limits are breached. Exit paths remain Testnet-only and reduce-only.

## Options

Options use their dedicated Demo execution module and independent credentials. `OPTIONS_EXECUTION_MODE`, `OPTIONS_EXECUTION_ALLOWED`, `AUTO_EXECUTE_OPTIONS`, `FULL_AUTO_EXECUTE`, and the database settings must all satisfy their explicit gates. Keep these disabled unless separately approved. The Options exit monitor is the sole manager for existing Options positions; Options contracts must not be routed through the perpetual Futures protection or close methods.

## Grid

Grid execution is disabled by default. Its symbols must pass the dynamic Testnet product/liquidity/volatility checks and the Grid-specific risk and E-STOP gates. Automatic range calculation and trailing are independently controlled by their settings. A successful entry is not considered protected until its exchange-side bracket has been read back.

## Supabase migrations

Apply the checked-in migrations through the manual GitHub Actions workflow before enabling any execution profile. The base schema contains 14 tables; subsequent migrations add supporting execution ledgers, indexes and settings. The retention function has a strict allowlist: signals are retained for 14 days, engine logs and option cache for 3 days, and IV history retention is deferred. The trade, fill and Delta position ledgers are never retention targets.

## Verification checklist

After code review and a separately approved Testnet deployment:

1. Confirm worker startup reports the Testnet endpoint and private API profile without exposing credentials.
2. Confirm private REST/WebSocket health and fresh exchange position/order snapshots.
3. Verify a controlled Demo entry's exchange-reported fill quantity.
4. Verify the actual reduce-only SL and TP child orders by exchange read-back.
5. Verify exit, cancellation, emergency-close and flat-position reconciliation.
6. Confirm E-STOP blocks new entries and does not redirect requests to a production endpoint.

A green CI run does not deploy the worker or enable trading. Live execution remains unsupported.
