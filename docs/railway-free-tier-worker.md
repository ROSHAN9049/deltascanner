# Railway worker memory and Free-tier limits

## Worker start command

Use `npm run start:worker` for the worker service. It caps the V8 old-space heap at 320 MiB; this is a heap guard, not a hard process-RSS cap. Keep the Railway service memory limit at 512 MiB (the Free per-service maximum) and monitor RSS/external Buffer memory. If RSS approaches 450 MiB, stop entries and investigate rather than raising the cap.

## Free-tier availability

Railway Free provides $1 monthly usage credit and up to 0.5 GB RAM per service. Services sleep after 5–10 minutes without outbound traffic; a worker that continuously polls or maintains outbound WebSocket/database traffic generally stays awake, but that consumes the same $1 credit. When the credit is exhausted, services stop. Free therefore cannot guarantee uninterrupted 24/7 trading. Hobby is the minimum Railway tier with always-on services and includes $5/month resource usage for a $5 subscription.

Do not use a synthetic ping/keepalive to bypass sleep: it does not make the $1 credit sufficient and creates avoidable traffic. For any live trading-like workflow, use an always-on plan and exchange-side SL/TP protection; a Railway outage or quota stop must never be treated as a trading safety control.

## Safety

This change does not enable `auto_trade`, Guarded Auto, or any strategy flag. Keep Live execution locked. Verify Testnet route, margin freshness, bracket SL/TP, position reconciliation and E-STOP before any explicit enablement.
