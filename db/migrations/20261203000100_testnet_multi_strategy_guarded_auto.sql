begin;

-- Existing installations already have the 1..2 constraint from PR #243.
alter table public.dd_settings
  drop constraint if exists dd_settings_sniper_daily_entry_cap_check;
alter table public.dd_settings
  add constraint dd_settings_sniper_daily_entry_cap_check
  check (sniper_daily_entry_cap between 1 and 20);

-- Guarded reservations now cover all four strategies and the verified
-- Delta India Testnet futures universe (Options use contract symbols).
alter table public.dd_guarded_auto_reservations
  drop constraint if exists dd_guarded_auto_reservations_strategy_check;
alter table public.dd_guarded_auto_reservations
  add constraint dd_guarded_auto_reservations_strategy_check
  check (strategy in ('MOMENTUM','SCALPING','GRID','OPTIONS'));

alter table public.dd_guarded_auto_reservations
  drop constraint if exists dd_guarded_auto_reservations_symbol_check;
alter table public.dd_guarded_auto_reservations
  add constraint dd_guarded_auto_reservations_symbol_check
  check (
    symbol in ('BTCUSD','ETHUSD','SOLUSD','BNBUSD','XRPUSD','DOGEUSD',
               'LINKUSD','LTCUSD','AVAXUSD','ADAUSD','XAUTUSD','PAXGUSD')
    or symbol ~ '^[CP]-(BTC|ETH|XAUT)-[0-9]+-[0-9]{6}$'
  );

-- Replace the former single-account active reservation index. Capacity is now
-- controlled by the atomic RPC below, not by a one-row partial unique index.
drop index if exists public.dd_guarded_auto_one_active_reservation_uq;
create index if not exists dd_guarded_auto_active_reservations_strategy_idx
  on public.dd_guarded_auto_reservations (strategy, created_at)
  where state = 'ACTIVE';

create or replace function public.reserve_guarded_auto_entry(
  p_strategy text,
  p_symbol text,
  p_client_order_id text,
  p_metadata jsonb default '{}'::jsonb
) returns boolean
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  s public.dd_settings%rowtype;
  v_strategy text := upper(coalesce(p_strategy,''));
  v_symbol text := upper(coalesce(p_symbol,''));
  v_strategy_limit integer;
  v_strategy_exposure integer := 0;
  v_global_exposure integer := 0;
  v_today date;
  v_day_start timestamptz;
  v_day_end timestamptz;
  v_realized_pnl numeric := 0;
  v_start_equity numeric := 0;
  v_entries_used integer := 0;
begin
  perform pg_advisory_xact_lock(hashtext('dealdost-guarded-auto-global-entry'));
  select * into s from public.dd_settings where id = 1 for update;

  if not found
     or s.enabled is distinct from true
     or s.auto_trade is distinct from true
     or s.emergency_stop is distinct from false
     or s.guarded_auto_enabled is distinct from true
     or s.guarded_estop_active is distinct from false
     or v_strategy not in ('MOMENTUM','SCALPING','GRID','OPTIONS')
     or coalesce(p_client_order_id,'') = ''
     or (
       v_strategy <> 'OPTIONS'
       and v_symbol not in ('BTCUSD','ETHUSD','SOLUSD','BNBUSD','XRPUSD','DOGEUSD',
                            'LINKUSD','LTCUSD','AVAXUSD','ADAUSD','XAUTUSD','PAXGUSD')
     )
     or (
       v_strategy = 'OPTIONS'
       and v_symbol !~ '^[CP]-(BTC|ETH|XAUT)-[0-9]+-[0-9]{6}$'
     )
     or (v_strategy = 'MOMENTUM' and s.momentum_enabled is distinct from true)
     or (v_strategy = 'SCALPING' and s.scalping_enabled is distinct from true)
     or (v_strategy = 'GRID' and s.grid_enabled is distinct from true)
     or (v_strategy = 'OPTIONS' and s.options_enabled is distinct from true) then
    return false;
  end if;

  v_strategy_limit := case v_strategy
    when 'MOMENTUM' then s.max_momentum_positions
    when 'SCALPING' then s.max_scalping_positions
    when 'GRID' then s.max_grid_positions
    when 'OPTIONS' then s.max_options_positions
  end;
  if v_strategy_limit is null or v_strategy_limit < 1 or v_strategy_limit > 20
     or s.max_open_positions is null or s.max_open_positions < 1
     or s.max_open_positions > 100 then
    return false;
  end if;

  -- Count OPEN positions plus ACTIVE reservations not yet represented by an
  -- OPEN position. This avoids double-counting a filled order during ledger lag.
  select count(*)::integer into v_global_exposure
    from public.dd_delta_positions p
   where p.status = 'OPEN';

  select v_global_exposure + count(*)::integer into v_global_exposure
    from public.dd_option_positions op
   where op.status in ('OPEN','ACTIVE','ENTRY_PENDING','EXIT_PENDING');

  select v_global_exposure + count(*)::integer into v_global_exposure
    from public.dd_guarded_auto_reservations r
   where r.state = 'ACTIVE'
     and not exists (
       select 1 from public.dd_delta_positions p
        where p.status = 'OPEN'
          and r.client_order_id in (
            coalesce(p.client_order_id,''), coalesce(p.entry_order_id,''), coalesce(p.order_id,'')
          )
     );

  select count(*)::integer into v_strategy_exposure
    from public.dd_delta_positions p
   where p.status = 'OPEN'
     and (
       (v_strategy = 'OPTIONS' and upper(coalesce(p.strategy,'')) like 'OPTIONS%')
       or upper(coalesce(p.strategy,'')) = v_strategy
     );

  select v_strategy_exposure + count(*)::integer into v_strategy_exposure
    from public.dd_guarded_auto_reservations r
   where r.state = 'ACTIVE'
     and (r.strategy = v_strategy)
     and not exists (
       select 1 from public.dd_delta_positions p
        where p.status = 'OPEN'
          and r.client_order_id in (
            coalesce(p.client_order_id,''), coalesce(p.entry_order_id,''), coalesce(p.order_id,'')
          )
     );

  if v_global_exposure >= s.max_open_positions
     or v_strategy_exposure >= v_strategy_limit then
    return false;
  end if;

  if v_strategy = 'SCALPING' then
    v_today := (now() at time zone 'Asia/Kolkata')::date;
    v_day_start := v_today::timestamp at time zone 'Asia/Kolkata';
    v_day_end := (v_today + 1)::timestamp at time zone 'Asia/Kolkata';

    select coalesce(sum(net_pnl), 0)
      into v_realized_pnl
      from public.dd_trades
     where strategy = 'SCALPING'
       and closed_at >= v_day_start
       and closed_at < v_day_end;

    insert into public.dd_sniper_daily_risk
      (trade_date, start_equity, entries_reserved)
    values (
      v_today,
      greatest(coalesce(s.equity, 0) - v_realized_pnl, 0),
      greatest(
        (select count(*)::integer
           from public.dd_guarded_auto_reservations
          where strategy = 'SCALPING'
            and created_at >= v_day_start
            and created_at < v_day_end),
        (select count(*)::integer
           from public.dd_orders
          where strategy = 'SCALPING'
            and created_at >= v_day_start
            and created_at < v_day_end
            and (role = 'ENTRY' or (role is null and
                 (client_order_id like 'DDN-%' or client_order_id like 'DDS-%'))))
      )
    )
    on conflict (trade_date) do nothing;

    select start_equity, entries_reserved
      into v_start_equity, v_entries_used
      from public.dd_sniper_daily_risk
     where trade_date = v_today
     for update;

    if not found
       or v_start_equity <= 0
       or v_entries_used >= s.sniper_daily_entry_cap
       or v_realized_pnl <= -(v_start_equity * s.sniper_daily_loss_limit_pct / 100) then
      return false;
    end if;
  end if;

  insert into public.dd_guarded_auto_reservations
    (strategy, symbol, client_order_id, state, metadata)
  values
    (v_strategy, v_symbol, p_client_order_id, 'ACTIVE',
     coalesce(p_metadata, '{}'::jsonb))
  on conflict do nothing;

  if not found then
    return false;
  end if;

  if v_strategy = 'SCALPING' then
    update public.dd_sniper_daily_risk
       set entries_reserved = entries_reserved + 1,
           updated_at = now()
     where trade_date = v_today;
  end if;

  return true;
end;
$$;

commit;
