BEGIN;

ALTER TABLE public.dd_delta_positions
  DROP CONSTRAINT IF EXISTS dd_delta_positions_strategy_check;

ALTER TABLE public.dd_delta_positions
  ADD CONSTRAINT dd_delta_positions_strategy_check
  CHECK (strategy IN ('MOMENTUM', 'SCALPING', 'GRID', 'PBT'));

COMMIT;
