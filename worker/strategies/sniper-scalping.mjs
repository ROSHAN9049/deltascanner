import { roundStopLossAwayFromEntry } from '../../shared/delta-risk-policy.js';

const n = value => Number.isFinite(Number(value)) ? Number(value) : 0;

const LOOKBACK = 20;
const VOLUME_MULTIPLIER = 2.5;
const STOP_BUFFER = 0.001;
const REWARD_RISK = 3;
const CLOSE_LOCATION_MIN = 0.70;

export function analyseSniperScalping({
  ticker, product, c1, c5, cfg = {}, ema, closed, roundToTick
}) {
  const oneMinute = closed(c1);
  const fiveMinute = closed(c5);
  const current = oneMinute.at(-1);
  const previous = oneMinute.slice(-(LOOKBACK + 1), -1);
  const price = n(current?.close);
  const open = n(current?.open);
  const high = n(current?.high);
  const low = n(current?.low);
  const range = high - low;
  const body = Math.abs(price - open);
  const lowerWick = Math.min(open, price) - low;
  const upperWick = high - Math.max(open, price);
  const previousLow = previous.length === LOOKBACK
    ? Math.min(...previous.map(candle => n(candle.low)))
    : 0;
  const previousHigh = previous.length === LOOKBACK
    ? Math.max(...previous.map(candle => n(candle.high)))
    : 0;
  const previousVolumeSma = previous.length === LOOKBACK
    ? previous.reduce((sum, candle) => sum + n(candle.volume), 0) / LOOKBACK
    : 0;
  const volume = n(current?.volume);
  const volumeRatio = previousVolumeSma > 0 ? volume / previousVolumeSma : 0;

  // Shared EMA implementation from worker/strategy.mjs; trend is deliberately
  // limited to EMA9/EMA21 on completed 5m candles as specified.
  const ema9 = ema(c5, 9);
  const ema21 = ema(c5, 21);
  const trendReady = fiveMinute.length >= 21 && ema9 > 0 && ema21 > 0;
  const bullishTrend = trendReady && ema9 > ema21;
  const bearishTrend = trendReady && ema9 < ema21;

  const closeLocation = range > 0 ? (price - low) / range : 0;
  const bodyTopFraction = range > 0
    ? (Math.max(open, price) - low) / range
    : 0;
  const bodyBottomFraction = range > 0
    ? (Math.min(open, price) - low) / range
    : 0;
  const longSweep = previous.length === LOOKBACK &&
    low < previousLow &&
    price > previousLow &&
    price > open &&
    closeLocation >= CLOSE_LOCATION_MIN &&
    bodyTopFraction >= CLOSE_LOCATION_MIN &&
    bodyBottomFraction >= CLOSE_LOCATION_MIN &&
    lowerWick >= body;
  const shortSweep = previous.length === LOOKBACK &&
    high > previousHigh &&
    price < previousHigh &&
    price < open &&
    closeLocation <= (1 - CLOSE_LOCATION_MIN) &&
    bodyTopFraction <= (1 - CLOSE_LOCATION_MIN) &&
    bodyBottomFraction <= (1 - CLOSE_LOCATION_MIN) &&
    upperWick >= body;

  const volumePass = previousVolumeSma > 0 && volume > VOLUME_MULTIPLIER * previousVolumeSma;
  const side = bullishTrend && longSweep && volumePass
    ? 'BUY'
    : bearishTrend && shortSweep && volumePass
      ? 'SELL'
      : '';
  const entry = price;
  const rawStop = side === 'BUY'
    ? low * (1 - STOP_BUFFER)
    : side === 'SELL'
      ? high * (1 + STOP_BUFFER)
      : 0;
  const sl = side ? roundStopLossAwayFromEntry(rawStop, product.tick_size, side) : 0;
  const risk = side ? Math.abs(entry - sl) : 0;
  const bid = n(ticker.quotes?.best_bid), ask = n(ticker.quotes?.best_ask);
  const spreadPct = bid > 0 && ask > 0 ? (ask - bid) / ((ask + bid) / 2) * 100 : 99;
  const takerFee = n(product.taker_commission_rate);
  const feeRiskRatio = risk > 0
    ? (2 * takerFee + spreadPct / 100) * entry / risk
    : 99;
  const costGateRatio = 0.25;
  const rawTarget = side === 'BUY'
    ? entry + REWARD_RISK * risk
    : side === 'SELL'
      ? entry - REWARD_RISK * risk
      : 0;
  const tp = side ? roundToTick(rawTarget, product.tick_size) : 0;
  const normalizedScore = Number(cfg.normalizedScore);
  const normalizedScorePass = Number.isFinite(normalizedScore) && normalizedScore >= 80;
  const ready = !!side && normalizedScorePass && entry > 0 && sl > 0 && tp > 0 && risk > 0 && feeRiskRatio <= costGateRatio;
  const blocked = [];
  if (oneMinute.length < LOOKBACK + 1) blocked.push('INSUFFICIENT_DATA: need 20 previous and 1 current closed 1m candles');
  if (!trendReady) blocked.push('INSUFFICIENT_DATA: need at least 21 closed 5m candles for EMA9/EMA21 context');
  if (!side) {
    if (trendReady && !bullishTrend && !bearishTrend) blocked.push('5m EMA9/EMA21 trend is neutral');
    if (previous.length === LOOKBACK && !(low < previousLow && price > previousLow) &&
        !(high > previousHigh && price < previousHigh)) blocked.push('No 20-candle liquidity sweep and reclaim');
    if (previous.length === LOOKBACK && !volumePass) blocked.push('Volume is not greater than 2.5x previous-20 SMA');
    if (bullishTrend && !longSweep) blocked.push('BUY reclaim candle wick/close-location conditions failed');
    if (bearishTrend && !shortSweep) blocked.push('SELL reclaim candle wick/close-location conditions failed');
  }
  if (side && !normalizedScorePass) blocked.push('Normalized score below 80 or unavailable');
  if (side && feeRiskRatio > costGateRatio) blocked.push('Fee + spread exceeds 25% of 1R');
  if (side && !(entry > 0 && sl > 0 && tp > 0 && risk > 0)) blocked.push('Invalid sniper entry/stop/target');

  const rawTs = Number(current?.time ?? current?.timestamp ?? current?.t ?? 0);
  const signalCandleTs = rawTs > 1e12
    ? Math.floor(rawTs / 60000)
    : rawTs > 1e9
      ? Math.floor(rawTs / 60)
      : 0;
  const score = side ? 100 : Math.round(
    (trendReady && (bullishTrend || bearishTrend) ? 20 : 0) +
    (previous.length === LOOKBACK && (low < previousLow || high > previousHigh) ? 30 : 0) +
    (volumePass ? 30 : 0) +
    (range > 0 && (longSweep || shortSweep) ? 20 : 0)
  );
  return {
    symbol: ticker.symbol,
    productId: product.id,
    marketDataProductId: n(product.marketDataProductId ?? product.id) || null,
    price: entry,
    change: n(ticker.ltp_change_24h),
    executionProductAvailable: product.executionProductAvailable !== false,
    turnover: n(ticker.turnover_usd || ticker.turnover),
    signalCandleTs,
    spreadPct,
    side,
    stage: ready ? 'CONFIRMED' : (blocked.length ? 'WATCH' : 'SETUP'),
    score,
    normalizedScore: Number.isFinite(normalizedScore) ? normalizedScore : null,
    volumeSpike: volumeRatio,
    rsi: 50,
    trend: bullishTrend ? 'BULL' : bearishTrend ? 'BEAR' : 'FLAT',
    confirmTrend: bullishTrend ? 'BULL' : bearishTrend ? 'BEAR' : 'FLAT',
    btcTrend: 'FLAT',
    btcConfirmTrend: 'FLAT',
    ema21: 0,
    ema9: 0,
    ema50: 0,
    atrEntry: 0,
    atr5: 0,
    atr15: 0,
    rangeAtr: 0,
    emaDistanceAtr: 0,
    stopPct: risk > 0 && entry > 0 ? risk / entry : 0,
    costFloorStopPct: 0,
    sl,
    tp1: tp,
    tp,
    support: previousLow,
    resistance: previousHigh,
    takerFee,
    makerFee: n(product.maker_commission_rate),
    feeRiskRatio,
    costGateRatio,
    localScore: score,
    btcRegimeOverride: false,
    btcStronglyOpposed: false,
    btcOverrideScoreMin: 0,
    btcOverrideVolumeMin: 0,
    contractValue: n(product.contract_value),
    tickSize: n(product.tick_size),
    notionalType: product.notional_type,
    maxLeverageNotional: n(product.max_leverage_notional),
    sweepLow: low,
    sweepHigh: high,
    previous20Low: previousLow,
    previous20High: previousHigh,
    previous20VolumeSma: previousVolumeSma,
    volumeRatio,
    lowerWick,
    upperWick,
    closeLocation,
    bodyTopFraction,
    bodyBottomFraction,
    rewardRisk: REWARD_RISK,
    trailingEnabled: false,
    managementMode: 'FIXED_3R_NO_TRAILING',
    candlesFresh: oneMinute.length >= LOOKBACK + 1 && fiveMinute.length >= 21,
    blocked,
    ready
  };
}
