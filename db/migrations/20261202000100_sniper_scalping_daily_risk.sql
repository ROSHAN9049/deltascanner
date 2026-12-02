begin;

alter table public.dd_settings
  add column if not exists sniper_daily_entry_cap integer not null default 1
    check (sniper_daily_entry_cap between 1 and 20),
  add column if not exists sniper_daily_loss_limit_pct numeric not null default 2
    check (sniper_daily_loss_limit_pct > 0 and sniper_daily_loss_limit_pct <= 2);

create table if not exists public.dd_sniper_daily_risk (
  trade_date date primary key,
  start_equity numeric not null check (start_equity >= 0),
  entries_reserved integer not null default 0 check (entries_reserved >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.dd_sniper_daily_risk enable row level security;
revoke all on public.dd_sniper_daily_risk from anon, authenticated;
grant all on public.dd_sniper_daily_risk to service_role;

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
     or upper(coalesce(p_symbol,'')) not in ('XAUTUSD','PAXGUSD')
     or upper(coalesce(p_strategy,'')) not in ('MOMENTUM','SCALPING')
     or (upper(p_strategy) = 'MOMENTUM' and s.momentum_enabled is distinct from true)
     or (upper(p_strategy) = 'SCALPING' and s.scalping_enabled is distinct from true)
     or coalesce(p_client_order_id,'') = '' then
    return false;
  end if;

  if upper(p_strategy) = 'SCALPING' then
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

  if exists (select 1 from public.dd_delta_positions where status = 'OPEN') then
    return false;
  end if;
  if exists (
    select 1 from public.dd_guarded_auto_reservations where state = 'ACTIVE'
  ) then
    return false;
  end if;

  insert into public.dd_guarded_auto_reservations
    (strategy, symbol, client_order_id, state, metadata)
  values
    (upper(p_strategy), upper(p_symbol), p_client_order_id, 'ACTIVE',
     coalesce(p_metadata, '{}'::jsonb))
  on conflict do nothing;

  if not found then
    return false;
  end if;

  if upper(p_strategy) = 'SCALPING' then
    update public.dd_sniper_daily_risk
       set entries_reserved = entries_reserved + 1,
           updated_at = now()
     where trade_date = v_today;
  end if;

  return true;
end;
$$;

commit;
