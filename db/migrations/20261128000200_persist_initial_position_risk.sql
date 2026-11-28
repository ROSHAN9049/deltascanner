BEGIN;

ALTER TABLE public.dd_positions
  ADD COLUMN IF NOT EXISTS initial_risk NUMERIC NULL;

COMMENT ON COLUMN public.dd_positions.initial_risk IS
  'Immutable entry-time price risk distance (absolute entry-to-initial-stop); used for breakeven and trailing-stop calculations.';

NOTIFY pgrst, 'reload schema';
COMMIT;
