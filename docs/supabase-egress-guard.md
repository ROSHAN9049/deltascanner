# Supabase REST egress guard

The worker Supabase REST adapter accounts for estimated outbound request bytes plus actual response-body bytes. Defaults: 3 GiB per UTC calendar month, 100 MiB per UTC day, and 2 MiB maximum response body per request. A request reserves its maximum response allowance before network I/O; requests are blocked fail-closed if the reservation would cross either budget. Oversized responses and corrupt/unreadable state also fail closed.

Settings: `SUPABASE_EGRESS_MONTHLY_BUDGET_BYTES` (3221225472), `SUPABASE_EGRESS_DAILY_BUDGET_BYTES` (104857600), `SUPABASE_EGRESS_MAX_RESPONSE_BYTES` (2097152), and `SUPABASE_USAGE_STATE_FILE` (default `.runtime/supabase-usage.json`).

On VyuhStack, use a persistent path outside the Git checkout, e.g. `/home/vyuh-user/.local/state/deltascanner/supabase-usage.json`, and ensure the worker user can write it. Preserve it across restarts and updates. If lost, local usage history cannot be reconstructed; Supabase project usage remains authoritative.

Scope: only calls through `server/db.js` in this process. It excludes Hostless Dashboard/API traffic, other Supabase clients, and direct PostgreSQL maintenance connections. This is a worker-side ceiling, not a project-wide quota guarantee. Monitor Supabase project usage separately.
