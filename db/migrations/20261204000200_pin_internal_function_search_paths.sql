BEGIN;

-- Every referenced application object in these routines is schema-qualified.
-- Pin lookup to pg_catalog so caller-controlled search_path cannot shadow names.
ALTER FUNCTION public.acquire_dd_lease(text, text, integer)
  SET search_path = pg_catalog;
ALTER FUNCTION public.release_dd_lease(text)
  SET search_path = pg_catalog;
ALTER FUNCTION public.sync_dd_daily_pnl_from_trade()
  SET search_path = pg_catalog;
ALTER FUNCTION public.refresh_dd_daily_pnl_for_date(date)
  SET search_path = pg_catalog;
ALTER FUNCTION private.retention_target_allowed(text)
  SET search_path = pg_catalog;

DO $$
DECLARE
  v_unpinned integer;
BEGIN
  SELECT count(*) INTO v_unpinned
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE (
      (n.nspname = 'public' AND p.proname IN (
        'acquire_dd_lease',
        'release_dd_lease',
        'sync_dd_daily_pnl_from_trade',
        'refresh_dd_daily_pnl_for_date'
      ))
      OR (n.nspname = 'private' AND p.proname = 'retention_target_allowed')
    )
    AND NOT EXISTS (
      SELECT 1 FROM unnest(coalesce(p.proconfig, ARRAY[]::text[])) cfg
      WHERE cfg = 'search_path=pg_catalog'
    );

  IF v_unpinned <> 0 THEN
    RAISE EXCEPTION 'Expected internal functions to have a pinned pg_catalog search_path; found % unpinned', v_unpinned;
  END IF;
END;
$$;

COMMIT;