-- DealDost / Delta scanner: SAFE DATA CLEANUP
-- Run the preview queries first. No DELETE runs automatically in this file.
-- Never target dd_trades, dd_fills, dd_orders, dd_positions, dd_option_positions,
-- dd_rotation_ledger, or dd_iv_history.

-- 1) Preview disposable cache rows. These tables are cache/derived views, not ledgers.
SELECT 'dd_market_cache' AS table_name, count(*) AS rows, min(cached_at) AS oldest, max(cached_at) AS newest
FROM public.dd_market_cache
UNION ALL
SELECT 'dd_signal_cache', count(*), min(cached_at), max(cached_at)
FROM public.dd_signal_cache;

-- 2) Preview old signal history and diagnostic logs (>30 days only).
SELECT 'dd_signals' AS table_name, count(*) AS rows_to_prune, min(captured_at) AS oldest
FROM public.dd_signals WHERE captured_at < now() - interval '30 days'
UNION ALL
SELECT 'dd_engine_logs', count(*), min(created_at)
FROM public.dd_engine_logs WHERE created_at < now() - interval '30 days';

-- 3) OPTIONAL: execute only after reviewing the preview counts.
-- Cache tables are disposable; clear them only while the worker is stopped or
-- before deploying the event-driven cache writer. Strategies use in-memory data.
-- DELETE FROM public.dd_market_cache;
-- DELETE FROM public.dd_signal_cache;

-- Signal history and logs are retained for 30 days by default. Run in small
-- batches if there is a large backlog. This does not touch trade/fill ledgers.
-- WITH batch AS (
--   SELECT id FROM public.dd_signals
--   WHERE captured_at < now() - interval '30 days'
--   ORDER BY captured_at LIMIT 5000
-- )
-- DELETE FROM public.dd_signals s USING batch b WHERE s.id = b.id;
--
-- WITH batch AS (
--   SELECT id FROM public.dd_engine_logs
--   WHERE created_at < now() - interval '30 days'
--     AND upper(coalesce(level, '')) NOT IN ('ERROR','FATAL','WARN','WARNING')
--     AND coalesce(message, '') !~* '(trade|order|fill|position).*(executed|filled|opened|closed|confirmed)'
--   ORDER BY created_at LIMIT 5000
-- )
-- DELETE FROM public.dd_engine_logs l USING batch b WHERE l.id = b.id;
