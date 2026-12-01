-- Tighten free-tier history retention without changing financial or IV history.
-- The existing dealdost-free-tier-retention pg_cron job already invokes this
-- function daily; replacing the function avoids creating a duplicate job.
-- Retention: dd_engine_logs=2 days; dd_signals=2 days; dd_option_cache=3 days.
-- dd_iv_history and all financial ledgers remain explicitly excluded.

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
  -- Defense-in-depth: financial ledgers and IV history must never be targets.
  IF private.retention_target_allowed('dd_trades') OR
     private.retention_target_allowed('dd_fills') OR
     private.retention_target_allowed('dd_delta_positions') OR
     private.retention_target_allowed('dd_iv_history') OR
     private.retention_target_allowed('dd_orders') OR
     private.retention_target_allowed('dd_positions') OR
     private.retention_target_allowed('dd_wallet_transactions') THEN
    RAISE EXCEPTION 'Protected financial/IV history table entered retention allowlist';
  END IF;

  LOOP
    DELETE FROM public.dd_engine_logs
    WHERE ctid IN (
      SELECT ctid
      FROM public.dd_engine_logs
      WHERE private.retention_target_allowed('dd_engine_logs')
        AND created_at < clock_timestamp() - interval '2 days'
      ORDER BY created_at ASC
      LIMIT 1000
    );
    GET DIAGNOSTICS affected = ROW_COUNT;
    engine_logs_deleted := engine_logs_deleted + affected;
    EXIT WHEN affected = 0;
  END LOOP;

  LOOP
    DELETE FROM public.dd_signals
    WHERE ctid IN (
      SELECT ctid
      FROM public.dd_signals
      WHERE private.retention_target_allowed('dd_signals')
        AND captured_at < clock_timestamp() - interval '2 days'
      ORDER BY captured_at ASC
      LIMIT 1000
    );
    GET DIAGNOSTICS affected = ROW_COUNT;
    signals_deleted := signals_deleted + affected;
    EXIT WHEN affected = 0;
  END LOOP;

  LOOP
    DELETE FROM public.dd_option_cache
    WHERE ctid IN (
      SELECT ctid
      FROM public.dd_option_cache
      WHERE private.retention_target_allowed('dd_option_cache')
        AND cached_at < clock_timestamp() - interval '3 days'
      ORDER BY cached_at ASC
      LIMIT 1000
    );
    GET DIAGNOSTICS affected = ROW_COUNT;
    option_cache_deleted := option_cache_deleted + affected;
    EXIT WHEN affected = 0;
  END LOOP;

  RETURN jsonb_build_object(
    'engine_logs_deleted', engine_logs_deleted,
    'signals_deleted', signals_deleted,
    'option_cache_deleted', option_cache_deleted,
    'iv_history_deleted', 0,
    'financial_ledgers_deleted', 0,
    'completed_at', clock_timestamp()
  );
END;
$$;

REVOKE ALL ON FUNCTION private.cleanup_free_tier_history() FROM PUBLIC, anon, authenticated;
