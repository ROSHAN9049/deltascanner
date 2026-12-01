-- Free-tier retention backstop: runs independently of the worker process.
-- Allowlist: dd_signals=14 days; dd_engine_logs/dd_option_cache=3 days.
-- dd_iv_history is permanently excluded: preserve all IV observations without retention. dd_trades, dd_fills and
-- dd_delta_positions are protected by the allowlist and are never retention targets.
CREATE EXTENSION IF NOT EXISTS pg_cron WITH SCHEMA pg_catalog;

CREATE SCHEMA IF NOT EXISTS private;
REVOKE ALL ON SCHEMA private FROM PUBLIC, anon, authenticated;

-- Runtime allowlist is intentionally closed. In particular, the immutable
-- trade/fill/position ledgers can never be passed as retention targets.
CREATE OR REPLACE FUNCTION private.retention_target_allowed(p_table text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
STRICT
AS $allowlist$
  SELECT p_table IN ('dd_signals', 'dd_engine_logs', 'dd_option_cache')
$allowlist$;
REVOKE ALL ON FUNCTION private.retention_target_allowed(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.retention_target_allowed(text) TO service_role;


CREATE OR REPLACE FUNCTION private.cleanup_free_tier_history()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  affected integer;
  engine_logs_deleted bigint := 0;
  signals_deleted bigint := 0;
  option_cache_deleted bigint := 0;
BEGIN
  -- Defense-in-depth assertion: the financial position/trade ledgers must
  -- never become retention targets, even if this allowlist is edited later.
  IF private.retention_target_allowed('dd_trades') OR
     private.retention_target_allowed('dd_fills') OR
     private.retention_target_allowed('dd_delta_positions') OR
     private.retention_target_allowed('dd_iv_history') THEN
    RAISE EXCEPTION 'Protected financial/IV history table entered retention allowlist';
  END IF;

  LOOP
    DELETE FROM public.dd_engine_logs
    WHERE ctid IN (
      SELECT ctid FROM public.dd_engine_logs
      WHERE private.retention_target_allowed('dd_engine_logs')
        AND created_at < clock_timestamp() - interval '3 days'
      ORDER BY created_at ASC
      LIMIT 5000
    );
    GET DIAGNOSTICS affected = ROW_COUNT;
    engine_logs_deleted := engine_logs_deleted + affected;
    EXIT WHEN affected = 0;
  END LOOP;

  LOOP
    DELETE FROM public.dd_signals
    WHERE ctid IN (
      SELECT ctid FROM public.dd_signals
      WHERE private.retention_target_allowed('dd_signals')
        AND captured_at < clock_timestamp() - interval '14 days'
      ORDER BY captured_at ASC
      LIMIT 5000
    );
    GET DIAGNOSTICS affected = ROW_COUNT;
    signals_deleted := signals_deleted + affected;
    EXIT WHEN affected = 0;
  END LOOP;

  LOOP
    DELETE FROM public.dd_option_cache
    WHERE ctid IN (
      SELECT ctid FROM public.dd_option_cache
      WHERE private.retention_target_allowed('dd_option_cache')
        AND cached_at < clock_timestamp() - interval '3 days'
      ORDER BY cached_at ASC
      LIMIT 5000
    );
    GET DIAGNOSTICS affected = ROW_COUNT;
    option_cache_deleted := option_cache_deleted + affected;
    EXIT WHEN affected = 0;
  END LOOP;

  RETURN jsonb_build_object(
    'engine_logs_deleted', engine_logs_deleted,
    'signals_deleted', signals_deleted,
    'option_cache_deleted', option_cache_deleted,
    'completed_at', clock_timestamp()
  );
END;
$$;

REVOKE ALL ON FUNCTION private.cleanup_free_tier_history() FROM PUBLIC, anon, authenticated;

-- UTC: daily at 03:17. Re-scheduling the same job name updates it idempotently.
SELECT cron.schedule(
  'dealdost-free-tier-retention',
  '17 3 * * *',
  'SELECT private.cleanup_free_tier_history();'
);
