# DealDost Delta India Scanner

Delta India market scanner and Demo/Testnet-only execution worker. The supported hosting and data platforms are:

- **GitHub** — source of truth, pull requests, review and GitHub Actions checks.
- **Hostless Cloud** — static dashboard (Site), HTTP API (App), and long-running scanner (Worker).
- **Supabase** — PostgreSQL database, settings, signal cache, worker heartbeat, execution ledger and history.
- **Delta Exchange India** — exchange integration only: public production market data is read-only; private order execution is restricted to the pinned India Testnet endpoint. Delta is the exchange, not a hosting provider.

## Runtime architecture

| Component | Platform | Purpose |
|---|---|---|
| Source and CI | GitHub | Version control, pull requests, tests and build checks |
| Dashboard | Hostless Site | React/Vite static frontend |
| API | Hostless App | Node HTTP API for dashboard state and controls |
| Scanner | Hostless Worker | Long-running market scanner and Testnet execution worker |
| Database | Supabase | PostgreSQL persistence and worker coordination |
| Exchange | Delta Exchange India | Public market feed and isolated India Testnet execution |

Hostless services are built from this repository. The Worker starts with `npm run start:worker`; the API App starts with `npm run start:api`.

## Required environment

### Hostless Worker

- `ENGINE_SECRET`
- `SUPABASE_URL`
- `SUPABASE_SERVICE_ROLE_KEY`
- `DELTA_ENVIRONMENT=SIGNAL_ONLY` for scan-only mode, or `TESTNET` for the separately reviewed Testnet profile
- `DELTA_EXECUTION_MODE=disabled` by default; use `testnet` only after explicit safety review
- `DELTA_TESTNET_API_KEY` and `DELTA_TESTNET_API_SECRET` only when the Testnet execution profile is intentionally configured

### Hostless API App

- `ENGINE_SECRET`
- `SUPABASE_URL`
- `SUPABASE_SERVICE_ROLE_KEY`
- `APP_ALLOWED_ORIGINS` set to the exact HTTPS origin of the Hostless Site
- `PORT` (Hostless-provided port; defaults to 8000)

### Hostless Site

- `VITE_API_BASE_URL` set to the Hostless API App origin

Never put Supabase service-role keys, engine secrets, or Delta private credentials in frontend build variables or source control.

## Safety model

- Production Delta market data is read-only.
- Private order execution is pinned to Delta India Testnet. Production/live order placement is hard-locked in code.
- The default environment is scan-only: `DELTA_EXECUTION_MODE=disabled`.
- Keep `auto_trade=false`, Emergency Stop active, and Guarded Auto disabled during validation.
- Options and Grid order execution remain separately gated. A strategy being visible or producing a signal does not authorize an order.
- Verify exchange-side SL/TP, fill reconciliation, and worker heartbeat before any explicitly approved Testnet execution.

## Database and history

Apply reviewed SQL migrations to the existing Supabase project. GitHub commits do not apply migrations automatically. Use the repository's migration workflow only after reviewing the exact migration and explicitly confirming its action.

Existing Supabase trading/IV history is retained. Retired third-party migration files have been removed from the fresh-project migration path; this does not drop tables or delete rows in an already-provisioned Supabase project. Platform cleanup must not drop tables, truncate rows, or delete historical records.

## Development and checks

Use Node.js 22+.

```bash
npm install
npm test
npm run test:smoke
npm run check
npm run lint
npm run build
```

GitHub Actions runs the same repository checks for pull requests. Merge only after review and green checks. Hostless deployment should occur only from the approved main-branch change.
