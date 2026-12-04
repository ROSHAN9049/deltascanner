BEGIN;

-- Worker lease RPCs are internal service-role operations, not public API actions.
REVOKE EXECUTE ON FUNCTION public.acquire_dd_lease(text, text, integer)
  FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.release_dd_lease(text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.acquire_dd_lease(text, text, integer)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.release_dd_lease(text)
  TO service_role;

-- This SECURITY DEFINER event-trigger function is owned by postgres and is
-- invoked by the ensure_rls event trigger, not by API clients.
REVOKE EXECUTE ON FUNCTION public.rls_auto_enable()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rls_auto_enable()
  TO postgres;

DO $$
BEGIN
  IF has_function_privilege('anon', 'public.acquire_dd_lease(text,text,integer)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.acquire_dd_lease(text,text,integer)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.release_dd_lease(text)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.release_dd_lease(text)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.rls_auto_enable()', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.rls_auto_enable()', 'EXECUTE') THEN
    RAISE EXCEPTION 'Internal RPC execute privilege remains exposed to API roles';
  END IF;

  IF NOT has_function_privilege('service_role', 'public.acquire_dd_lease(text,text,integer)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.release_dd_lease(text)', 'EXECUTE')
     OR NOT has_function_privilege('postgres', 'public.rls_auto_enable()', 'EXECUTE') THEN
    RAISE EXCEPTION 'Required internal execution privilege is missing';
  END IF;
END;
$$;

COMMIT;
