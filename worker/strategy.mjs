import { resolveMinimumStopDistancePct, roundStopLossAwayFromEntry } from '../shared/delta-risk-policy.js';
import { normalizeDeltaOptionTicker } from './execution/delta-options-policy.mjs';
import { analyseSniperScalping } from './strategies/sniper-scalping.mjs';
import { normalizeIvRank, evaluateIvRank } from './options-regime-strategy.mjs';
const n = v => Number.isFinite(+v) ? +v : 0;
const optionalNumber = value => {
  if (value === null || value === undefined || (typeof value === 'string' && value.trim() === '')) return null;
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const MAIN_DETAIL_FIELDS = Object.freeze([
  'fee',
  'rsi',
  'vwap',
  'sweepLow', 'sweepHigh', 'previous20Low', 'previous20High',
  'previous20VolumeSma', 'volumeRatio', 'lowerWick', 'upperWick',
  'closeLocation', 'bodyTopFraction', 'bodyBottomFraction', 'rewardRisk', 'trailingEnabled', 'managementMode',
  'localScore',
  'candlesFresh',
  'btcRegimeOverride',
  'btcOverrideScoreMin',
  'btcOverrideVolumeMin',
  'rangeAtr',
  'emaDistanceAtr',
  'btcRegime',
  'btcRegimeStatus',
  'btcRegimeSource',
  'btcAtrPct',
  'btcRegimeComputedAt',
  'normalizedScore',
  'hourlyTrend',
  'hourlyEma50',
  'hourlyEma200',
  'hourlyCandles',
  'hourlyTrendBlocked'
]);

// Options use independent, strategy-aware allowlists. OPTIONS_BUY keeps 15
// scalar fields; OPTIONS_SELL keeps at most 18 so it can preserve the Greeks
// needed for short-spread history. Strategy is already a top-level dd_signals
// column and does not need a duplicate engine field.
const OPTIONS_BUY_DETAIL_FIELDS = Object.freeze([
  'optionType',
  'strike',
  'expiryMs',
  'dte',
  'delta',
  'gamma',
  'theta',
  'vega',
  'bid',
  'ask',
  'volume',
  'openInterest',
  'underlyingSymbol',
  'underlyingScore',
  'underlyingRawScore',
  'underlyingStage',
  'executionLocked',
  'marketRegime',
  'marketRegimeReason',
  'marketRegime15m',
  'marketRegime1h',
  'marketRegime15mAdx',
  'marketRegime1hAdx',
  'marketRegime15mEmaSlopeAtr',
  'marketRegime1hEmaSlopeAtr',
  'ivRank',
  'ivPercentile'
]);

const OPTIONS_SELL_DETAIL_FIELDS = Object.freeze([
  'optionType',
  'strike',
  'expiryMs',
  'dte',
  'delta',
  'gamma',
  'theta',
  'vega',
  'bid',
  'ask',
  'volume',
  'openInterest',
  'underlyingSymbol',
  'underlyingScore',
  'underlyingRawScore',
  'underlyingStage',
  'hedgeSymbol',
  'hedgeStrike',
  'hedgeDelta',
  'credit',
  'maxRiskPerSpread',
  'marketRegime',
  'marketRegimeReason',
  'marketRegime15m',
  'marketRegime1h',
  'marketRegime15mAdx',
  'marketRegime1hAdx',
  'marketRegime15mEmaSlopeAtr',
  'marketRegime1hEmaSlopeAtr',
  'ivRank',
  'ivPercentile'
]);

function trimAllowedDetails(details, allowlist, maxFields) {
  if (!details || typeof details !== 'object' || Array.isArray(details)) return {};

  const trimmed = {};
  for (const field of allowlist) {
    if (Object.keys(trimmed).length >= maxFields) break;
    if (!Object.prototype.hasOwnProperty.call(details, field)) continue;

    const value = details[field];
    if (value === null || value === undefined) continue;
    if (typeof value === 'string' && value.length > 200) continue;
    if (typeof value === 'number' && !Number.isFinite(value)) continue;
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') continue;
    trimmed[field] = value;
  }
  return trimmed;
}

function trimMainDetails(details) {
  return trimAllowedDetails(details, MAIN_DETAIL_FIELDS, MAIN_DETAIL_FIELDS.length);
}

function trimOptionsDetails(details, strategy) {
  const allowlist = strategy === 'OPTIONS_SELL'
    ? OPTIONS_SELL_DETAIL_FIELDS
    : OPTIONS_BUY_DETAIL_FIELDS;
  return trimAllowedDetails(details, allowlist, allowlist.length);
}

/**
 * Keep persisted signal details compact and predictable. This helper changes
 * only history/cache payloads, not the values used to calculate live signals.
 */
export function trimDetails(details, strategy) {
  const normalizedStrategy = String(strategy || '').toUpperCase();
  if (normalizedStrategy === 'OPTIONS_BUY' || normalizedStrategy === 'OPTIONS_SELL') {
    return trimOptionsDetails(details, normalizedStrategy);
  }
  return trimMainDetails(details);
}

function normalizedFeatures(row) {
  if (!row || typeof row !== 'object') return null;
  const symbol = String(row.symbol || '').trim().toUpperCase();
  if (!symbol) return null;
  let details = row.details;
  if (typeof details === 'string') { try { details = JSON.parse(details); } catch { details = {}; } }
  if (!details || typeof details !== 'object' || Array.isArray(details)) details = {};
  const finite = value => {
    if (value === null || value === undefined || (typeof value === 'string' && !value.trim())) return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  };
  // Raw score remains the anchor; features provide at most a ten-point adjustment.
  const rawCandidate = finite(row.rawScore ?? row.score);
  const rawScore = rawCandidate !== null && rawCandidate >= 0 && rawCandidate <= 100 ? rawCandidate : null;
  const side = String(row.side || '').trim().toUpperCase();
  let features = null;
  if (side === 'BUY' || side === 'SELL') {
    const rsiValue = finite(row.rsi ?? details.rsi);
    const volumeValue = finite(row.volumeSpike ?? row.volume_spike);
    const emaDistance = finite(row.emaDistanceAtr ?? row.ema_distance_atr ?? details.emaDistanceAtr);
    const trend = String(row.trend ?? row.confirmTrend ?? row.confirm_trend ?? '').trim().toUpperCase();
    if (rsiValue !== null && rsiValue >= 0 && rsiValue <= 100 &&
        volumeValue !== null && volumeValue >= 0 && emaDistance !== null && emaDistance >= 0) {
      let trendQuality = 0;
      let trendValid = true;
      if (trend === 'BULL') trendQuality = side === 'BUY' ? 1 : -1;
      else if (trend === 'BEAR') trendQuality = side === 'SELL' ? 1 : -1;
      else if (trend !== 'FLAT' && trend !== '') {
        const trendNumber = finite(row.trendQuality ?? row.trend_score);
        if (trendNumber === null) trendValid = false;
        else trendQuality = side === 'BUY' ? trendNumber : -trendNumber;
      }
      if (trendValid) {
        features = {
          rsi: side === 'SELL' ? 100 - rsiValue : rsiValue,
          trend: trendQuality, volume: volumeValue, ema: -Math.abs(emaDistance)
        };
      }
    }
  }
  if (rawScore === null && features === null) return null;
  return { symbol, rawScore, features };
}
function populationMeanStd(values) {
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length;
  return { mean, stddev: Math.sqrt(variance) };
}

/**
 * Calibrate raw scores with a bounded cross-sectional feature adjustment.
 * Feature context can move the raw score by at most ten points.
 */
export function calculateNormalizedScores(universe) {
  if (!Array.isArray(universe) || universe.length === 0) return new Map();
  const rows = universe.map(normalizedFeatures).filter(Boolean);
  if (!rows.length) return new Map();
  const featureRows = rows.filter(row => row.features);
  const featureScores = new Map();
  if (featureRows.length >= 2) {
    const components = ['rsi', 'trend', 'volume', 'ema'];
    const means = {}, standardDeviations = {};
    for (const component of components) {
      const values = featureRows.map(row => row.features[component]);
      const stats = populationMeanStd(values);
      means[component] = stats.mean;
      standardDeviations[component] = stats.stddev;
    }
    for (const row of featureRows) {
      const z = {};
      for (const component of components) {
        const stddev = standardDeviations[component], value = row.features[component];
        z[component] = stddev > 0 ? (value - means[component]) / stddev : 0;
      }
      const combined = (z.rsi * 0.2) + (z.trend * 0.3) + (z.volume * 0.25) + (z.ema * 0.25);
      const score = 100 / (1 + Math.exp(-combined * 1.5));
      if (Number.isFinite(score)) featureScores.set(row.symbol, Math.max(0, Math.min(100, score)));
    }
  }
  const scores = new Map();
  for (const row of rows) {
    const featureScore = featureScores.get(row.symbol);
    let score = null;
    if (row.rawScore !== null) {
      // A maximum +/-10 point adjustment guarantees raw scores >=90 stay >=80.
      score = featureScore === undefined ? row.rawScore : row.rawScore + ((featureScore - 50) * 0.2);
    } else if (featureScore !== undefined) score = featureScore;
    if (Number.isFinite(score)) scores.set(row.symbol, Number(Math.max(0, Math.min(100, score)).toFixed(4)));
  }
  return scores;
}
export function calculateNormalizedScore(symbol, universe) {
  const targetSymbol = String(
    typeof symbol === 'object' && symbol !== null ? symbol.symbol : symbol || ''
  ).trim().toUpperCase();
  if (!targetSymbol) return null;
  const scores = calculateNormalizedScores(universe);
  return scores.has(targetSymbol) ? scores.get(targetSymbol) : null;
}

export function closed(candles) {
  return Array.isArray(candles) && candles.length > 2 ? candles.slice(0, -1) : [];
}
export function ema(candles, period) {
  const a = closed(candles).map(c => n(c.close));
  if (a.length < period) return 0;
  const k = 2 / (period + 1);
  let e = a[0];
  for (let i = 1; i < a.length; i++) e = a[i] * k + e * (1 - k);
  return e;
}
export function rsi(candles, period = 14) {
  const a = closed(candles);
  if (a.length < period + 1) return 50;
  let gain = 0, loss = 0;
  for (let i = a.length - period; i < a.length; i++) {
    const d = n(a[i].close) - n(a[i - 1].close);
    if (d > 0) gain += d; else loss -= d;
  }
  if (!loss) return gain ? 100 : 50;
  return 100 - 100 / (1 + gain / loss);
}
export function atr(candles, period = 14) {
  const a = closed(candles);
  if (a.length < period + 1) return 0;
  let total = 0;
  for (let i = a.length - period; i < a.length; i++) {
    const h = n(a[i].high), l = n(a[i].low), pc = n(a[i - 1].close);
    total += Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
  }
  return total / period;
}
export function vwap(candles, period = 20) {
  const a = closed(candles).slice(-period);
  let pv = 0, vol = 0;
  for (const c of a) {
    const v = n(c.volume);
    pv += ((n(c.high) + n(c.low) + n(c.close)) / 3) * v;
    vol += v;
  }
  return vol ? pv / vol : n(a.at(-1)?.close);
}
export function volumeRatio(candles, period = 20) {
  const a = closed(candles);
  if (a.length < period + 1) return 0;
  const current = n(a.at(-1)?.volume);
  const base = a.slice(-period - 1, -1).reduce((s, c) => s + n(c.volume), 0) / period;
  return base ? current / base : 0;
}
function expiryFromOptionSymbol(symbol, underlying) {
  const m = String(symbol || '').match(/^[CP]-[A-Z0-9]+-[0-9.]+-(\d{6})$/);
  if (!m) return 0;
  const dd = Number(m[1].slice(0, 2));
  const mm = Number(m[1].slice(2, 4));
  const yy = Number(m[1].slice(4, 6));
  const year = 2000 + yy;
  // Delta India settles BTC/ETH options at 12:00 UTC and Gold (XAUT)
  // options at 16:00 UTC. Use the exchange's settlement convention when
  // calculating DTE so Gold is not treated as if it expires four hours early.
  const asset = String(underlying || String(symbol || '').split('-')[1] || '').toUpperCase();
  const settlementHourUtc = asset === 'XAUT' ? 16 : 12;
  const ts = Date.UTC(year, Math.max(0, mm - 1), dd, settlementHourUtc, 0, 0);
  return Number.isFinite(ts) ? ts : 0;
}

function optionStrikeFromSymbol(symbol) {
  const m = String(symbol || '').match(/^[CP]-[A-Z0-9]+-([0-9.]+)-\d{6}$/);
  return m ? n(m[1]) : 0;
}

function optionTypeFromTicker(ticker) {
  const t = String(ticker?.contract_type || '').toLowerCase();
  if (t === 'call_options') return 'CALL';
  if (t === 'put_options') return 'PUT';
  const s = String(ticker?.symbol || '').toUpperCase();
  return s.startsWith('C-') ? 'CALL' : s.startsWith('P-') ? 'PUT' : '';
}

function optionGreeks(ticker) {
  const g = ticker?.greeks && typeof ticker.greeks === 'object' ? ticker.greeks : {};
  return {
    delta: optionalNumber(g.delta ?? ticker.delta),
    gamma: n(g.gamma ?? ticker.gamma),
    theta: n(g.theta ?? ticker.theta),
    vega: n(g.vega ?? ticker.vega),
    rho: n(g.rho ?? ticker.rho)
  };
}

export function analyseOption(ticker, underlying, strategy, cfg = {}) {
  const symbol = String(ticker?.symbol || '').toUpperCase();
  const optionType = optionTypeFromTicker(ticker);
  const strike = optionStrikeFromSymbol(symbol);
  const underlyingAsset = String(underlying?.symbol || '').toUpperCase().replace(/USD$/, '');
  const expiryMs = expiryFromOptionSymbol(symbol, underlyingAsset);
  const dte = expiryMs > 0 ? (expiryMs - Date.now()) / 86400000 : 0;
  const mark = n(ticker?.mark_price || ticker?.close);
  const bid = n(ticker?.quotes?.best_bid ?? ticker?.best_bid ?? ticker?.bid);
  const ask = n(ticker?.quotes?.best_ask ?? ticker?.best_ask ?? ticker?.ask);
  const spreadPct = bid > 0 && ask > 0 ? (ask - bid) / ((ask + bid) / 2) * 100 : 99;
  const marketMetrics = normalizeDeltaOptionTicker(ticker);
  const oi = n(marketMetrics.oi);
  const volume = n(marketMetrics.volume);
  const oiValueUsd = optionalNumber(marketMetrics.oi_value_usd);
  const volumeUsd = optionalNumber(marketMetrics.turnover_usd);
  const greeks = optionGreeks(ticker);
  const delta = Math.abs(greeks.delta ?? 0);
  // Never allow strategy settings or Demo tuning to propose a contract with less than two full days to expiry.
  const minDte = Math.max(2, n(cfg.minDays) || 2);
  const maxDte = Math.max(minDte, n(cfg.maxDays) || 14);
  const minOi = Math.max(0, n(cfg.minOi) || 50);
  const minVol = Math.max(0, n(cfg.minVolume) || 1);
  const maxSpread = Math.max(0.1, n(cfg.maxSpreadPct) || 1.5);
  const isBuy = strategy === 'OPTIONS_BUY';
  const underlyingBuy = String(underlying?.side || '').toUpperCase() === 'BUY';
  const targetType = isBuy ? (underlyingBuy ? 'CALL' : 'PUT') : (underlyingBuy ? 'PUT' : 'CALL');
  const deltaMin = isBuy ? (n(cfg.buyMinDelta) || 0.45) : 0.10;
  const deltaMax = isBuy ? (n(cfg.buyMaxDelta) || 0.65) : 0.20;
  const underlyingScoreMin = n(cfg.scoreMin || 70);
  // The scanner's raw score is intentionally retained for diagnostics only.
  // Entry qualification must use the normalized score that controls the
  // underlying CONFIRMED stage; comparing the raw local score can mislabel a
  // 50-point normalized SETUP as a 100-point confirmed underlying.
  const underlyingNormalizedScore = optionalNumber(
    underlying?.normalizedScore ?? underlying?.details?.normalizedScore
  );
  const underlyingRawScore = optionalNumber(underlying?.score);
  const underlyingStage = String(underlying?.stage || '').trim().toUpperCase();
  const underlyingStageConfirmed = underlyingStage === 'CONFIRMED';
  const underlyingScoreOk = underlyingNormalizedScore !== null &&
    underlyingNormalizedScore >= underlyingScoreMin;
  const underlyingOk = underlyingStageConfirmed && underlyingScoreOk;
  const directionOk = !!underlying?.side && optionType === targetType;
  const deltaOk = greeks.delta !== null && delta >= deltaMin && delta <= deltaMax;
  const dteOk = dte >= 0.5 && dte >= minDte && dte <= maxDte;
  const liqOk = mark > 0 && bid > 0 && ask > 0 && spreadPct <= maxSpread && oi >= minOi && volume >= minVol;
  const marketRegime = String(cfg.marketRegime || 'UNKNOWN').trim().toUpperCase();
  const regimeBased = cfg.regimeBased === true;
  const regimeOk = !regimeBased || marketRegime === (isBuy ? 'TRENDING' : 'SIDEWAYS');
  const ivRank = normalizeIvRank(ticker);
  const ivRankDecision = evaluateIvRank(strategy, ivRank);
  const ivRankOk = ivRankDecision.allowed;
  const antiChaseOk = Math.abs(n(underlying?.change)) <= (isBuy ? 12 : 8);
  const noExpiryRisk = dte >= minDte;
  const score = Math.min(100, Math.round(
    (underlyingOk ? 30 : Math.min(n(underlyingNormalizedScore) / 80, 1) * 30) +
    (directionOk ? 15 : 0) +
    (deltaOk ? 15 : 0) +
    (liqOk ? 20 : Math.max(0, 20 - Math.min(spreadPct / Math.max(maxSpread, 0.1), 2) * 10)) +
    (dteOk ? 10 : 0) +
    (antiChaseOk ? 10 : 0)
  ));
  const blocked = [];
  if (!underlyingStageConfirmed) blocked.push('Underlying stage is not CONFIRMED');
  if (!underlyingScoreOk) blocked.push(
    'Underlying normalized score below ' + underlyingScoreMin + ' or unavailable'
  );
  if (!directionOk) blocked.push('Underlying direction / option type mismatch');
  if (!deltaOk) blocked.push('Delta outside target band');
  if (!dteOk) blocked.push('Expiry outside configured DTE');
  if (dte < 0.5) blocked.push('Expiry below 0.5 days; gamma risk');
  if (!liqOk) blocked.push('Option liquidity / spread / OI');
  if (!regimeOk) blocked.push('Market regime does not permit this Options strategy');
  if (!ivRankOk) blocked.push(ivRankDecision.reason);
  if (!antiChaseOk) blocked.push(isBuy ? '24h anti-chase' : 'Short-option breakout risk');
  if (!noExpiryRisk) blocked.push('Expiry risk');
  const stage = score >= 80 && blocked.length === 0 ? 'CONFIRMED' : (score >= 55 ? 'SETUP' : 'WATCH');
  const stopPct = Math.max(0.01, n(cfg.buyStopPct) || 25);
  const tp1Pct = Math.max(0.01, n(cfg.buyTp1Pct) || 30);
  const tpPct = Math.max(tp1Pct, n(cfg.buyTpPct) || 60);
  const sl = isBuy && mark > 0 ? mark * (1 - stopPct / 100) : 0;
  const tp1 = isBuy && mark > 0 ? mark * (1 + tp1Pct / 100) : 0;
  const tp = isBuy && mark > 0 ? mark * (1 + tpPct / 100) : 0;
  return {
    symbol, optionType, strike, expiryMs, dte, mark, bid, ask, spreadPct, oi, volume,
    oiValueUsd, volumeUsd, marketRegime, ivRank,
    delta: greeks.delta, gamma: greeks.gamma, theta: greeks.theta, vega: greeks.vega,
    targetType, strategy, side: isBuy ? 'BUY' : 'SELL', score, stage, blocked,
    ready: stage === 'CONFIRMED' && blocked.length === 0,
    underlyingSymbol: String(underlying?.symbol || ''),
    underlyingAsset,
    underlyingScore: underlyingNormalizedScore, underlyingRawScore,
    underlyingStage, underlyingSide: String(underlying?.side || ''),
    underlyingChange: n(underlying?.change), sl, tp1, tp
  };
}

function trendFor5m(c) {
  const candles = closed(c);
  if (candles.length < 50) return 'INSUFFICIENT_DATA';
  const e9 = ema(c, 9), e21 = ema(c, 21), e50 = ema(c, 50), p = n(candles.at(-1)?.close);
  if (![e9, e21, e50, p].every(value => Number.isFinite(value) && value > 0)) return 'INSUFFICIENT_DATA';
  if (p > e9 && e9 > e21 && e21 > e50) return 'BULL';
  if (p < e9 && e9 < e21 && e21 < e50) return 'BEAR';
  return 'FLAT';
}
function trendFor15m(c) {
  const candles = closed(c);
  if (candles.length < 50) return 'INSUFFICIENT_DATA';
  const e9 = ema(c, 9), e21 = ema(c, 21), e50 = ema(c, 50);
  if (![e9, e21, e50].every(value => Number.isFinite(value) && value > 0)) return 'INSUFFICIENT_DATA';
  if (e9 > e21 && e21 > e50) return 'BULL';
  if (e9 < e21 && e21 < e50) return 'BEAR';
  return 'FLAT';
}
function roundToTick(v, tick) {
  if (!tick || !Number.isFinite(v)) return v;
  return Math.round(v / tick) * tick;
}
export { roundToTick };
export function analyse(ticker, product, c1, c5, c15, btc5, btc15, strategy, cfg) {
  if (strategy === 'SCALPING') {
    return analyseSniperScalping({ ticker, product, c1, c5, cfg, ema, closed, roundToTick });
  }
  const price = n(ticker.mark_price || ticker.close);
  const change = n(ticker.ltp_change_24h);
  const bid = n(ticker.quotes?.best_bid);
  const ask = n(ticker.quotes?.best_ask);
  const spreadPct = bid > 0 && ask > 0 ? (ask - bid) / ((ask + bid) / 2) * 100 : 99;
  const isScalping = strategy === 'SCALPING';

  // Entry indicators use the engine timeframe. Direction remains based on
  // the 5m/15m trend stack so scalping does not become a noisy 1m-only system.
  const entryCandles = isScalping ? c1 : c5;
  const closedEntry = closed(entryCandles);
  const closed5 = closed(c5);
  const closed15 = closed(c15);

  const entryE9 = ema(entryCandles, 9);
  const entryE21 = ema(entryCandles, 21);
  const entryE50 = ema(entryCandles, 50);
  const r = rsi(entryCandles);
  const entryVolume = volumeRatio(entryCandles);
  const contextVolume = volumeRatio(c5);
  // Some Delta TESTNET symbols have sparse 1m prints. Require a real volume
  // impulse on either the entry timeframe or the 5m context candle.
  const vr = Math.max(entryVolume, contextVolume);
  const entryAtr = atr(entryCandles);
  const a5 = atr(c5);
  const a15 = atr(c15);
  const vw = vwap(entryCandles);

  const t5 = trendFor5m(c5);
  const t15 = trendFor15m(c15);
  const btcT5 = trendFor5m(btc5);
  const btcT15 = trendFor15m(btc15);
  const lastEntry = closedEntry.at(-1);
  const candlesFresh = closedEntry.length >= (isScalping ? 20 : 30) &&
    closed5.length >= 50 && closed15.length >= 50;

  const bullish = cfg.relaxedTrend === true
    ? (t5 === 'BULL' || (t5 === 'FLAT' && t15 === 'BULL'))
    : (t5 === 'BULL' || (t5 === 'FLAT' && t15 === 'BULL')) && t15 !== 'BEAR';
  const bearish = cfg.relaxedTrend === true
    ? (t5 === 'BEAR' || (t5 === 'FLAT' && t15 === 'BEAR'))
    : (t5 === 'BEAR' || (t5 === 'FLAT' && t15 === 'BEAR')) && t15 !== 'BULL';

  const volumeMin = n(cfg.volumeMin || (isScalping ? 0.75 : 1.0));
  const antiChaseMax = n(cfg.antiChasePct || 15);
  const rangeMax = n(cfg.rangeAtrMax || 4.0);
  const emaMax = n(cfg.emaDistanceMax || 3.5);
  const spreadMax = n(cfg.spreadMaxPct || 0.35);
  const costGateRatio = n(cfg.costGateRatio || (isScalping ? 0.25 : 0.20));
  const btcOverrideScoreMin = n(cfg.btcOverrideScoreMin || 90);
  const btcOverrideVolumeMin = n(cfg.btcOverrideVolumeMin || 1.5);
  const pullbackAllowanceAtr = n(cfg.pullbackAllowanceAtr || (isScalping ? 1.50 : 1.00));

  const entryRoom = entryAtr > 0 ? pullbackAllowanceAtr * entryAtr : 0;
  let side = '';
  if (bullish && price > 0 && (entryE21 <= 0 || price >= entryE21 - entryRoom)) side = 'BUY';
  if (bearish && price > 0 && (entryE21 <= 0 || price <= entryE21 + entryRoom)) side = 'SELL';

  const antiChase = side === 'BUY'
    ? change <= antiChaseMax
    : side === 'SELL'
      ? change >= -antiChaseMax
      : true;

  // BTC only vetoes a setup when both confirmation frames agree against it.
  // A FLAT/mixed BTC regime is treated as neutral rather than a hard blocker.
  const btcStronglyOpposed = side === 'BUY'
    ? btcT5 === 'BEAR' && btcT15 === 'BEAR'
    : side === 'SELL'
      ? btcT5 === 'BULL' && btcT15 === 'BULL'
      : false;
  const btcOk = !btcStronglyOpposed;

  const vwapTolerance = Math.max(
    entryAtr > 0 ? entryAtr * (isScalping ? 0.35 : 0.25) : 0,
    price > 0 ? price * (isScalping ? 0.0025 : 0.0020) : 0
  );
  const rsiOk = side === 'BUY'
    ? (isScalping
      ? r >= 40 && r <= 80 && (vw <= 0 || price >= vw - vwapTolerance)
      : r >= 45 && r <= 80)
    : side === 'SELL'
      ? (isScalping
        ? r >= 20 && r <= 60 && (vw <= 0 || price <= vw + vwapTolerance)
        : r >= 20 && r <= 55)
      : false;

  const rangeAtr = entryAtr > 0 && lastEntry
    ? Math.abs(n(lastEntry.high) - n(lastEntry.low)) / entryAtr
    : 99;
  const emaDistanceAtr = entryAtr > 0 && entryE21 > 0
    ? Math.abs(price - entryE21) / entryAtr
    : 99;

  const stopMin = resolveMinimumStopDistancePct(cfg.minStopPct || (isScalping ? 0.75 : 0.95)) / 100;
  const atrStopPct = entryAtr > 0 ? 1.25 * entryAtr / Math.max(price, 1) : 0;
  const marketCostPct = Math.max(0, 2 * n(product.taker_commission_rate) + spreadPct / 100);
  const costFloorStopPct = costGateRatio > 0 ? marketCostPct / costGateRatio : 0;
  const stopPct = Math.max(stopMin, atrStopPct, costFloorStopPct);

  const rawSl = side === 'BUY'
    ? price * (1 - stopPct)
    : side === 'SELL'
      ? price * (1 + stopPct)
      : 0;
  const tick = n(product.tick_size);
  const sl = side ? roundStopLossAwayFromEntry(rawSl, tick, side) : 0;
  const riskDistance = side ? Math.abs(price - sl) : 0;
  const tp1 = side === 'BUY'
    ? roundToTick(price + riskDistance, tick)
    : side === 'SELL'
      ? roundToTick(price - riskDistance, tick)
      : 0;
  const rr = n(cfg.rr || 2.0);
  const tp = side === 'BUY'
    ? roundToTick(price + riskDistance * rr, tick)
    : side === 'SELL'
      ? roundToTick(price - riskDistance * rr, tick)
      : 0;

  const fee = n(product.taker_commission_rate);
  const feeRiskRatio = riskDistance > 0
    ? (2 * fee * price + spreadPct / 100 * price) / riskDistance
    : 99;

  const trendAligned = bullish || bearish;
  const localScore = Math.round(
    (trendAligned ? 20 : 0) +
    (t5 === t15 && t5 !== 'FLAT' ? 20 : trendAligned ? 10 : 0) +
    (vr >= volumeMin ? 15 : Math.min(vr / Math.max(volumeMin, 0.01), 1) * 15) +
    (rsiOk ? 15 : 0) +
    (emaDistanceAtr <= emaMax ? 10 : 0) +
    (rangeAtr <= rangeMax ? 5 : 0) +
    (antiChase ? 5 : 0) +
    (spreadPct <= spreadMax ? 5 : 0)
  );
  const score = Math.min(100, localScore + (btcOk ? 5 : 0));

  // TESTNET-only sparse-volume fallback: requires a strong local setup and
  // keeps spread/anti-chase/RSI/BTC protections intact. Production execution
  // is structurally disabled by server/config.js.
  const volumeFallback =
    !!side &&
    vr < volumeMin &&
    localScore >= 85 &&
    spreadPct <= 0.20 &&
    antiChase &&
    rsiOk &&
    !btcStronglyOpposed;

  const volumeQualified = vr >= volumeMin || volumeFallback;

  const btcRegimeOverride =
    !!side &&
    btcStronglyOpposed &&
    localScore >= btcOverrideScoreMin &&
    t5 === t15 &&
    t5 !== 'FLAT' &&
    vr >= btcOverrideVolumeMin &&
    rsiOk &&
    antiChase &&
    rangeAtr <= rangeMax &&
    emaDistanceAtr <= emaMax &&
    spreadPct <= spreadMax &&
    feeRiskRatio <= costGateRatio &&
    !!price && !!riskDistance && !!sl;

  const normalizedScore = Number(cfg?.normalizedScore);
  const normalizedScoreMin = Math.max(60, Math.min(80, n(cfg.normalizedScoreMin) || 80));
  const normalizedScorePass =
    Number.isFinite(normalizedScore) && normalizedScore >= normalizedScoreMin;

  const hardReady =
    !!side &&
    candlesFresh === true &&
    closed15.length >= 50 &&
    normalizedScorePass &&
    !!price &&
    !!riskDistance &&
    !!sl &&
    volumeQualified &&
    rsiOk &&
    antiChase &&
    rangeAtr <= rangeMax &&
    emaDistanceAtr <= emaMax &&
    (btcOk || btcRegimeOverride) &&
    spreadPct <= spreadMax &&
    feeRiskRatio <= costGateRatio;

  const stage = hardReady ? 'CONFIRMED' : (score >= 45 || side ? 'SETUP' : 'WATCH');
  const blocked = [];

  if (t5 === 'INSUFFICIENT_DATA' || t15 === 'INSUFFICIENT_DATA') {
    blocked.push('INSUFFICIENT_DATA: EMA50 warmup requires at least 50 closed candles');
  }
  if (!side) {
    blocked.push('No directional trigger');
  } else {
    if (!normalizedScorePass) {
      blocked.push('Normalized score below ' + normalizedScoreMin + ' or unavailable');
    }
    if (!rsiOk) blocked.push('RSI/VWAP');
    if (vr < volumeMin && !volumeFallback) blocked.push('Volume spike < ' + volumeMin.toFixed(2) + 'x');
    if (!antiChase) blocked.push('24h anti-chase');
    if (rangeAtr > rangeMax) blocked.push('Entry candle range > ' + rangeMax.toFixed(2) + 'x ATR');
    if (emaDistanceAtr > emaMax) blocked.push('Price > ' + emaMax.toFixed(2) + 'x ATR from entry EMA21');
    if (!btcOk && !btcRegimeOverride) blocked.push('BTC regime');
    if (spreadPct > spreadMax) blocked.push('Spread > ' + spreadMax.toFixed(2) + '%');
    if (feeRiskRatio > costGateRatio) blocked.push('Fee + spread > allowed 1R cost');
    if (!price || !riskDistance || !sl) blocked.push('Invalid price/stop');
  }

  const rawCandleTs = Number(closedEntry.at(-1)?.time ?? closedEntry.at(-1)?.timestamp ?? closedEntry.at(-1)?.t ?? 0);
  const signalCandleTs = rawCandleTs > 1e12
    ? Math.floor(rawCandleTs / 60000)
    : rawCandleTs > 1e9
      ? Math.floor(rawCandleTs / 60)
      : 0;

  const supportWindow = closed5.slice(-20).map(c => n(c.low)).filter(v => v > 0);
  const resistanceWindow = closed5.slice(-20).map(c => n(c.high)).filter(v => v > 0);

  return {
    symbol: ticker.symbol,
    // productId is the Testnet execution ID; marketDataProductId is the
    // public scanner ID used by dd_signals and dd_signal_cache.
    productId: product.id,
    marketDataProductId: n(product.marketDataProductId ?? product.id) || null,
    price, change,
    executionProductAvailable: product.executionProductAvailable !== false,
    turnover: n(ticker.turnover_usd || ticker.turnover),
    signalCandleTs, spreadPct, side, stage, score,
    volumeSpike: vr, entryVolumeSpike: entryVolume, contextVolumeSpike: contextVolume,
    rsi: r, trend: t5, confirmTrend: t15, btcTrend: btcT5, btcConfirmTrend: btcT15,
    ema21: entryE21, ema9: entryE9, ema50: entryE50,
    atrEntry: entryAtr, atr5: a5, atr15: a15, vwap: vw,
    rangeAtr, emaDistanceAtr, pullbackAllowanceAtr,
    stopPct, costFloorStopPct, sl, tp1, tp,
    support: supportWindow.length ? Math.min(...supportWindow) : 0,
    resistance: resistanceWindow.length ? Math.max(...resistanceWindow) : 0,
    takerFee: fee, makerFee: n(product.maker_commission_rate),
    feeRiskRatio, costGateRatio, localScore,
    btcRegimeOverride: !!btcRegimeOverride,
    btcStronglyOpposed,
    btcOverrideScoreMin, btcOverrideVolumeMin,
    contractValue: n(product.contract_value), tickSize: tick,
    notionalType: product.notional_type, maxLeverageNotional: n(product.max_leverage_notional),
    blocked, ready: hardReady,
    candlesFresh
  };
}
