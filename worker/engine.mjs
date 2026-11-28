import crypto from 'node:crypto';
import WebSocket from 'ws';
import { CONFIG } from '../server/config.js';
import { DeltaAdapter } from './delta-adapter.mjs';
import { analyse, analyseOption, trimDetails, atr as calculateAtr, calculateNormalizedScores } from './strategy.mjs';
import { calculateLongOptionSizing, normalizeDeltaOptionTicker, parseDeltaOptionSymbol, selectOptionContractsForScan } from './execution/delta-options-policy.mjs';
import * as db from '../server/db.js';
import { SIGNAL_RESERVATION_TTL_MS, TradetronBridge, withSignalReservations } from '../server/tradetron.js';
import { buildTradetronPnlHistoryRows, TradetronDeveloperApi } from '../server/tradetron-developer-api.mjs';
import { buildTradetronSnapshotRiskState, TRADETRON_SNAPSHOT_MAX_AGE_MS } from '../src/tradetron-position-sync.js';
import { indiaDateKey } from '../src/date-utils.js';
import { createGridState, evaluateGridTick, setGridVerifiedPool } from './grid-strategy.mjs';
import { screenGridMarket } from '../shared/grid-market-screener.js';
import { selectActionableSignalRows, selectChangedSignalRows, selectInactiveSignalCacheKeys, marketMetadataFingerprint } from './minimal-persistence-policy.mjs';

import { CANDLE_WARMUP_BATCH_SIZE, CANDLE_WARMUP_RETRY_MS, CANDLE_TESTNET_WARMUP_BATCH_SIZE, CANDLE_TESTNET_WARMUP_CONCURRENCY, CANDLE_TESTNET_WARMUP_RETRY_MS, planCandleWarmup } from './candle-warmup.mjs';
import { MIN_RAW_CANDLES_FOR_ATR, mergeCandleUpdate, normalizeCandleBatch, normalizeEpochSeconds, candleMaxAgeIntervals } from './candle-normalization.mjs';
import { detectAtrSpike, replaceOutlierCandleWithPrevious } from './atr-spike-guard.mjs';
import { shouldEmitThrottledLog, websocketReconnectDelay, WS_ERROR_LOG_COOLDOWN_MS } from './ws-resilience.mjs';
import { shouldRefreshGridCandle, resolveCandleRetryAfterMs } from './candle-refresh-policy.mjs';
import {
  isOptionsExecutionAllowed,
  OPTIONS_EXECUTION_LOCK_REASON,
  getOptionsDatabaseExecutionGate,
  getOptionsExecutionMode,
  getOptionsManualTestOverrideGate,
  OPTIONS_DATABASE_EXECUTION_LOCK_REASON
} from './options-execution-lock.mjs';
import { countOptionProductsByUnderlying } from './options-cache-snapshot.mjs';
import { detectOptionsMarketRegime } from './options-regime-strategy.mjs';
import { selectOptionsUnderlyingSignal } from './options-underlying-confirmation.mjs';
import { calculateIvMetricsFromSummary, extractCurrentImpliedVolatility } from './options-iv-rank.mjs';
import { buildIvHistoryGroup, ivHistoryGroupKey } from './options-iv-grouping.mjs';
import { clearIvRetryFailure, isIvGroupMetricsCacheFresh, isIvRetryReady, markIvHistoryObservationsPersisted, recordIvRetryFailure, selectDueIvHistoryObservations } from './iv-history-write-policy.mjs';
import { selectBestOptionCandidates } from './options-candidate-selection.mjs';
import { classifyTradetronSignalFailure, sanitizeTradetronFailureDetail } from './signal-failure-diagnostics.mjs';
import { gateBTCRegime } from '../src/indicators/risk-gates.mjs';
import { buildApiDerivedTrackingPlan, strategyForDerivedTrade } from './tradetron-derived-trades.mjs';
import { deltaExecutor } from './execution/delta-executor.mjs';
import { createGuardedAuto } from './execution/guarded-auto.mjs';
import { closeTrackedPosition, parseEnrolledPositionIds, resolveExitLifecycleBoundary, runAutomaticPositionExitCycle } from './execution/exit-lifecycle.mjs';
import { projectCanonicalDeltaBrackets } from './execution/delta-position-projection.mjs';
import { resolveBracketChildOrderIds } from './execution/bracket-child-order-ids.mjs';
import { resolveInitialPositionRisk, calculateFavorableTrailingStop } from './execution/momentum-trailing-stop.mjs';
import { manageDeltaTestnetMultiGrid } from './execution/delta-multi-grid-engine.mjs';
import { calculateAutoGridRange, calculateAtrGridRange, hasGridAutoRangeExposure, isAutoGridRangeRefreshDue, isGridAtrSnapshotRefreshRequired, selectLatestCompletedDailyCandle, utcDayKey } from '../shared/grid-auto-range.js';
import { assertDirectDeltaExecutionMode, getExecutionRouteBlockReason, DELTA_TESTNET_FUTURES_ALLOWLIST, isAllowedDeltaTestnetFutureSymbol, isEligibleDeltaTestnetPerpetualProduct, isMarketTickFresh, canStartWorkerInExecutionProfile } from './execution/execution-route-policy.mjs';
import { canExecuteDeltaTestnetOrders, checkDeltaTestnetPrivateApi, isPrivateApiConnectivityError } from './execution/testnet-private-api-health.mjs';
import { normalizeStrategyPositionKey } from '../shared/strategy-position-limits.js';
import { loadStrategyPositionCapSnapshot } from './strategy-position-cap-snapshot.mjs';
import { DEFAULT_CANDLE_CACHE_SYMBOL_LIMIT, pruneCandleCacheState, resolveCandleCacheSymbolLimit, selectTopCandleSymbols } from './candle-cache-policy.mjs';
import { formatMemoryLog, MEMORY_LOG_INTERVAL_MS, summarizeMemoryUsage } from './memory-monitor.mjs';
import { cleanupWebSocketListeners } from './websocket-lifecycle.mjs';
import { evaluateGlobalPositionCap, routeUnlessGlobalPositionCapBlocked } from './global-position-cap.mjs';
import { createConfirmedSignalTelegramNotifier } from './telegram-alerts.mjs';
import { createLeaseManager, getLeaseTtlSeconds } from './lease-manager.mjs';
import { resolveSignalCandleMinute } from '../shared/signal-candle-minute.js';
import { buildAdaptiveVolatilityShadowObservation, getAdaptiveVolatilityImpulse, inferAdaptiveVolatilityShadowSide, processAdaptiveVolatilityShadowCycle } from './adaptive-volatility-shadow.mjs';
import { recordPaperOptionEntry, refreshPaperOptionTrades } from './paper-options-ledger.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const n = v => Number.isFinite(+v) ? +v : 0;
const iso = () => new Date().toISOString();
const today = () => indiaDateKey(new Date());
const sideExit = side => side === 'BUY' ? 'sell' : 'buy';
const clientId = (prefix, symbol) => (prefix + '-' + symbol.slice(0, 12) + '-' + Date.now().toString(36)).slice(0, 32);
const roundDown = (v, step) => {
  const s = Math.max(1, n(step) || 1);
  return Math.floor(v / s) * s;
};
const roundTick = (v, tick) => tick > 0 ? Math.round(v / tick) * tick : v;
const emaValue = (values, period) => {
  if (!Array.isArray(values) || values.length < period) return null;
  const alpha = 2 / (period + 1);
  let value = values.slice(0, period).reduce((sum, item) => sum + Number(item), 0) / period;
  for (let index = period; index < values.length; index += 1) value = Number(values[index]) * alpha + value * (1 - alpha);
  return Number.isFinite(value) ? value : null;
};
const hourlyTrendForCandles = candles => {
  const rows = (Array.isArray(candles) ? candles : []).filter(row => Number(row?.close) > 0).slice(0, -1);
  if (rows.length < 200) return { trend: 'UNKNOWN', ema50: null, ema200: null, candles: rows.length };
  const closes = rows.map(row => Number(row.close));
  const ema50 = emaValue(closes, 50), ema200 = emaValue(closes, 200);
  return { trend: ema50 > ema200 ? 'BULL' : ema50 < ema200 ? 'BEAR' : 'FLAT', ema50, ema200, candles: rows.length };
};
const isDemoTestnetTuning = CONFIG.environment === 'TESTNET' &&
  CONFIG.deltaExecutionMode === 'testnet' && CONFIG.directDeltaExecutionEnabled === true;
const applyHourlyTrendGate = (signal, trend) => {
  if (!signal || !signal.side || isDemoTestnetTuning) return signal;
  const allowed = trend?.trend === 'BULL' ? signal.side === 'BUY' : trend?.trend === 'BEAR' ? signal.side === 'SELL' : false;
  if (!allowed) {
    signal.blocked = Array.isArray(signal.blocked) ? signal.blocked : [];
    signal.blocked.push('1h EMA50/EMA200 trend filter: ' + (trend?.trend || 'UNKNOWN'));
    signal.ready = false;
    if (signal.stage === 'CONFIRMED') signal.stage = 'SETUP';
    signal.hourlyTrendBlocked = true;
  }
  signal.hourlyTrend = trend?.trend || 'UNKNOWN';
  signal.hourlyEma50 = trend?.ema50 ?? null;
  signal.hourlyEma200 = trend?.ema200 ?? null;
  signal.hourlyCandles = Number(trend?.candles) || 0;
  signal.hourlyTrendBlocked = !allowed;
  return signal;
};
const applyStrictVolumeGate = signal => {
  if (!signal || !signal.side || isDemoTestnetTuning) return signal;
  if (!(Number(signal.volumeSpike) > 1.5)) {
    signal.blocked = Array.isArray(signal.blocked) ? signal.blocked : [];
    signal.blocked.push('Strict volume filter: volume must be > 1.5x');
    signal.ready = false;
    if (signal.stage === 'CONFIRMED') signal.stage = 'SETUP';
    signal.strictVolumeBlocked = true;
  }
  return signal;
};

export const OPTION_UNDERLYINGS = Object.freeze(['BTC', 'ETH', 'XAUT']);

export function correlationGroupForSymbol(symbol) {
  const s = String(symbol || '').toUpperCase().replace(/USD$/, '');
  if (['BTC', 'ETH', 'SOL', 'BNB'].includes(s)) return 'MAJORS';
  if (['PAXG', 'XAUT'].includes(s)) return 'GOLD';
  if (['DOGE', 'SHIB', 'WIF'].includes(s)) return 'MEME';
  // Explicitly cover stock-token roots that do not end in X, including AMDBUSD.
  if (/^(AMDB|QQQX|SNDKB|TSLAX|AAPLX|AMZNX|COINX|METAX|MSFTX|NVDAX|GOOGLX|NFLXX|MSTRX)/.test(s.replace(/\s/g,''))) return 'STOCK_TOKENS';
  // Common equity-token suffixes: classify unknown listed equity tokens conservatively.
  if (/^[A-Z]{2,8}X$/.test(s) || /^(AMDB|QQQ|TSLA|AAPL|NVDA|SNDK|MSFT|AMZN|GOOGL|META|NFLX|MSTR)/.test(s)) return 'STOCK_TOKENS';
  return null;
}

export function assessCorrelatedEntry({ symbol, side, positions = [], maxSameSide = 3, aggressive = false }) {
  const wantedSide = String(side || '').toUpperCase();
  const sameSideCount = positions.filter(p => String(p.side || (Number(p.size ?? p.qty) < 0 ? 'SELL' : 'BUY')).toUpperCase() === wantedSide
    && Math.abs(Number(p.qty ?? p.size) || 0) > 0).length;
  if (sameSideCount >= maxSameSide) return { blocked: true, reason: 'MAX_SAME_SIDE_POSITIONS', sameSideCount, group: correlationGroupForSymbol(symbol) };
  if (aggressive) return { blocked: false, reason: null, sameSideCount, group: correlationGroupForSymbol(symbol) };
  const group = correlationGroupForSymbol(symbol);
  if (group) {
    const conflict = positions.find(p => correlationGroupForSymbol(p.symbol || p.product_symbol) === group
      && Math.abs(Number(p.qty ?? p.size) || 0) > 0);
    if (conflict) return { blocked: true, reason: 'CORRELATION_GROUP_LIMIT', sameSideCount, group, conflictingSymbol: String(conflict.symbol || conflict.product_symbol).toUpperCase() };
  }
  return { blocked: false, reason: null, sameSideCount, group };
}


function envBoolean(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || String(raw).trim() === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(raw).trim().toLowerCase());
}

function envInteger(name, fallback, min, max) {
  const raw = process.env[name];
  if (raw === undefined || String(raw).trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    console.warn(`[Config] Invalid ${name}; using default ${fallback}`);
    return fallback;
  }
  return parsed;
}

function hasMaintenanceDatabaseUrl() {
  return [process.env.DATABASE_URL, process.env.SUPABASE_DB_URL]
    .some(value => typeof value === 'string' && value.trim().length > 0);
}

function safeMaintenanceError(error) {
  let message = String(error?.message || error || 'Unknown maintenance error');
  if (process.env.DATABASE_URL) message = message.split(process.env.DATABASE_URL).join('[REDACTED]');
  if (process.env.SUPABASE_DB_URL) message = message.split(process.env.SUPABASE_DB_URL).join('[REDACTED]');
  return message
    .replace(/postgres(?:ql)?:\/\/[^\s"'\x60]+/gi, '[REDACTED DATABASE URL]')
    .replace(/[\r\n\t]+/g, ' ')
    .slice(0, 300);
}

const RETENTION_ENABLED = envBoolean('RETENTION_ENABLED', true);
const RETENTION_DAYS = envInteger('RETENTION_DAYS', 2, 1, 3650);
const RETENTION_BATCH_SIZE = envInteger('RETENTION_BATCH_SIZE', 5000, 1, 5000);
const DEDUP_ENABLED = envBoolean('DEDUP_ENABLED', true);
// Bound persistent analytics history for a symbol/strategy across all stage/side transitions.
// This affects historical sampling only; scan decisions, stage calculation, and routing are unchanged.
const SIGNAL_HISTORY_SAMPLE_MINUTES = envInteger('SIGNAL_HISTORY_SAMPLE_MINUTES', 120, 1, 1440);
const DEDUP_CACHE_MAX = envInteger('DEDUP_CACHE_MAX', 5000, 1, 100000);
const DISK_WARN_ROWS = envInteger('DISK_WARN_ROWS', 250000, 1, 1000000000);
const DISK_CRITICAL_ROWS = envInteger('DISK_CRITICAL_ROWS', 500000, 1, 1000000000);
const RETENTION_OLD_ROWS_TRIGGER = envInteger('RETENTION_OLD_ROWS_TRIGGER', 50000, 1, 1000000000);
// Pause bulky signal-history writes with at least 20 MiB of headroom below the 400 MiB operational target.
// Keep the configured value capped even if the deployment still defines an older 430 MiB value.
const SIGNAL_HISTORY_PAUSE_DB_MB = envInteger('SIGNAL_HISTORY_PAUSE_DB_MB', 370, 300, 380);
const SIGNAL_HISTORY_RESUME_DB_MB = Math.max(280, SIGNAL_HISTORY_PAUSE_DB_MB - 20);
const MAINTENANCE_START_DELAY_MS = 5 * 60 * 1000;
const RETENTION_INTERVAL_MS = 24 * 60 * 60 * 1000;
const DISK_MONITOR_INTERVAL_MS = 30 * 60 * 1000;
const MB_BYTES = 1024 * 1024;
const SIGNAL_RETENTION_DELETE_SQL = `
  WITH batch AS (
    SELECT id
    FROM public.dd_signals
    WHERE captured_at < NOW() - ($1::int * INTERVAL '1 day')
    ORDER BY captured_at ASC
    LIMIT $2::int
  )
  DELETE FROM public.dd_signals AS target
  USING batch
  WHERE target.id = batch.id
  RETURNING target.id
`;
const ENGINE_LOG_RETENTION_DELETE_SQL = `
  WITH batch AS (
    SELECT id
    FROM public.dd_engine_logs
    WHERE created_at < NOW() - ($1::int * INTERVAL '1 day')
    ORDER BY created_at ASC
    LIMIT $2::int
  )
  DELETE FROM public.dd_engine_logs AS target
  USING batch
  WHERE target.id = batch.id
  RETURNING target.id
`;
const IV_HISTORY_RETENTION_DAYS = 30;
const OPTION_CACHE_RETENTION_DAYS = 3;
const IV_HISTORY_RETENTION_DELETE_SQL = `
  WITH batch AS (
    SELECT id
    FROM public.dd_iv_history
    WHERE observed_at < NOW() - ($1::int * INTERVAL '1 day')
    ORDER BY observed_at ASC
    LIMIT $2::int
  )
  DELETE FROM public.dd_iv_history AS target
  USING batch
  WHERE target.id = batch.id
  RETURNING target.id
`;
const OPTION_CACHE_RETENTION_DELETE_SQL = `
  WITH batch AS (
    SELECT ctid
    FROM public.dd_option_cache
    WHERE cached_at < NOW() - ($1::int * INTERVAL '1 day')
    ORDER BY cached_at ASC
    LIMIT $2::int
  )
  DELETE FROM public.dd_option_cache AS target
  USING batch
  WHERE target.ctid = batch.ctid
  RETURNING target.cache_key
`;

export function duplicatePositionBlocker(openPositions, symbol, requestedSide = null) {
  const selected = String(symbol || '').toUpperCase();
  const wanted = String(requestedSide || '').toUpperCase();
  const conflict = (Array.isArray(openPositions) ? openPositions : []).find(position =>
    String(position?.symbol || '').toUpperCase() === selected && n(position?.qty) > 0
  );
  if (!conflict) return '';
  const existingSide = String(conflict?.side || (Number(conflict?.size) < 0 ? 'SELL' : 'BUY')).toUpperCase();
  // Opposite-side exposure is eligible only for the explicit close-confirm-recheck
  // reversal sequence in openTrade(); same-side duplicates remain blocked.
  if (['BUY', 'SELL'].includes(wanted) && ['BUY', 'SELL'].includes(existingSide) && wanted !== existingSide) return '';
  return 'Duplicate symbol';
}

export function tradetronRouteBlocker({ signalOnly, bridgeEnabled, strategy, signal, bridge }) {
  const engine = String(strategy || '').toUpperCase();
  if (!signalOnly || !['MOMENTUM', 'SCALPING'].includes(engine)) return '';
  if (String(signal?.stage || '').toUpperCase() !== 'CONFIRMED' || !signal?.side) return '';
  if (bridgeEnabled && bridge && typeof bridge.isConfigured === 'function' && bridge.isConfigured()) return '';
  return 'Tradetron route unavailable: ' + String(signal?.symbol || '').toUpperCase();
}

const cleanPrice = v => {
  const x = n(v);
  if (!(x > 0)) return String(v);
  return x.toFixed(12).replace(/0+$/, '').replace(/\.$/, '');
};

export class DeltaEngine {
  constructor() {
    this.adapter = new DeltaAdapter();
    this.guardedAuto = createGuardedAuto({ database: db, executor: deltaExecutor, env: process.env, log: (level, message, details) => this.log(level, message, details) });
    console.log('[GuardedAuto] module loaded; strategies=MOMENTUM,SCALPING; symbols=XAUTUSD,PAXGUSD; globalPositionCap=1; signalStage=CONFIRMED_ONLY');
    this.guardedEstopInFlight = null;
    this.guardedEstopCompleted = false;
    this.tradetron = new TradetronBridge();
    this.tradetronDeveloperApi = new TradetronDeveloperApi();
    this.lastTradetronDeveloperSyncAt = 0;
    this.lastTradetronDeveloperPnlCleanupAt = 0;
    this.lastTradetronSnapshotRiskState = null;
    this.lastTradetronSnapshotRiskStateAt = 0;
    this.tradetronSnapshotRiskStateInFlight = null;
    this.lastTradetronEntrySafetyLogAt = 0;
    this.lastGridEntrySafety = null;
    this.lastGridTestnetSkipLogAt = 0;
    this.lastTestnetExecutionLockLogAt = 0;
    this.lastSignalReservationExpiryAt = 0;
    this.tradetronDeveloperSyncInFlight = null;
    this.tradetronDeveloperApiStatus = CONFIG.tradetronDeveloperApiKey ? 'WAITING_FOR_FIRST_SYNC' : 'NOT_CONFIGURED';
    this.tradetronOptions = new TradetronBridge({ enabled: CONFIG.tradetronOptionsBridgeEnabled, authToken: CONFIG.tradetronOptionsAuthToken });
    this.tradetronRouteBridges = new Map((CONFIG.tradetronBridgeRoutes || []).map(route => [
      route.id,
      new TradetronBridge({ enabled: CONFIG.tradetronBridgeEnabled, authToken: route.authToken, supportedSymbols: route.symbols })
    ]));
    this.unsupportedBridgeWarnings = new Set();
    this.leaseId = crypto.randomUUID();
    this.leaseManager = createLeaseManager({
      leaseId: this.leaseId,
      workerId: CONFIG.workerId,
      ttlSeconds: getLeaseTtlSeconds(),
      renewEveryMs: 15_000,
      acquireFn: async ({ leaseId, workerId, ttlSeconds }) => {
        const result = await db.rpc('acquire_dd_lease', {
          p_lease_id: leaseId,
          p_worker_id: workerId,
          p_ttl_seconds: ttlSeconds
        });
        return Array.isArray(result)
          ? result.some(value => value === true || value?.acquire_dd_lease === true)
          : result === true;
      },
      renewFn: async ({ leaseId, workerId, ttlSeconds }) => {
        const result = await db.rpc('acquire_dd_lease', {
          p_lease_id: leaseId,
          p_worker_id: workerId,
          p_ttl_seconds: ttlSeconds
        });
        return Array.isArray(result)
          ? result.some(value => value === true || value?.acquire_dd_lease === true)
          : result === true;
      },
      releaseFn: async ({ leaseId }) => {
        const result = await db.rpc('release_dd_lease', { p_lease_id: leaseId });
        return Array.isArray(result)
          ? result.some(value => value === true || value?.release_dd_lease === true)
          : result === true;
      },
      onError: async error => {
        await this.log('ERROR', 'Trading lease manager operation failed', {
          workerId: CONFIG.workerId,
          leaseTtlSeconds: this.leaseManager?.ttlSeconds ?? null,
          leaseHeld: this.leaseManager?.isHeld ?? false,
          error: String(error?.message || error).slice(0, 240)
        });
      },
      onLeaseLost: async error => {
        this.running = false;
        await this.log('ERROR', 'Trading lease ownership lost; worker stopped its scan loop', {
          workerId: CONFIG.workerId,
          leaseTtlSeconds: this.leaseManager?.ttlSeconds ?? null,
          error: String(error?.message || error).slice(0, 240)
        });
      }
    });
    this.startedAt = Date.now();
    this.lastTickAt = 0;
    this.lastTickerFetch = 0;
    this.lastUniverseRefresh = 0;
    this.lastCandleRefresh = 0;
    this.lastAnalysis = 0;
    this.lastReconcile = 0;
    this.lastAccount = 0;
    this.lastGridCandleRefresh = 0;
    this.gridAtrSnapshotInitialized = false;
    this.gridCandleSymbol = '';
    this.gridCandleRefreshBySymbol = new Map();
    this.gridCandleRetryAfterBySymbol = new Map();
    this.lastGridTestnetDiagnostics = null;
    this.testnetGridDiagnosticState = createGridState();
    this.lastOptionsTestnetDiagnostics = null;
    this.lastSignals = [];
    this.lastOptionSignals = [];
    this.signalCacheFingerprints = new Map();
    this.optionCacheFingerprints = new Map();
    this.marketCacheFingerprints = new Map();
    this.optionTickerMap = new Map();
    this.optionsRegimeCandleCache = new Map();
    this.optionProductMap = new Map();
    this.lastOptionProductFetch = 0;
    this.lastOptionTickerFetch = 0;
    this.ivHistoryLastPersistedAt = new Map();
    this.ivHistoryWriteRetryByUnderlying = new Map();
    this.ivGroupMetricsCache = new Map();
    this.ivGroupMetricsRetryByUnderlying = new Map();
    this.tickerMap = new Map();
    this.products = [];
    this.productMap = new Map();
    this.testnetExecutionCatalogReady = false;
    this.testnetGridLockedLogEmitted = false;
    this.candles = new Map();
    this.candleCacheLimit = resolveCandleCacheSymbolLimit(process.env.CANDLE_CACHE_MAX_SYMBOLS, DEFAULT_CANDLE_CACHE_SYMBOL_LIMIT);
    this.candleCacheSymbols = new Set();
    this.lastCandleCachePruneLogAt = 0;
    this.memoryMonitorInterval = null;
    this.wsCandleSubscribedSymbols = new Set();
    this.ws = null;
    this.wsRetry = 0;
    this.wsReconnectTimer = null;
    this.wsOpenedAt = 0;
    this.wsRateLimited = false;
    this.lastWsWarningAt = 0;
    this.running = false;
    this.leaseEnforced = false;
    this.activeScanPromise = null;
    this.privateExecutionAvailable = false;
    this.lastMarketCacheWrite = 0;
    this.candleWarmCursor = 0;
    this.candleFetchAt = new Map();
    this.hourlyCandleRefreshAt = new Map();
    this.candleFailureLogAt = new Map();
    this.candleUpdateCounts = new Map();
    this.lastObservedAtr = new Map();
    this.lastAtrJumpLogAt = new Map();
    this.candleHealingInFlight = new Set();
    this.gridVerifiedPool = [];
    this.gridVerifiedPoolRefreshedAt = 0;
    this.wsConnected = false;
    this.candleRestHealingNeeded = false;
    this.lastLeaseContentionLogAt = 0;
    this.lastLeaseUncertainLogAt = 0;
    this.consecutiveLeaseFailures = 0;
    this.lastDuplicateWorkerLogAt = 0;

    // Maintenance uses the direct PostgreSQL pool only; scanner writes remain
    // on the existing Supabase REST adapter.
    this.maintenancePool = null;
    this.maintenancePoolPromise = null;
    this.closeMaintenancePool = null;
    this.maintenanceStarted = false;
    this.retentionStartupTimer = null;
    this.retentionInterval = null;
    this.diskMonitorInterval = null;
    this.diskMonitorInFlight = null;
    this.retentionInFlight = null;
    this.retentionInFlightDays = null;
    this.pendingRetentionRequest = null;

    this.signalDedupCache = new Map();
    this.signalHistoryStateHydrated = false;
    this.signalHistoryWritesPaused = false;
    this.dedupAnalysisCycles = 0;
    this.dedupTotalCandidates = 0;
    this.dedupSkippedCount = 0;
    this.dedupInsertedCount = 0;
    this.globalPositionCapLogged = new Set();
    this.telegramSignalAlerts = createConfirmedSignalTelegramNotifier({
      env: process.env,
      database: db,
      log: (...args) => this.log(...args)
    });
  }

  async log(level, message, data) {
    await db.log(level, message, data);
  }

  async acquireLease() {
    await this.leaseManager.start();
    await this.log('INFO', 'Trading lease acquired for worker lifetime', {
      workerId: CONFIG.workerId,
      leaseTtlSeconds: this.leaseManager.ttlSeconds,
      renewalIntervalMs: this.leaseManager.renewEveryMs
    });
    return true;
  }

  async releaseLease() {
    const released = await this.leaseManager.release();
    if (!released) {
      await this.log('WARN', 'Trading lease release failed; database TTL will expire the lease', {
        workerId: CONFIG.workerId,
        leaseTtlSeconds: this.leaseManager.ttlSeconds
      }).catch(() => {});
    }
    return released;
  }

  async loadSettings() {
    const rows = await db.select('dd_settings', 'id=eq.1&select=id,enabled,auto_trade,emergency_stop,guarded_auto_enabled,momentum_enabled,scalping_enabled,guarded_estop_active,continuous_mode,max_open_positions,risk_pct,max_leverage,momentum_sl_min_pct,scalping_sl_min_pct,momentum_rr,scalping_rr,tp1_r,tp1_pct,max_hold_minutes,trail_r,score_min,options_enabled,options_buy_enabled,options_sell_enabled,options_buy_min_delta,options_buy_max_delta,options_sell_min_delta,options_sell_max_delta,options_min_oi,options_min_volume,options_max_spread_pct,options_min_days_to_expiry,options_max_days_to_expiry,options_buy_stop_pct,options_buy_tp1_pct,options_buy_tp_pct,options_max_risk_pct,options_max_open_positions,options_sell_defined_risk_only,options_execution_enabled,options_updated_at,last_tick_at,updated_at,grid_enabled,grid_symbol,grid_upper_price,grid_lower_price,grid_levels_count,grid_max_positions,grid_risk_per_trade_pct,grid_daily_loss_pct,grid_max_drawdown_pct,grid_momentum_pause_pct,grid_reduce_after_losses,grid_state,max_momentum_positions,max_scalping_positions,max_grid_positions,max_options_positions,grid_symbol_configs,grid_trailing_enabled,adaptive_volatility_shadow_enabled,options_iv_rank_buy_max,options_iv_rank_sell_min,options_daily_loss_limit_pct,exit_lifecycle_deploy_boundary_utc,guarded_auto_enabled,momentum_enabled,scalping_enabled,guarded_estop_active');
    const settings = rows && rows[0] ? rows[0] : {};
    const estopActive = settings.emergency_stop === true || settings.guarded_estop_active === true;
    if (!estopActive) {
      this.guardedEstopCompleted = false;
      return settings;
    }
    if (!this.guardedEstopCompleted && !this.guardedEstopInFlight) {
      this.guardedEstopInFlight = (async () => {
        try {
          const finalState = await this.guardedAuto.emergencyStop({ reason: 'DATABASE_ESTOP_REQUEST' });
          this.guardedEstopCompleted = finalState.complete === true;
          await this.log(this.guardedEstopCompleted ? 'ERROR' : 'FATAL',
            '[GuardedAuto] Worker E-STOP lifecycle result', finalState).catch(() => {});
        } catch (error) {
          await this.log('FATAL', '[GuardedAuto] Worker E-STOP reconciliation failed; entries remain disabled', {
            reason: String(error?.message || error).slice(0, 300),
            workerCredentialsAvailable: this.privateExecutionAvailable === true
          }).catch(() => {});
        } finally {
          this.guardedEstopInFlight = null;
        }
      })();
    }
    if (this.guardedEstopInFlight) await this.guardedEstopInFlight;
    return settings;
  }

  async updateEngineState(patch) {
    try { await db.update('dd_settings', 'id=eq.1', { ...patch, updated_at: iso() }); } catch (e) { await this.log('ERROR', 'State persistence failed', { error: e.message }); }
  }

  // Persist only a tick that came from a non-empty, accepted public ticker snapshot.
  // This runs before analysis/history writes so downstream persistence failures
  // cannot make a healthy market feed appear stale to the dashboard.
  async persistMarketTick() {
    if (!(this.lastTickAt > 0) || this.tickerMap.size === 0) return false;
    await this.updateEngineState({ last_tick_at: new Date(this.lastTickAt).toISOString() });
    return true;
  }

  async syncTradetronDeveloperApi() {
    if (!this.tradetronDeveloperApi.isConfigured()) return;
    if (this.tradetronDeveloperSyncInFlight) return this.tradetronDeveloperSyncInFlight;
    if (Date.now() - this.lastTradetronDeveloperSyncAt < 60000) return;
    this.lastTradetronDeveloperSyncAt = Date.now();
    const attemptedAt = iso();

    this.tradetronDeveloperSyncInFlight = (async () => {
      try {
        const result = await this.tradetronDeveloperApi.fetchSnapshot();
        let notificationResult = null;
        let notificationFetchError = null;
        try {
          notificationResult = await this.tradetronDeveloperApi.listNotifications();
        } catch (notificationError) {
          notificationFetchError = notificationError;
        }
        // Record API poll transitions in a separate, display-only store. These
        // observations never feed dd_trades, sizing, caps, gates or order logic.
        await this.trackTradetronDerivedPositions(
          result.snapshots,
          notificationResult?.notifications || [],
          attemptedAt
        );
        // Save the verified read-only snapshot separately from webhook dd_positions.
        // Do not create fills or convert these records into trade-ledger rows.
        if (Array.isArray(result.snapshots) && result.snapshots.length) {
          await db.upsertMany('dd_tradetron_developer_snapshots', result.snapshots, 'deployment_id');
        }
        // Keep an account-level P&L trail without inventing individual fills.
        // Repeated polls within a five-minute window update one bucket per deployment.
        try {
          const historyRows = buildTradetronPnlHistoryRows(result.snapshots, attemptedAt);
          if (historyRows.length) {
            await db.upsertMany('dd_tradetron_developer_pnl_history', historyRows, 'snapshot_id');
          }
          if (Date.now() - this.lastTradetronDeveloperPnlCleanupAt > 86400000) {
            this.lastTradetronDeveloperPnlCleanupAt = Date.now();
            const cutoff = new Date(Date.now() - 90 * 86400000).toISOString();
            await db.remove('dd_tradetron_developer_pnl_history', 'captured_at=lt.' + encodeURIComponent(cutoff));
          }
        } catch (historyError) {
          await this.log('WARN', 'Tradetron P&L history sampling failed; current snapshots remain independent', {
            error: String(historyError?.message || historyError).slice(0, 240)
          });
        }
        const stateRow = {
          id: 1,
          status: result.status,
          last_attempt_at: attemptedAt,
          deployment_count: result.deploymentCount,
          position_count: result.positionCount,
          last_error: result.error,
          details: {
            deploymentIds: result.deploymentIds,
            failedDeploymentIds: result.failedDeploymentIds,
            lastPage: result.lastPage,
            source: 'Tradetron Developer API read-only'
          },
          updated_at: iso()
        };
        if (result.status === 'OK') stateRow.last_success_at = result.lastSuccessAt || attemptedAt;
        await db.upsert('dd_tradetron_developer_sync_state', stateRow, 'id');
        this.tradetronDeveloperApiStatus = result.status;
        await this.log(result.status === 'OK' ? 'INFO' : 'WARN', 'Tradetron Developer API read-only sync', {
          status: result.status,
          deploymentCount: result.deploymentCount,
          positionCount: result.positionCount,
          failedDeploymentIds: result.failedDeploymentIds,
          error: result.error
        });

        // The notifications endpoint is read-only and is persisted separately
        // from authenticated fill events. Notification text is never promoted
        // to a dd_positions/dd_trades ledger row.
        if (notificationResult) {
          try {
            if (notificationResult.notifications.length) {
              await db.upsertMany('dd_tradetron_developer_notifications', notificationResult.notifications, 'notification_id');
            }
            await db.upsert('dd_tradetron_developer_notification_sync_state', {
              id: 1,
              status: 'OK',
              last_attempt_at: attemptedAt,
              last_success_at: notificationResult.capturedAt,
              notification_count: notificationResult.returnedCount,
              last_error: null,
              updated_at: iso()
            }, 'id');
            await this.log('INFO', 'Tradetron Developer API notifications sync', {
              returnedCount: notificationResult.returnedCount,
              storedCount: notificationResult.storedCount
            });
          } catch (notificationError) {
            const cleanMessage = String(notificationError?.message || 'Tradetron Developer API notifications sync failed').slice(0, 300);
            await db.upsert('dd_tradetron_developer_notification_sync_state', {
              id: 1, status: 'ERROR', last_attempt_at: attemptedAt, last_error: cleanMessage, updated_at: iso()
            }, 'id').catch(() => {});
            await this.log('WARN', 'Tradetron Developer API notifications persistence failed', {
              code: notificationError?.code || null, status: notificationError?.status || null, error: cleanMessage
            });
          }
        } else if (notificationFetchError) {
          const cleanMessage = String(notificationFetchError?.message || 'Tradetron Developer API notifications sync failed').slice(0, 300);
          await db.upsert('dd_tradetron_developer_notification_sync_state', {
            id: 1, status: 'ERROR', last_attempt_at: attemptedAt, last_error: cleanMessage, updated_at: iso()
          }, 'id').catch(() => {});
          await this.log('WARN', 'Tradetron Developer API notifications sync failed', {
            code: notificationFetchError?.code || null, status: notificationFetchError?.status || null, error: cleanMessage
          });
        }
      } catch (error) {
        this.tradetronDeveloperApiStatus = 'ERROR';
        const cleanMessage = String(error?.message || 'Tradetron Developer API sync failed').slice(0, 300);
        await db.update('dd_tradetron_developer_sync_state', 'id=eq.1', {
          status: 'ERROR',
          last_attempt_at: attemptedAt,
          last_error: cleanMessage,
          updated_at: iso()
        }).catch(() => {});
        await this.log('WARN', 'Tradetron Developer API sync failed', {
          code: error?.code || null,
          status: error?.status || null,
          error: cleanMessage
        });
      }
    })();

    try { await this.tradetronDeveloperSyncInFlight; }
    finally { this.tradetronDeveloperSyncInFlight = null; }
  }

  async trackTradetronDerivedPositions(snapshots, notifications, detectedAt) {
    try {
      const previous = await db.select(
        'dd_api_derived_position_snapshots',
        'is_current=eq.true&select=id,deployment_id,position_key,symbol,quantity,side,ltp,raw_pnl,is_open,raw_api_data,observed_at,last_observed_at,is_current&limit=5000'
      );
      const plan = buildApiDerivedTrackingPlan({
        previousObservations: previous || [],
        snapshots: Array.isArray(snapshots) ? snapshots : [],
        notifications: Array.isArray(notifications) ? notifications : [],
        detectedAt
      });

      // Strategy is not included in Tradetron's raw position snapshots. Attach
      // a display-only best-effort label from the current signal cache at the
      // detection moment; this is never treated as authenticated trade provenance.
      let signalCacheRows = [];
      const closeSymbols = [...new Set(plan.trades
        .map(trade => String(trade?.symbol || '').trim().toUpperCase())
        .filter(Boolean))];
      if (closeSymbols.length) {
        try {
          signalCacheRows = await db.select(
            'dd_signal_cache',
            'symbol=in.(' + closeSymbols.join(',') + ')' +
              '&strategy=in.(MOMENTUM,SCALPING)' +
              '&select=symbol,strategy,stage,score,ready,cached_at' +
              '&order=ready.desc,score.desc,cached_at.desc&limit=1000'
          ) || [];
        } catch (error) {
          await this.log('WARN', 'Could not annotate API-derived close strategy from signal cache', {
            symbols: closeSymbols,
            error: String(error?.message || error).slice(0, 240),
            note: 'Close observations will still be stored with unknown strategy; display-only labels are best-effort.'
          });
        }
      }
      const derivedTrades = plan.trades.map(trade => ({
        ...trade,
        strategy: strategyForDerivedTrade(trade, signalCacheRows)
      }));

      // Insert close observations first; if persistence fails, do not advance the
      // position cursor, so the next poll can retry the same close transition.
      for (const trade of derivedTrades) {
        await db.insertIgnore('dd_api_derived_trades', trade, 'source_fingerprint');
      }
      for (const action of plan.observationActions) {
        if (action.type === 'update') {
          if (!action.previous_id) continue;
          await db.update(
            'dd_api_derived_position_snapshots',
            'id=eq.' + encodeURIComponent(action.previous_id) + '&is_current=eq.true',
            action.row
          );
          continue;
        }
        if (action.previous_id) {
          await db.update(
            'dd_api_derived_position_snapshots',
            'id=eq.' + encodeURIComponent(action.previous_id) + '&is_current=eq.true',
            { is_current: false }
          );
        }
        await db.insert('dd_api_derived_position_snapshots', action.row);
      }
      if (plan.trades.length || plan.observationActions.length) {
        await this.log('INFO', 'Tradetron API-derived position tracking', {
          tradesObserved: derivedTrades.length,
          transitions: derivedTrades.filter(row => row.derived_from === 'poll_transition').length,
          closedSnapshotObservations: derivedTrades.filter(row => row.derived_from === 'snapshot_closed').length,
          strategyLabels: derivedTrades.filter(row => row.strategy).length,
          observationWrites: plan.observationActions.length,
          displayOnly: true,
          verifiedFills: false
        });
      }
    } catch (error) {
      await this.log('WARN', 'Tradetron API-derived position tracking failed; read-only snapshot sync continues', {
        error: String(error?.message || error).slice(0, 240)
      });
    }
  }

  async runTestnetGridDiagnostics(settings = {}, account = {}) {
    const safeLog = async (level, message, data = {}) => {
      try {
        await this.log(level, message, data);
      } catch (error) {
        console.warn('[GridDiagnostics] Could not persist diagnostic log:', safeMaintenanceError(error));
      }
    };
    const requestedSymbol = String(settings.grid_symbol || 'ETHUSD').trim().toUpperCase();
    const symbol = ['BTCUSD', 'ETHUSD'].includes(requestedSymbol) ? requestedSymbol : 'ETHUSD';
    const marketProduct = this.productMap.get(symbol) || null;
    const ticker = this.tickerMap.get(symbol) || null;
    const mark = n(ticker?.mark_price || ticker?.close || ticker?.price);
    const testnetProductAvailable = marketProduct?.executionProductAvailable === true &&
      isAllowedDeltaTestnetFutureSymbol(symbol);
    const warningKey = 'GRID-TESTNET-PRODUCT:' + symbol;

    if (!testnetProductAvailable && !this.unsupportedBridgeWarnings.has(warningKey)) {
      this.unsupportedBridgeWarnings.add(warningKey);
      await safeLog('WARN', 'Grid skipped: ' + symbol + ' not available on Delta Testnet; Delta Testnet Grid execution remains hard-locked and market-only diagnostics continue', {
        symbol,
        testnetAllowlisted: isAllowedDeltaTestnetFutureSymbol(symbol),
        testnetProductAvailable: false,
        executionBlocked: true,
        orderRoutingAttempted: false
      });
    }

    if (!(mark > 0)) {
      this.lastGridTestnetDiagnostics = {
        symbol, executionMode: 'testnet', enabled: settings.grid_enabled === true,
        marketDataAvailable: false, testnetProductAvailable, executionLocked: true,
        status: 'WAITING_FOR_MARKET_DATA', candidateEntries: 0, updatedAt: iso()
      };
      await safeLog('WARN', 'Grid diagnostics skipped: no public market price for ' + symbol, {
        symbol, executionBlocked: true, orderRoutingAttempted: false
      });
      return this.lastGridTestnetDiagnostics;
    }

    if (!testnetProductAvailable) {
      this.lastGridTestnetDiagnostics = {
        symbol, executionMode: 'testnet', enabled: settings.grid_enabled === true,
        marketDataAvailable: true, testnetProductAvailable: false, executionLocked: true,
        status: 'WAITING_FOR_TESTNET_PRODUCTS', markPrice: mark,
        candidateEntries: 0, candidateExits: 0, orderRoutingAttempted: false, updatedAt: iso()
      };
      return this.lastGridTestnetDiagnostics;
    }

    try {
      const now = Date.now();
      const lastSuccessAt = this.gridCandleSymbol === symbol ? this.lastGridCandleRefresh : 0;
      const retryAfterAt = this.gridCandleRetryAfterBySymbol.get(symbol) || 0;
      const needsRefresh = shouldRefreshGridCandle(now, lastSuccessAt, retryAfterAt);
      if (needsRefresh) {
        await this.refreshCandle(symbol, '1m');
        this.gridCandleSymbol = symbol;
        this.lastGridCandleRefresh = Date.now();
        this.gridCandleRetryAfterBySymbol.delete(symbol);
      }
    } catch (error) {
      const retryAfterMs = resolveCandleRetryAfterMs(error, CONFIG.deltaExecutionMode === 'testnet'
        ? CANDLE_TESTNET_WARMUP_RETRY_MS : CANDLE_WARMUP_RETRY_MS);
      const retryAt = Date.now() + retryAfterMs;
      this.gridCandleRetryAfterBySymbol.set(symbol, retryAt);
      await safeLog('WARN', 'Grid diagnostic candle refresh failed; main futures scan continues', {
        symbol, error: String(error?.message || error).slice(0, 200),
        retryAfterMs, nextRetryAt: new Date(retryAt).toISOString(),
        executionBlocked: true, orderRoutingAttempted: false
      });
    }

    const candles = this.getCandles(symbol, '1m');
    const dataFresh = this.gridCandleSymbol === symbol &&
      Date.now() - this.lastGridCandleRefresh < 60000 &&
      Array.isArray(candles) && candles.length >= 6;

    try {
      // This is a memory-only dry run. It may report hypothetical level crossings,
      // but it never persists positions/reservations or calls an execution adapter.
      const prior = this.testnetGridDiagnosticState || createGridState();
      const isolatedState = {
        ...prior,
        positions: [],
        trades: [],
        events: Array.isArray(prior.events) ? prior.events.slice(-20) : []
      };
      const result = evaluateGridTick({
        settings: {
          ...settings,
          grid_symbol: symbol,
          grid_enabled: settings.grid_enabled === true
        },
        state: isolatedState,
        price: mark,
        equity: n(account?.equity),
        available: n(account?.available),
        contractValue: n(marketProduct?.contract_value) || 1,
        makerFeeRate: Number.isFinite(Number(marketProduct?.maker_commission_rate))
          ? Number(marketProduct.maker_commission_rate) : 0.0002,
        slippagePct: 0.02,
        candles: Array.isArray(candles) ? candles : [],
        dataFresh,
        emergencyStop: settings.emergency_stop === true,
        timestamp: Date.now(),
        maxLeverage: n(settings.max_leverage) || 3
      });
      this.testnetGridDiagnosticState = {
        ...result.state,
        positions: [],
        trades: [],
        openRiskUsd: 0,
        events: (result.state.events || []).slice(-20)
      };
      this.lastGridTestnetDiagnostics = {
        symbol,
        executionMode: 'testnet',
        enabled: settings.grid_enabled === true,
        marketDataAvailable: true,
        testnetProductAvailable,
        executionLocked: true,
        status: testnetProductAvailable ? 'DIAGNOSTICS_ONLY' : 'WAITING_FOR_TESTNET_PRODUCTS',
        markPrice: mark,
        candlesAvailable: Array.isArray(candles) ? candles.length : 0,
        candlesFresh: dataFresh,
        candidateEntries: result.entered.length,
        candidateExits: result.exited.length,
        orderRoutingAttempted: false,
        updatedAt: iso()
      };
      await safeLog('INFO', 'Grid Testnet diagnostics evaluated; execution remains hard-locked', {
        ...this.lastGridTestnetDiagnostics,
        note: 'Memory-only dry run. Hypothetical entries are not exchange orders or open positions.'
      });
      return this.lastGridTestnetDiagnostics;
    } catch (error) {
      this.lastGridTestnetDiagnostics = {
        symbol, executionMode: 'testnet', enabled: settings.grid_enabled === true,
        marketDataAvailable: true, testnetProductAvailable, executionLocked: true,
        status: 'DIAGNOSTICS_ERROR', error: String(error?.message || error).slice(0, 200),
        candidateEntries: 0, orderRoutingAttempted: false, updatedAt: iso()
      };
      await safeLog('WARN', 'Grid diagnostic evaluation failed; Momentum/Scalping processing continues', {
        symbol, error: String(error?.message || error).slice(0, 200),
        executionBlocked: true, orderRoutingAttempted: false
      });
      return this.lastGridTestnetDiagnostics;
    }
  }

  async refreshAutoGridRanges(settings = {}, symbols = [], { forceSnapshot = false } = {}) {
    if (CONFIG.gridAutoRangeEnabled !== true) return { settings, blocked: false, applied: false };
    const timestamp = Date.now();
    const nowIso = new Date(timestamp).toISOString();
    const dayKey = utcDayKey(timestamp);
    const normalizedSymbols = [...new Set((Array.isArray(symbols) ? symbols : [])
      .map(value => String(value || '').trim().toUpperCase()).filter(Boolean))];
    let gridState = settings.grid_state;
    if (typeof gridState === 'string') {
      try { gridState = JSON.parse(gridState); } catch { gridState = null; }
    }
    if (!gridState || typeof gridState !== 'object' || Array.isArray(gridState)) gridState = {};
    const trailingRefreshEnabled = CONFIG.gridTrailingEnabled === true && settings.grid_trailing_enabled === true;
    const existingConfigs = settings.grid_symbol_configs && typeof settings.grid_symbol_configs === 'object'
      ? settings.grid_symbol_configs : {};
    const snapshotMissing = isGridAtrSnapshotRefreshRequired({
      initialized: this.gridAtrSnapshotInitialized === true,
      force: forceSnapshot === true,
      symbols: normalizedSymbols,
      configs: existingConfigs
    });
    const due = isAutoGridRangeRefreshDue({
      enabled: true,
      trailingEnvironmentEnabled: CONFIG.gridTrailingEnabled === true,
      trailingSettingEnabled: settings.grid_trailing_enabled === true,
      lastAppliedUtcDay: gridState.autoRangeLastAppliedUtcDay || null,
      timestamp
    });
    const lastDriftRefreshAt = Number(gridState.autoRangeLastPriceDriftAt || 0);
    const driftCooldownPassed = !lastDriftRefreshAt || timestamp - lastDriftRefreshAt >= 15 * 60 * 1000;
    const priceDriftSymbols = driftCooldownPassed ? normalizedSymbols.filter(symbol => {
      const config = existingConfigs[symbol] || {};
      const lower = n(config.lowerPrice ?? config.grid_lower_price);
      const upper = n(config.upperPrice ?? config.grid_upper_price);
      const ticker = this.tickerMap.get(symbol) || {};
      const price = n(ticker.mark_price ?? ticker.close ?? ticker.last_price);
      if (!(lower > 0 && upper > lower && price > 0)) return false;
      const midpoint = (lower + upper) / 2;
      return Math.abs(price - midpoint) / midpoint >= 0.0075;
    }) : [];
    const priceDriftRefresh = priceDriftSymbols.length > 0;
    const shouldRefresh = due || snapshotMissing || priceDriftRefresh;
    if (!shouldRefresh) return { settings, blocked: false, applied: false };

    const defer = async (reason, detail = {}, nextSettings = settings) => {
      await this.log('WARN', 'Grid Auto-Range reconciliation unavailable; symbol ranges remain unchanged', {
        reason, utcDay: dayKey, symbols: normalizedSymbols, trailingRefreshEnabled,
        priceDriftRefresh, priceDriftSymbols, ...detail
      }).catch(() => {});
      return { settings: nextSettings, blocked: true, applied: false, reason };
    };
    if (!normalizedSymbols.length || normalizedSymbols.length > 6) {
      return defer('GRID_AUTO_RANGE_SYMBOL_CONFIGURATION_INVALID');
    }

    try {
      // A weak candle/ATR snapshot for one pool symbol must not suppress a
      // different symbol. Each result is retained independently.
      const calculated = await Promise.all(normalizedSymbols.map(async symbol => {
        try {
          const candles = await this.adapter.candles(symbol, '1d', 20);
          const candle = selectLatestCompletedDailyCandle(candles, timestamp);
          if (!candle) throw new Error('No completed previous-UTC-day 1D candle is available');
          const ticker = this.tickerMap.get(symbol) || {};
          const currentPrice = Number(ticker.mark_price ?? ticker.close ?? ticker.last_price ?? candle.close);
          const range = calculateAtrGridRange(candles, {
            currentPrice,
            multiplier: CONFIG.gridAtrMultiplier,
            minRangePct: CONFIG.gridMinRangePct,
            maxRangePct: CONFIG.gridMaxRangePct,
            fallbackCandle: candle,
            timestamp
          });
          if (!range.ok) throw new Error('ATR range calculation failed: ' + range.reason);
          return { symbol, candle, range, error: null };
        } catch (error) {
          return { symbol, candle: null, range: null, error };
        }
      }));

      const nextConfigs = { ...existingConfigs };
      const calculationErrors = [];
      for (const row of calculated) {
        const previous = existingConfigs[row.symbol] && typeof existingConfigs[row.symbol] === 'object'
          ? existingConfigs[row.symbol] : {};
        if (row.error) {
          calculationErrors.push({
            symbol: row.symbol,
            error: String(row.error?.message || row.error).slice(0, 200)
          });
          nextConfigs[row.symbol] = {
            ...previous,
            atrSnapshotStatus: 'PENDING',
            atr_snapshot_status: 'PENDING',
            atrSnapshotError: String(row.error?.message || row.error).slice(0, 200),
            atrSnapshotAt: nowIso,
            atr_snapshot_at: nowIso
          };
          continue;
        }
        nextConfigs[row.symbol] = {
          ...previous,
          lowerPrice: previous.lowerPrice ?? previous.grid_lower_price ?? null,
          upperPrice: previous.upperPrice ?? previous.grid_upper_price ?? null,
          levelsCount: Number(previous.levelsCount ?? previous.grid_levels_count ?? 10),
          atr_14d: row.range.atr ?? null,
          atr_pct: row.range.atrPct ?? null,
          atr: row.range.atr ?? null,
          atrPct: row.range.atrPct ?? null,
          multiplier: row.range.multiplier ?? CONFIG.gridAtrMultiplier,
          widthPct: row.range.widthPct,
          atrFallback: row.range.fallback === true,
          atr_fallback: row.range.fallback === true,
          atrSnapshotStatus: row.range.fallback === true ? 'FALLBACK_3PCT' : 'READY',
          atr_snapshot_status: row.range.fallback === true ? 'FALLBACK_3PCT' : 'READY',
          atrSnapshotError: null,
          atrSnapshotAt: nowIso,
          atr_snapshot_at: nowIso
        };
        if (row.range.fallback) {
          void this.log('WARN', '[GRID] Fewer than 14 completed daily candles; using legacy 3% fixed buffer', {
            symbol: row.symbol, availableCandles: row.range.atr?.available ?? 0,
            requiredCandles: 14, fallbackWidthPct: row.range.widthPct
          }).catch(() => {});
        }
      }

      let exposureSnapshot;
      try {
        const symbolFilter = normalizedSymbols.join(',');
        const [exchangePositions, exchangeOrders, databasePositions, deltaDatabasePositions, databaseOrders] = await Promise.all([
          deltaExecutor.getOpenPositions(),
          deltaExecutor.getOpenOrders(),
          db.select('dd_positions', 'symbol=in.(' + symbolFilter + ')&select=symbol,qty&order=updated_at.desc&limit=500'),
          db.select('dd_delta_positions', 'symbol=in.(' + symbolFilter + ')&status=eq.OPEN&select=id,symbol,strategy,qty,side,entry_price,entry_order_id,client_order_id&limit=500'),
          db.select('dd_orders', 'symbol=in.(' + symbolFilter + ')&select=symbol,state,strategy&order=updated_at.desc&limit=500')
        ]);
        if (!Array.isArray(exchangePositions) || !Array.isArray(exchangeOrders) ||
            !Array.isArray(databasePositions) || !Array.isArray(deltaDatabasePositions) ||
            !Array.isArray(databaseOrders)) {
          throw new Error('Grid Auto-Range exposure response was malformed');
        }
        const terminalOrderStates = new Set([
          'closed', 'cancelled', 'canceled', 'filled', 'rejected', 'expired', 'failed', 'complete', 'completed'
        ]);
        const positiveDatabasePositions = [
          ...databasePositions,
          ...deltaDatabasePositions
        ].filter(row => Math.abs(Number(row?.qty)) > 0);
        const activeDatabaseOrders = databaseOrders.filter(row =>
          !terminalOrderStates.has(String(row?.state || '').trim().toLowerCase())
        );
        exposureSnapshot = { exchangePositions, exchangeOrders, positiveDatabasePositions, activeDatabaseOrders };
      } catch (error) {
        // ATR snapshots remain useful diagnostics, but no ranges are changed
        // unless every ownership/order source is available.
        return defer('GRID_AUTO_RANGE_EXPOSURE_CHECK_FAILED', {
          error: String(error?.message || error).slice(0, 220),
          calculationErrors
        }, { ...settings, grid_symbol_configs: nextConfigs });
      }

      const appliedRanges = {};
      const waitingForFlat = [];
      const pendingSymbols = [];
      for (const row of calculated) {
        const previous = nextConfigs[row.symbol];
        if (row.error || !row.range) {
          pendingSymbols.push(row.symbol);
          continue;
        }
        const hasExposure = hasGridAutoRangeExposure({
          symbols: [row.symbol],
          exchangePositions: exposureSnapshot.exchangePositions,
          exchangeOrders: exposureSnapshot.exchangeOrders,
          databasePositions: exposureSnapshot.positiveDatabasePositions,
          databaseOrders: exposureSnapshot.activeDatabaseOrders,
          gridState
        });
        if (hasExposure) {
          waitingForFlat.push(row.symbol);
          continue;
        }
        const levelsCount = Number(previous.levelsCount);
        nextConfigs[row.symbol] = {
          ...previous,
          lowerPrice: row.range.lowerPrice,
          upperPrice: row.range.upperPrice,
          levelsCount: Number.isInteger(levelsCount) && levelsCount >= 8 && levelsCount <= 12 ? levelsCount : 10,
          rangeStatus: 'READY',
          range_status: 'READY'
        };
        appliedRanges[row.symbol] = {
          dailyLow: row.range.dailyLow, dailyHigh: row.range.dailyHigh,
          lowerPrice: row.range.lowerPrice, upperPrice: row.range.upperPrice,
          candleTime: row.candle.time ?? row.candle.timestamp ?? null,
          widthPct: row.range.widthPct, atr: row.range.atr ?? null,
          atrPct: row.range.atrPct ?? null,
          multiplier: row.range.multiplier ?? CONFIG.gridAtrMultiplier,
          fallback: row.range.fallback === true
        };
      }

      const nextGridState = {
        ...gridState,
        autoRangeLastAppliedUtcDay: dayKey,
        autoRangeLastAppliedAt: nowIso,
        ...(priceDriftRefresh ? { autoRangeLastPriceDriftAt: timestamp } : {}),
        autoRangeLastCandleBySymbol: {
          ...(gridState.autoRangeLastCandleBySymbol || {}),
          ...Object.fromEntries(calculated.filter(row => row.candle).map(row =>
            [row.symbol, row.candle.time ?? row.candle.timestamp ?? null]
          ))
        }
      };
      const persistSnapshot = async () => {
        const firstConfigured = normalizedSymbols.map(symbol => nextConfigs[symbol])
          .find(config => config?.lowerPrice != null && config?.upperPrice != null);
        await db.update('dd_settings', 'id=eq.1', {
          grid_symbol_configs: nextConfigs,
          ...(firstConfigured ? {
            grid_symbol: normalizedSymbols.find(symbol => nextConfigs[symbol] === firstConfigured),
            grid_lower_price: firstConfigured.lowerPrice,
            grid_upper_price: firstConfigured.upperPrice,
            grid_levels_count: firstConfigured.levelsCount
          } : {}),
          grid_state: nextGridState,
          updated_at: nowIso
        });
        const verifiedRows = await db.select('dd_settings', 'id=eq.1&select=grid_symbol_configs,grid_state');
        const persisted = Array.isArray(verifiedRows) ? verifiedRows[0] : null;
        if (!persisted) throw new Error('Grid ATR snapshot persistence could not be read back');
        for (const symbol of normalizedSymbols) {
          const expected = nextConfigs[symbol];
          const actual = persisted.grid_symbol_configs?.[symbol];
          if (!actual || actual.atr_snapshot_status !== expected.atr_snapshot_status ||
              actual.atr_snapshot_at !== expected.atr_snapshot_at) {
            throw new Error('Grid ATR snapshot persistence verification failed for ' + symbol);
          }
          if (expected.atr_14d != null && Number(actual.atr_14d) !== Number(expected.atr_14d)) {
            throw new Error('Grid ATR numeric persistence verification failed for ' + symbol);
          }
          if (expected.lowerPrice != null && Number(actual.lowerPrice) !== Number(expected.lowerPrice)) {
            throw new Error('Grid range persistence verification failed for ' + symbol);
          }
          if (expected.upperPrice != null && Number(actual.upperPrice) !== Number(expected.upperPrice)) {
            throw new Error('Grid range persistence verification failed for ' + symbol);
          }
        }
        this.gridAtrSnapshotInitialized = normalizedSymbols.every(symbol =>
          ['READY', 'FALLBACK_3PCT'].includes(nextConfigs[symbol]?.atr_snapshot_status)
        );
        return persisted;
      };
      const persisted = await persistSnapshot();
      const firstSymbol = normalizedSymbols.find(symbol =>
        nextConfigs[symbol]?.lowerPrice != null && nextConfigs[symbol]?.upperPrice != null
      );
      if (waitingForFlat.length) {
        await this.log('INFO', '[GRID] Auto-Range deferred only for symbols with position/order exposure', {
          symbols: waitingForFlat
        }).catch(() => {});
      }
      if (calculationErrors.length) {
        await this.log('WARN', '[GRID] ATR snapshot pending for symbols with incomplete daily data', {
          symbols: calculationErrors
        }).catch(() => {});
      }
      await this.log('INFO', 'Grid daily Auto-Range snapshots refreshed independently', {
        utcDay: dayKey,
        poolSymbols: normalizedSymbols,
        appliedSymbols: Object.keys(appliedRanges),
        waitingForFlat,
        pendingSymbols,
        trailingRefreshEnabled,
        ranges: appliedRanges
      }).catch(() => {});
      return {
        settings: {
          ...settings,
          grid_symbol_configs: persisted.grid_symbol_configs,
          grid_state: nextGridState,
          ...(firstSymbol ? {
            grid_symbol: firstSymbol,
            grid_lower_price: nextConfigs[firstSymbol].lowerPrice,
            grid_upper_price: nextConfigs[firstSymbol].upperPrice,
            grid_levels_count: nextConfigs[firstSymbol].levelsCount
          } : {})
        },
        blocked: false,
        applied: Object.keys(appliedRanges).length > 0,
        appliedRanges,
        waitingForFlat,
        pendingSymbols,
        utcDay: dayKey
      };
    } catch (error) {
      return defer('GRID_AUTO_RANGE_REFRESH_FAILED', {
        error: String(error?.message || error).slice(0, 220)
      });
    }
  }

  async runTestnetGridExecution(settings = {}, account = {}) {
    const verifiedPool = await this.refreshGridVerifiedPool(settings);
    const symbols = verifiedPool.map(row => row.symbol);
    const requestedPoolSymbols = symbols;
    const maxConcurrentSymbols = Number(CONFIG.gridMaxConcurrentSymbols) || 2;
    // An empty verified pool is a valid "no eligible market" outcome, not an
    // Auto-Range configuration error. Do not call range reconciliation with
    // zero symbols; preserve existing ranges and report the waiting state.
    const autoRangeResult = symbols.length > 0
      ? await this.refreshAutoGridRanges(settings, symbols, {
          forceSnapshot: !this.gridAtrSnapshotInitialized
        })
      : {
          settings,
          blocked: false,
          applied: false,
          skipped: true,
          reason: 'WAITING_FOR_QUALIFIED_GRID_POOL'
        };
    const executionSettings = autoRangeResult.settings || settings;
    if (CONFIG.gridExecutionAllowed !== true || CONFIG.directDeltaExecutionEnabled !== true ||
        CONFIG.deltaExecutionMode !== 'testnet' || CONFIG.environment !== 'TESTNET' ||
        symbols.length < 1 || symbols.length > 6 || account.privateApiAvailable !== true) {
      this.lastGridTestnetDiagnostics = {
        executionMode: 'testnet',
        gridExecutionAllowed: CONFIG.gridExecutionAllowed === true &&
          CONFIG.directDeltaExecutionEnabled === true &&
          CONFIG.deltaExecutionMode === 'testnet' && CONFIG.environment === 'TESTNET',
        poolSymbols: requestedPoolSymbols,
        symbols: [],
        activeSymbols: [],
        skippedSymbols: [],
        maxConcurrentSymbols,
        gridSymbolPoolSource: 'GRID_VERIFIED_POOL',
        gridRejectedPoolSymbols: CONFIG.gridRejectedPoolSymbols || [],
        gridAutoRangeEnvironmentEnabled: CONFIG.gridAutoRangeEnabled === true,
        gridAutoRangeBlocked: autoRangeResult.blocked === true,
        gridAutoRangeApplied: autoRangeResult.applied === true,
        gridAutoRangeStatus: autoRangeResult.reason ||
          (autoRangeResult.applied ? 'APPLIED' : 'CURRENT'),
        executionLocked: true,
        status: symbols.length === 0
          ? 'WAITING_FOR_QUALIFIED_GRID_POOL'
          : account.privateApiAvailable !== true
            ? 'WAITING_FOR_PRIVATE_API'
            : 'GRID_EXECUTION_DISABLED',
        orderRoutingAttempted: false,
        updatedAt: iso()
      };
      return this.lastGridTestnetDiagnostics;
    }

    const tickers = {};
    const products = {};
    const candlesBySymbol = {};
    const freshnessBySymbol = {};
    const nowMs = Date.now();
    for (const symbol of symbols) {
      tickers[symbol] = this.tickerMap.get(symbol) || {};
      this.candleCacheSymbols.add(symbol);
      const lastRefresh = this.gridCandleRefreshBySymbol.get(symbol) || 0;
      const retryAfterAt = this.gridCandleRetryAfterBySymbol.get(symbol) || 0;
      if (shouldRefreshGridCandle(nowMs, lastRefresh, retryAfterAt)) {
        try {
          await this.refreshCandle(symbol, '1m');
          this.gridCandleRefreshBySymbol.set(symbol, Date.now());
          this.gridCandleRetryAfterBySymbol.delete(symbol);
        } catch (error) {
          const retryAfterMs = resolveCandleRetryAfterMs(error, CONFIG.deltaExecutionMode === 'testnet'
            ? CANDLE_TESTNET_WARMUP_RETRY_MS : CANDLE_WARMUP_RETRY_MS);
          const retryAt = Date.now() + retryAfterMs;
          this.gridCandleRetryAfterBySymbol.set(symbol, retryAt);
          await this.log('WARN', 'Grid candle refresh failed for pool symbol; only this symbol remains pending', {
            symbol, error: String(error?.message || error).slice(0, 200),
            retryAfterMs, nextRetryAt: new Date(retryAt).toISOString(),
            executionBlocked: true
          }).catch(() => {});
        }
      }
      candlesBySymbol[symbol] = this.getCandles(symbol, '1m');
      const config = executionSettings.grid_symbol_configs?.[symbol] || {};
      const rangeReady = Number(config.lowerPrice ?? config.grid_lower_price) > 0 &&
        Number(config.upperPrice ?? config.grid_upper_price) > Number(config.lowerPrice ?? config.grid_lower_price) &&
        ['READY', 'FALLBACK_3PCT'].includes(config.atr_snapshot_status ?? config.atrSnapshotStatus);
      freshnessBySymbol[symbol] = rangeReady &&
        Date.now() - (this.gridCandleRefreshBySymbol.get(symbol) || 0) < 60_000 &&
        Array.isArray(candlesBySymbol[symbol]) && candlesBySymbol[symbol].length >= 6 &&
        n(tickers[symbol]?.mark_price || tickers[symbol]?.close || tickers[symbol]?.price) > 0;
      try {
        products[symbol] = await deltaExecutor.getProductMetadata(symbol);
        if (!isEligibleDeltaTestnetPerpetualProduct(products[symbol])) {
          throw new Error('Delta Testnet product is not live, operational, and order eligible');
        }
      } catch (error) {
        freshnessBySymbol[symbol] = false;
        await this.log('WARN', 'Grid pool symbol is unavailable on Delta Testnet; only this symbol remains pending', {
          symbol, error: String(error?.message || error).slice(0, 200),
          allowlisted: isAllowedDeltaTestnetFutureSymbol(symbol),
          executionBlocked: true
        }).catch(() => {});
      }
    }

    const result = await manageDeltaTestnetMultiGrid({
      settings: {
        ...executionSettings,
        gridTrailingEnvironmentEnabled: CONFIG.gridTrailingEnabled === true,
        gridAutoRangeEnvironmentEnabled: CONFIG.gridAutoRangeEnabled === true,
        gridMaxConcurrentSymbols: maxConcurrentSymbols
      },
      account,
      symbols,
      maxConcurrentSymbols,
      tickers,
      products,
      candlesBySymbol,
      freshnessBySymbol,
      database: db,
      executor: deltaExecutor,
      now: () => Date.now()
    });
    this.lastGridEntrySafety = result.safety || null;
    const recentEvents = (Array.isArray(result.state?.events) ? result.state.events : [])
      .filter(event => event.at === result.state.lastTickAt ||
        (Date.now() - Date.parse(String(event.at || '')) >= 0 &&
          Date.now() - Date.parse(String(event.at || '')) < 60_000));
    const orderRoutingAttempted = recentEvents.some(event =>
      ['ENTRY', 'ENTRY_PENDING', 'HALT', 'SHIFT'].includes(String(event.type || '').toUpperCase()) &&
      String(event.reason || '').toUpperCase() !== 'EMERGENCY_STOP'
    );
    this.lastGridTestnetDiagnostics = {
      executionMode: 'testnet',
      gridExecutionAllowed: true,
      poolSymbols: requestedPoolSymbols,
      symbols: result.activeSymbols || [],
      activeSymbols: result.activeSymbols || [],
      skippedSymbols: result.skippedSymbols || [],
      symbolStatuses: result.symbolStatuses || {},
      maxConcurrentSymbols,
      gridSymbolPoolSource: 'GRID_VERIFIED_POOL',
      gridRejectedPoolSymbols: CONFIG.gridRejectedPoolSymbols || [],
      enabled: executionSettings.grid_enabled === true,
      gridTrailingEnvironmentEnabled: CONFIG.gridTrailingEnabled === true,
      gridAutoRangeEnvironmentEnabled: CONFIG.gridAutoRangeEnabled === true,
      gridAutoRangeBlocked: autoRangeResult.blocked === true,
      gridAutoRangeApplied: autoRangeResult.applied === true,
      gridAutoRangeStatus: autoRangeResult.reason ||
        (autoRangeResult.applied ? 'APPLIED' : 'CURRENT'),
      gridAutoRangeWaitingForFlat: autoRangeResult.waitingForFlat || [],
      gridAutoRangePendingSymbols: autoRangeResult.pendingSymbols || [],
      gridAutoRangeLastAppliedUtcDay: executionSettings.grid_state?.autoRangeLastAppliedUtcDay || null,
      gridTrailingEnabled: CONFIG.gridTrailingEnabled === true && settings.grid_trailing_enabled === true,
      executionLocked: result.safety?.blocked === true,
      waitingForFutures: result.waitingForFutures === true,
      status: result.state?.status || 'UNKNOWN',
      orderRoutingAttempted,
      safety: result.safety || null,
      symbolSummaries: result.state?.symbolSummaries || {},
      openPositions: Array.isArray(result.state?.positions) ? result.state.positions.length : 0,
      pendingEntries: Array.isArray(result.state?.pendingEntries) ? result.state.pendingEntries.length : 0,
      lastTrailingShiftAt: result.state?.lastTrailingShiftAt || null,
      lastTrailingShiftSymbol: result.state?.lastTrailingShiftSymbol || null,
      lastTrailingShiftDirection: result.state?.lastTrailingShiftDirection || null,
      lastTrailingShiftPrice: result.state?.lastTrailingShiftPrice ?? null,
      updatedAt: iso()
    };
    await this.log(
      result.safety?.blocked ? 'WARN' : 'INFO',
      'Delta Testnet dynamic symbol-pool Grid cycle completed',
      this.lastGridTestnetDiagnostics
    ).catch(() => {});
    return this.lastGridTestnetDiagnostics;
  }

  async manageGridStrategy(settings, account) {
    if (CONFIG.deltaExecutionMode === 'testnet') {
      if (CONFIG.gridExecutionAllowed === true) {
        await this.runTestnetGridExecution(settings, account);
      } else {
        const autoRangeResult = await this.refreshAutoGridRanges(settings, CONFIG.gridSymbols || [], {
          forceSnapshot: !this.gridAtrSnapshotInitialized
        });
        this.lastGridTestnetDiagnostics = {
          executionMode: 'testnet',
          gridExecutionAllowed: false,
          symbols: CONFIG.gridSymbols || [],
          gridAutoRangeEnvironmentEnabled: CONFIG.gridAutoRangeEnabled === true,
          gridAutoRangeBlocked: autoRangeResult.blocked === true,
          gridAutoRangeApplied: autoRangeResult.applied === true,
          executionLocked: true,
          status: autoRangeResult.blocked ? 'GRID_AUTO_RANGE_BLOCKED' : 'GRID_EXECUTION_DISABLED',
          orderRoutingAttempted: false,
          updatedAt: iso()
        };
      }
      return;
    }
    let priorState = settings.grid_state;
    if (typeof priorState === 'string') {
      try { priorState = JSON.parse(priorState); } catch { priorState = null; }
    }
    if (!priorState || typeof priorState !== 'object' || Array.isArray(priorState)) priorState = createGridState();
    const symbol = ['BTCUSD', 'ETHUSD'].includes(String(settings.grid_symbol || '').toUpperCase())
      ? String(settings.grid_symbol || 'ETHUSD').toUpperCase() : 'ETHUSD';
    const ticker = this.tickerMap.get(symbol);
    const product = this.productMap.get(symbol) || {};
    const mark = n(ticker?.mark_price || ticker?.close);
    if (!(mark > 0)) {
      await this.log('WARN', 'Grid strategy waiting for selected symbol price', { symbol });
      return;
    }

    // Production Grid signals reuse the already-configured futures Tradetron
    // bridge. Its symbol-specific exit flag controls one net position, so Grid
    // is deliberately limited to one open position in SIGNAL_ONLY mode.
    const tradetronMode = CONFIG.signalOnly === true;
    const bridge = tradetronMode ? this.getTradetronBridgeForSymbol(symbol) : null;
    const bridgeReady = !tradetronMode || (
      CONFIG.tradetronBridgeEnabled &&
      bridge &&
      bridge.isConfigured() &&
      typeof bridge.supportsFuturesSymbol === 'function' &&
      bridge.supportsFuturesSymbol(symbol)
    );
    if (tradetronMode && settings.grid_enabled === true && !bridgeReady) {
      const warningKey = 'GRID:' + symbol;
      if (!this.unsupportedBridgeWarnings.has(warningKey)) {
        this.unsupportedBridgeWarnings.add(warningKey);
        await this.log('WARN', 'Grid entry blocked: no configured Tradetron route for selected symbol', {
          symbol,
          configured: !!bridge?.isConfigured?.(),
          note: 'Grid uses the existing Momentum/Scalping signal bridge; no direct Delta order fallback exists'
        });
      }
    }
    if (tradetronMode && Array.isArray(priorState.positions) &&
        priorState.positions.some(position => position?.bridgeExecutionId) && !bridgeReady) {
      priorState.pausedReason = 'GRID_BRIDGE_UNAVAILABLE';
      priorState.status = 'HALTED';
      priorState.lastTickAt = iso();
      await db.update('dd_settings', 'id=eq.1', {
        grid_state: priorState,
        updated_at: iso()
      });
      settings.grid_state = priorState;
      return;
    }

    let dataFresh = settings.grid_enabled !== true;
    if (settings.grid_enabled === true || (Array.isArray(priorState.positions) && priorState.positions.length > 0)) {
      const now = Date.now();
      const lastSuccessAt = this.gridCandleSymbol === symbol ? this.lastGridCandleRefresh : 0;
      const retryAfterAt = this.gridCandleRetryAfterBySymbol.get(symbol) || 0;
      const needsRefresh = shouldRefreshGridCandle(now, lastSuccessAt, retryAfterAt);
      if (needsRefresh) {
        try {
          await this.refreshCandle(symbol, '1m');
          this.gridCandleSymbol = symbol;
          this.lastGridCandleRefresh = Date.now();
          this.gridCandleRetryAfterBySymbol.delete(symbol);
        } catch (error) {
          const retryAfterMs = resolveCandleRetryAfterMs(error, CONFIG.deltaExecutionMode === 'testnet'
            ? CANDLE_TESTNET_WARMUP_RETRY_MS : CANDLE_WARMUP_RETRY_MS);
          const retryAt = Date.now() + retryAfterMs;
          this.gridCandleRetryAfterBySymbol.set(symbol, retryAt);
          await this.log('WARN', 'Grid candle refresh failed; new entries remain blocked', {
            symbol, error: String(error?.message || error).slice(0, 200),
            retryAfterMs, nextRetryAt: new Date(retryAt).toISOString()
          });
        }
      }
      dataFresh = this.gridCandleSymbol === symbol &&
        Date.now() - this.lastGridCandleRefresh < 60000 &&
        this.getCandles(symbol, '1m').length >= 6;
    }

    const snapshotSafety = await this.getTradetronSnapshotRiskState();
    if (snapshotSafety.configured) this.lastTradetronEntrySafety = snapshotSafety;
    const localGridPositionOpen = Array.isArray(priorState.positions) &&
      priorState.positions.some(position => Math.abs(n(position?.qty)) > 0 && !!position?.bridgeExecutionId);
    const blockingSnapshotPosition = snapshotSafety.configured && snapshotSafety.trusted === true
      ? snapshotSafety.openPositions.find(position => String(position.symbol || '').toUpperCase() === symbol) || null
      : null;
    const snapshotPositionOnGridSymbol = !!blockingSnapshotPosition;
    const snapshotEntryBlocked = tradetronMode && CONFIG.tradetronBridgeEnabled && (
      snapshotSafety.trusted !== true || (snapshotPositionOnGridSymbol && !localGridPositionOpen)
    );
    this.lastGridEntrySafety = {
      configured: snapshotSafety.configured === true,
      trusted: typeof snapshotSafety.trusted === 'boolean' ? snapshotSafety.trusted : null,
      blocked: snapshotEntryBlocked,
      blockingSymbol: snapshotPositionOnGridSymbol && !localGridPositionOpen
        ? String(blockingSnapshotPosition?.symbol || symbol).toUpperCase() : null,
      blockingQty: snapshotPositionOnGridSymbol && !localGridPositionOpen && blockingSnapshotPosition
        ? (['SELL', 'SHORT'].includes(String(blockingSnapshotPosition.side || '').toUpperCase())
          ? -Math.abs(n(blockingSnapshotPosition.qty)) : Math.abs(n(blockingSnapshotPosition.qty)))
        : null,
      reason: !snapshotSafety.configured ? 'DEVELOPER_API_NOT_CONFIGURED'
        : snapshotSafety.trusted !== true ? snapshotSafety.reason
          : snapshotPositionOnGridSymbol && !localGridPositionOpen ? 'SAME_SYMBOL_OPEN_POSITION' : null
    };
    if (settings.grid_enabled === true && snapshotEntryBlocked) {
      const safetyKey = 'GRID-SNAPSHOT:' + symbol + ':' + (snapshotSafety.reason || 'SAME_SYMBOL_OPEN');
      if (!this.unsupportedBridgeWarnings.has(safetyKey)) {
        this.unsupportedBridgeWarnings.add(safetyKey);
        await this.log('WARN', 'Grid new entry blocked by Tradetron position snapshot safety', {
          symbol,
          reason: snapshotSafety.reason || (snapshotPositionOnGridSymbol ? 'SAME_SYMBOL_OPEN_POSITION' : 'SNAPSHOT_UNTRUSTED'),
          lastSuccessAt: snapshotSafety.lastSuccessAt || null,
          note: 'Existing Grid positions still use their own simulated exit rules; API snapshots never confirm exits or fills'
        });
      }
    }
    const testnetGridEntryHold = CONFIG.deltaExecutionMode === 'testnet';
    if (settings.grid_enabled === true && testnetGridEntryHold) {
      const warningKey = 'GRID:DELTA_TESTNET_ENTRY_HOLD';
      if (!this.unsupportedBridgeWarnings.has(warningKey)) {
        this.unsupportedBridgeWarnings.add(warningKey);
        await this.log('WARN', 'Grid new entries are held in Delta Testnet mode; existing bridged Grid exits are preserved', {
          symbol,
          note: 'Grid order sizing and multi-rung lifecycle have not been migrated to the single-position Delta Testnet executor'
        });
      }
    }
    const effectiveEnabled = settings.grid_enabled === true && bridgeReady && !snapshotEntryBlocked && !testnetGridEntryHold;
    const evaluationSettings = {
      ...settings,
      grid_symbol: symbol,
      grid_enabled: effectiveEnabled,
      grid_max_positions: tradetronMode ? 1 : settings.grid_max_positions
    };
    const result = evaluateGridTick({
      settings: evaluationSettings,
      state: priorState,
      price: mark,
      equity: n(account?.equity),
      available: n(account?.available),
      contractValue: n(product.contract_value) || 1,
      makerFeeRate: Number.isFinite(Number(product.maker_commission_rate)) ? Number(product.maker_commission_rate) : 0.0002,
      slippagePct: 0.02,
      candles: this.getCandles(symbol, '1m'),
      dataFresh,
      emergencyStop: settings.emergency_stop === true,
      timestamp: Date.now(),
      maxLeverage: n(settings.max_leverage) || 3
    });
    const gridState = result.state;
    let bridgeActionThisCycle = false;

    if (tradetronMode && bridgeReady) {
      // Route exits first. A failed/ambiguous exit restores the local position
      // and hard-stops the grid rather than pretending the Tradetron position closed.
      for (const trade of result.exited) {
        const parentExecutionId = String(trade.bridgeExecutionId || '');
        if (!parentExecutionId) continue; // legacy local-only position; never invent an external exit
        const exitExecutionId = parentExecutionId + '-X-' + Math.floor(Date.now() / 1000).toString(36);
        const rawExit = {
          source: 'tradetron_grid_bridge',
          parent_execution_id: parentExecutionId,
          grid_level: n(trade.levelIndex) + 1,
          exit_price: n(trade.exitPrice),
          reason: String(trade.reason || 'GRID_EXIT')
        };
        try {
          await db.upsert('dd_orders', {
            id: exitExecutionId,
            product_id: n(product.id),
            symbol,
            side: 'sell',
            order_type: 'tradetron_grid_exit',
            size: n(trade.qty),
            state: 'PENDING',
            client_order_id: exitExecutionId,
            role: 'EXIT',
            strategy: 'GRID',
            execution_id: exitExecutionId,
            raw: rawExit
          }, 'client_order_id');
          const sent = await bridge.emitExit({
            symbol,
            side: 'BUY',
            reason: trade.reason || 'GRID_TARGET',
            executionId: exitExecutionId
          });
          if (!sent?.ok) throw new Error(sent?.reason || 'Tradetron Grid exit was not accepted');
          await db.update('dd_orders', 'client_order_id=eq.' + encodeURIComponent(exitExecutionId), {
            state: 'SIGNAL_SENT',
            updated_at: iso(),
            raw: { ...rawExit, bridge_accepted: true, bridge_response: sent.response || 'Ok', trigger_key: sent.triggerKey || null }
          });
          await db.update('dd_orders', 'client_order_id=eq.' + encodeURIComponent(parentExecutionId), {
            state: 'EXITED',
            updated_at: iso(),
            raw: {
              source: 'tradetron_grid_bridge',
              bridge_accepted: true,
              entry_price: n(trade.entryPrice),
              stop_price: n(trade.stopPrice),
              tp_price: n(trade.targetPrice),
              exit_price: n(trade.exitPrice),
              exit_reason: String(trade.reason || 'GRID_EXIT'),
              closed_at: iso()
            }
          });
          bridgeActionThisCycle = true;
          await this.log('INFO', 'Tradetron Grid exit signal accepted; direct Delta order skipped', {
            symbol, strategy: 'GRID', qty: n(trade.qty), exit: n(trade.exitPrice),
            reason: trade.reason, executionId: exitExecutionId, parentExecutionId,
            triggerKey: sent.triggerKey || null, tradetronMode: 'LIVE_OFFLINE'
          });
        } catch (error) {
          const originalPosition = (priorState.positions || []).find(position => String(position.id) === String(trade.id));
          if (originalPosition && !gridState.positions.some(position => String(position.id) === String(originalPosition.id))) {
            gridState.positions.push({ ...originalPosition });
          }
          gridState.realizedPnl = n(gridState.realizedPnl) - n(trade.netPnl);
          gridState.dayPnl = n(gridState.dayPnl) - n(trade.netPnl);
          gridState.trades = (gridState.trades || []).filter(row => String(row.id) !== String(trade.id));
          gridState.openRiskUsd = gridState.positions.reduce((sum, position) => sum + Math.max(0, n(position.riskUsd)), 0);
          gridState.pausedReason = 'GRID_BRIDGE_EXIT_UNCONFIRMED';
          gridState.status = 'HALTED';
          gridState.events = [...(gridState.events || []), {
            type: 'HALT', reason: gridState.pausedReason, symbol, at: iso(), price: mark
          }].slice(-80);
          await this.log('ERROR', 'Tradetron Grid exit unconfirmed; grid halted fail-closed', {
            symbol, qty: n(trade.qty), reason: trade.reason, executionId: exitExecutionId,
            parentExecutionId, error: error.message
          });
        }
      }

      // New entries are sent only after the target/range/stop logic passes.
      // Store a PENDING reservation before calling Tradetron so another scanner
      // strategy cannot race the same symbol while the API response is unknown.
      for (const position of result.entered) {
        const executionId = 'TTG-' + symbol + '-' + (n(position.levelIndex) + 1) + '-' + Date.now().toString(36);
        position.bridgeExecutionId = executionId;
        const rawEntry = {
          source: 'tradetron_grid_bridge',
          grid_level: n(position.levelIndex) + 1,
          entry_price: n(position.entryPrice),
          stop_price: n(position.stopPrice),
          tp_price: n(position.targetPrice),
          bridge_accepted: false
        };
        try {
          await db.upsert('dd_orders', {
            id: executionId,
            product_id: n(product.id),
            symbol,
            side: 'buy',
            order_type: 'tradetron_signal',
            size: n(position.qty),
            state: 'PENDING',
            client_order_id: executionId,
            role: 'ENTRY',
            strategy: 'GRID',
            execution_id: executionId,
            raw: rawEntry
          }, 'client_order_id');
          const sent = await bridge.emitEntry({
            symbol,
            side: 'BUY',
            qty: position.qty,
            entryPrice: position.entryPrice,
            sl: position.stopPrice,
            tp1: position.targetPrice,
            tp: position.targetPrice,
            executionId,
            strategy: 'GRID'
          });
          if (sent?.positionSafetyBlocked === true) {
            await db.update('dd_orders', 'client_order_id=eq.' + encodeURIComponent(executionId), {
              state: 'FAILED',
              updated_at: iso(),
              raw: { ...rawEntry, position_safety_blocked: true, global_position_cap_blocked: sent.globalPositionCapBlocked === true, block_reason: sent.reason || 'POSITION_SAFETY_BLOCKED' }
            });
            gridState.positions = (gridState.positions || []).filter(row =>
              String(row?.id ?? '') !== String(position?.id ?? '') &&
              String(row?.bridgeExecutionId || '') !== executionId
            );
            gridState.openRiskUsd = gridState.positions.reduce((sum, row) => sum + Math.max(0, n(row.riskUsd)), 0);
            gridState.events = [...(gridState.events || []), {
              type: 'BLOCK',
              reason: sent.globalPositionCapBlocked === true ? 'GLOBAL_OPEN_POSITION_LIMIT' : 'POSITION_SAFETY_BLOCKED',
              detail: sent.reason || null,
              symbol, at: iso(), price: mark, levelIndex: n(position.levelIndex)
            }].slice(-80);
            await this.log('WARN', 'Grid entry blocked by final Tradetron position-cap safety guard', {
              symbol, qty: n(position.qty), gridLevel: n(position.levelIndex) + 1,
              executionId, reason: sent.reason || 'POSITION_SAFETY_BLOCKED',
              globalPositionCapBlocked: sent.globalPositionCapBlocked === true
            });
            continue;
          }
          if (!sent?.ok) throw new Error(sent?.reason || 'Tradetron Grid entry was not accepted');
          await db.update('dd_orders', 'client_order_id=eq.' + encodeURIComponent(executionId), {
            state: 'SIGNAL_SENT',
            updated_at: iso(),
            raw: { ...rawEntry, bridge_accepted: true, bridge_response: sent.response || 'Ok', trigger_key: sent.triggerKey || null }
          });
          bridgeActionThisCycle = true;
          await this.log('INFO', 'Tradetron Grid entry signal accepted; direct Delta order skipped', {
            symbol, strategy: 'GRID', side: 'BUY', qty: n(position.qty),
            entry: n(position.entryPrice), sl: n(position.stopPrice), tp: n(position.targetPrice),
            gridLevel: n(position.levelIndex) + 1, executionId,
            triggerKey: sent.triggerKey || null, tradetronMode: 'LIVE_OFFLINE'
          });
        } catch (error) {
          // The request may have reached Tradetron even if the response was
          // lost. Keep the pending reservation and position record, then stop
          // rather than resubmit or accidentally overlap a Momentum/Scalping entry.
          gridState.pausedReason = 'GRID_BRIDGE_ENTRY_UNCONFIRMED';
          gridState.status = 'HALTED';
          gridState.events = [...(gridState.events || []), {
            type: 'HALT', reason: gridState.pausedReason, symbol, at: iso(), price: mark,
            levelIndex: position.levelIndex
          }].slice(-80);
          await this.log('ERROR', 'Tradetron Grid entry unconfirmed; grid halted fail-closed', {
            symbol, qty: n(position.qty), gridLevel: n(position.levelIndex) + 1,
            executionId, error: error.message
          });
        }
      }

      // Keep the Grid entry reservation fresh while the single Tradetron net
      // position is managed, so Momentum/Scalping cannot open a duplicate ETH/BTC position.
      for (const position of gridState.positions || []) {
        const executionId = String(position.bridgeExecutionId || '');
        if (!executionId) continue;
        try {
          await db.update('dd_orders',
            'client_order_id=eq.' + encodeURIComponent(executionId) + '&state=in.(PENDING,SIGNAL_SENT)',
            { updated_at: iso() });
        } catch (error) {
          await this.log('WARN', 'Grid Tradetron reservation refresh failed', {
            symbol, executionId, error: error.message
          });
        }
      }
    }

    await db.update('dd_settings', 'id=eq.1', { grid_state: gridState, updated_at: iso() });
    settings.grid_state = gridState;
    settings.grid_bridge_action_this_cycle = bridgeActionThisCycle;

    const eventTime = result.state.lastTickAt;
    const newEvents = (gridState.events || []).filter(event => event.at === eventTime);
    for (const event of newEvents) {
      if (!['ENTRY', 'EXIT', 'HALT', 'PAUSE', 'BLOCK'].includes(event.type)) continue;
      await this.log(event.type === 'HALT' ? 'WARN' : event.type === 'BLOCK' ? 'WARN' : 'INFO',
        'Grid strategy ' + event.type,
        {
          symbol, ...event,
          simulatorOnly: !tradetronMode,
          tradetronSignalMode: tradetronMode,
          liveOrdersSent: false
        });
    }
  }

  async refreshProducts({ executionMode = CONFIG.deltaExecutionMode } = {}) {
    // Keep the full production product universe for scanning. Testnet product
    // metadata is a separate, symbol-matched overlay used only for execution.
    const raw = await this.adapter.products();
    const marketProducts = (Array.isArray(raw) ? raw : []).filter(product =>
      product?.contract_type === 'perpetual_futures' &&
      product?.state === 'live' &&
      product?.trading_status === 'operational' &&
      product?.only_reduce_only_orders_allowed !== true &&
      product?.product_specs?.only_reduce_only_orders_allowed !== true
    );

    let executionProducts = [];
    let executionCatalogError = null;
    if (executionMode === 'testnet') {
      try {
        const testnetRows = await this.adapter.executionProducts();
        executionProducts = (Array.isArray(testnetRows) ? testnetRows : []).filter(isEligibleDeltaTestnetPerpetualProduct);
      } catch (error) {
        executionCatalogError = String(error?.message || error).slice(0, 220);
        await this.log('WARN', 'Delta Testnet product catalogue unavailable; all new entries remain scan-only', {
          error: executionCatalogError,
          executionLocked: true
        }).catch(() => {});
      }
    }

    const testnetBySymbol = new Map(executionProducts.map(product => [
      String(product.symbol).trim().toUpperCase(), product
    ]));
    const catalogueMissingSymbols = executionMode === 'testnet'
      ? DELTA_TESTNET_FUTURES_ALLOWLIST.filter(symbol => !testnetBySymbol.has(symbol))
      : [...DELTA_TESTNET_FUTURES_ALLOWLIST];
    const active = marketProducts.map(marketProduct => {
      if (executionMode !== 'testnet') return marketProduct;
      const symbol = String(marketProduct.symbol || '').toUpperCase();
      const testnetProduct = testnetBySymbol.get(symbol);
      if (!testnetProduct) {
        return {
          ...marketProduct,
          marketDataProductId: marketProduct.id ?? null,
          id: null,
          executionProductAvailable: false,
          contract_value: 0,
          notional_type: null,
          max_leverage_notional: 0,
          default_leverage: 0,
          taker_commission_rate: 0,
          maker_commission_rate: 0
        };
      }
      return {
        ...marketProduct,
        ...testnetProduct,
        marketDataProductId: marketProduct.id ?? null,
        id: Number(testnetProduct.id ?? testnetProduct.product_id),
        executionProductAvailable: true
      };
    });

    const activeExecutionSymbols = new Set(active
      .filter(product => product.executionProductAvailable === true)
      .map(product => String(product.symbol || '').trim().toUpperCase()));
    const missingFromTestnetCatalog = catalogueMissingSymbols;
    const missingFromMarketDataUniverse = DELTA_TESTNET_FUTURES_ALLOWLIST.filter(symbol =>
      testnetBySymbol.has(symbol) && !activeExecutionSymbols.has(symbol)
    );
    const missingTestnetSymbols = DELTA_TESTNET_FUTURES_ALLOWLIST.filter(symbol =>
      missingFromTestnetCatalog.includes(symbol) || missingFromMarketDataUniverse.includes(symbol)
    );
    const availableTestnetAllowlistSymbols = DELTA_TESTNET_FUTURES_ALLOWLIST.filter(symbol =>
      activeExecutionSymbols.has(symbol)
    );
    // Full-catalog readiness is diagnostic only. Each entry is independently
    // checked against its own verified Testnet product below; one unmapped
    // allowlist member must not disable the other valid symbols.
    this.testnetExecutionCatalogReady = executionMode === 'testnet' &&
      missingTestnetSymbols.length === 0;

    this.products = active;
    this.productMap = new Map(active.map(product => [String(product.symbol).toUpperCase(), product]));
    this.lastUniverseRefresh = Date.now();
    await this.log('INFO', 'Delta product universe refreshed', {
      active: active.length,
      marketDataProducts: marketProducts.length,
      testnetExecutionProducts: testnetBySymbol.size,
      testnetExecutionSymbols: [...testnetBySymbol.keys()].sort(),
      testnetAllowlistExpected: DELTA_TESTNET_FUTURES_ALLOWLIST,
      testnetAllowlistAvailable: availableTestnetAllowlistSymbols,
      testnetAllowlistAvailableCount: availableTestnetAllowlistSymbols.length,
      testnetAllowlistMissing: missingTestnetSymbols,
      testnetAllowlistMissingFromTestnetCatalog: missingFromTestnetCatalog,
      testnetAllowlistMissingFromMarketDataUniverse: missingFromMarketDataUniverse,
      testnetAllowlistPartialReady: executionMode === 'testnet' && availableTestnetAllowlistSymbols.length > 0,
      testnetAllowlistReady: this.testnetExecutionCatalogReady,
      executionCatalogError
    });
  }

  async refreshTickers() {
    const raw = await this.adapter.tickers();
    const all = (Array.isArray(raw) ? raw : []).filter(x => x.contract_type === 'perpetual_futures');
    const next = new Map();
    for (const t of all) {
      const symbol = String(t.symbol || '').toUpperCase();
      const p = this.productMap.get(symbol);
      if (!p) continue;
      next.set(symbol, { ...t, symbol });
    }
    const ranked = [...next.values()].sort((a, b) => n(b.turnover_usd || b.turnover) - n(a.turnover_usd || a.turnover));
    this.tickerMap = new Map(ranked.map(x => [x.symbol, x]));
    this.updateCandleCacheUniverse(ranked);
    if (ranked.length) this.lastTickAt = Date.now();
    this.lastTickerFetch = Date.now();
  }

  async cacheMarketState(signalSymbols = []) {
    // Persist only market metadata for symbols that produced a confirmed,
    // risk-approved signal. The scanner and all strategies continue to use
    // live in-memory tickers/candles; quote churn is never written here.
    const requested = new Set((Array.isArray(signalSymbols) ? signalSymbols : [])
      .map(value => String(value || '').trim().toUpperCase())
      .filter(value => /^[A-Z0-9]+USD$/.test(value)));
    if (!requested.size) return 0;
    const rows = [...this.tickerMap.values()]
      .filter(ticker => requested.has(String(ticker?.symbol || '').toUpperCase()))
      .map((ticker, index) => {
        const p = this.productMap.get(ticker.symbol) || {};
        const bid = n(ticker.quotes?.best_bid ?? ticker.best_bid);
        const ask = n(ticker.quotes?.best_ask ?? ticker.best_ask);
        const mid = bid > 0 && ask > 0 ? (bid + ask) / 2 : 0;
        return {
          symbol: ticker.symbol,
          product_id: n(p.marketDataProductId ?? p.id),
          contract_type: p.contract_type || 'perpetual_futures',
          state: p.state || 'live',
          trading_status: p.trading_status || 'operational',
          underlying_asset: String(p.underlying_asset || p.contract_unit_currency || ticker.symbol || '').replace(/USD$/i, ''),
          price: n(ticker.mark_price || ticker.close),
          mark_price: n(ticker.mark_price),
          change_24h: n(ticker.ltp_change_24h),
          turnover_usd: n(ticker.turnover_usd || ticker.turnover),
          volume: n(ticker.volume),
          open_interest: n(ticker.open_interest),
          bid, ask,
          spread_pct: mid > 0 ? (ask - bid) / mid * 100 : 0,
          tick_size: n(p.tick_size),
          contract_value: n(p.contract_value),
          notional_type: p.notional_type || null,
          max_leverage: n(p.default_leverage),
          max_leverage_notional: n(p.max_leverage_notional),
          position_notional_limit: n(p.position_notional_limit || p.position_limit_notional),
          market_rank: index + 1,
          active: true,
          cached_at: iso(),
          details: {
            description: p.description || null,
            shortDescription: p.short_description || null,
            marketDataProductId: p.marketDataProductId ?? null,
            executionProductAvailable: p.executionProductAvailable ?? null,
            makerFee: n(p.maker_commission_rate),
            takerFee: n(p.taker_commission_rate),
            launchTime: p.launch_time || null,
            settlementTime: p.settlement_time || null,
            productSpecs: p.product_specs || null,
            tags: p.tags || p.ui_config?.tags || []
          }
        };
      });
    const changed = rows.filter(row =>
      this.marketCacheFingerprints.get(row.symbol) !== marketMetadataFingerprint(row)
    );
    if (!changed.length) return 0;
    await db.upsertMany('dd_market_cache', changed, 'symbol');
    for (const row of changed) this.marketCacheFingerprints.set(row.symbol, marketMetadataFingerprint(row));
    return changed.length;
  }

  async removeStaleUniverseRows(table, symbols) {
    const keep = [...new Set((Array.isArray(symbols) ? symbols : [])
      .map(value => String(value || '').toUpperCase())
      .filter(value => /^[A-Z0-9]+USD$/.test(value)))];
    if (!keep.length) return; // Fail closed: never delete cache rows when the active universe is empty.
    try {
      await db.remove(table, 'symbol=not.in.(' + keep.join(',') + ')');
    } catch (error) {
      await this.log('WARN', 'Stale market-universe cache cleanup failed', { table, error: error.message });
    }
  }

  shouldLogCandleFailure(key, now = Date.now()) {
    const cooldownMs = CONFIG.deltaExecutionMode === 'testnet'
      ? CANDLE_TESTNET_WARMUP_RETRY_MS
      : CANDLE_WARMUP_RETRY_MS;
    const previous = this.candleFailureLogAt.get(key) || 0;
    if (!shouldEmitThrottledLog(previous, now, cooldownMs)) return false;
    this.candleFailureLogAt.set(key, now);
    return true;
  }

  shouldLogWebSocketWarning(now = Date.now()) {
    if (!shouldEmitThrottledLog(this.lastWsWarningAt, now, WS_ERROR_LOG_COOLDOWN_MS)) return false;
    this.lastWsWarningAt = now;
    return true;
  }

  async refreshCandle(symbol, resolution) {
    const normalizedSymbol = String(symbol || '').trim().toUpperCase();
    if (!['1m', '5m', '15m', '1h'].includes(resolution) || !this.candleCacheSymbols.has(normalizedSymbol)) return [];
    symbol = normalizedSymbol;
    const key = resolution + ':' + symbol;
    // Track attempts even when the API fails or returns a partial series. Testnet
    // mode uses a longer cooldown so thin/empty products cannot trigger retry storms.
    this.candleFetchAt.set(key, Date.now());
    const value = await this.adapter.candles(symbol, resolution, resolution === '1h' ? 260 : 100);
    const normalized = normalizeCandleBatch(value, resolution, {
      minCandles: resolution === '1h' ? 200 : MIN_RAW_CANDLES_FOR_ATR,
      maxAgeIntervals: candleMaxAgeIntervals(resolution, CONFIG.deltaExecutionMode === 'testnet')
    });
    if (!normalized.ok) {
      const detail = {
        symbol, resolution, reason: normalized.reason,
        count: normalized.count ?? (Array.isArray(value) ? value.length : null),
        index: normalized.index ?? null,
        latestTimestamp: normalized.latest ?? null,
        ageSeconds: normalized.ageSeconds ?? null,
        preservedCandleCount: this.getCandles(symbol, resolution).length,
        retryAfterMs: CONFIG.deltaExecutionMode === 'testnet'
          ? CANDLE_TESTNET_WARMUP_RETRY_MS : CANDLE_WARMUP_RETRY_MS
      };
      if (this.shouldLogCandleFailure(key)) {
        await this.log('WARN', 'Candle REST batch rejected; preserving prior valid series', detail);
      }
      const error = new Error('candle_batch_rejected:' + normalized.reason);
      error.code = normalized.reason;
      error.retryAfterMs = detail.retryAfterMs;
      throw error;
    }
    const rows = normalized.candles.slice(resolution === '1h' ? -260 : -120);
    const previousRows = this.getCandles(symbol, resolution);
    if (this.rejectAtrSpike(symbol, resolution, previousRows, rows, 'REST')) return this.getCandles(symbol, resolution);
    this.candles.set(key, rows);
    this.candleFailureLogAt.delete(key);
    await this.log('INFO', 'Candle REST batch normalized', {
      symbol, resolution, candleCount: rows.length,
      firstTimestamp: rows[0]?.time ?? null,
      lastTimestamp: rows.at(-1)?.time ?? null
    });
    return rows;
  }

  preserveCandleCacheForHealing(reason) {
    const symbols = new Set(this.candleCacheSymbols);
    // Do not throw away validated history on a transient socket outage.
    // Stale series trigger REST rewarm after cooldown and are blocked from
    // generating executable signals by applyTestnetCandleFreshness().
    this.candleWarmCursor = 0;
    this.candleRestHealingNeeded = true;
    if (this.shouldLogWebSocketWarning()) {
      void this.log('WARN', 'WebSocket disconnected; preserving cached candles for REST fallback', {
        reason, symbolCount: symbols.size,
        cachedSeriesCount: [...this.candles.keys()].filter(key => /^(1m|5m|15m):/.test(key)).length,
        note: 'Stale candle series are blocked from entries until they refresh'
      }).catch(() => {});
    }
  }

  rejectAtrSpike(symbol, resolution, previousCandles, candidateCandles, source = 'unknown') {
    if (!Array.isArray(previousCandles) || !Array.isArray(candidateCandles) || previousCandles.length < 16 || candidateCandles.length < 16) return false;
    const previousAtr = calculateAtr(previousCandles);
    const candidateAtr = calculateAtr(candidateCandles);
    const jump = detectAtrSpike(previousAtr, candidateAtr, 3);
    if (!jump) return false;
    const key = resolution + ':' + symbol;
    const now = Date.now();
    const cooldownMs = CONFIG.deltaExecutionMode === 'testnet' ? CANDLE_TESTNET_WARMUP_RETRY_MS : CANDLE_WARMUP_RETRY_MS;
    let tailSanitized = false;
    const previousTail = previousCandles.at(-1);
    const candidatePreviousTail = candidateCandles.at(-2);
    const candidateTail = candidateCandles.at(-1);
    // On a new time bucket, the previously-forming candle becomes closed. If
    // that exact candle causes the 3x jump, replace its OHLCV with the prior
    // valid bar while retaining its timestamp so subsequent buckets can advance.
    if (previousTail && candidatePreviousTail && candidateTail &&
        Number(candidatePreviousTail.time) === Number(previousTail.time) &&
        Number(candidateTail.time) > Number(previousTail.time)) {
      const sanitized = replaceOutlierCandleWithPrevious(previousCandles);
      if (sanitized) {
        this.candles.set(key, sanitized.slice(-120));
        tailSanitized = true;
      }
    }

    const previousLogAt = this.lastAtrJumpLogAt.get(key) || 0;
    if (shouldEmitThrottledLog(previousLogAt, now, cooldownMs)) {
      this.lastAtrJumpLogAt.set(key, now);
      void this.log('DEBUG', 'ATR 3x jump ignored; preserving previous valid candle series', {
        symbol, resolution, source,
        previousAtr: Number(jump.previousAtr.toFixed(10)), candidateAtr: Number(jump.candidateAtr.toFixed(10)),
        ratio: Number(jump.ratio.toFixed(3)),
        previousCandleTimestamp: previousTail?.time ?? null,
        candidateCandleTimestamp: candidateTail?.time ?? null,
        tailSanitized,
        action: tailSanitized
          ? 'suspect candle OHLCV replaced with previous valid candle values'
          : 'candidate candle series rejected; previous valid cache retained'
      }).catch(() => {});
    }
    return true;
  }

  recordAtrDiagnostics(signal) {
    const symbol = String(signal?.symbol || '').toUpperCase();
    if (!symbol) return;
    for (const item of [
      { resolution: '5m', value: Number(signal.atr5) },
      { resolution: '15m', value: Number(signal.atr15) }
    ]) {
      if (!Number.isFinite(item.value) || item.value <= 0) continue;
      const key = item.resolution + ':' + symbol;
      const previous = this.lastObservedAtr.get(key);
      if (Number.isFinite(previous) && previous > 0) {
        const ratio = Math.max(previous, item.value) / Math.min(previous, item.value);
        if (ratio >= 3) {
          const candles = this.getCandles(symbol, item.resolution);
          void this.log('DEBUG', 'ATR changed by at least 3x between analyses; candle guard retained the last valid series when applicable', {
            symbol, resolution: item.resolution, previousAtr: previous,
            currentAtr: item.value, ratio: Number(ratio.toFixed(3)),
            candleCount: candles.length,
            firstTimestamp: candles[0]?.time ?? null,
            lastTimestamp: candles.at(-1)?.time ?? null,
            candlesFresh: signal.candlesFresh === true
          }).catch(() => {});
        }
      }
      this.lastObservedAtr.set(key, item.value);
    }
  }

  scheduleCandleHealing(symbol, resolution, reason) {
    const key = resolution + ':' + symbol;
    if (this.candleHealingInFlight.has(key)) return;
    this.candleHealingInFlight.add(key);
    void (async () => {
      try {
        if (CONFIG.deltaExecutionMode !== 'testnet' && this.shouldLogCandleFailure(key)) {
          await this.log('WARN', 'Starting REST candle healing after rejected WebSocket update', {
            symbol, resolution, reason
          });
        }
        await this.refreshCandle(symbol, resolution);
      } catch (error) {
        if (this.shouldLogCandleFailure(key)) {
          await this.log('WARN', 'REST candle healing failed; previous validated cache preserved', {
            symbol, resolution, reason, error: String(error?.message || error).slice(0, 200),
            preservedCandleCount: this.getCandles(symbol, resolution).length,
            retryAfterMs: CONFIG.deltaExecutionMode === 'testnet'
              ? CANDLE_TESTNET_WARMUP_RETRY_MS : CANDLE_WARMUP_RETRY_MS
          });
        }
      } finally {
        this.candleHealingInFlight.delete(key);
      }
    })();
  }

  updateCandleCacheUniverse(rankedTickers = [...this.tickerMap.values()]) {
    const nextSymbols = selectTopCandleSymbols(rankedTickers, this.candleCacheLimit);
    this.candleCacheSymbols = nextSymbols;
    const pruned = pruneCandleCacheState({
      candles: this.candles,
      eligibleSymbols: nextSymbols,
      metadataMaps: [
        this.candleFetchAt,
        this.candleFailureLogAt,
        this.candleUpdateCounts,
        this.lastObservedAtr,
        this.lastAtrJumpLogAt
      ],
      healingInFlight: this.candleHealingInFlight
    });
    const removed = pruned.removedSeries + pruned.removedMetadataEntries + pruned.removedHealingKeys;
    this.syncCandleWebSocketSubscription();
    if (removed > 0 && Date.now() - this.lastCandleCachePruneLogAt >= 60_000) {
      this.lastCandleCachePruneLogAt = Date.now();
      void this.log('INFO', 'Candle cache bounded to top turnover-ranked symbols', {
        cacheLimit: this.candleCacheLimit,
        eligibleSymbols: nextSymbols.size,
        cachedSeries: this.candles.size,
        removedSeries: pruned.removedSeries,
        removedMetadataEntries: pruned.removedMetadataEntries,
        removedHealingKeys: pruned.removedHealingKeys
      }).catch(() => {});
    }
    return nextSymbols;
  }

  async refreshHourlyTrendCandles() {
    const now = Date.now();
    const ranked = [...this.tickerMap.values()].sort((a, b) =>
      n(b.turnover_usd || b.turnover) - n(a.turnover_usd || a.turnover)).slice(0, 40);
    let refreshed = 0, failed = 0;
    for (const ticker of ranked) {
      const symbol = String(ticker?.symbol || '').toUpperCase();
      if (!symbol || now - Math.max(this.hourlyCandleRefreshAt.get(symbol) || 0, this.candleFetchAt.get('1h:' + symbol) || 0) < 10 * 60 * 1000) continue;
      this.candleCacheSymbols.add(symbol);
      try {
        const rows = await this.refreshCandle(symbol, '1h');
        if (rows.length < 201) throw new Error('1h EMA history has fewer than 200 completed candles');
        this.hourlyCandleRefreshAt.set(symbol, Date.now());
        refreshed += 1;
      } catch (error) {
        failed += 1;
        await this.log('WARN', '1h REST trend candle refresh failed; signal entries remain blocked for this symbol', {
          symbol, error: String(error?.message || error).slice(0, 200),
          cachedCandles: this.getCandles(symbol, '1h').length, executionBlocked: true
        }).catch(() => {});
      }
    }
    if (refreshed || failed) await this.log('INFO', '1h REST trend candle refresh cycle completed', {
      refreshed, failed, universe: ranked.length, refreshIntervalMs: 600000
    }).catch(() => {});
  }

  async refreshGridVerifiedPool(settings = {}) {
    if (Date.now() - this.gridVerifiedPoolRefreshedAt < 5 * 60 * 1000) return this.gridVerifiedPool;
    this.gridVerifiedPoolRefreshedAt = Date.now();
    const ranked = [...this.tickerMap.values()]
      .filter(ticker => isAllowedDeltaTestnetFutureSymbol(ticker?.symbol))
      .sort((a, b) => n(b.turnover_usd || b.turnover) - n(a.turnover_usd || a.turnover))
      .slice(0, 30);
    const qualified = [], rejected = [];
    for (const ticker of ranked) {
      const symbol = String(ticker.symbol || '').toUpperCase();
      try {
        this.candleCacheSymbols.add(symbol);
        const lastRefresh = this.gridCandleRefreshBySymbol.get(symbol) || 0;
        if (Date.now() - lastRefresh >= 5 * 60 * 1000 || this.getCandles(symbol, '1m').length < 30) {
          await this.refreshCandle(symbol, '1m');
          this.gridCandleRefreshBySymbol.set(symbol, Date.now());
        }
        const candles = this.getCandles(symbol, '1m');
        const product = await deltaExecutor.getProductMetadata(symbol);
        if (!isEligibleDeltaTestnetPerpetualProduct(product) ||
            !Number.isSafeInteger(Number(product.id)) || Number(product.id) <= 0) {
          rejected.push({ symbol, reason: 'TESTNET_PRODUCT_NOT_VERIFIED' });
          continue;
        }
        const screen = screenGridMarket({
          ticker, candles, config: settings.grid_symbol_configs?.[symbol] || {}, settings
        });
        if (!screen.qualified) {
          rejected.push({
            symbol,
            reason: screen.blockReason || 'GRID_SCREEN_FAILED',
            reasons: Array.isArray(screen.reasons) ? screen.reasons : [],
            screen
          });
          continue;
        }
        qualified.push({
          symbol, productId: Number(product.id), product, screen,
          verifiedAt: iso(), turnover: n(screen.turnover24hUsd)
        });
      } catch (error) {
        rejected.push({ symbol, reason: String(error?.message || error).slice(0, 160) });
      }
    }
    qualified.sort((a, b) => b.turnover - a.turnover);
    this.gridVerifiedPool = setGridVerifiedPool(qualified.slice(0, 6));
    await this.log('INFO', 'Dynamic Grid verified pool refreshed from market screener and Testnet product catalogue', {
      pool: this.gridVerifiedPool.map(row => ({ symbol: row.symbol, productId: row.productId, screen: row.screen })),
      rejected: rejected.slice(0, 20), candidateCount: ranked.length,
      source: 'REST candles + live ticker + Delta Testnet product metadata'
    }).catch(() => {});
    return this.gridVerifiedPool;
  }

  async refreshCandleWarmup() {
    const ranked = [...this.tickerMap.values()]
      .sort((a, b) => n(b.turnover_usd || b.turnover) - n(a.turnover_usd || a.turnover));
    if (!ranked.length) return;
    this.updateCandleCacheUniverse(ranked);
    const cacheRanked = ranked.filter(row => this.candleCacheSymbols.has(String(row.symbol || '').toUpperCase()));
    if (!cacheRanked.length) return;

    const testnetCandleMode = CONFIG.deltaExecutionMode === 'testnet';
    const warmupBatchSize = testnetCandleMode
      ? CANDLE_TESTNET_WARMUP_BATCH_SIZE : CANDLE_WARMUP_BATCH_SIZE;
    const retryAfterMs = testnetCandleMode
      ? CANDLE_TESTNET_WARMUP_RETRY_MS : CANDLE_WARMUP_RETRY_MS;
    const plan = planCandleWarmup(
      cacheRanked.map(row => row.symbol),
      this.candles,
      this.candleFetchAt,
      this.candleWarmCursor,
      warmupBatchSize,
      Date.now(),
      retryAfterMs,
      testnetCandleMode
    );
    this.candleWarmCursor = plan.nextCursor;
    if (!plan.work.length) return;

    let cursor = 0;
    let warmed = 0;
    let failed = 0;
    const runner = async () => {
      while (cursor < plan.work.length) {
        const [symbol, resolution] = plan.work[cursor++];
        try {
          const rows = await this.refreshCandle(symbol, resolution);
          const minimumRows = resolution === '1m' ? 21 : 31;
          if (rows.length >= minimumRows) warmed++;
        } catch (e) {
          failed++;
          const key = resolution + ':' + symbol;
          if (this.shouldLogCandleFailure(key)) {
            await this.log('WARN', testnetCandleMode
              ? 'Testnet candle refresh unavailable; cached history preserved'
              : 'Candle warmup failed', {
              symbol, resolution, error: e.message,
              preservedCandleCount: this.getCandles(symbol, resolution).length,
              retryAfterMs
            });
          }
        }
      }
    };
    // Production keeps the normal high-throughput batch. Testnet execution uses
    // two concurrent REST reads and a smaller batch to avoid error/retry floods.
    const concurrency = testnetCandleMode ? CANDLE_TESTNET_WARMUP_CONCURRENCY : 6;
    await Promise.all(Array.from({ length: concurrency }, () => runner()));
    this.lastCandleRefresh = Date.now();
    await this.log('INFO', 'Candle warm-up batch finished', {
      symbolsQueued: plan.symbols.length,
      seriesQueued: plan.work.length,
      seriesReady: warmed,
      seriesFailed: failed,
      nextCursor: plan.nextCursor,
      universe: ranked.length,
      candleCacheUniverse: cacheRanked.length,
      candleCacheLimit: this.candleCacheLimit
    });
  }

  candleSeriesIsFresh(symbol, resolution, now = Date.now()) {
    const series = this.getCandles(symbol, resolution);
    const intervalSeconds = ({ '1m': 60, '5m': 300, '15m': 900 })[resolution];
    if (!intervalSeconds || !series.length) return false;
    const latest = normalizeEpochSeconds(series.at(-1)?.time);
    if (latest === null) return false;
    const ageSeconds = now / 1000 - latest;
    return Number.isFinite(ageSeconds) && ageSeconds >= -intervalSeconds && ageSeconds <= intervalSeconds * candleMaxAgeIntervals(resolution, CONFIG.deltaExecutionMode === 'testnet');
  }

  applyTestnetCandleFreshness(signal, entryResolution) {
    if (CONFIG.deltaExecutionMode !== 'testnet' || !signal) return;
    const resolutions = [...new Set([entryResolution, '5m', '15m'])];
    const stale = resolutions.filter(resolution => !this.candleSeriesIsFresh(signal.symbol, resolution));
    if (!stale.length) return;
    signal.candlesFresh = false;
    signal.ready = false;
    signal.blocked = [...new Set([
      ...(Array.isArray(signal.blocked) ? signal.blocked : []),
      'Fresh candles unavailable or stale: ' + stale.join(', ')
    ])];
  }

  getCandles(symbol, resolution) {
    return this.candles.get(resolution + ':' + symbol) || [];
  }

  btcSymbol() {
    if (this.productMap.has('BTCUSD')) return 'BTCUSD';
    return [...this.productMap.keys()].find(x => x.toUpperCase().startsWith('BTC')) || '';
  }

  positionSizing(signal, account, settings) {
    const testnet = CONFIG.deltaExecutionMode === 'testnet';
    const symbol = String(signal?.symbol || 'UNKNOWN').toUpperCase();
    const equity = n(account?.equity);
    const available = n(account?.available);
    const productMeta = this.productMap?.get(symbol) || null;
    const tickerMeta = this.tickerMap?.get(symbol) || null;
    const contractValueCandidates = [
      ['signal.contractValue', signal?.contractValue],
      ['signal.contract_value', signal?.contract_value],
      ['signal.product.contract_value', signal?.product?.contract_value],
      ['signal.ticker.contract_value', signal?.ticker?.contract_value],
      ['tickerMap.contract_value', tickerMeta?.contract_value],
      ['productMap.contract_value', productMeta?.contract_value]
    ];
    const resolvedContractValue = contractValueCandidates.find(([, value]) => n(value) > 0);
    const contractValue = n(resolvedContractValue?.[1]);
    const contractValueSource = resolvedContractValue?.[0] || null;
    const notionalType = signal?.notionalType ?? signal?.notional_type ??
      signal?.product?.notional_type ?? productMeta?.notional_type;
    const price = n(signal?.price);
    const stopPrice = n(signal?.sl);
    const stopDistance = stopPrice > 0 ? Math.abs(price - stopPrice) : 0;
    const riskPct = n(settings?.risk_pct || 1);
    const riskBudget = equity * riskPct / 100;
    const maxLeverage = Math.max(1, n(settings?.max_leverage || 3));

    const logSizing = (qty, reason = null, details = {}) => {
      if (!testnet) return;
      const message =
        `[Sizing] Symbol: ${symbol} | Risk: $${riskBudget.toFixed(2)} | SL: $${stopDistance.toFixed(6)} | Qty: ${qty}`;
      console.info(message, JSON.stringify({
        environment: 'testnet',
        equity,
        availableMargin: available,
        riskPct,
        contractValue,
        contractValueSource,
        executionProductAvailable: productMeta?.executionProductAvailable ?? null,
        marketDataProductId: productMeta?.marketDataProductId ?? null,
        entryPrice: price,
        stopPrice,
        stopDistance,
        notionalPerContract: price * contractValue,
        riskPerContract: stopDistance * contractValue,
        reason,
        ...details
      }));
    };

    if (testnet && productMeta?.executionProductAvailable !== true) {
      logSizing(0, 'TESTNET_PRODUCT_NOT_VERIFIED', {
        executionProductAvailable: productMeta?.executionProductAvailable ?? null,
        marketDataProductId: productMeta?.marketDataProductId ?? null,
        testnetProductId: productMeta?.id ?? null,
        contractValueAvailable: contractValue > 0
      });
      return null;
    }

    const stage = String(signal?.stage || '').toUpperCase();
    if (stage !== 'CONFIRMED') {
      logSizing(0, `signal stage ${stage || 'UNKNOWN'} is not CONFIRMED`, {
        stage,
        ready: signal?.ready === true
      });
      return null;
    }
    if (signal?.ready !== true) {
      logSizing(0, 'signal ready flag is not true', { stage, ready: false });
      return null;
    }
    if (!(Number.isFinite(Number(signal?.sl)) && Number(signal.sl) > 0)) {
      logSizing(0, `Invalid SL price (${signal?.sl === undefined || signal?.sl === null ? 'missing' : String(signal.sl)})`, {
        invalidStopPrice: signal?.sl ?? null
      });
      return null;
    }
    if (!(Number.isFinite(Number(signal?.tp)) && Number(signal.tp) > 0)) {
      logSizing(0, `Invalid TP price (${signal?.tp === undefined || signal?.tp === null ? 'missing' : String(signal.tp)})`, {
        invalidTakeProfitPrice: signal?.tp ?? null
      });
      return null;
    }
    if (
      !(equity > 0) ||
      !(contractValue > 0) ||
      !(Number.isFinite(price) && price > 0) ||
      !(Number.isFinite(stopDistance) && stopDistance > 0) ||
      !(riskBudget > 0)
    ) {
      logSizing(0, 'invalid equity, contract value, entry price, stop distance, or risk budget');
      return null;
    }

    if (notionalType && notionalType !== 'vanilla') {
      logSizing(0, 'unsupported contract notional type', {
        notionalType
      });
      return null;
    }

    const notionalPerContract = price * contractValue;
    const riskPerContract = stopDistance * contractValue;

    if (
      !Number.isFinite(notionalPerContract) ||
      !Number.isFinite(riskPerContract) ||
      !(notionalPerContract > 0) ||
      !(riskPerContract > 0)
    ) {
      logSizing(0, 'invalid per-contract notional or risk', {
        notionalPerContract,
        riskPerContract
      });
      return null;
    }

    const riskQty = Math.floor(riskBudget / riskPerContract);

    // Cap gross notional independently of leverage. Defaults to 2x equity;
    // deployments may lower/raise this with DD_MAX_NOTIONAL_EQUITY_MULTIPLIER.
    const rawNotionalMultiplier = process.env.DD_MAX_NOTIONAL_EQUITY_MULTIPLIER;
    const parsedNotionalMultiplier = rawNotionalMultiplier === undefined || String(rawNotionalMultiplier).trim() === ''
      ? 2
      : Number(rawNotionalMultiplier);
    const maxNotionalEquityMultiplier =
      Number.isFinite(parsedNotionalMultiplier) && parsedNotionalMultiplier > 0 && parsedNotionalMultiplier <= 100
        ? parsedNotionalMultiplier
        : 2;
    const configuredNotionalCap = equity * maxNotionalEquityMultiplier;
    const productNotionalCap = n(signal.maxLeverageNotional) > 0
      ? n(signal.maxLeverageNotional)
      : configuredNotionalCap;
    const notionalCap = Math.min(configuredNotionalCap, productNotionalCap);
    const maxQtyByNotional = Math.floor(notionalCap / notionalPerContract);

    const marginPerContract = notionalPerContract / maxLeverage;
    // Leave at least 90% of currently available margin unallocated for each
    // new entry. This extra Testnet liquidation buffer is deliberately
    // conservative; zero/unknown available margin produces zero margin qty.
    const maxMarginPerTrade = available > 0 ? available * 0.10 : 0;
    const maxQtyByMargin = marginPerContract > 0
      ? Math.floor(maxMarginPerTrade / marginPerContract)
      : 0;

    // Do not bypass any cap for a one-contract fallback: final quantity must
    // satisfy risk, product/equity notional, and available-margin constraints.
    const qty = Math.min(riskQty, maxQtyByNotional, maxQtyByMargin);

    if (qty < 1) {
      logSizing(0, 'BELOW_MIN_CONTRACT', {
        riskQty,
        maxQtyByNotional,
        maxQtyByMargin,
        notionalCap,
        maxNotionalEquityMultiplier,
        maxMarginPerTrade,
        marginPerContract,
        finalQty: 0
      });
      return null;
    }

    const notional = qty * notionalPerContract;
    const risk = qty * riskPerContract;
    const marginEstimate = notional / maxLeverage;

    // Defense in depth in every execution mode: missing margin data cannot
    // be treated as proof of affordability, and the final size must stay
    // within the 10% available-margin budget.
    if (!(available > 0) || marginEstimate > maxMarginPerTrade) {
      logSizing(0, 'estimated margin exceeds 10% per-trade margin cap or available margin is unavailable', {
        qty,
        notional,
        risk,
        marginEstimate,
        available,
        maxMarginPerTrade,
        maxQtyByMargin,
        finalQty: 0
      });
      return null;
    }

    logSizing(qty, null, {
      riskQty,
      maxQtyByNotional,
      maxQtyByMargin,
      notionalCap,
      maxNotionalEquityMultiplier,
      maxMarginPerTrade,
      notional,
      risk,
      marginEstimate,
      finalQty: qty
    });

    return {
      qty,
      notional,
      risk,
      marginEstimate,
      riskBudget,
      riskPerContract,
      notionalPerContract,
      riskQty,
      maxQtyByNotional,
      maxQtyByMargin,
      notionalCap,
      maxNotionalEquityMultiplier,
      maxMarginPerTrade
    };
  }

  async accountSnapshot(settings = {}) {
    if (CONFIG.deltaExecutionMode === 'testnet') {
      if (!this.privateExecutionAvailable) {
        return { equity: 0, available: 0, unrealized: 0, positions: [], privateApiAvailable: false };
      }
      try {
        const { account: wallet, positions: deltaPositions } = await checkDeltaTestnetPrivateApi(deltaExecutor);
        const positions = deltaPositions.map(position => ({
          ...position,
          size: position.signedSize,
          qty: Math.abs(n(position.signedSize)),
          mark_price: n(position.current_price),
          unrealized_pnl: n(position.unrealized_pnl),
          product_id: position.product_id
        }));
        return {
          equity: wallet.equity,
          available: wallet.available,
          unrealized: positions.reduce((sum, position) => sum + n(position.unrealized_pnl), 0),
          positions,
          privateApiAvailable: true
        };
      } catch (error) {
        this.privateExecutionAvailable = false;
        await this.log('WARN', 'Private Delta Testnet API unavailable. Continuing in SCAN-ONLY mode.', {
          error: String(error?.message || error).slice(0, 240),
          executionLocked: true
        }).catch(() => {});
        return { equity: 0, available: 0, unrealized: 0, positions: [], privateApiAvailable: false };
      }
    }
    // No external bridge or production-wallet fallback exists. When direct
    // Delta Testnet is disabled, account data is unknown and entry sizing must
    // fail closed instead of manufacturing capital or querying a live wallet.
    return {
      equity: 0,
      available: 0,
      unrealized: 0,
      positions: [],
      privateApiAvailable: false,
      executionLocked: true
    };
  }

  async recentTrades() {
    return db.select('dd_trades', 'or=(result.is.null,result.neq.SUPERSEDED)&order=closed_at.desc&limit=200');
  }

  async getStrategyPositionCapAssessment(strategy, settings = {}) {
    const strategyKey = normalizeStrategyPositionKey(strategy);
    if (!strategyKey) {
      return {
        strategy: null, limit: null, openPositions: null, pendingReservations: null,
        exposure: null, status: 'UNKNOWN', blocked: true,
        reason: 'Unsupported strategy; strategy position capacity cannot be verified'
      };
    }

    try {
      const snapshot = await loadStrategyPositionCapSnapshot({
        database: db,
        settings,
        strategies: [strategyKey]
      });
      return snapshot[strategyKey];
    } catch (error) {
      const message = 'Per-strategy position-cap snapshot unavailable for ' + strategyKey +
        '; new entries fail closed';
      await this.log('WARN', message, {
        strategy: strategyKey,
        error: String(error?.message || error).slice(0, 240)
      }).catch(() => {});
      return {
        strategy: strategyKey,
        limit: null,
        openPositions: null,
        pendingReservations: null,
        exposure: null,
        status: 'UNKNOWN',
        blocked: true,
        reason: message
      };
    }
  }

  // One analysis pass shares a single DB snapshot across every ticker's
  // Momentum/Scalping signal evaluation. openTrade() still performs its own
  // fresh lookup immediately before the final entry risk gate.
  async getStrategyPositionCapSnapshot(settings = {}) {
    const strategies = ['MOMENTUM', 'SCALPING'];
    try {
      return await loadStrategyPositionCapSnapshot({ database: db, settings, strategies });
    } catch (error) {
      await this.log('WARN', 'Shared strategy position-cap snapshot unavailable; analysis readiness fails closed', {
        strategies,
        error: String(error?.message || error).slice(0, 240)
      }).catch(() => {});
      return Object.fromEntries(strategies.map(strategy => [strategy, {
        strategy,
        limit: null,
        openPositions: null,
        pendingReservations: null,
        exposure: null,
        status: 'UNKNOWN',
        blocked: true,
        reason: 'Strategy position-cap data unavailable for ' + strategy + '; new entries fail closed'
      }]));
    }
  }

  async riskGate(signal, strategy, account, settings, openPositions, trades, suppliedPositionCap = null, guardedAutoEnabled = false) {
    const reasons = [...(signal.blocked || [])];
    const continuous = settings.continuous_mode !== false;

    if (this.leaseEnforced && (!this.running || !this.leaseManager.isHeld)) {
      reasons.push('Trading lease not held');
    }

    if (strategy === 'MOMENTUM' || strategy === 'SCALPING') {
      const normalizedScore = Number(signal?.normalizedScore);
      const normalizedScorePass =
        Number.isFinite(normalizedScore) && normalizedScore >= 80;
      if (!normalizedScorePass) {
        reasons.push('Normalized score below 80 or unavailable');
      }
    }

    if (settings.emergency_stop) reasons.push('Emergency Stop');
    if (!settings.enabled || !settings.auto_trade) reasons.push('Auto OFF');
    const directTestnetEnabled = CONFIG.directDeltaExecutionEnabled === true &&
      CONFIG.environment === 'TESTNET' && CONFIG.deltaExecutionMode === 'testnet';
    const routeBlock = getExecutionRouteBlockReason(CONFIG.deltaExecutionMode, directTestnetEnabled);
    if (routeBlock) reasons.push(routeBlock);
    if (CONFIG.deltaExecutionMode === 'testnet' && !isMarketTickFresh(this.lastTickAt)) {
      reasons.push('Market tick is stale or unavailable; new entries are blocked');
    }
    if (CONFIG.deltaExecutionMode === 'testnet' && !isAllowedDeltaTestnetFutureSymbol(signal?.symbol)) {
      reasons.push('Symbol is outside the fixed Delta Testnet futures allowlist');
    }
    const testnetProductId = Number(signal?.productId);
    if (CONFIG.deltaExecutionMode === 'testnet' && (
      signal?.executionProductAvailable !== true ||
      !Number.isSafeInteger(testnetProductId) ||
      testnetProductId <= 0
    )) {
      reasons.push('Delta Testnet route unavailable: no verified live, operational product for this symbol');
    }
    const duplicateBlocker = duplicatePositionBlocker(openPositions, signal.symbol, signal.side);
    if (duplicateBlocker) reasons.push(duplicateBlocker);
    const strategyPositionCap = guardedAutoEnabled
      ? { status: 'PASS', reason: null, guardedGlobalCap: 1 }
      : suppliedPositionCap || await this.getStrategyPositionCapAssessment(strategy, settings);
    if (strategyPositionCap.status !== 'PASS') {
      reasons.push(strategyPositionCap.reason);
    }
    // The strategy cap is independent of the global platform cap; unresolved
    // OPEN positions and pending ENTRY reservations consume a strategy slot.
    // Actual platform/product/margin limits are still validated, and duplicate-symbol
    // protection prevents repeated same-instrument entries while a position is open.
    if (!signal.candlesFresh && strategy !== 'OPTIONS_BUY') reasons.push('Fresh closed candles unavailable');
    if (n(account.equity) <= 0) reasons.push('Account equity unavailable');

    let size = null;
    if (strategy === 'OPTIONS_BUY') {
      const qty = Math.floor(this.optionQuantity(signal, account, settings));
      const cv = Math.max(1e-9, n(signal?.ticker?.contract_value) || 1);
      const mark = n(signal.mark);
      const stopPct = Math.max(1, n(settings.options_buy_stop_pct || 25));
      const notional = qty * mark * cv;
      const risk = qty * mark * (stopPct / 100) * cv;
      if (qty < 1) reasons.push('Risk budget below 1 contract');
      else if (n(account.available) > 0 && notional > n(account.available)) reasons.push('Margin / minimum contract size');
      else size = { qty, notional, risk, marginEstimate: notional };
      if (signal.executionLocked) reasons.push('Option execution route locked');
    } else if (signal.side) {
      const stage = String(signal?.stage || '').toUpperCase();
      const confirmedReady = stage === 'CONFIRMED' && signal?.ready === true;
      const stop = Number(signal?.sl);
      const target = Number(signal?.tp);

      if (stage !== 'CONFIRMED') reasons.push(`Signal stage ${stage || 'UNKNOWN'} is not CONFIRMED`);
      if (signal?.ready !== true) reasons.push('Signal ready flag is not true');

      if (!confirmedReady) {
        size = null;
      } else if (!(Number.isFinite(stop) && stop > 0)) {
        reasons.push('Invalid SL price (must be finite and > 0)');
      } else if (!(Number.isFinite(target) && target > 0)) {
        reasons.push('Invalid TP price (must be finite and > 0)');
      } else {
        if (guardedAutoEnabled) {
          // Guarded Auto does not use risk-budget sizing. The executor replaces
          // this sentinel with the verified exchange minimum contract quantity.
          size = { qty: 1, notional: null, risk: null, marginEstimate: null, sizingMode: 'EXCHANGE_MINIMUM_ONLY' };
        } else {
          size = this.positionSizing(signal, account, settings);
          if (!size) reasons.push('Margin / minimum contract size');
        }
        if (n(signal.feeRiskRatio) > n(signal.costGateRatio)) reasons.push('Fee + spread exceeds 1R cost budget');
      }
    }

    // Tradetron route readiness is enforced above so a technical CONFIRMED
    // setup outside a configured bridge basket is never marked READY.

    // Scanner-side daily loss and daily trade-count quotas are disabled by request.
    // Keep emergency stop, per-trade sizing, margin, fee/slippage and signal-quality gates.

    if (!continuous) {
      // No fixed per-engine or total position cap. The non-continuous mode may
      // still apply signal-quality cooldown/expectancy throttles below.
      const symbolTrades = trades.filter(t => t.symbol === signal.symbol);
      const last = symbolTrades[0];
      if (last && Date.now() - new Date(last.closed_at || 0).getTime() < 15 * 60 * 1000) reasons.push('15m cooldown');
      if (last && n(last.net_pnl) < 0 && Date.now() - new Date(last.closed_at || 0).getTime() < 90 * 60 * 1000) reasons.push('90m losing-symbol cooldown');

      const recent = trades.filter(t => t.strategy === strategy).slice(0, 20);
      const wins = recent.filter(t => n(t.net_pnl) > 0).length;
      const recentNet = recent.reduce((s, t) => s + n(t.net_pnl), 0);
      if (recent.length >= 10 && (wins / recent.length < 0.35 || recentNet < 0)) reasons.push('Engine expectancy throttle');

      const losses = trades.filter(t => n(t.net_pnl) < 0).slice(0, 2);
      if (losses.length >= 2) {
        const a = new Date(losses[0].closed_at || 0).getTime();
        const b = new Date(losses[1].closed_at || 0).getTime();
        if (a >= b && a - b < 90 * 60 * 1000) reasons.push('2 consecutive losses');
      }
    }
    return { reasons: [...new Set(reasons)], size };
  }

  async refreshOptionDiagnosticsSafely(settings = {}) {
    try {
      await this.refreshOptionTickers(settings);
      return true;
    } catch (error) {
      this.optionProductMap.clear();
      this.optionTickerMap.clear();
      this.lastOptionsTestnetDiagnostics = {
        executionMode: CONFIG.deltaExecutionMode,
        enabled: settings.options_enabled !== false,
        status: 'DIAGNOSTICS_ERROR',
        testnetProductsAvailable: 0,
        optionTickersAvailable: 0,
        executionLocked: true,
        error: String(error?.message || error).slice(0, 240),
        updatedAt: iso()
      };
      try {
        await this.log('WARN', 'Options diagnostics skipped after product/quote refresh failure; Momentum/Scalping scan continues', {
          error: String(error?.message || error).slice(0, 240),
          executionBlocked: true,
          orderRoutingAttempted: false
        });
      } catch (logError) {
        console.warn('[OptionsDiagnostics] Could not persist refresh warning:', safeMaintenanceError(logError));
      }
      return false;
    }
  }

  async analyseOptionsSafely(futuresItems, account, settings, openPositions) {
    try {
      return await this.analyseOptions(futuresItems, account, settings, openPositions);
    } catch (error) {
      this.lastOptionSignals = [];
      try {
        await this.log('WARN', 'Options analysis skipped after diagnostic error; Momentum/Scalping scan continues', {
          error: String(error?.message || error).slice(0, 240),
          executionBlocked: true,
          orderRoutingAttempted: false
        });
      } catch (logError) {
        console.warn('[OptionsDiagnostics] Could not persist analysis warning:', safeMaintenanceError(logError));
      }
      return [];
    }
  }

  async refreshOptionTickers(settings = {}) {
    // Public India tickers supply quotes/Greeks. In Testnet mode every symbol
    // must first match a LIVE product from the Testnet catalogue so a public
    // production product_id can never leak into a future Testnet order.
    const testnetMode = CONFIG.deltaExecutionMode === 'testnet';
    const allowTestnetShortIvHistory = testnetMode &&
      String(process.env.OPTIONS_TESTNET_SHORT_IV_HISTORY_ENABLED || '').trim().toLowerCase() === 'true';
    const ivHistoryPolicy = allowTestnetShortIvHistory
      ? { testnetExecution: true, minimumHistoryDays: 1 }
      : { testnetExecution: testnetMode, minimumHistoryDays: 7 };
    const underlyings = [...OPTION_UNDERLYINGS];
    const now = Date.now();
    let productCatalogueError = null;

    if (testnetMode && (
      !this.lastOptionProductFetch ||
      now - this.lastOptionProductFetch >= 5 * 60 * 1000
    )) {
      try {
        const products = await this.adapter.optionProducts();
        const productMap = new Map();
        for (const product of Array.isArray(products) ? products : []) {
          const symbol = String(product?.symbol || '').toUpperCase();
          const contractType = String(product?.contract_type || '').toLowerCase();
          const match = symbol.match(/^[CP]-([A-Z0-9]+)-/);
          if (!match || !OPTION_UNDERLYINGS.includes(match[1]) ||
              !['call_options', 'put_options'].includes(contractType)) continue;
          if (product.state && String(product.state).toLowerCase() !== 'live') continue;

          const spot = n(this.tickerMap.get(match[1] + 'USD')?.mark_price ||
            this.tickerMap.get(match[1] + 'USD')?.close);
          const parsed = parseDeltaOptionSymbol(symbol, match[1], now);
          const productId = n(product.id ?? product.product_id);
          if (!parsed || !Number.isSafeInteger(productId) || productId <= 0 ||
              parsed.dte <= 0 ||
              parsed.dte > Math.max(2, n(settings.options_max_days_to_expiry) || 14) ||
              !(spot > 0) || Math.abs(parsed.strike - spot) / spot > 0.20) continue;

          productMap.set(symbol, {
            product_id: productId,
            contract_type: contractType,
            contract_value: product.contract_value,
            tick_size: product.tick_size,
            taker_commission_rate: product.taker_commission_rate,
            state: product.state || 'live',
            testnet_product_verified: true
          });
        }
        this.optionProductMap = productMap;
        this.lastOptionProductFetch = now;
      } catch (error) {
        this.optionProductMap.clear();
        this.lastOptionProductFetch = now;
        productCatalogueError = String(error?.message || error).slice(0, 240);
        await this.log('WARN', 'Testnet option product catalogue unavailable; Options remain analysis-blocked', {
          error: productCatalogueError,
          executionBlocked: true,
          orderRoutingAttempted: false
        }).catch(() => {});
      }
    }

    // The catalogue is cached for five minutes, but diagnostics refresh each
    // minute. Recompute per-underlying counts from the retained Map every cycle.
    const productCountsByUnderlying = countOptionProductsByUnderlying(this.optionProductMap, underlyings);

    const next = new Map();
    const paperTickerMap = new Map();
    const counts = {};
    const greeksAvailableByUnderlying = {};
    const greeksMissingByUnderlying = {};
    const hasValidOptionDelta = ticker => {
      const value = ticker?.greeks?.delta ?? ticker?.delta;
      return value !== undefined && value !== null && value !== '' && Number.isFinite(Number(value));
    };
    // Fetch one underlying at a time and retain a small, near-the-money chain
    // through the configured maximum DTE. Positive sub-day DTE is cached for
    // visibility; analyseOption still enforces the configured minimum DTE.
    for (const underlying of underlyings) {
      try {
        const spotTicker = this.tickerMap.get(underlying + 'USD');
        const spot = n(spotTicker?.mark_price || spotTicker?.close);
        if (!(spot > 0)) {
          counts[underlying] = 0;
          continue;
        }

        const rows = await this.adapter.optionTickers(underlying);
        const joined = [];
        for (const ticker of Array.isArray(rows) ? rows : []) {
          const symbol = String(ticker?.symbol || '').toUpperCase();
          if (!symbol || !/^[CP]-/.test(symbol)) continue;
          const product = testnetMode ? this.optionProductMap.get(symbol) : null;
          const paperOnly = testnetMode && !product;
          const marketTicker = normalizeDeltaOptionTicker(ticker);
          joined.push({
            ...(product || {}),
            ...marketTicker,
            symbol,
            underlying,
            // Never carry a production product_id into a Testnet execution row.
            ...(testnetMode && product ? {
              product_id: product.product_id,
              contract_value: product.contract_value,
              tick_size: product.tick_size,
              taker_commission_rate: product.taker_commission_rate,
              testnet_product_verified: true,
              paper_only: false
            } : {}),
            ...(paperOnly ? {
              product_id: null,
              contract_value: null,
              tick_size: null,
              taker_commission_rate: null,
              testnet_product_verified: false,
              paper_only: true,
              route_status: 'PAPER_ONLY'
            } : {})
          });
        }

        for (const ticker of joined) paperTickerMap.set(ticker.symbol, ticker);

        const selected = selectOptionContractsForScan({
          rows: joined,
          underlying,
          spotPrice: spot,
          now,
          // Load positive-DTE contracts for market-cache visibility. analyseOption
          // continues to enforce settings.options_min_days_to_expiry (currently 2)
          // before a candidate can become CONFIRMED or reach the execution route.
          minDays: 0,
          maxDays: settings.options_max_days_to_expiry,
          // Retain a broader but bounded, balanced CALL/PUT chain per supported
          // underlying so more liquid opportunities reach strategy-quality gates.
          maxContracts: 36,
          maxMoneynessPct: 20
        });

        // Build IV Rank only from persisted timestamped observations. Production
        // always requires seven days. A one-day provisional window is available
        // solely behind an explicit Testnet-only environment flag; it is labelled
        // separately in the candidate details and never changes production rules.
        const ivObservations = joined.map(ticker => {
          const iv = extractCurrentImpliedVolatility(ticker);
          const group = buildIvHistoryGroup(ticker, underlying, now);
          return iv !== null && group ? { ticker, iv, group } : null;
        }).filter(Boolean);
        for (const ticker of selected) {
          ticker.iv_current = extractCurrentImpliedVolatility(ticker);
          ticker.iv_rank = null;
          ticker.iv_percentile = null;
          ticker.iv_rank_method = null;
          ticker.iv_min_history_days = ivHistoryPolicy.minimumHistoryDays;
          ticker.iv_percentile_days = 0;
          const group = buildIvHistoryGroup(ticker, underlying, now);
          ticker.iv_delta_bucket = group?.delta_bucket ?? null;
          ticker.iv_dte_bucket = group?.dte_bucket ?? null;
          ticker.iv_rank_block_reason = ticker.iv_current === null
            ? 'IV_CURRENT_UNAVAILABLE'
            : group ? 'IV_GROUP_HISTORY_NOT_READY' : 'IV_GROUP_UNAVAILABLE';
          ticker.iv_percentile_block_reason = ticker.iv_current === null
            ? 'IV_CURRENT_UNAVAILABLE'
            : group ? 'IV_DAILY_HISTORY_NOT_READY' : 'IV_GROUP_UNAVAILABLE';
        }
        if (ivObservations.length && typeof db.insertMany === 'function') {
          const observedAt = new Date(now).toISOString();
          const dueObservations = selectDueIvHistoryObservations(
            ivObservations,
            this.ivHistoryLastPersistedAt,
            now
          );
          let historyWriteAvailable = true;
          if (dueObservations.length) {
            if (!isIvRetryReady(this.ivHistoryWriteRetryByUnderlying, underlying, now)) {
              historyWriteAvailable = false;
            } else {
              try {
                await db.insertMany('dd_iv_history', dueObservations.map(({ ticker, iv, group }) => ({
                  symbol: ticker.symbol,
                  ...group,
                  iv_current: iv,
                  observed_at: observedAt,
                  source: 'delta_public_option_ticker'
                })));
                markIvHistoryObservationsPersisted(dueObservations, this.ivHistoryLastPersistedAt, now);
                clearIvRetryFailure(this.ivHistoryWriteRetryByUnderlying, underlying);
              } catch (error) {
                const retry = recordIvRetryFailure(this.ivHistoryWriteRetryByUnderlying, underlying, now);
                historyWriteAvailable = false;
                await this.log('WARN', 'Options IV history write failed; retry backoff scheduled', {
                  underlying,
                  observations: dueObservations.length,
                  retryDelayMs: retry.retryDelayMs,
                  retryAt: new Date(retry.retryAt).toISOString(),
                  error: String(error?.message || error).slice(0, 240),
                  orderRoutingAttempted: false
                }).catch(() => {});
              }
            }
          }

          // A failed or deferred history write keeps IV-derived Options entries
          // fail-closed. Current IV remains live, but no fresh rank is inferred
          // from a history snapshot whose persistence cycle did not complete.
          if (!historyWriteAvailable) {
            for (const ticker of selected) {
              ticker.iv_rank = null;
              ticker.iv_percentile = null;
              ticker.iv_rank_block_reason = 'IV_HISTORY_WRITE_RETRY_BACKOFF';
              ticker.iv_percentile_block_reason = 'IV_HISTORY_WRITE_RETRY_BACKOFF';
            }
          } else {
            // Current IV stays live on every ticker. Persisted history and grouped
            // rolling summaries are throttled independently to protect Postgres.
            const cutoff = new Date(now - 30 * 86_400_000).toISOString();
            const groups = new Map();
            for (const ticker of selected) {
              if (ticker.iv_current === null) continue;
              const group = buildIvHistoryGroup(ticker, underlying, now);
              const key = group ? ivHistoryGroupKey(group) : null;
              if (key && !groups.has(key)) groups.set(key, group);
            }

            const metricsByGroup = new Map();
            const groupEntries = [...groups.entries()];
            for (const [key, group] of groupEntries) {
              const cached = this.ivGroupMetricsCache.get(key);
              const cachedSummary = isIvGroupMetricsCacheFresh(cached, now)
                ? cached.summary
                : null;
              if (cachedSummary) {
                metricsByGroup.set(key, cachedSummary);
                continue;
              }
              if (!isIvRetryReady(this.ivGroupMetricsRetryByUnderlying, underlying, now)) {
                metricsByGroup.set(key, null);
                continue;
              }

              try {
                let response;
                let rpcError = null;
                for (let attempt = 0; attempt < 2; attempt += 1) {
                  try {
                    response = await db.rpc('get_options_iv_group_metrics', {
                      p_underlying: underlying,
                      p_option_type: group.option_type,
                      p_delta_bucket: group.delta_bucket,
                      p_dte_bucket: group.dte_bucket,
                      p_since: cutoff,
                      p_now: new Date(now).toISOString()
                    });
                    rpcError = null;
                    break;
                  } catch (error) {
                    rpcError = error;
                    const message = String(error?.message || error);
                    const transient = /57014|statement timeout|timeout|temporar|502|503/i.test(message);
                    if (!transient || attempt === 1) break;
                    await sleep(350);
                  }
                }
                if (rpcError) throw rpcError;
                const summary = Array.isArray(response) ? response[0] : response;
                if (!summary || typeof summary !== 'object') {
                  throw new Error('IV group aggregate returned no summary for ' + key);
                }
                this.ivGroupMetricsCache.set(key, { summary, cachedAt: now });
                clearIvRetryFailure(this.ivGroupMetricsRetryByUnderlying, underlying);
                metricsByGroup.set(key, summary);
              } catch (error) {
                const retry = recordIvRetryFailure(this.ivGroupMetricsRetryByUnderlying, underlying, now);
                metricsByGroup.set(key, null);
                await this.log('WARN', 'Grouped Options IV metrics failed; retry backoff scheduled and affected entries fail closed', {
                  underlying,
                  group: key,
                  retryDelayMs: retry.retryDelayMs,
                  retryAt: new Date(retry.retryAt).toISOString(),
                  error: String(error?.message || error).slice(0, 240),
                  orderRoutingAttempted: false
                }).catch(() => {});
                // Do not attempt more expensive group RPCs for this underlying
                // during the same scan after one has timed out.
                break;
              }
            }

            for (const [key, entry] of this.ivGroupMetricsCache) {
              if (!isIvGroupMetricsCacheFresh(entry, now)) {
                this.ivGroupMetricsCache.delete(key);
              }
            }
            while (this.ivGroupMetricsCache.size > 128) {
              this.ivGroupMetricsCache.delete(this.ivGroupMetricsCache.keys().next().value);
            }

            for (const ticker of selected) {
              const group = buildIvHistoryGroup(ticker, underlying, now);
              const key = group ? ivHistoryGroupKey(group) : null;
              if (!key) {
                ticker.iv_rank = null;
                ticker.iv_percentile = null;
                ticker.iv_history_days = 0;
                ticker.iv_percentile_days = 0;
                ticker.iv_rank_block_reason = 'IV_GROUP_UNAVAILABLE';
                ticker.iv_percentile_block_reason = 'IV_GROUP_UNAVAILABLE';
                continue;
              }
              const summary = metricsByGroup.get(key) || null;
              if (!summary) {
                const retry = this.ivGroupMetricsRetryByUnderlying.get(underlying);
                const backoffActive = retry && now < retry.retryAt;
                ticker.iv_rank = null;
                ticker.iv_percentile = null;
                ticker.iv_rank_block_reason = backoffActive
                  ? 'IV_GROUP_METRICS_RETRY_BACKOFF' : 'IV_GROUP_METRICS_UNAVAILABLE';
                ticker.iv_percentile_block_reason = backoffActive
                  ? 'IV_GROUP_METRICS_RETRY_BACKOFF' : 'IV_GROUP_METRICS_UNAVAILABLE';
                continue;
              }
              const result = calculateIvMetricsFromSummary(
                summary,
                ticker.iv_current,
                now,
                ivHistoryPolicy
              );
              ticker.iv_rank = result.ivRank;
              ticker.iv_percentile = result.ivPercentile;
              ticker.iv_history_days = result.historyDays;
              ticker.iv_percentile_days = result.dailySampleCount;
              ticker.iv_rank_method = result.method;
              ticker.iv_min_history_days = result.minimumHistoryDays;
              ticker.iv_rank_block_reason = result.ivRankReason;
              ticker.iv_percentile_block_reason = result.ivPercentileReason;
              ticker.iv_delta_bucket = group.delta_bucket;
              ticker.iv_dte_bucket = group.dte_bucket;
            }
          }
        }
        counts[underlying] = selected.length;
        greeksAvailableByUnderlying[underlying] = selected.filter(hasValidOptionDelta).length;
        greeksMissingByUnderlying[underlying] = selected.length - greeksAvailableByUnderlying[underlying];
        for (const ticker of selected) next.set(ticker.symbol, ticker);
      } catch (error) {
        counts[underlying] = 0;
        await this.log('WARN', 'Option chain refresh failed', {
          underlying,
          error: String(error?.message || error).slice(0, 240)
        });
      }
    }

    this.optionTickerMap = next;
    this.lastOptionTickerFetch = now;
    try {
      await refreshPaperOptionTrades({ database: db, tickers: paperTickerMap, now: () => now });
    } catch (error) {
      await this.log('WARN', 'Paper Options ledger refresh unavailable; Live market analysis continues without simulated exits', {
        error: String(error?.message || error).slice(0, 220),
        paperLedgerAvailable: false,
        orderRoutingAttempted: false
      }).catch(() => {});
    }
    const testnetProductsAvailable = testnetMode ? this.optionProductMap.size : null;
    const missingUnderlyings = testnetMode
      ? underlyings.filter(asset => productCountsByUnderlying[asset] === 0)
      : [];
    this.lastOptionsTestnetDiagnostics = {
      executionMode: testnetMode ? 'testnet' : CONFIG.deltaExecutionMode,
      enabled: settings.options_enabled !== false,
      supportedUnderlyings: underlyings,
      productCountsByUnderlying,
      quoteCountsByUnderlying: counts,
      testnetProductsAvailable,
      optionTickersAvailable: next.size,
      greeksAvailableByUnderlying,
      greeksMissingByUnderlying,
      missingUnderlyings,
      productCatalogueError,
      executionLocked: true,
      status: !testnetMode ? 'ANALYSIS_ACTIVE'
        : testnetProductsAvailable === 0 ? 'WAITING_FOR_TESTNET_PRODUCTS'
          : next.size === 0 ? 'WAITING_FOR_TESTNET_QUOTES'
            : Object.values(greeksAvailableByUnderlying).reduce((sum, count) => sum + count, 0) === 0
              ? 'WAITING_FOR_TESTNET_GREEKS' : 'DIAGNOSTICS_ACTIVE',
      updatedAt: iso()
    };
    if (testnetMode && testnetProductsAvailable === 0) {
      await this.log('WARN', 'Options skipped: BTC/ETH/XAUT option contracts are not available on Delta Testnet; Momentum/Scalping futures scan continues', {
        supportedUnderlyings: underlyings,
        missingUnderlyings,
        productCatalogueError,
        executionBlocked: true,
        orderRoutingAttempted: false
      }).catch(() => {});
    } else if (testnetMode && missingUnderlyings.length) {
      await this.log('WARN', 'Options partially skipped: one or more underlyings have no eligible Delta Testnet option contracts', {
        missingUnderlyings,
        productCountsByUnderlying,
        executionBlocked: true,
        orderRoutingAttempted: false
      }).catch(() => {});
    }
    await this.log('INFO', 'Bounded option universe refreshed', {
      contracts: next.size,
      underlyings,
      counts,
      maxContractsPerUnderlying: 24,
      testnetProductCatalogueMatched: testnetMode,
      executionLocked: true
    });
  }

  optionRiskBudget(account, settings) {
    const equity = n(account?.equity);
    const pct = Math.max(0.05, n(settings.options_max_risk_pct || 0.30));
    return equity > 0 ? equity * pct / 100 : 0;
  }

  optionSizing(signal, account, settings) {
    const ticker = signal?.ticker || {};
    return calculateLongOptionSizing({
      equity: account?.equity,
      available: account?.available,
      ask: signal?.ask ?? ticker?.quotes?.best_ask ?? ticker?.best_ask ?? ticker?.ask,
      contractValue: ticker?.contract_value,
      takerFeeRate: ticker?.taker_commission_rate,
      riskPct: settings?.options_max_risk_pct ?? 0.30
    });
  }

  optionQuantity(signal, account, settings) {
    return this.optionSizing(signal, account, settings).qty;
  }

  pickOptionHedge(shortSignal, chain) {
    return chain
      .filter(x => String(x.optionType).toUpperCase() === String(shortSignal.optionType).toUpperCase())
      .filter(x => n(x.expiryMs) === n(shortSignal.expiryMs))
      .filter(x => n(x.mark) > 0 && n(x.ask) > 0 && n(x.strike) > 0)
      .filter(x => Math.abs(n(x.delta)) >= 0.05 && Math.abs(n(x.delta)) <= 0.15)
      .filter(x => shortSignal.optionType === 'CALL'
        ? n(x.strike) > n(shortSignal.strike)
        : n(x.strike) < n(shortSignal.strike))
      .sort((a, b) => Math.abs(Math.abs(n(a.delta)) - 0.10) - Math.abs(Math.abs(n(b.delta)) - 0.10))[0] || null;
  }


  async maintenanceLog(level, message, data = {}) {
    const writer = level === 'ERROR' ? console.error : level === 'WARN' ? console.warn : console.log;
    writer(message);
    try {
      await this.log(level, message, data);
    } catch (error) {
      console.warn('[Maintenance] Log persistence failed:', safeMaintenanceError(error));
    }
  }

  async getMaintenancePool() {
    if (!hasMaintenanceDatabaseUrl()) return null;
    if (this.maintenancePool) return this.maintenancePool;
    if (!this.maintenancePoolPromise) {
      this.maintenancePoolPromise = import('../src/ledger/pg-adapter.mjs')
        .then(adapter => {
          this.maintenancePool = adapter.pool;
          this.closeMaintenancePool = adapter.closePool;
          return adapter.pool;
        })
        .catch(error => {
          this.maintenancePoolPromise = null;
          throw error;
        });
    }
    return this.maintenancePoolPromise;
  }

  startMaintenanceTasks() {
    if (this.maintenanceStarted) return;
    this.maintenanceStarted = true;

    if (!hasMaintenanceDatabaseUrl()) {
      const retentionMessage = '[Retention] Retention disabled (no DATABASE_URL or SUPABASE_DB_URL)';
      const diskMessage = '[Disk] Disk monitor disabled (no DATABASE_URL or SUPABASE_DB_URL)';
      console.warn(retentionMessage);
      console.warn(diskMessage);
      void this.log('WARN', retentionMessage, {}).catch(() => {});
      void this.log('WARN', diskMessage, {}).catch(() => {});
      return;
    }

    if (RETENTION_ENABLED) {
      this.retentionStartupTimer = setTimeout(() => {
        this.retentionStartupTimer = null;
        void (async () => {
          await this.runSignalRetention({ reason: 'startup' });
          if (this.running && !this.retentionInterval) {
            this.retentionInterval = setInterval(() => {
              void this.runSignalRetention({ reason: 'scheduled' });
            }, RETENTION_INTERVAL_MS);
            this.retentionInterval.unref?.();
          }
        })().catch(error => {
          console.warn('[Retention] Scheduler error; worker continues:', safeMaintenanceError(error));
        });
      }, MAINTENANCE_START_DELAY_MS);
      this.retentionStartupTimer.unref?.();
    } else {
      const message = '[Retention] Retention disabled (RETENTION_ENABLED=false)';
      console.warn(message);
      void this.log('WARN', message, {}).catch(() => {});
    }

    this.diskMonitorInterval = setInterval(() => {
      void this.runDiskHealthCheckSafely();
    }, DISK_MONITOR_INTERVAL_MS);
    this.diskMonitorInterval.unref?.();
  }

  async runSignalRetention({ daysOverride = null, reason = 'scheduled' } = {}) {
    if (!hasMaintenanceDatabaseUrl()) {
      await this.maintenanceLog('WARN', '[Retention] Retention disabled (no DATABASE_URL or SUPABASE_DB_URL)', { reason });
      return;
    }
    if (!RETENTION_ENABLED) {
      await this.maintenanceLog('WARN', '[Retention] Skipped because RETENTION_ENABLED=false', { reason });
      return;
    }

    const requestedDays = Number.isInteger(daysOverride) && daysOverride >= 1 && daysOverride <= 3650
      ? daysOverride
      : RETENTION_DAYS;

    if (this.retentionInFlight) {
      if (requestedDays < (this.retentionInFlightDays ?? RETENTION_DAYS) &&
          (!this.pendingRetentionRequest || requestedDays < this.pendingRetentionRequest.days)) {
        this.pendingRetentionRequest = { daysOverride: requestedDays, days: requestedDays, reason };
      }
      await this.retentionInFlight;
      return;
    }

    const runStartedAt = iso();
    this.retentionInFlightDays = requestedDays;
    this.retentionInFlight = this.performSignalRetention(requestedDays, reason);
    let result = { success: false, effectiveDays: requestedDays, totalDeleted: 0, totalEngineLogsDeleted: 0, totalIvHistoryDeleted: 0, totalOptionCacheDeleted: 0 };
    let effectiveDays = requestedDays;
    try {
      result = await this.retentionInFlight;
      effectiveDays = result?.effectiveDays ?? requestedDays;
    } catch (error) {
      result = { success: false, effectiveDays, totalDeleted: 0, totalEngineLogsDeleted: 0, totalIvHistoryDeleted: 0, totalOptionCacheDeleted: 0 };
      await this.maintenanceLog('WARN', '[Retention] Task failed; worker continues: ' + safeMaintenanceError(error), { reason });
    } finally {
      this.retentionInFlight = null;
      this.retentionInFlightDays = null;
    }

    const rowsDeleted = Number.isSafeInteger(result?.totalDeleted) && result.totalDeleted >= 0
      ? result.totalDeleted
      : 0;
    const engineLogRowsDeleted = Number.isSafeInteger(result?.totalEngineLogsDeleted) && result.totalEngineLogsDeleted >= 0
      ? result.totalEngineLogsDeleted
      : 0;
    const ivHistoryRowsDeleted = Number.isSafeInteger(result?.totalIvHistoryDeleted) && result.totalIvHistoryDeleted >= 0
      ? result.totalIvHistoryDeleted
      : 0;
    const optionCacheRowsDeleted = Number.isSafeInteger(result?.totalOptionCacheDeleted) && result.totalOptionCacheDeleted >= 0
      ? result.totalOptionCacheDeleted
      : 0;
    await this.maintenanceLog(result?.success === true ? 'INFO' : 'WARN', '[Retention] Run summary', {
      status: result?.success === true ? 'SUCCESS' : 'FAILURE',
      runStartedAt,
      runCompletedAt: iso(),
      rowsDeleted,
      engineLogRowsDeleted,
      ivHistoryRowsDeleted,
      optionCacheRowsDeleted,
      ivHistoryRetentionDays: IV_HISTORY_RETENTION_DAYS,
      optionCacheRetentionDays: OPTION_CACHE_RETENTION_DAYS,
      configDays: RETENTION_DAYS,
      effectiveDays,
      reason
    });

    const pending = this.pendingRetentionRequest;
    this.pendingRetentionRequest = null;
    if (pending && pending.days < effectiveDays && this.running) {
      await this.runSignalRetention({ daysOverride: pending.daysOverride, reason: pending.reason });
    }
  }

  async performSignalRetention(requestedDays, reason) {
    const startedAt = Date.now();
    let totalDeleted = 0;
    let totalEngineLogsDeleted = 0;
    let totalIvHistoryDeleted = 0;
    let totalOptionCacheDeleted = 0;
    let effectiveDays = requestedDays;

    try {
      const pool = await this.getMaintenancePool();
      if (!pool) {
        await this.maintenanceLog('WARN', '[Retention] Retention disabled (no DATABASE_URL)', { reason });
        return { success: false, effectiveDays, totalDeleted, totalEngineLogsDeleted, totalIvHistoryDeleted, totalOptionCacheDeleted };
      }

      const countResult = await pool.query('SELECT COUNT(*)::text AS signal_rows FROM public.dd_signals');
      const rowCount = Number(countResult.rows?.[0]?.signal_rows || 0);
      if (!Number.isSafeInteger(rowCount) || rowCount < 0) {
        throw new Error('Retention query returned an invalid dd_signals row count');
      }
      if (rowCount > DISK_CRITICAL_ROWS) {
        // A row-count alarm must not silently shrink a configured 7-day sample
        // window to 1 day. Disk monitoring pauses new history writes before the
        // database approaches its provider limit; retention only removes rows
        // older than the configured window.
        await this.maintenanceLog('WARN',
          `[Retention] Critical row-count threshold exceeded (${rowCount}); preserving the configured ${effectiveDays}-day history window`,
          { reason, signalRows: rowCount, requestedDays, effectiveDays });
      } else {
        await this.maintenanceLog('INFO',
          `[Retention] Starting ${effectiveDays}-day dd_signals retention`,
          { reason, signalRows: rowCount, batchSize: RETENTION_BATCH_SIZE });
      }

      while (true) {
        const result = await pool.query(SIGNAL_RETENTION_DELETE_SQL, [effectiveDays, RETENTION_BATCH_SIZE]);
        const deleted = Array.isArray(result.rows) ? result.rows.length : 0;
        totalDeleted += deleted;
        const elapsedSeconds = ((Date.now() - startedAt) / 1000).toFixed(1);
        await this.maintenanceLog('INFO',
          `[Retention] Deleted ${deleted} rows (total ${totalDeleted}, elapsed ${elapsedSeconds}s)`,
          { reason, batch: deleted, totalDeleted, elapsedSeconds: Number(elapsedSeconds), retentionDays: effectiveDays });

        if (deleted === 0 || deleted < RETENTION_BATCH_SIZE) break;
        await sleep(100);
      }

      while (true) {
        const logResult = await pool.query(ENGINE_LOG_RETENTION_DELETE_SQL, [effectiveDays, RETENTION_BATCH_SIZE]);
        const deleted = Array.isArray(logResult.rows) ? logResult.rows.length : 0;
        totalEngineLogsDeleted += deleted;
        const elapsedSeconds = ((Date.now() - startedAt) / 1000).toFixed(1);
        await this.maintenanceLog('INFO',
          `[Retention] Deleted ${deleted} engine log rows (total ${totalEngineLogsDeleted}, elapsed ${elapsedSeconds}s)`,
          { reason, batch: deleted, totalDeleted: totalEngineLogsDeleted, elapsedSeconds: Number(elapsedSeconds), retentionDays: effectiveDays });
        if (deleted === 0 || deleted < RETENTION_BATCH_SIZE) break;
        await sleep(100);
      }

      while (true) {
        const ivResult = await pool.query(IV_HISTORY_RETENTION_DELETE_SQL, [IV_HISTORY_RETENTION_DAYS, RETENTION_BATCH_SIZE]);
        const deleted = Array.isArray(ivResult.rows) ? ivResult.rows.length : 0;
        totalIvHistoryDeleted += deleted;
        const elapsedSeconds = ((Date.now() - startedAt) / 1000).toFixed(1);
        await this.maintenanceLog('INFO',
          `[Retention] Deleted ${deleted} IV history rows (total ${totalIvHistoryDeleted}, elapsed ${elapsedSeconds}s)`,
          { reason, batch: deleted, totalIvHistoryDeleted, elapsedSeconds: Number(elapsedSeconds), retentionDays: IV_HISTORY_RETENTION_DAYS });
        if (deleted === 0 || deleted < RETENTION_BATCH_SIZE) break;
        await sleep(100);
      }

      while (true) {
        const cacheResult = await pool.query(OPTION_CACHE_RETENTION_DELETE_SQL, [OPTION_CACHE_RETENTION_DAYS, RETENTION_BATCH_SIZE]);
        const deleted = Array.isArray(cacheResult.rows) ? cacheResult.rows.length : 0;
        totalOptionCacheDeleted += deleted;
        if (deleted === 0 || deleted < RETENTION_BATCH_SIZE) break;
        await sleep(100);
      }

      return { success: true, effectiveDays, totalDeleted, totalEngineLogsDeleted, totalIvHistoryDeleted, totalOptionCacheDeleted };
    } catch (error) {
      await this.maintenanceLog('WARN',
        '[Retention] Task failed; worker continues: ' + safeMaintenanceError(error),
        { reason, totalDeleted, totalEngineLogsDeleted, totalIvHistoryDeleted, retentionDays: effectiveDays });
      return { success: false, effectiveDays, totalDeleted, totalEngineLogsDeleted, totalIvHistoryDeleted, totalOptionCacheDeleted };
    }
  }

  async runDiskHealthCheckSafely() {
    if (this.diskMonitorInFlight) return this.diskMonitorInFlight;
    const operation = this.checkDiskHealth();
    this.diskMonitorInFlight = operation;
    try {
      await operation;
    } finally {
      if (this.diskMonitorInFlight === operation) this.diskMonitorInFlight = null;
    }
  }

  async checkDiskHealth() {
    if (!hasMaintenanceDatabaseUrl()) {
      await this.maintenanceLog('WARN', '[Disk] Disk monitor disabled (no DATABASE_URL or SUPABASE_DB_URL)', {});
      return;
    }

    try {
      const pool = await this.getMaintenancePool();
      if (!pool) return;
      const result = await pool.query(`
        SELECT
          pg_database_size(current_database()) AS db_bytes,
          COUNT(*)::text AS signal_rows,
          COUNT(*) FILTER (
            WHERE captured_at < NOW() - (INTERVAL '1 day' * $1::int)
          )::text AS expired_rows
        FROM public.dd_signals
      `, [RETENTION_DAYS]);
      const row = result.rows?.[0] || {};
      const dbBytes = Number(row.db_bytes);
      const signalRows = Number(row.signal_rows);
      const expiredRows = Number(row.expired_rows);
      if (!Number.isFinite(dbBytes) || !Number.isSafeInteger(signalRows) || signalRows < 0 ||
          !Number.isSafeInteger(expiredRows) || expiredRows < 0) {
        throw new Error('Disk health query returned invalid size or dd_signals counts');
      }

      const dbMb = dbBytes / MB_BYTES;
      await this.maintenanceLog('INFO',
        `[Disk] DB: ${dbMb.toFixed(1)} MB, signals: ${signalRows} rows, expired_${RETENTION_DAYS}d: ${expiredRows}`,
        {
          signalRows,
          expiredRows,
          retentionDays: RETENTION_DAYS,
          dbBytes,
          dbMb: Number(dbMb.toFixed(2)),
          warnRows: DISK_WARN_ROWS,
          criticalRows: DISK_CRITICAL_ROWS,
          olderRowsTrigger: RETENTION_OLD_ROWS_TRIGGER,
          pauseAtMb: SIGNAL_HISTORY_PAUSE_DB_MB,
          resumeAtMb: SIGNAL_HISTORY_RESUME_DB_MB,
          historyWritesPaused: this.signalHistoryWritesPaused
        });

      if (dbMb >= SIGNAL_HISTORY_PAUSE_DB_MB && !this.signalHistoryWritesPaused) {
        this.signalHistoryWritesPaused = true;
        await this.maintenanceLog('WARN',
          `[Disk] Database reached ${dbMb.toFixed(1)} MB; pausing new dd_signals history writes to protect provider capacity`,
          { dbMb: Number(dbMb.toFixed(2)), pauseAtMb: SIGNAL_HISTORY_PAUSE_DB_MB, signalRows });
      } else if (this.signalHistoryWritesPaused && dbMb <= SIGNAL_HISTORY_RESUME_DB_MB) {
        this.signalHistoryWritesPaused = false;
        await this.maintenanceLog('INFO',
          `[Disk] Database fell to ${dbMb.toFixed(1)} MB; resuming dd_signals history writes`,
          { dbMb: Number(dbMb.toFixed(2)), resumeAtMb: SIGNAL_HISTORY_RESUME_DB_MB, signalRows });
      }

      if (signalRows > DISK_WARN_ROWS) {
        await this.maintenanceLog('WARN',
          `[Disk] WARNING: signal row count ${signalRows} exceeds ${DISK_WARN_ROWS}`,
          { signalRows, thresholdRows: DISK_WARN_ROWS, expiredRows });
      }

      if (signalRows > DISK_CRITICAL_ROWS) {
        await this.maintenanceLog('WARN',
          `[Disk] CRITICAL: signal row count ${signalRows} exceeds ${DISK_CRITICAL_ROWS}; requesting configured ${RETENTION_DAYS}-day retention`,
          { signalRows, thresholdRows: DISK_CRITICAL_ROWS, expiredRows, retentionDays: RETENTION_DAYS });
        await this.runSignalRetention({ reason: 'row-count-critical' });
      } else if (expiredRows > RETENTION_OLD_ROWS_TRIGGER) {
        await this.maintenanceLog('WARN',
          `[Disk] Retention backlog: ${expiredRows} rows older than configured ${RETENTION_DAYS}-day window exceeds ${RETENTION_OLD_ROWS_TRIGGER}; requesting configured retention`,
          { signalRows, expiredRows, thresholdRows: RETENTION_OLD_ROWS_TRIGGER, retentionDays: RETENTION_DAYS });
        await this.runSignalRetention({ reason: 'retention-window-backlog' });
      }
    } catch (error) {
      await this.maintenanceLog('WARN',
        '[Disk] Monitor check failed; worker continues: ' + safeMaintenanceError(error),
        {});
    }
  }

  async stopMaintenanceTasks() {
    if (this.retentionStartupTimer) clearTimeout(this.retentionStartupTimer);
    if (this.retentionInterval) clearInterval(this.retentionInterval);
    if (this.diskMonitorInterval) clearInterval(this.diskMonitorInterval);
    this.retentionStartupTimer = null;
    this.retentionInterval = null;
    this.diskMonitorInterval = null;

    // Let in-flight maintenance queries finish before ending their shared pool.
    // The supervisor may restart this same engine instance after a lease loss.
    const pendingMaintenance = [this.diskMonitorInFlight, this.retentionInFlight].filter(Boolean);
    if (pendingMaintenance.length) await Promise.allSettled(pendingMaintenance);
    this.diskMonitorInFlight = null;

    if (this.closeMaintenancePool) {
      try {
        await this.closeMaintenancePool();
      } catch (error) {
        console.warn('[Maintenance] Failed to close PostgreSQL pool:', safeMaintenanceError(error));
      }
    }
    this.maintenancePool = null;
    this.maintenancePoolPromise = null;
    this.closeMaintenancePool = null;
    // runEngineWithRecovery reuses this DeltaEngine after a transient lease/DB
    // failure; allow the next run() to recreate its maintenance timers and pool.
    this.maintenanceStarted = false;
  }

  isDuplicateSignalObservation(row, now = Date.now()) {
    if (!DEDUP_ENABLED) return false;
    const key = `${String(row?.symbol || '').toUpperCase()}:${String(row?.strategy || '').toUpperCase()}`;
    const cached = this.signalDedupCache.get(key);
    if (!cached) return false;
    const elapsed = now - cached.insertedAt;
    const withinSampleWindow = Number.isFinite(elapsed) && elapsed >= 0 &&
      elapsed < SIGNAL_HISTORY_SAMPLE_MINUTES * 60 * 1000;
    // Keep one persisted observation per symbol/strategy per sample window.
    // Stage/side transitions still affect live decisions immediately, but do not bypass this history-only cap.
    return withinSampleWindow;
  }

  rememberSignalObservation(row, insertedAt = Date.now()) {
    if (!DEDUP_ENABLED) return;
    const key = `${String(row?.symbol || '').toUpperCase()}:${String(row?.strategy || '').toUpperCase()}`;
    if (!key || key === ':') return;
    if (this.signalDedupCache.has(key)) this.signalDedupCache.delete(key);
    this.signalDedupCache.set(key, {
      score: n(row?.score),
      stage: String(row?.stage || ''),
      side: String(row?.side || ''),
      insertedAt
    });
    while (this.signalDedupCache.size > DEDUP_CACHE_MAX) {
      const oldest = this.signalDedupCache.keys().next().value;
      if (oldest === undefined) break;
      this.signalDedupCache.delete(oldest);
    }
  }

  async hydrateSignalDedupCache() {
    if (this.signalHistoryStateHydrated) return this.signalDedupCache.size;
    this.signalHistoryStateHydrated = true;
    try {
      // The worker may restart between scheduled GitHub Actions sessions. Warm the
      // sampler from persisted history so each session does not repeat a full-universe burst.
      const rows = await db.select('dd_signals',
        'select=symbol,strategy,score,stage,side,captured_at&order=captured_at.desc&limit=1000');
      const seen = new Set();
      for (const row of Array.isArray(rows) ? rows : []) {
        const symbol = String(row?.symbol || '').toUpperCase();
        const strategy = String(row?.strategy || '').toUpperCase();
        const key = symbol + ':' + strategy;
        const capturedAt = Date.parse(row?.captured_at || '');
        if (!symbol || !strategy || seen.has(key) || !Number.isFinite(capturedAt)) continue;
        this.rememberSignalObservation(row, capturedAt);
        seen.add(key);
      }
      console.log(`[Dedup] Hydrated persisted signal history state for ${seen.size} symbol/strategy pairs`);
      return seen.size;
    } catch (error) {
      const message = safeMaintenanceError(error);
      console.warn('[Dedup] Persisted history hydration failed; first scan may write extra samples:', message);
      await this.log('WARN', 'Persisted signal-history dedup hydration failed; first scan may write extra samples', {
        error: message
      });
      return 0;
    }
  }

  async insertSignalHistoryRow(row) {
    this.dedupTotalCandidates += 1;
    if (this.signalHistoryWritesPaused) {
      this.dedupSkippedCount += 1;
      return false;
    }
    let duplicate = false;
    try {
      duplicate = this.isDuplicateSignalObservation(row);
    } catch (error) {
      console.warn('[Dedup] Cache check failed; persisting observation:', safeMaintenanceError(error));
    }
    if (duplicate) {
      this.dedupSkippedCount += 1;
      return false;
    }

    await db.insert('dd_signals', row);
    this.dedupInsertedCount += 1;
    try {
      this.rememberSignalObservation(row);
    } catch (error) {
      console.warn('[Dedup] Cache update failed; persistence succeeded:', safeMaintenanceError(error));
    }
    return true;
  }

  async insertSignalHistoryBatch(rows) {
    const candidates = Array.isArray(rows) ? rows : [];
    this.dedupTotalCandidates += candidates.length;
    if (this.signalHistoryWritesPaused) {
      this.dedupSkippedCount += candidates.length;
      return 0;
    }
    const acceptedByKey = new Map();
    const acceptedWithoutKey = [];

    for (const row of candidates) {
      const symbol = String(row?.symbol || '').toUpperCase();
      const strategy = String(row?.strategy || '').toUpperCase();
      const key = symbol + ':' + strategy;
      if (!symbol || !strategy) {
        acceptedWithoutKey.push(row);
        continue;
      }
      if (acceptedByKey.has(key)) {
        // Keep the latest observation for a key if a single analysis batch contains duplicates.
        this.dedupSkippedCount += 1;
        acceptedByKey.set(key, row);
        continue;
      }

      let duplicate = false;
      try {
        duplicate = this.isDuplicateSignalObservation(row);
      } catch (error) {
        // A broken cache must not suppress a database write.
        console.warn('[Dedup] Cache check failed; persisting observation:', safeMaintenanceError(error));
      }
      if (duplicate) {
        this.dedupSkippedCount += 1;
      } else {
        acceptedByKey.set(key, row);
      }
    }

    const accepted = [...acceptedByKey.values(), ...acceptedWithoutKey];
    if (accepted.length === 0) return 0;
    await db.insertMany('dd_signals', accepted);
    this.dedupInsertedCount += accepted.length;
    for (const row of accepted) {
      try {
        this.rememberSignalObservation(row);
      } catch (error) {
        console.warn('[Dedup] Cache update failed; persistence succeeded:', safeMaintenanceError(error));
      }
    }
    return accepted.length;
  }

  async persistSignalHistorySafely(rows) {
    const candidates = selectActionableSignalRows(rows);
    if (!candidates.length) return 0;
    try {
      return await this.insertSignalHistoryBatch(candidates);
    } catch (error) {
      await this.log('ERROR', 'Signal history batch persistence failed; live scan continues', {
        rowCount: candidates.length,
        code: error?.code || null,
        status: error?.status || null,
        error: String(error?.message || error).slice(0, 400)
      }).catch(() => {});
      return 0;
    }
  }

  async logDedupStatsIfDue() {
    if (this.dedupAnalysisCycles === 0 || this.dedupAnalysisCycles % 1000 !== 0) return;
    const reduction = this.dedupTotalCandidates
      ? (this.dedupSkippedCount / this.dedupTotalCandidates) * 100
      : 0;
    const message = `[Dedup] Skipped ${this.dedupSkippedCount} / ${this.dedupTotalCandidates} (${reduction.toFixed(1)}% reduction)`;
    console.log(message);
    try {
      await this.log('INFO', message, {
        analysisCycles: this.dedupAnalysisCycles,
        totalCandidates: this.dedupTotalCandidates,
        skippedCount: this.dedupSkippedCount,
        insertedCount: this.dedupInsertedCount,
        reductionPct: Number(reduction.toFixed(2))
      });
    } catch (error) {
      console.warn('[Dedup] Stats logging failed; worker continues:', safeMaintenanceError(error));
    }
  }

  async getOptionsMarketRegime(asset) {
    const normalizedAsset = String(asset || '').trim().toUpperCase();
    if (!['BTC', 'ETH'].includes(normalizedAsset)) {
      return { regime: 'UNKNOWN', reason: 'UNSUPPORTED_UNDERLYING' };
    }
    const symbol = normalizedAsset + 'USD';
    const now = Date.now();
    const cached = this.optionsRegimeCandleCache.get(symbol);
    if (!cached || now - cached.fetchedAt >= 60_000) {
      const [raw15m, raw1h] = await Promise.all([
        this.adapter.candles(symbol, '15m', 100),
        this.adapter.candles(symbol, '1h', 100)
      ]);
      const testnetMode = CONFIG.deltaExecutionMode === 'testnet';
      const fifteen = normalizeCandleBatch(raw15m, '15m', {
        nowMs: now, minCandles: 40, maxAgeIntervals: candleMaxAgeIntervals('15m', testnetMode)
      });
      const hourly = normalizeCandleBatch(raw1h, '1h', {
        nowMs: now, minCandles: 40, maxAgeIntervals: candleMaxAgeIntervals('1h', testnetMode)
      });
      if (!fifteen.ok || !hourly.ok) {
        this.optionsRegimeCandleCache.delete(symbol);
        const diagnostic = result => ({
          valid: result.ok === true,
          regime: 'UNKNOWN',
          reason: result.ok === true ? null : result.reason,
          candleCount: result.count ?? 0,
          ageSeconds: result.ageSeconds ?? null
        });
        return {
          regime: 'UNKNOWN',
          reason: !fifteen.ok ? '15M_' + fifteen.reason : '1H_' + hourly.reason,
          fifteenMinute: diagnostic(fifteen),
          hourly: diagnostic(hourly)
        };
      }
      this.optionsRegimeCandleCache.set(symbol, {
        fetchedAt: now,
        candles15m: fifteen.candles,
        candles1h: hourly.candles
      });
    }
    const snapshot = this.optionsRegimeCandleCache.get(symbol);
    return detectOptionsMarketRegime({
      candles15m: snapshot.candles15m,
      candles1h: snapshot.candles1h
    });
  }

  async analyseOptions(futuresItems, account, settings, openPositions) {
    if (settings.options_enabled === false) {
      this.lastOptionSignals = [];
      return [];
    }
    const testnetOptionsTuning = CONFIG.environment === 'TESTNET' &&
      CONFIG.deltaExecutionMode === 'testnet' && CONFIG.directDeltaExecutionEnabled === true;
    const cfg = {
      buyMinDelta: settings.options_buy_min_delta,
      buyMaxDelta: settings.options_buy_max_delta,
      sellMinDelta: settings.options_sell_min_delta,
      sellMaxDelta: settings.options_sell_max_delta,
      minOi: testnetOptionsTuning ? 5 : settings.options_min_oi,
      minVolume: settings.options_min_volume,
      maxSpreadPct: settings.options_max_spread_pct,
      minDays: testnetOptionsTuning ? 1 : settings.options_min_days_to_expiry,
      maxDays: settings.options_max_days_to_expiry,
      scoreMin: Math.max(80, n(settings.score_min || 80)),
      buyStopPct: settings.options_buy_stop_pct,
      buyTp1Pct: settings.options_buy_tp1_pct,
      buyTpPct: settings.options_buy_tp_pct
    };
    const chains = new Map();
    for (const ticker of this.optionTickerMap.values()) {
      const rawAsset = String(ticker.underlying || '').toUpperCase();
      const optionSymbol = String(ticker.symbol || '').toUpperCase();
      const parts = optionSymbol.split('-');
      const asset = rawAsset || parts[1] || optionSymbol;
      if (!asset) continue;
      if (!chains.has(asset)) chains.set(asset, []);
      chains.get(asset).push(ticker);
    }

    const out = [];
    const optionsDatabaseGate = getOptionsDatabaseExecutionGate(settings);
    const optionsEnvironmentGate = isOptionsExecutionAllowed();
    const testnetOptionsRouteConfigured = CONFIG.environment === 'TESTNET' &&
      CONFIG.deltaExecutionMode === 'testnet' &&
      CONFIG.directDeltaExecutionEnabled === true;
    for (const item of futuresItems || []) {
      const underlying = item.optionsUnderlying || selectOptionsUnderlyingSignal(
        [item.mom, item.scalp], { scoreMin: cfg.scoreMin }
      );
      const asset = String(item.ticker?.symbol || '').toUpperCase().replace(/USD$/, '');
      if (!OPTION_UNDERLYINGS.includes(asset)) continue;
      const chain = chains.get(asset) || [];
      if (!underlying || !chain.length) continue;
      const regimeBased = String(process.env.OPTIONS_REGIME_STRATEGY_ENABLED || '').trim().toLowerCase() === 'true';
      const regimeSnapshot = regimeBased
        ? await this.getOptionsMarketRegime(asset).catch(error => ({ regime: 'UNKNOWN', reason: String(error?.message || error) }))
        : { regime: 'UNKNOWN', reason: 'REGIME_FEATURE_DISABLED' };
      const marketRegime = regimeSnapshot.regime || 'UNKNOWN';
      // Keep both timeframe measurements with the candidate so a legitimate
      // UNKNOWN (neutral ADX / disagreement) is distinguishable from bad data.
      const regimeDiagnostics = {
        marketRegimeReason: regimeSnapshot.reason || 'REGIME_REASON_UNAVAILABLE',
        marketRegime15m: regimeSnapshot.fifteenMinute?.regime || 'UNKNOWN',
        marketRegime1h: regimeSnapshot.hourly?.regime || 'UNKNOWN',
        marketRegime15mAdx: regimeSnapshot.fifteenMinute?.adx ?? null,
        marketRegime1hAdx: regimeSnapshot.hourly?.adx ?? null,
        marketRegime15mEmaSlopeAtr: regimeSnapshot.fifteenMinute?.emaSlopeAtr ?? null,
        marketRegime1hEmaSlopeAtr: regimeSnapshot.hourly?.emaSlopeAtr ?? null
      };
      const buyCfg = {
        ...cfg,
        ...regimeDiagnostics,
        minDays: regimeBased ? 3 : cfg.minDays,
        maxDays: regimeBased ? 10 : cfg.maxDays,
        regimeBased,
        marketRegime
      };
      const sellCfg = {
        ...cfg,
        ...regimeDiagnostics,
        minDays: regimeBased ? 1 : cfg.minDays,
        maxDays: regimeBased ? 3 : cfg.maxDays,
        regimeBased,
        marketRegime
      };

      if (settings.options_buy_enabled !== false) {
        const candidates = chain
          .map(ticker => ({ ticker, signal: analyseOption(ticker, underlying, 'OPTIONS_BUY', buyCfg) }))
          .filter(x => x.signal.targetType === (underlying.side === 'BUY' ? 'CALL' : 'PUT'))
          .sort((a, b) => n(b.signal.score) - n(a.signal.score));
        const best = candidates[0];
        if (best) {
          const s = best.signal;
          const sizing = this.optionSizing({ ...s, ticker: best.ticker }, account, settings);
          const paperOnly = CONFIG.deltaExecutionMode === 'testnet' && best.ticker.testnet_product_verified !== true;
          const q = paperOnly ? 1 : sizing.qty;
          const duplicate = (openPositions || []).some(p => String(p.symbol) === s.symbol && n(p.qty) > 0);
          const routeConfigured = CONFIG.deltaExecutionMode === 'testnet'
            ? testnetOptionsRouteConfigured && best.ticker.testnet_product_verified === true
            : CONFIG.tradetronOptionsBridgeEnabled && this.tradetronOptions.isConfigured();
          const executionLocked = !optionsEnvironmentGate || !optionsDatabaseGate.allowed;
          const blocked = [...s.blocked];
          if (!paperOnly && q < 1) blocked.push(sizing.reason || 'Full-premium risk budget below one contract');
          if (paperOnly) blocked.push('PAPER_ONLY · No verified Delta Testnet product; no exchange order');
          if (duplicate) blocked.push('Duplicate option position');
          if (!routeConfigured) blocked.push(CONFIG.deltaExecutionMode === 'testnet'
            ? 'Direct Delta Testnet Options route unavailable'
            : 'Tradetron option signal route unavailable');
          if (!optionsDatabaseGate.allowed) blocked.push(OPTIONS_DATABASE_EXECUTION_LOCK_REASON);
          if (!optionsEnvironmentGate) blocked.push(OPTIONS_EXECUTION_LOCK_REASON);
          const ready = s.ready && q >= 1 && !duplicate && routeConfigured && !executionLocked;
          const row = { ...s, analysisReady: s.ready === true, ticker: best.ticker, strategy: 'OPTIONS_BUY', qty: q,
            paperOnly, routeStatus: paperOnly ? 'PAPER_ONLY' : 'TESTNET',
            notional: paperOnly ? null : sizing.premiumNotional,
            risk: paperOnly ? null : sizing.totalRisk,
            blocked, executionLocked: executionLocked || paperOnly,
            ready: !paperOnly && s.ready && q >= 1 && !duplicate && routeConfigured && !executionLocked };
          await this.insertSignalHistoryRow({
            symbol: row.symbol, product_id: best.ticker.testnet_product_verified === true ? n(best.ticker.product_id || best.ticker.id) : null,
            rank: 1, strategy: 'OPTIONS_BUY', price: row.mark, change_24h: row.underlyingChange,
            turnover_usd: n(best.ticker.turnover_usd || best.ticker.turnover), spread_pct: row.spreadPct,
            volume_spike: row.volume, score: row.score, stage: row.stage, side: 'BUY',
            rsi: underlying.rsi, trend: underlying.trend, confirm_trend: underlying.confirmTrend,
            btc_trend: underlying.btcTrend, ema21: underlying.ema21, atr_5m: underlying.atr5,
            atr_15m: underlying.atr15, support: underlying.support, resistance: underlying.resistance,
            stop_price: row.sl, tp1_price: row.tp1, tp_price: row.tp, qty_contracts: row.qty,
            notional: row.notional, risk_usd: row.risk, fee_risk_ratio: 0, ready,
            blocked_reasons: blocked,
            details: trimDetails({ engine: 'OPTIONS_BUY', optionType: row.optionType, strike: row.strike,
              dte: row.dte, expiryMs: row.expiryMs, delta: row.delta, gamma: row.gamma, theta: row.theta,
              vega: row.vega, bid: row.bid, ask: row.ask, openInterest: row.oi, volume: row.volume,
              underlyingSymbol: row.underlyingSymbol, underlyingScore: row.underlyingScore,
              underlyingRawScore: row.underlyingRawScore, underlyingStage: row.underlyingStage,
              marketRegime: row.marketRegime, marketRegimeReason: row.marketRegimeReason,
              marketRegime15m: row.marketRegime15m, marketRegime1h: row.marketRegime1h,
              marketRegime15mAdx: row.marketRegime15mAdx, marketRegime1hAdx: row.marketRegime1hAdx,
              marketRegime15mEmaSlopeAtr: row.marketRegime15mEmaSlopeAtr,
              marketRegime1hEmaSlopeAtr: row.marketRegime1hEmaSlopeAtr,
              ivRank: row.ivRank, ivPercentile: row.ivPercentile,
              executionLocked, routeConfigured, signalOnly: CONFIG.signalOnly, testnetProductVerified: best.ticker.testnet_product_verified === true, riskModel: 'FULL_PREMIUM_PLUS_TWO_SIDE_FEES' }, 'OPTIONS_BUY')
          });
          out.push(row);
          if (paperOnly && s.ready === true && !duplicate) {
            try {
              const paperResult = await recordPaperOptionEntry({
                database: db,
                ticker: best.ticker,
                signal: s,
                strategy: 'OPTIONS_BUY',
                dateKey: indiaDateKey(new Date(now))
              });
              if (paperResult.recorded) {
                await this.log('INFO', 'Options PAPER_ONLY simulated fill recorded at Live LTP', {
                  symbol: row.symbol,
                  tradeKey: paperResult.tradeKey,
                  fillType: 'SIMULATED_FILL',
                  entryPrice: paperResult.row.entry_price,
                  qty: 1,
                  executionBlocked: true,
                  orderRoutingAttempted: false
                }).catch(() => {});
              }
            } catch (error) {
              await this.log('WARN', 'Options PAPER_ONLY signal qualified but simulated fill could not be persisted', {
                symbol: row.symbol,
                error: String(error?.message || error).slice(0, 220),
                orderRoutingAttempted: false
              }).catch(() => {});
            }
          }
        }
      }

      if (settings.options_sell_enabled !== false) {
        const candidates = chain
          .map(ticker => ({ ticker, signal: analyseOption(ticker, underlying, 'OPTIONS_SELL', sellCfg) }))
          .filter(x => x.signal.targetType === (underlying.side === 'BUY' ? 'PUT' : 'CALL'))
          .sort((a, b) => n(b.signal.score) - n(a.signal.score));
        const best = candidates[0];
        if (best) {
          const s = best.signal;
          const hedgeCandidates = chain
            .map(ticker => analyseOption(ticker, underlying, 'OPTIONS_SELL', sellCfg))
            .filter(h => String(h.optionType) === String(s.optionType) &&
              n(h.expiryMs) === n(s.expiryMs) &&
              Math.abs(n(h.delta)) >= 0.05 && Math.abs(n(h.delta)) <= 0.15 &&
              n(h.mark) > 0 && n(h.ask) > 0 &&
              (s.optionType === 'CALL' ? n(h.strike) > n(s.strike) : n(h.strike) < n(s.strike)))
            .sort((a, b) => Math.abs(Math.abs(n(a.delta)) - 0.10) - Math.abs(Math.abs(n(b.delta)) - 0.10));
          const hedge = hedgeCandidates[0] || null;
          const credit = hedge ? n(s.bid) - n(hedge.ask) : 0;
          const width = hedge ? Math.abs(n(s.strike) - n(hedge.strike)) : 0;
          const maxRiskPerSpread = Math.max(0, width - credit);
          const budget = this.optionRiskBudget(account, settings);
          const testnetMode = CONFIG.deltaExecutionMode === 'testnet';
          // Testnet spread quantity is a one-contract preview candidate only.
          // The API re-resolves both products and verifies multipliers, fees,
          // live quotes and the exact max-loss cap before placing either leg.
          const q = testnetMode
            ? 1
            : (maxRiskPerSpread > 0 ? Math.floor(budget / maxRiskPerSpread) : 0);
          const blocked = [...s.blocked];
          if (!hedge) blocked.push('Defined-risk hedge unavailable');
          if (!(credit > 0)) blocked.push('Net credit <= 0');
          if (!testnetMode && q < 1) blocked.push('Spread risk exceeds option risk budget');
          const paperOnly = testnetMode && best.ticker.testnet_product_verified !== true;
          const optionRouteReady = testnetMode
            ? testnetOptionsRouteConfigured && best.ticker.testnet_product_verified === true
            : CONFIG.tradetronOptionsBridgeEnabled && this.tradetronOptions.isConfigured();
          const executionLocked = !optionsEnvironmentGate || !optionsDatabaseGate.allowed;
          if (paperOnly) blocked.push('PAPER_ONLY · No verified Delta Testnet product; no exchange order');
          if (!optionRouteReady) blocked.push(testnetMode
            ? 'Direct Delta Testnet Options route unavailable'
            : 'Tradetron option signal route unavailable');
          if (!optionsDatabaseGate.allowed) blocked.push(OPTIONS_DATABASE_EXECUTION_LOCK_REASON);
          if (!optionsEnvironmentGate) blocked.push(OPTIONS_EXECUTION_LOCK_REASON);
          const ready = !paperOnly && s.ready && q >= 1 && !!hedge && credit > 0 && optionRouteReady && !executionLocked;
          const row = { ...s, analysisReady: s.ready === true, ticker: best.ticker, strategy: 'OPTIONS_SELL', qty: q,
            paperOnly, routeStatus: paperOnly ? 'PAPER_ONLY' : 'TESTNET',
            hedgeSymbol: hedge?.symbol || '', hedgeStrike: hedge?.strike || 0, hedgeDelta: hedge?.delta || 0,
            credit, maxRiskPerSpread,
            notional: paperOnly ? null : Math.max(0, credit * q),
            risk: paperOnly ? null : maxRiskPerSpread * q,
            blocked, executionLocked: executionLocked || paperOnly, ready, optionRouteReady };
          await this.insertSignalHistoryRow({
            symbol: row.symbol, product_id: best.ticker.testnet_product_verified === true ? n(best.ticker.product_id || best.ticker.id) : null,
            rank: 1, strategy: 'OPTIONS_SELL', price: row.mark, change_24h: row.underlyingChange,
            turnover_usd: n(best.ticker.turnover_usd || best.ticker.turnover), spread_pct: row.spreadPct,
            volume_spike: row.volume, score: row.score, stage: row.stage, side: 'SELL',
            rsi: underlying.rsi, trend: underlying.trend, confirm_trend: underlying.confirmTrend,
            btc_trend: underlying.btcTrend, ema21: underlying.ema21, atr_5m: underlying.atr5,
            atr_15m: underlying.atr15, support: underlying.support, resistance: underlying.resistance,
            stop_price: 0, tp1_price: 0, tp_price: 0, qty_contracts: row.qty,
            notional: row.notional, risk_usd: row.risk, fee_risk_ratio: 0, ready: row.ready,
            blocked_reasons: blocked,
            details: trimDetails({ engine: 'OPTIONS_SELL', optionType: row.optionType, strike: row.strike,
              dte: row.dte, expiryMs: row.expiryMs, delta: row.delta, gamma: row.gamma,
              theta: row.theta, vega: row.vega, bid: row.bid, ask: row.ask,
              openInterest: row.oi, volume: row.volume, hedgeSymbol: row.hedgeSymbol,
              hedgeStrike: row.hedgeStrike, hedgeDelta: row.hedgeDelta, credit: row.credit,
              underlyingSymbol: row.underlyingSymbol, underlyingScore: row.underlyingScore,
              underlyingRawScore: row.underlyingRawScore, underlyingStage: row.underlyingStage,
              marketRegime: row.marketRegime, marketRegimeReason: row.marketRegimeReason,
              marketRegime15m: row.marketRegime15m, marketRegime1h: row.marketRegime1h,
              marketRegime15mAdx: row.marketRegime15mAdx, marketRegime1hAdx: row.marketRegime1hAdx,
              marketRegime15mEmaSlopeAtr: row.marketRegime15mEmaSlopeAtr,
              marketRegime1hEmaSlopeAtr: row.marketRegime1hEmaSlopeAtr,
              ivRank: row.ivRank, ivPercentile: row.ivPercentile,
              maxRiskPerSpread: row.maxRiskPerSpread, executionLocked: row.executionLocked,
              optionRouteReady: row.optionRouteReady, signalOnly: CONFIG.signalOnly,
              definedRiskOnly: settings.options_sell_defined_risk_only !== false }, 'OPTIONS_SELL')
          });
          out.push(row);
          if (paperOnly && s.ready === true && hedge && credit > 0 && maxRiskPerSpread > 0) {
            try {
              const hedgeTicker = chain.find(ticker =>
                String(ticker?.symbol || '').toUpperCase() === String(hedge.symbol || '').toUpperCase()
              );
              const paperResult = await recordPaperOptionEntry({
                database: db,
                ticker: best.ticker,
                hedgeTicker,
                signal: {
                  ...s,
                  ready: s.ready,
                  hedgeSymbol: hedge.symbol,
                  hedgeStrike: hedge.strike,
                  credit,
                  maxRiskPerSpread
                },
                strategy: 'OPTIONS_SELL',
                dateKey: indiaDateKey(new Date(now))
              });
              if (paperResult.recorded) {
                await this.log('INFO', 'Options PAPER_ONLY defined-risk spread simulated fill recorded from Live bid/ask', {
                  symbol: row.symbol,
                  hedgeSymbol: row.hedgeSymbol,
                  tradeKey: paperResult.tradeKey,
                  fillType: 'SIMULATED_FILL',
                  entryCredit: paperResult.row.entry_price,
                  qty: 1,
                  maxRiskPerSpread,
                  pnlUnit: 'OPTION_PREMIUM_POINTS',
                  executionBlocked: true,
                  orderRoutingAttempted: false
                }).catch(() => {});
              }
            } catch (error) {
              await this.log('WARN', 'Options PAPER_ONLY defined-risk spread qualified but simulated fill could not be persisted', {
                symbol: row.symbol,
                hedgeSymbol: row.hedgeSymbol,
                error: String(error?.message || error).slice(0, 220),
                orderRoutingAttempted: false
              }).catch(() => {});
            }
          }
        }
      }
    }
    this.lastOptionSignals = out;
    return out;
  }

  async analyseUniverse(account, settings, openPositions, trades) {
    this.dedupAnalysisCycles += 1;
    const btc = this.btcSymbol();
    if (!btc) {
      this.lastSignals = [];
      await this.log('WARN', 'BTC regime unavailable; entries fail closed', {});
      await this.logDedupStatsIfDue();
      return;
    }
    const btc5 = this.getCandles(btc, '5m');
    const btc15 = this.getCandles(btc, '15m');

    // The per-ticker signal gate uses a shared, read-only position snapshot.
    // Final entry routing re-reads capacity in openTrade() before any order.
    const strategyPositionCapSnapshot = await this.getStrategyPositionCapSnapshot(settings);

    // Shadow-only hourly BTC regime: deliberately separate from the legacy
    // btc5/btc15 arrays passed into analyse(), so live signal decisions remain unchanged.
    let shadowRegime = null;
    const btc1h = this.getCandles('BTCUSD', '1h');
    if (btc1h && btc1h.length >= 201) {
      try {
        const btcTicker = this.tickerMap.get('BTCUSD') || this.tickerMap.get(btc);
        const currentBtcPrice = n(btcTicker?.mark_price || btcTicker?.close || btcTicker?.price);
        const result = gateBTCRegime(btc1h, currentBtcPrice);
        shadowRegime = {
          btcRegime: result.regime ?? 'UNAVAILABLE',
          btcRegimeStatus: result.status ?? 'BLOCK',
          btcRegimeReason: result.reason ?? 'BTC shadow regime returned no reason',
          btcRegimeSource: 'live-1h',
          btcAtrPct: Number.isFinite(result.observed) ? result.observed : null,
          btcRegimeComputedAt: new Date().toISOString()
        };
      } catch (err) {
        console.warn('[DeltaScanner] BTC shadow regime failed:', String(err?.message || err).slice(0, 240));
      }
    }

    const out = [];
    const signalCacheRows = [];
    const signalHistoryRows = [];
    const adaptiveShadowEnabled = envBoolean('ADAPTIVE_VOLATILITY_SHADOW_ENABLED', false) &&
      settings.adaptive_volatility_shadow_enabled === true;
    const adaptiveShadowObservations = [];
    const adaptiveShadowCandlesBySymbol = new Map();
    const tickers = [...this.tickerMap.values()].filter(ticker =>
      this.candleCacheSymbols.has(String(ticker.symbol || '').toUpperCase())
    );

    // Shadow pre-pass computes normalized scores from unchanged feature data.
    // The final analysis pass consumes each score for the normalized readiness
    // gate; feature extraction in this pre-pass does not depend on stage/ready.
    const normalizationUniverses = { MOMENTUM: [], SCALPING: [] };
    const adaptiveShadowNormalizationUniverses = { MOMENTUM: [], SCALPING: [] };
    for (const ticker of tickers) {
      const product = this.productMap.get(ticker.symbol);
      if (!product) continue;
      const c1 = this.getCandles(ticker.symbol, '1m');
      const c5 = this.getCandles(ticker.symbol, '5m');
      const c15 = this.getCandles(ticker.symbol, '15m');
      const momShadow = analyse(ticker, product, c1, c5, c15, btc5, btc15, 'MOMENTUM', {
        minStopPct: n(settings.momentum_sl_min_pct || 0.95),
        rr: n(settings.momentum_rr || 2.0),
        volumeMin: isDemoTestnetTuning ? 0.45 : n(settings.volume_min || 0.75),
        normalizedScoreMin: isDemoTestnetTuning ? 70 : 80,
        relaxedTrend: isDemoTestnetTuning,
        antiChasePct: n(settings.anti_chase_pct || 15),
        rangeAtrMax: n(settings.range_atr_max || 4.0),
        emaDistanceMax: n(settings.ema_distance_max || 3.5),
        spreadMaxPct: n(settings.spread_max_pct || 0.35),
        costGateRatio: 0.20,
        btcOverrideScoreMin: n(settings.btc_override_score_min || 90),
        btcOverrideVolumeMin: n(settings.btc_override_volume_min || 1.5)
      });
      const scalpShadow = analyse(ticker, product, c1, c5, c15, btc5, btc15, 'SCALPING', {
        minStopPct: n(settings.scalping_sl_min_pct || 0.75),
        rr: n(settings.scalping_rr || 2.0),
        volumeMin: isDemoTestnetTuning ? 0.65 : n(settings.volume_min || 1.25),
        normalizedScoreMin: isDemoTestnetTuning ? 70 : 80,
        relaxedTrend: isDemoTestnetTuning,
        antiChasePct: n(settings.anti_chase_pct || 15),
        rangeAtrMax: n(settings.range_atr_max || 3.0),
        emaDistanceMax: n(settings.ema_distance_max || 2.5),
        spreadMaxPct: n(settings.spread_max_pct || 0.35),
        costGateRatio: 0.25,
        btcOverrideScoreMin: n(settings.btc_override_score_min || 90),
        btcOverrideVolumeMin: n(settings.btc_override_volume_min || 1.5)
      });
      const hourlyRefreshFresh = Date.now() - (this.hourlyCandleRefreshAt.get(ticker.symbol) || 0) <= 20 * 60 * 1000;
      const hourlyTrend = hourlyRefreshFresh
        ? hourlyTrendForCandles(this.getCandles(ticker.symbol, '1h'))
        : { trend: 'UNKNOWN', ema50: null, ema200: null, candles: 0 };
      applyStrictVolumeGate(applyHourlyTrendGate(momShadow, hourlyTrend));
      applyStrictVolumeGate(applyHourlyTrendGate(scalpShadow, hourlyTrend));
      normalizationUniverses.MOMENTUM.push(momShadow);
      normalizationUniverses.SCALPING.push(scalpShadow);
      if (adaptiveShadowEnabled) {
        const impulse = getAdaptiveVolatilityImpulse(c5);
        const momSide = impulse ? inferAdaptiveVolatilityShadowSide(momShadow, impulse.side) : momShadow.side;
        const scalpSide = impulse ? inferAdaptiveVolatilityShadowSide(scalpShadow, impulse.side) : scalpShadow.side;
        adaptiveShadowNormalizationUniverses.MOMENTUM.push({ ...momShadow, side: momSide });
        adaptiveShadowNormalizationUniverses.SCALPING.push({ ...scalpShadow, side: scalpSide });
      }
    }
    const normalizedScores = new Map();
    for (const strategyName of ['MOMENTUM', 'SCALPING']) {
      const universe = normalizationUniverses[strategyName];
      const scores = calculateNormalizedScores(universe);
      for (const signal of universe) {
        normalizedScores.set(strategyName + ':' + signal.symbol, scores.get(String(signal.symbol || '').toUpperCase()) ?? null);
      }
    }
    const adaptiveShadowNormalizedScores = new Map();
    if (adaptiveShadowEnabled) {
      for (const strategyName of ['MOMENTUM', 'SCALPING']) {
        const universe = adaptiveShadowNormalizationUniverses[strategyName];
        const scores = calculateNormalizedScores(universe);
        for (const signal of universe) {
          adaptiveShadowNormalizedScores.set(strategyName + ':' + signal.symbol,
            scores.get(String(signal.symbol || '').toUpperCase()) ?? null);
        }
      }
    }

    // Keep the original sequential signal -> riskGate -> cache order below.
    for (let i = 0; i < tickers.length; i++) {
      const ticker = tickers[i], p = this.productMap.get(ticker.symbol);
      if (!p) continue;
      const c1 = this.getCandles(ticker.symbol, '1m');
      const c5 = this.getCandles(ticker.symbol, '5m');
      const c15 = this.getCandles(ticker.symbol, '15m');
      if (adaptiveShadowEnabled) adaptiveShadowCandlesBySymbol.set(String(ticker.symbol || '').toUpperCase(), c1);
      const momNormalizedScore =
        normalizedScores.get('MOMENTUM:' + ticker.symbol) ?? null;
      const scalpNormalizedScore =
        normalizedScores.get('SCALPING:' + ticker.symbol) ?? null;
      const mom = analyse(ticker, p, c1, c5, c15, btc5, btc15, 'MOMENTUM', {
        minStopPct: n(settings.momentum_sl_min_pct || 0.95),
        rr: n(settings.momentum_rr || 2.0),
        normalizedScore: momNormalizedScore,
        volumeMin: isDemoTestnetTuning ? 0.45 : n(settings.volume_min || 0.75),
        normalizedScoreMin: isDemoTestnetTuning ? 70 : 80,
        relaxedTrend: isDemoTestnetTuning,
        antiChasePct: n(settings.anti_chase_pct || 15),
        rangeAtrMax: n(settings.range_atr_max || 4.0),
        emaDistanceMax: n(settings.ema_distance_max || 3.5),
        spreadMaxPct: n(settings.spread_max_pct || 0.35),
        costGateRatio: 0.20,
        btcOverrideScoreMin: n(settings.btc_override_score_min || 90),
        btcOverrideVolumeMin: n(settings.btc_override_volume_min || 1.5)
      });
      const scalp = analyse(ticker, p, c1, c5, c15, btc5, btc15, 'SCALPING', {
        minStopPct: n(settings.scalping_sl_min_pct || 0.75),
        rr: n(settings.scalping_rr || 2.0),
        normalizedScore: scalpNormalizedScore,
        volumeMin: isDemoTestnetTuning ? 0.65 : n(settings.volume_min || 1.25),
        normalizedScoreMin: isDemoTestnetTuning ? 70 : 80,
        relaxedTrend: isDemoTestnetTuning,
        antiChasePct: n(settings.anti_chase_pct || 15),
        rangeAtrMax: n(settings.range_atr_max || 3.0),
        emaDistanceMax: n(settings.ema_distance_max || 2.5),
        spreadMaxPct: n(settings.spread_max_pct || 0.35),
        costGateRatio: 0.25,
        btcOverrideScoreMin: n(settings.btc_override_score_min || 90),
        btcOverrideVolumeMin: n(settings.btc_override_volume_min || 1.5)
      });
      const hourlyRefreshFresh = Date.now() - (this.hourlyCandleRefreshAt.get(ticker.symbol) || 0) <= 20 * 60 * 1000;
      const hourlyTrend = hourlyRefreshFresh
        ? hourlyTrendForCandles(this.getCandles(ticker.symbol, '1h'))
        : { trend: 'UNKNOWN', ema50: null, ema200: null, candles: 0 };
      applyStrictVolumeGate(applyHourlyTrendGate(mom, hourlyTrend));
      applyStrictVolumeGate(applyHourlyTrendGate(scalp, hourlyTrend));
      mom.normalizedScore = momNormalizedScore;
      scalp.normalizedScore = scalpNormalizedScore;
      this.applyTestnetCandleFreshness(mom, '5m');
      this.applyTestnetCandleFreshness(scalp, '1m');
      this.recordAtrDiagnostics(mom);
      this.recordAtrDiagnostics(scalp);

      // Separate opt-in evaluation. It never mutates live signals, risk gates,
      // position sizing, or the Delta order-routing path.
      if (adaptiveShadowEnabled) {
        const shadowSpecs = [
          { signal: mom, strategy: 'MOMENTUM', emaMax: n(settings.ema_distance_max || 3.5) },
          { signal: scalp, strategy: 'SCALPING', emaMax: n(settings.ema_distance_max || 2.5) }
        ];
        for (const spec of shadowSpecs) {
          const impulse = getAdaptiveVolatilityImpulse(c5);
          const inferredSide = impulse
            ? inferAdaptiveVolatilityShadowSide(spec.signal, impulse.side)
            : spec.signal.side;
          const shadowScore = adaptiveShadowNormalizedScores.get(spec.strategy + ':' + ticker.symbol) ?? null;
          const shadowSignal = {
            ...spec.signal,
            originalSignalSide: spec.signal.side || '',
            side: inferredSide || spec.signal.side,
            normalizedScore: shadowScore,
            adaptiveVolatilityShadowDirectionInferred: !spec.signal.side && !!inferredSide
          };
          const observation = buildAdaptiveVolatilityShadowObservation(shadowSignal, c5, {
            strategy: spec.strategy,
            baseEmaDistanceMax: spec.emaMax,
            takerFeeRate: p.taker_commission_rate === undefined ||
              p.taker_commission_rate === null || p.taker_commission_rate === ''
              ? null
              : n(p.taker_commission_rate),
            maxHoldMinutes: n(settings.max_hold_minutes || 240),
            maxAntiChasePct: n(settings.anti_chase_pct || 15),
            rangeAtrMax: spec.strategy === 'MOMENTUM'
              ? n(settings.range_atr_max || 4.0)
              : n(settings.range_atr_max || 3.0),
            spreadMaxPct: n(settings.spread_max_pct || 0.35),
            costGateRatio: spec.strategy === 'MOMENTUM' ? 0.20 : 0.25,
            volumeMin: n(settings.volume_min || (spec.strategy === 'MOMENTUM' ? 0.75 : 1.25))
          });
          if (observation) adaptiveShadowObservations.push(observation);
        }
      }

      // Snapshot the Options underlying while it still represents only the
      // fresh market-analysis result. Futures risk/route/capital checks below
      // may mutate the same signals to SKIPPED_*; Options must not inherit
      // those Futures execution outcomes.
      const optionsUnderlying = selectOptionsUnderlyingSignal(
        [mom, scalp],
        { scoreMin: Math.max(80, n(settings.score_min || 80)) }
      );

      for (const s of [mom, scalp]) {
        const strategyName = s === mom ? 'MOMENTUM' : 'SCALPING';
        const sizingCandidate = String(s?.stage || '').toUpperCase() === 'CONFIRMED' && s?.ready === true;
        const size = sizingCandidate ? this.positionSizing(s, account, settings) : null;
        const gate = await this.riskGate(
          s, strategyName, account, settings, openPositions, trades,
          strategyPositionCapSnapshot[strategyName]
        );
        const validEntryBrackets =
          Number.isFinite(Number(s?.sl)) && Number(s.sl) > 0 &&
          Number.isFinite(Number(s?.tp)) && Number(s.tp) > 0;
        const insufficientCapital = sizingCandidate && validEntryBrackets && (!size || n(size.qty) < 1);
        if (insufficientCapital) {
          const capitalReason = 'Risk budget insufficient for 1 contract';
          s.stage = 'SKIPPED_INSUFFICIENT_CAPITAL';
          s.ready = false;
          s.blocked = [...new Set([
            ...(Array.isArray(s.blocked) ? s.blocked : [])
              .filter(reason => String(reason) !== 'Margin / minimum contract size'),
            capitalReason
          ])];
          gate.reasons = [...new Set([
            ...(Array.isArray(gate.reasons) ? gate.reasons : [])
              .filter(reason => String(reason) !== 'Margin / minimum contract size'),
            capitalReason
          ])];
        }
        const cacheRow = {
          cache_key: s.symbol + ':' + strategyName,
          symbol: s.symbol, product_id: s.marketDataProductId, strategy: strategyName,
          price: s.price, change_24h: s.change, turnover_usd: s.turnover, spread_pct: s.spreadPct,
          volume_spike: s.volumeSpike, score: s.score, stage: s.stage, side: s.side,
          rsi: s.rsi, trend: s.trend, confirm_trend: s.confirmTrend, btc_trend: s.btcTrend,
          ema21: s.ema21, atr_5m: s.atr5, atr_15m: s.atr15, support: s.support, resistance: s.resistance,
          stop_price: s.sl, tp1_price: s.tp1, tp_price: s.tp,
          qty_contracts: size ? size.qty : 0, notional: size ? size.notional : 0,
          risk_usd: size ? size.risk : 0, fee_risk_ratio: s.feeRiskRatio,
          ready: s.ready && gate.reasons.length === 0, blocked_reasons: gate.reasons,
          cached_at: iso(),
          details: trimDetails({
            normalizedScore: s.normalizedScore,
            rsi: s.rsi, vwap: s.vwap, fee: s.takerFee, candlesFresh: s.candlesFresh,
            localScore: s.localScore, btcRegimeOverride: s.btcRegimeOverride,
            btcOverrideScoreMin: s.btcOverrideScoreMin, btcOverrideVolumeMin: s.btcOverrideVolumeMin,
            rangeAtr: s.rangeAtr,
            emaDistanceAtr: s.emaDistanceAtr,
            btcTrend5m: s.btcTrend,
            btcTrend15m: s.btcConfirmTrend,
            btcRegime: shadowRegime?.btcRegime ?? null,
            btcRegimeStatus: shadowRegime?.btcRegimeStatus ?? null,
            btcRegimeReason: shadowRegime?.btcRegimeReason ?? null,
            btcRegimeSource: shadowRegime ? 'live-1h' : null,
            btcAtrPct: shadowRegime?.btcAtrPct ?? null,
            btcRegimeComputedAt: shadowRegime?.btcRegimeComputedAt ?? null,
            fullMarketScan: tickers.length === this.tickerMap.size,
            analysisUniverse: 'TOP_TURNOVER_CANDLE_CACHE',
            candleCacheUniverseSize: this.candleCacheSymbols.size,
            candleCacheSymbolLimit: this.candleCacheLimit
          }, strategyName)
        };
        signalCacheRows.push(cacheRow);
        // Persist every stage observation to the history candidate batch. The
        // in-memory deduplicator suppresses unchanged WATCH rows but always allows
        // stage/side transitions such as WATCH -> SETUP -> CONFIRMED.
        signalHistoryRows.push({
          symbol: s.symbol, product_id: s.marketDataProductId, rank: i + 1,
          strategy: strategyName, price: s.price, change_24h: s.change,
          turnover_usd: s.turnover, spread_pct: s.spreadPct, volume_spike: s.volumeSpike,
          score: s.score, stage: s.stage, side: s.side, rsi: s.rsi, trend: s.trend,
          confirm_trend: s.confirmTrend, btc_trend: s.btcTrend, ema21: s.ema21,
          atr_5m: s.atr5, atr_15m: s.atr15, support: s.support, resistance: s.resistance,
          stop_price: s.sl, tp1_price: s.tp1, tp_price: s.tp,
          qty_contracts: size ? size.qty : 0, notional: size ? size.notional : 0,
          risk_usd: size ? size.risk : 0, fee_risk_ratio: s.feeRiskRatio,
          ready: cacheRow.ready, blocked_reasons: gate.reasons,
          details: cacheRow.details
        });
      }
      out.push({ ticker, product: p, mom, scalp, optionsUnderlying });
    }

    if (adaptiveShadowEnabled) {
      try {
        const shadowResult = await processAdaptiveVolatilityShadowCycle({
          database: db,
          observations: adaptiveShadowObservations,
          candlesBySymbol: adaptiveShadowCandlesBySymbol
        });
        if (shadowResult.observationsInserted || shadowResult.entriesOpened ||
            shadowResult.positionsUpdated || shadowResult.exitsClosed) {
          await this.log('INFO', 'Adaptive volatility shadow cycle updated; order routing was not invoked', {
            ...shadowResult, execution: 'SHADOW_ONLY',
            liveSignalMutation: false, orderRoutingAttempted: false
          });
        }
      } catch (error) {
        await this.log('WARN', 'Adaptive volatility shadow cycle failed; live Momentum/Scalping analysis continues unchanged', {
          error: String(error?.message || error).slice(0, 240),
          execution: 'SHADOW_ONLY', orderRoutingAttempted: false
        }).catch(() => {});
      }
    }

    // Persist compact stage history in one request before caching/routing.
    // Unchanged observations (including WATCH) are filtered by the dedup cache.
    await this.persistSignalHistorySafely(signalHistoryRows);
    const optionSignals = await this.analyseOptionsSafely(out, account, settings, openPositions || []);
    const byUnderlying = new Map();
    for (const s of optionSignals) {
      const key = String(s.underlyingSymbol || '').toUpperCase();
      if (!byUnderlying.has(key)) byUnderlying.set(key, {});
      if (s.strategy === 'OPTIONS_BUY') byUnderlying.get(key).buy = s;
      if (s.strategy === 'OPTIONS_SELL') byUnderlying.get(key).sell = s;
    }
    for (const item of out) {
      const symbol = String(item.ticker?.symbol || '').toUpperCase();
      const key = symbol.endsWith('USD') ? symbol.slice(0, -3) : symbol;
      item.options = byUnderlying.get(key) || {};
    }
    const inactiveSignalCacheKeys = selectInactiveSignalCacheKeys(signalCacheRows, new Map(this.signalCacheFingerprints));
    for (const key of inactiveSignalCacheKeys) {
      try {
        await db.remove('dd_signal_cache', 'cache_key=eq.' + encodeURIComponent(key));
        this.signalCacheFingerprints.delete(key);
      } catch (error) {
        console.warn('[SignalCache] Could not clear inactive cache row:', safeMaintenanceError(error));
      }
    }
    const changedSignalCacheRows = selectChangedSignalRows(signalCacheRows, new Map(this.signalCacheFingerprints));
    if (changedSignalCacheRows.length) {
      await db.upsertMany('dd_signal_cache', changedSignalCacheRows, 'cache_key');
      selectChangedSignalRows(changedSignalCacheRows, this.signalCacheFingerprints);
    }
    // Notification-only side effect remains fed by the complete in-memory scan.
    void this.telegramSignalAlerts.observe(signalCacheRows).catch(error => {
      console.warn('[Telegram] Confirmed signal observer failed; scanner continues:', safeMaintenanceError(error));
    });

    const optionCache = selectBestOptionCandidates(optionSignals);
    const optionSnapshotAt = iso();
    const optionCacheRows = [...optionCache.values()].map(s => ({
      cache_key: String(s.underlyingSymbol || '').toUpperCase().replace(/USD$/, '') + ':' + s.strategy,
      underlying: String(s.underlyingSymbol || '').toUpperCase().replace(/USD$/, ''),
      strategy: s.strategy,
      symbol: s.symbol,
      product_id: s.ticker?.testnet_product_verified === true ? n(s.ticker?.product_id || s.productId) : null,
      option_type: s.optionType,
      strike: s.strike,
      expiry_ms: Math.round(n(s.expiryMs)),
      dte: s.dte,
      mark: s.mark,
      bid: s.bid,
      ask: s.ask,
      spread_pct: s.spreadPct,
      oi: s.oi,
      volume: s.volume,
      oi_value_usd: s.oiValueUsd,
      volume_usd: s.volumeUsd,
      market_regime: s.marketRegime || 'UNKNOWN',
      iv_rank: s.ivRank,
      iv_percentile: s.ivPercentile,
      iv_current: n(s.ticker?.iv_current) || null,
      iv_delta_bucket: s.ticker?.iv_delta_bucket || null,
      iv_dte_bucket: s.ticker?.iv_dte_bucket || null,
      market_data_source: 'production_public',
      delta: s.delta,
      gamma: s.gamma,
      theta: s.theta,
      vega: s.vega,
      score: s.score,
      stage: s.stage,
      side: s.side,
      ready: s.ready,
      blocked_reasons: s.blocked || [],
      cached_at: optionSnapshotAt,
      details: {
        optionType: s.optionType,
        strike: s.strike,
        dte: s.dte,
        expiryMs: s.expiryMs,
        underlyingSymbol: s.underlyingSymbol,
        underlyingAsset: s.underlyingAsset || String(s.underlyingSymbol || '').replace(/USD$/, ''),
        underlyingScore: s.underlyingScore,
        underlyingSide: s.underlyingSide,
        underlyingChange: s.underlyingChange,
        bid: s.bid,
        ask: s.ask,
        volume: s.volume,
        openInterest: s.oi,
        oiValueUsd: s.oiValueUsd,
        volumeUsd: s.volumeUsd,
        oiValueSymbol: s.ticker?.oi_value_symbol || null,
        turnoverSymbol: s.ticker?.turnover_symbol || null,
        marketDataSource: 'production_public',
        marketRegime: s.marketRegime || 'UNKNOWN',
        marketRegimeReason: s.marketRegimeReason || null,
        marketRegime15m: s.marketRegime15m || 'UNKNOWN',
        marketRegime1h: s.marketRegime1h || 'UNKNOWN',
        marketRegime15mAdx: s.marketRegime15mAdx ?? null,
        marketRegime1hAdx: s.marketRegime1hAdx ?? null,
        marketRegime15mEmaSlopeAtr: s.marketRegime15mEmaSlopeAtr ?? null,
        marketRegime1hEmaSlopeAtr: s.marketRegime1hEmaSlopeAtr ?? null,
        ivRank: s.ivRank ?? null,
        ivPercentile: s.ivPercentile ?? null,
        ivCurrent: s.ticker?.iv_current ?? null,
        ivDeltaBucket: s.ticker?.iv_delta_bucket ?? null,
        ivDteBucket: s.ticker?.iv_dte_bucket ?? null,
        ivHistoryDays: s.ticker?.iv_history_days ?? 0,
        ivRankBlockReason: s.ticker?.iv_rank_block_reason ?? null,
        ivPercentileDays: s.ticker?.iv_percentile_days ?? 0,
        ivPercentileBlockReason: s.ticker?.iv_percentile_block_reason ?? null,
        // Keep cached detail fields aligned with the top-level Greek columns so
        // the dashboard and any detail-based consumers read the same values.
        delta: s.delta,
        gamma: s.gamma,
        theta: s.theta,
        vega: s.vega,
        fullMarketScan: true,
        paperOnly: CONFIG.deltaExecutionMode === 'testnet' && s.ticker?.testnet_product_verified !== true,
        goldOptionSettlement: String(s.underlyingSymbol || '').toUpperCase().startsWith('XAUT'),
        analysisReady: s.analysisReady === true,
        hedgeSymbol: s.hedgeSymbol || null,
        hedgeStrike: s.hedgeStrike || null,
        hedgeDelta: s.hedgeDelta || null,
        credit: s.credit ?? null,
        maxRiskPerSpread: s.maxRiskPerSpread ?? null
      }
    }));
    const inactiveOptionCacheKeys = selectInactiveSignalCacheKeys(optionCacheRows, new Map(this.optionCacheFingerprints));
    for (const key of inactiveOptionCacheKeys) {
      try {
        await db.remove('dd_option_cache', 'cache_key=eq.' + encodeURIComponent(key));
        this.optionCacheFingerprints.delete(key);
      } catch (error) {
        console.warn('[OptionsCache] Could not clear inactive cache row:', safeMaintenanceError(error));
      }
    }
    const changedOptionCacheRows = selectChangedSignalRows(optionCacheRows, new Map(this.optionCacheFingerprints));
    try {
      if (changedOptionCacheRows.length) {
        await db.upsertMany('dd_option_cache', changedOptionCacheRows, 'cache_key');
        selectChangedSignalRows(changedOptionCacheRows, this.optionCacheFingerprints);
      }
      await this.log('INFO', 'Options actionable-signal cache updated only on state transition', {
        candidateRows: changedOptionCacheRows.length,
        cachedAt: optionSnapshotAt,
        cacheOnly: true,
        orderRoutingAttempted: false
      });
    } catch (error) {
      // Best-effort clear prevents a failed partial refresh from leaving old
      // contracts mixed with a newer candidate batch. The UI also rejects stale rows.
      await this.log('WARN', 'Options candidate cache replacement failed; cached rows remain untrusted', {
        candidateRows: optionCacheRows.length,
        error: String(error?.message || error).slice(0, 240),
        executionLocked: true,
        orderRoutingAttempted: false
      }).catch(() => {});
    }

    this.lastSignals = out;
    const marketSignalSymbols = [
      ...changedSignalCacheRows.map(row => row.symbol),
      ...changedOptionCacheRows.map(row => String(row.underlying || '').toUpperCase().replace(/USD$/, '') + 'USD')
    ];
    await this.cacheMarketState(marketSignalSymbols).catch(error => {
      console.warn('[MarketCache] Signal-triggered metadata persistence failed; live scan continues:', safeMaintenanceError(error));
    });
    await this.logDedupStatsIfDue();
  }

  async findExistingClient(client) {

    try { return await this.adapter.clientOrder(client); } catch { return null; }
  }

  async findBridgeExecution(executionId) {
    try {
      const rows = await db.select('dd_orders', 'client_order_id=eq.' + encodeURIComponent(executionId) + '&select=state,updated_at&limit=1');
      return rows && rows[0] ? rows[0] : null;
    } catch (e) {
      await this.log('ERROR', 'Tradetron bridge idempotency lookup failed; entry blocked', { executionId, error: e.message });
      return { state: 'DB_ERROR' };
    }
  }

  async waitPosition(symbol) {
    for (let i = 0; i < 12; i++) {
      const rows = await this.adapter.positions(symbol);
      const list = Array.isArray(rows) ? rows : (rows && typeof rows === 'object' ? [rows] : []);
      const p = list.find(x =>
        String(x.product_symbol || x.symbol || '').toUpperCase() === symbol.toUpperCase() &&
        Math.abs(n(x.size)) > 0
      );
      if (p) return p;
      await sleep(400);
    }
    return null;
  }

  async executeSignal(signal, strategy, qty, clientOrderId, guardedAutoEnabled = false) {
    assertDirectDeltaExecutionMode(CONFIG.deltaExecutionMode,
      CONFIG.directDeltaExecutionEnabled === true && CONFIG.environment === 'TESTNET');
    if (CONFIG.deltaExecutionMode === 'testnet') {
      if (!canExecuteDeltaTestnetOrders(CONFIG.deltaExecutionMode, this.privateExecutionAvailable)) {
        throw new Error('Delta Testnet private API unavailable; order execution is hard-locked in SCAN-ONLY mode');
      }
      const reservation = guardedAutoEnabled ? await this.guardedAuto.reserve({
        strategy, symbol: signal.symbol, stage: signal.stage, clientOrderId
      }) : null;
      try {
        const order = await deltaExecutor.placeBracketOrder(
          signal.symbol, signal.side, qty, signal.price, signal.sl, signal.tp,
          { strategy, clientOrderId, expectedProductId: signal.productId, guardedAuto: guardedAutoEnabled,
            signalGeneratedAt: signal.created_at || signal.generated_at || signal.timestamp || null }
        );
        if (guardedAutoEnabled && !(Number(order?.filled_size) > 0)) {
          await this.guardedAuto.release({
            clientOrderId: reservation.clientOrderId,
            state: 'RELEASED',
            exchangeOrderId: order?.id ?? null,
            metadata: { reason: 'IOC_NOT_FILLED' }
          });
        }
        return order;
      } catch (error) {
        const status = Number(error?.status);
        const definitelyNotSubmitted = error?.orderRoutingAttempted === false ||
          (Number.isInteger(status) && status >= 400 && status < 500 && status !== 408 && status !== 429);
        if (guardedAutoEnabled && definitelyNotSubmitted) {
          await this.guardedAuto.release({
            clientOrderId: reservation.clientOrderId,
            state: 'FAILED',
            metadata: { reason: String(error?.message || error).slice(0, 240) }
          }).catch(() => {});
        } else if (guardedAutoEnabled) {
          await this.log('ERROR', '[GuardedAuto] Ambiguous entry outcome; global reservation retained', {
            strategy, symbol: signal.symbol, clientOrderId,
            reason: String(error?.message || error).slice(0, 240),
            reservationRetained: true, doNotBlindlyRetry: true
          }).catch(() => {});
        }
        if (isPrivateApiConnectivityError(error)) {
          this.privateExecutionAvailable = false;
          await this.log('WARN', 'Private Delta Testnet API unavailable. Continuing in SCAN-ONLY mode.', {
            error: String(error?.message || error).slice(0, 240),
            symbol: signal.symbol,
            executionLocked: true
          }).catch(() => {});
        }
        throw error;
      }
    }
    throw new Error('Unreachable execution route: only direct Delta Testnet is permitted');
  }

  async openTrade(item, strategy, signal, account, settings, openPositions, trades) {
    if (this.leaseEnforced && (!this.running || !this.leaseManager.isHeld)) {
      await this.log('WARN', 'Entry blocked because the worker lease is not held', {
        symbol: signal?.symbol || null,
        strategy,
        workerId: CONFIG.workerId,
        leaseHeld: this.leaseManager.isHeld,
        workerRunning: this.running
      }).catch(() => {});
      return false;
    }
    // Only the explicit TESTNET environment may route entries. SIGNAL_ONLY
    // remains scan-only even when the private Testnet API is reachable.
    if (CONFIG.environment !== 'TESTNET' ||
        CONFIG.deltaExecutionMode !== 'testnet' ||
        CONFIG.directDeltaExecutionEnabled !== true) {
      if (settings?.guarded_auto_enabled === true) {
        await this.guardedAuto.forceAutoTradeOff('LIVE_OR_WRONG_EXECUTION_PROFILE_DETECTED').catch(error =>
          this.log('FATAL', '[GuardedAuto] Could not persist auto_trade=false after wrong-host detection', {
            reason: String(error?.message || error).slice(0, 240), orderRoutingAttempted: false
          }).catch(() => {})
        );
      }
      await this.log('WARN', 'Order entry blocked: only direct Delta Testnet execution is supported; scanner remains scan-only.', {
        executionMode: CONFIG.deltaExecutionMode,
        symbol: signal?.symbol ?? null,
        strategy,
        executionLocked: true
      }).catch(() => {});
      return false;
    }

    const normalizedStrategy = String(strategy || '').trim().toUpperCase();
    const guardedAutoEnabled = settings?.guarded_auto_enabled === true;
    if (guardedAutoEnabled && !['MOMENTUM', 'SCALPING'].includes(normalizedStrategy)) {
      await this.log('WARN', '[GuardedAuto] Non-guarded strategy dispatch rejected while Guarded Auto is active', {
        strategy: normalizedStrategy, symbol: signal?.symbol || null, orderRoutingAttempted: false
      }).catch(() => {});
      return false;
    }
    if (guardedAutoEnabled && ['MOMENTUM', 'SCALPING'].includes(normalizedStrategy)) {
      try {
        await this.guardedAuto.assertEntryAllowed({
          strategy: normalizedStrategy,
          symbol: signal?.symbol,
          stage: signal?.stage,
          restBase: process.env.DELTA_TESTNET_REST_BASE
        });
      } catch (error) {
        await this.log('INFO', '[GuardedAuto] Futures entry skipped by centralized guard', {
          strategy: normalizedStrategy, symbol: signal?.symbol || null,
          stage: signal?.stage || null, reason: String(error?.message || error),
          orderRoutingAttempted: false
        }).catch(() => {});
        return false;
      }
    }
    if (normalizedStrategy === 'OPTIONS_BUY' || normalizedStrategy === 'OPTIONS_SELL') {
      const optionsMode = getOptionsExecutionMode(process.env);
      if (optionsMode !== 'demo') {
        await this.log('WARN', 'Options entry blocked: execution mode is disabled or live; only explicit Delta India Demo is supported', {
          symbol: signal?.symbol ?? null,
          strategy: normalizedStrategy,
          optionsExecutionMode: optionsMode,
          executionBlocked: true,
          orderRoutingAttempted: false
        }).catch(() => {});
        return false;
      }
      if (!isMarketTickFresh(this.lastTickAt)) {
        await this.log('WARN', 'Options Demo entry blocked: underlying market tick is stale or unavailable', {
          symbol: signal?.symbol ?? null,
          strategy: normalizedStrategy,
          lastTickAt: this.lastTickAt || null,
          executionBlocked: true
        }).catch(() => {});
        return false;
      }
      const manualTestOverride = getOptionsManualTestOverrideGate(process.env).allowed;
      try {
        const preview = await deltaExecutor.previewOptionsOrder({
          symbol: String(signal?.symbol || '').toUpperCase(),
          strategy: normalizedStrategy,
          qty: 1,
          manualTestOverride
        });
        if (preview?.executionAllowed !== true || !preview?.quoteToken) {
          await this.log('WARN', 'Options Demo preview blocked by execution, contract, account or risk gates', {
            environment: 'DELTA_DEMO',
            symbol: signal?.symbol ?? null,
            strategy: normalizedStrategy,
            reason: preview?.executionLockReason || 'Options Demo preview is not executable',
            executionBlocked: true,
            orderRoutingAttempted: false
          }).catch(() => {});
          return false;
        }
        const result = await deltaExecutor.placeOptionsOrder({
          symbol: String(signal?.symbol || '').toUpperCase(),
          strategy: normalizedStrategy,
          qty: 1,
          quoteToken: preview.quoteToken,
          manualTestOverride
        });
        await this.log(result?.success === true ? 'INFO' : 'ERROR',
          'Delta India Demo Options execution result', {
            environment: 'DELTA_DEMO',
            symbol: signal?.symbol ?? null,
            strategy: normalizedStrategy,
            side: preview.side,
            size: preview.qty,
            entry: result?.entry ?? null,
            sl: result?.sl ?? preview.stopPremium,
            tp: result?.tp ?? preview.takeProfitPremium,
            orderId: result?.order?.id ?? result?.shortOrder?.id ?? null,
            hedgeOrderId: result?.hedgeOrder?.id ?? result?.hedge_order_id ?? null,
            status: result?.state || result?.status || 'UNKNOWN',
            positionVerification: result?.positionVerification ?? null,
            tradeSuccess: result?.success === true
          }).catch(() => {});
        return result?.success === true;
      } catch (error) {
        await this.log('ERROR', 'Delta India Demo Options execution failed closed', {
          environment: 'DELTA_DEMO',
          symbol: signal?.symbol ?? null,
          strategy: normalizedStrategy,
          reason: String(error?.message || error).slice(0, 240),
          executionBlocked: true,
          doNotBlindlyRetry: error?.ambiguous === true
        }).catch(() => {});
        return false;
      }
    }

    const expectedProductId = Number(signal?.productId);
    if (signal?.executionProductAvailable !== true ||
        !isAllowedDeltaTestnetFutureSymbol(signal?.symbol) ||
        !Number.isSafeInteger(expectedProductId) || expectedProductId <= 0) {
      await this.log('WARN', 'Delta Testnet entry skipped: symbol or product ID is not in the verified nine-product allowlist', {
        symbol: signal?.symbol ?? null,
        productId: signal?.productId ?? null,
        executionProductAvailable: signal?.executionProductAvailable === true,
        catalogFullyReady: this.testnetExecutionCatalogReady,
        executionBlocked: true
      }).catch(() => {});
      return false;
    }
    if (!isMarketTickFresh(this.lastTickAt)) {
      await this.log('WARN', 'Delta Testnet entry blocked: market tick is stale or unavailable', {
        symbol: signal?.symbol ?? null,
        lastTickAt: this.lastTickAt || null,
        maxTickAgeMs: 180000,
        executionBlocked: true
      }).catch(() => {});
      return false;
    }

    const normalizedScore = Number(signal?.normalizedScore);
    const normalizedScorePass =
      Number.isFinite(normalizedScore) && normalizedScore >= 80;

    if (
      String(signal?.stage || '').toUpperCase() !== 'CONFIRMED' ||
      signal?.ready !== true ||
      !normalizedScorePass
    ) return false;

    const validatedEntryPrice = Number(signal?.price);
    const validatedStopPrice = Number(signal?.sl);
    const validatedTakeProfitPrice = Number(signal?.tp);
    if (
      !(Number.isFinite(validatedEntryPrice) && validatedEntryPrice > 0) ||
      !(Number.isFinite(validatedStopPrice) && validatedStopPrice > 0) ||
      !(Number.isFinite(validatedTakeProfitPrice) && validatedTakeProfitPrice > 0)
    ) {
      await this.log('WARN', '[Executor] Entry blocked: entry, SL and TP must be finite positive prices', {
        symbol: signal?.symbol ?? null,
        stage: signal?.stage ?? null,
        ready: signal?.ready === true,
        entryPrice: signal?.price ?? null,
        stopLossPrice: signal?.sl ?? null,
        takeProfitPrice: signal?.tp ?? null,
        executionBlocked: true
      }).catch(() => {});
      return false;
    }
    if (
      CONFIG.deltaExecutionMode === 'testnet' &&
      ['MOMENTUM', 'SCALPING'].includes(strategy) &&
      !this.privateExecutionAvailable
    ) {
      if (Date.now() - this.lastTestnetExecutionLockLogAt >= 60_000) {
        this.lastTestnetExecutionLockLogAt = Date.now();
        await this.log('WARN', 'Delta Testnet entries blocked: private API is unavailable; scanner remains in SCAN-ONLY mode.', {
          symbol: signal.symbol, strategy, side: signal.side, executionLocked: true
        }).catch(() => {});
      }
      return false;
    }
    let riskAccount = account;
    let riskSettings = settings;
    let riskOpenPositions = openPositions;
    let riskTrades = trades;
    const normalizedSignalSymbol = String(signal?.symbol || '').toUpperCase();
    const sameSymbolExposure = (Array.isArray(openPositions) ? openPositions : []).filter(position =>
      String(position?.symbol || position?.product_symbol || '').toUpperCase() === normalizedSignalSymbol &&
      Math.abs(n(position?.qty ?? position?.size)) > 0
    );
    if (sameSymbolExposure.length > 1) {
      await this.log('ERROR', '[Reversal] Multiple exchange position rows exist for one symbol; reversal aborted', {
        symbol: normalizedSignalSymbol, count: sameSymbolExposure.length,
        executionBlocked: true, orderRoutingAttempted: false
      }).catch(() => {});
      return false;
    }
    if (sameSymbolExposure.length === 1) {
      const existing = sameSymbolExposure[0];
      const existingSide = String(existing?.side || (Number(existing?.size) < 0 ? 'SELL' : 'BUY')).toUpperCase();
      const requestedSide = String(signal?.side || '').toUpperCase();
      if (existingSide === requestedSide) {
        await this.log('WARN', '[Reversal] Same-direction duplicate remains blocked', {
          symbol: normalizedSignalSymbol, side: requestedSide,
          executionBlocked: true, orderRoutingAttempted: false
        }).catch(() => {});
        return false;
      }
      if (!['BUY', 'SELL'].includes(existingSide) || !['BUY', 'SELL'].includes(requestedSide)) {
        await this.log('ERROR', '[Reversal] Existing/requested side is invalid; reversal aborted', {
          symbol: normalizedSignalSymbol, existingSide, requestedSide,
          executionBlocked: true, orderRoutingAttempted: false
        }).catch(() => {});
        return false;
      }

      try {
        const canonicalRows = await db.select(
          'dd_delta_positions',
          'symbol=eq.' + encodeURIComponent(normalizedSignalSymbol) +
            '&status=eq.OPEN&select=id,symbol,qty,side,product_id,strategy,opened_at,client_order_id,entry_order_id,execution_id&limit=10'
        );
        if (!Array.isArray(canonicalRows) || canonicalRows.length !== 1) {
          throw new Error('Expected exactly one canonical OPEN Engine position before reversal');
        }
        const canonical = canonicalRows[0];
        const canonicalStrategy = String(canonical?.strategy || '').toUpperCase();
        const entryClientId = String(canonical?.client_order_id || '').toUpperCase();
        const engineClientIdStrategy = entryClientId.startsWith('DDM-') ? 'MOMENTUM'
          : entryClientId.startsWith('DDS-') ? 'SCALPING' : null;
        if (!canonical?.id || !['MOMENTUM', 'SCALPING'].includes(canonicalStrategy) ||
            engineClientIdStrategy !== canonicalStrategy) {
          throw new Error('Existing position lacks a verified DDM/DDS Engine entry identity; reversal blocked');
        }
        const trackedPosition = {
          ...canonical,
          origin: 'ENGINE',
          delta_position_id: String(canonical.id),
          execution_id: canonical.execution_id || canonical.client_order_id || canonical.entry_order_id || null
        };
        const settingsForExit = await db.select(
          'dd_settings',
          'id=eq.1&select=exit_lifecycle_deploy_boundary_utc'
        );
        const deploymentBoundaryMs = resolveExitLifecycleBoundary(settingsForExit);
        const closeResult = await closeTrackedPosition({
          database: db,
          executor: deltaExecutor,
          position: trackedPosition,
          symbol: normalizedSignalSymbol,
          productId: Number(existing.product_id ?? canonical.product_id),
          qty: Math.abs(n(existing.qty ?? existing.size)),
          side: existingSide,
          reason: 'REVERSAL',
          deploymentBoundaryMs,
          enrolledPositionIds: parseEnrolledPositionIds(process.env.EXIT_LIFECYCLE_ENROLLED_POSITION_IDS),
          now: () => Date.now(),
          log: (level, message, details) => this.log(level, message, details)
        });
        if (closeResult?.positionClosed !== true ||
            closeResult?.order?.exchange_position_flat !== true) {
          await this.log('ERROR', '[Reversal] Close did not receive exchange-confirmed zero position; opposite entry aborted', {
            symbol: normalizedSignalSymbol,
            positionId: String(canonical.id),
            closeOrderId: closeResult?.order?.id ?? null,
            exchangePositionFlat: closeResult?.order?.exchange_position_flat === true,
            executionBlocked: true,
            orderRoutingAttempted: true
          }).catch(() => {});
          return false;
        }

        // Re-read all account/risk inputs after the close. Any missing or
        // malformed response aborts; no stale pre-close snapshot is reused.
        const [freshSettingsRows, freshPositions, freshAccount, freshTrades] = await Promise.all([
          db.select('dd_settings', 'id=eq.1&select=id,enabled,auto_trade,emergency_stop,continuous_mode,max_open_positions,risk_pct,max_leverage,momentum_sl_min_pct,scalping_sl_min_pct,momentum_rr,scalping_rr,tp1_r,tp1_pct,max_hold_minutes,trail_r,score_min,options_enabled,options_buy_enabled,options_sell_enabled,options_buy_min_delta,options_buy_max_delta,options_sell_min_delta,options_sell_max_delta,options_min_oi,options_min_volume,options_max_spread_pct,options_min_days_to_expiry,options_max_days_to_expiry,options_buy_stop_pct,options_buy_tp1_pct,options_buy_tp_pct,options_max_risk_pct,options_max_open_positions,options_sell_defined_risk_only,options_execution_enabled,options_updated_at,last_tick_at,updated_at,grid_enabled,grid_symbol,grid_upper_price,grid_lower_price,grid_levels_count,grid_max_positions,grid_risk_per_trade_pct,grid_daily_loss_pct,grid_max_drawdown_pct,grid_momentum_pause_pct,grid_reduce_after_losses,grid_state,max_momentum_positions,max_scalping_positions,max_grid_positions,max_options_positions,grid_symbol_configs,grid_trailing_enabled,adaptive_volatility_shadow_enabled,options_iv_rank_buy_max,options_iv_rank_sell_min,options_daily_loss_limit_pct,exit_lifecycle_deploy_boundary_utc'),
          deltaExecutor.getOpenPositions(),
          deltaExecutor.getAccountSnapshot(),
          db.select('dd_trades', 'select=symbol,closed_at,net_pnl,strategy&order=closed_at.desc&limit=500')
        ]);
        if (!Array.isArray(freshSettingsRows) || freshSettingsRows.length !== 1 ||
            !Array.isArray(freshPositions) || !Array.isArray(freshTrades) ||
            !freshAccount || !(n(freshAccount.equity) > 0) ||
            !(n(freshAccount.availableVerified) > 0)) {
          throw new Error('Fresh post-close settings, positions, account or trade history is incomplete');
        }
        if (freshPositions.some(position =>
          String(position?.symbol || '').toUpperCase() === normalizedSignalSymbol &&
          Math.abs(n(position?.qty)) > 0
        )) {
          throw new Error('Exchange still reports non-zero symbol quantity after reversal close');
        }
        riskSettings = freshSettingsRows[0];
        riskAccount = { equity: n(freshAccount.equity), available: n(freshAccount.availableVerified) };
        riskOpenPositions = freshPositions;
        riskTrades = freshTrades;
        await this.log('INFO', '[Reversal] Exchange flat confirmed; fresh risk snapshot loaded before opposite entry', {
          symbol: normalizedSignalSymbol,
          closedPositionId: String(canonical.id),
          closeOrderId: closeResult.order?.id ?? null,
          remainingOpenPositions: freshPositions.length,
          freshEquity: riskAccount.equity,
          freshAvailable: riskAccount.available,
          nextSide: requestedSide,
          executionBlocked: false
        }).catch(() => {});
      } catch (error) {
        await this.log('ERROR', '[Reversal] Safe reversal sequence aborted; no opposite entry submitted', {
          symbol: normalizedSignalSymbol,
          reason: String(error?.message || error).slice(0, 260),
          executionBlocked: true,
          orderRoutingAttempted: false
        }).catch(() => {});
        return false;
      }
    }

    if (CONFIG.deltaExecutionMode === 'testnet' && ['MOMENTUM', 'SCALPING'].includes(strategy)) {
      const maxSameSide = envInteger('MAX_SAME_SIDE_POSITIONS', 3, 1, 20);
      const correlation = assessCorrelatedEntry({
        symbol: signal.symbol, side: signal.side, positions: riskOpenPositions,
        maxSameSide, aggressive: envBoolean('DELTA_AGGRESSIVE_CORRELATION_MODE', false)
      });
      if (correlation.blocked) {
        await this.log('WARN', '[Risk] Entry blocked by same-side/correlation exposure cap', {
          symbol: signal.symbol, side: signal.side, strategy,
          reason: correlation.reason, sameSideCount: correlation.sameSideCount,
          maxSameSidePositions: maxSameSide, correlationGroup: correlation.group,
          conflictingSymbol: correlation.conflictingSymbol || null, executionBlocked: true
        }).catch(() => {});
        return false;
      }
    }
    const gate = await this.riskGate(signal, strategy, riskAccount, riskSettings, riskOpenPositions, riskTrades, null, guardedAutoEnabled);
    if (gate.reasons.length || (!gate.size && !guardedAutoEnabled)) return false;

    // Testnet is a separate, hardcoded Demo-only execution route. The existing
    // Tradetron branch below remains unchanged for DELTA_EXECUTION_MODE=disabled.
    if (CONFIG.deltaExecutionMode === 'testnet' && ['MOMENTUM', 'SCALPING'].includes(strategy)) {
      const signalMinute = resolveSignalCandleMinute(signal);
      if (!signalMinute) {
        await this.log('WARN', 'Delta Testnet entry blocked: signal candle timestamp is missing or invalid', {
          symbol: signal.symbol, strategy, side: signal.side,
          executionBlocked: true, orderRoutingAttempted: false
        }).catch(() => {});
        return false;
      }
      const stableMinute = signalMinute.toString(36);
      const entryCid = (strategy === 'MOMENTUM' ? 'DDM-' : 'DDS-') +
        String(signal.symbol || '').toUpperCase().slice(0, 10) + '-' + stableMinute;
      const priorTestnetOrders = await db.select(
        'dd_orders',
        'client_order_id=eq.' + encodeURIComponent(entryCid) + '&select=state&limit=1'
      );
      if (Array.isArray(priorTestnetOrders) && priorTestnetOrders.length) return false;
      try {
        let executionQty = guardedAutoEnabled ? null : gate.size?.qty ?? null;
        if (guardedAutoEnabled) {
          const productMetadata = await deltaExecutor.getProductMetadata(signal.symbol);
          const minimumQty = deltaExecutor.getMinimumOrderSize(productMetadata);
          if (!Number.isSafeInteger(minimumQty) || minimumQty < 1) {
            await this.log('WARN', '[GuardedAuto] Exchange minimum contract size is unknown; entry skipped', {
              symbol: signal.symbol, strategy, orderRoutingAttempted: false
            }).catch(() => {});
            return false;
          }
          executionQty = minimumQty;
        }
        const order = await this.executeSignal(signal, strategy, executionQty, entryCid, guardedAutoEnabled);
        const orderId = String(order?.id ?? order?.order_id ?? entryCid);

        // Keep missing unfilled_size unknown (null), rather than falsely treating it as zero.
        const unfilledRaw = order?.unfilled_size;
        const unfilledText = unfilledRaw === undefined || unfilledRaw === null
          ? ''
          : String(unfilledRaw).trim();
        const unfilledSize = unfilledText === ''
          ? null
          : Number.isFinite(Number(unfilledText))
            ? Number(unfilledText)
            : null;
        const apiState = String(order?.state ?? 'UNKNOWN');
        const orderType = String(order?.order_type ?? 'market_order');

        try {
          await db.upsert('dd_orders', {
            id: entryCid,
            product_id: signal.productId,
            symbol: signal.symbol,
            side: signal.side === 'BUY' ? 'buy' : 'sell',
            order_type: 'delta_testnet_order',
            size: executionQty,
            unfilled_size: unfilledSize,
            state: apiState,
            client_order_id: entryCid,
            role: 'ENTRY',
            strategy,
            execution_id: entryCid,
            raw: {
              source: 'delta_testnet',
              environment: 'testnet',
              requested_order_type: orderType,
              entry_price: signal.price,
              stop_price: signal.sl,
              tp_price: signal.tp,
              testnet_order_id: order?.id ?? null,
              exchange_state: order?.state ?? null,
              unfilled_size: unfilledSize,
              average_fill_price: order?.average_fill_price ?? null,
              accepted: true
            }
          }, 'client_order_id');
        } catch (persistError) {
          await this.log('ERROR', '[Executor] Delta Testnet API accepted the order but order-ledger persistence failed; no blind retry', {
            environment: 'testnet',
            endpoint: 'POST /v2/orders',
            symbol: signal.symbol,
            strategy,
            side: signal.side,
            qty: executionQty,
            clientOrderId: entryCid,
            orderId,
            error: String(persistError?.message || persistError)
          });
        }

        await this.log('INFO', '[Executor] Delta Testnet API order acknowledged; exchange fill confirmation pending', {
          environment: 'testnet',
          endpoint: 'POST /v2/orders',
          symbol: signal.symbol,
          strategy,
          side: signal.side,
          qty: executionQty,
          orderType,
          entry: signal.price,
          sl: signal.sl,
          tp: signal.tp,
          clientOrderId: entryCid,
          orderId,
          apiState,
          unfilledSize,
          unfilledSizeStatus: unfilledSize === null ? 'unknown' : unfilledSize,
          averageFillPrice: order?.average_fill_price ?? null,
          restAcknowledgementOnly: true,
          fillConfirmationSource: 'Delta private WebSocket / position reconciliation'
        });
        return true;
      } catch (error) {
        const deterministicPreflightBlock =
          error?.code === 'ENTRY_MARK_RISK_ENVELOPE_MISMATCH' &&
          error?.executionBlocked === true &&
          error?.orderRoutingAttempted === false;
        if (deterministicPreflightBlock) {
          try {
            // This guard runs before POST /v2/orders. Persist the rejected
            // signal-candle identity so the same stale setup is not retried
            // on every scan tick. A new candle gets a new client-order ID.
            await db.upsert('dd_orders', {
              id: entryCid,
              product_id: signal.productId,
              symbol: signal.symbol,
              side: signal.side === 'BUY' ? 'buy' : 'sell',
              order_type: 'delta_testnet_preflight_rejection',
              size: executionQty,
              state: 'REJECTED',
              client_order_id: entryCid,
              role: 'ENTRY',
              strategy,
              execution_id: entryCid,
              failure_reason: error.code,
              failure_detail: String(error?.message || error).slice(0, 240),
              raw: {
                source: 'delta_testnet_preflight',
                environment: 'testnet',
                accepted: false,
                executionBlocked: true,
                orderRoutingAttempted: false,
                reason: error.code,
                ...(error?.details && typeof error.details === 'object' ? error.details : {})
              }
            }, 'client_order_id');
          } catch (persistError) {
            await this.log('ERROR', 'Could not persist Testnet preflight rejection; same-candle retry suppression is unavailable', {
              symbol: signal.symbol, strategy, side: signal.side,
              clientOrderId: entryCid,
              reason: String(persistError?.message || persistError).slice(0, 240),
              orderRoutingAttempted: false
            }).catch(() => {});
          }
        }
        await this.log(deterministicPreflightBlock ? 'WARN' : 'ERROR',
          'Delta Testnet entry rejected or failed closed', {
            symbol: signal.symbol, strategy, side: signal.side,
            reason: String(error?.message || error),
            preflightRejected: deterministicPreflightBlock,
            sameSignalCandleRetryBlocked: deterministicPreflightBlock,
            orderRoutingAttempted: error?.orderRoutingAttempted === true
          });
        return false;
      }
    }

    // The only supported futures entry route is the direct Delta Testnet
    // branch above. No external bridge or production-wallet fallback exists.
    return false;
  }

  async manageOptionPositionRow(row, exchangePosition, setting, openOrders = []) {
    const qty = Math.abs(n(exchangePosition?.size));
    const mark = n(exchangePosition?.mark_price || row.current_price);
    if (qty <= 0) return;

    const product = this.optionTickerMap.get(row.symbol) || {};
    const tick = n(product.tick_size);
    const roundOption = v => tick > 0 ? roundTick(v, tick) : v;
    const entry = n(row.entry_price);
    const fee = n(product.taker_commission_rate);
    const stop = n(row.stop_price);
    const tp1 = n(row.tp1_price);
    const tp = n(row.tp_price);
    const base = Array.isArray(openOrders) ? openOrders.filter(o => n(o.product_id) === n(row.product_id)) : [];

    const stopCid = clientId('OSL', row.symbol);
    const tp1Cid = String('OTP1-' + String(row.execution_id).replace(/[^a-zA-Z0-9]/g, '')).slice(0, 32);
    const tpCid = clientId('OTP', row.symbol);

    const hasStop = base.some(o => String(o.client_order_id || '') === stopCid || (o.stop_order_type === 'stop_loss_order' && n(o.size) >= qty));
    if (!hasStop && stop > 0) {
      await this.adapter.placeOrder({
        product_id: row.product_id, size: qty, side: 'sell', order_type: 'market_order',
        stop_order_type: 'stop_loss_order', stop_price: cleanPrice(roundOption(stop)),
        stop_trigger_method: 'mark_price', reduce_only: true, client_order_id: stopCid
      });
    }

    const tp1Exists = base.some(o => String(o.client_order_id || '') === tp1Cid || (o.stop_order_type === 'take_profit_order' && n(o.size) > 0 && n(o.size) < qty));
    if (!tp1Exists && tp1 > 0) {
      const tp1Qty = Math.max(1, Math.min(qty, roundDown(qty * n(setting.options_buy_tp1_pct || 30) / 100, 1)));
      await this.adapter.placeOrder({
        product_id: row.product_id, size: tp1Qty, side: 'sell', order_type: 'market_order',
        stop_order_type: 'take_profit_order', stop_price: cleanPrice(roundOption(tp1)),
        stop_trigger_method: 'mark_price', reduce_only: true, client_order_id: tp1Cid
      });
    }

    const tpExists = base.some(o => String(o.client_order_id || '') === tpCid || (o.stop_order_type === 'take_profit_order' && n(o.size) >= qty));
    if (!tpExists && tp > 0) {
      await this.adapter.placeOrder({
        product_id: row.product_id, size: qty, side: 'sell', order_type: 'market_order',
        stop_order_type: 'take_profit_order', stop_price: cleanPrice(roundOption(tp)),
        stop_trigger_method: 'mark_price', reduce_only: true, client_order_id: tpCid
      });
    }

    const tp1Done = qty < n(row.initial_qty) && !row.tp1_done;
    if (tp1Done) {
      const be = roundOption(fee > 0 ? entry * (1 + 2 * fee) : entry);
      const fresh = await this.adapter.openOrders();
      const stopOrder = (Array.isArray(fresh) ? fresh : []).find(o => String(o.client_order_id || '') === stopCid);
      if (stopOrder) {
        await this.adapter.cancelOrder({ id: Number(stopOrder.id), product_id: row.product_id }).catch(() => {});
      }
      const beCid = String('OSLBE-' + String(row.execution_id).replace(/[^a-zA-Z0-9]/g, '')).slice(0, 32);
      await this.adapter.placeOrder({
        product_id: row.product_id, size: qty, side: 'sell', order_type: 'market_order',
        stop_order_type: 'stop_loss_order', stop_price: String(be),
        stop_trigger_method: 'mark_price', reduce_only: true, client_order_id: beCid
      });
      await db.update('dd_positions', 'execution_id=eq.' + encodeURIComponent(row.execution_id), {
        qty, tp1_done: true, stop_price: be, current_price: mark, updated_at: iso()
      });
      await this.log('INFO', 'Options TP1 detected; stop moved to break-even', { symbol: row.symbol, qty, stop: be });
      return;
    }

    if (Date.now() - new Date(row.opened_at).getTime() > n(setting.max_hold_minutes || 240) * 60000) {
      await this.closePosition(row.symbol, row.product_id, qty, 'BUY', 'TIMEOUT');
    }

    await db.update('dd_positions', 'execution_id=eq.' + encodeURIComponent(row.execution_id), {
      qty, current_price: mark, updated_at: iso()
    });
  }

  async closePosition(symbol, productId, qty, side, reason, position = null) {
    const requestedReason = String(reason || '').trim().toUpperCase();
    const rows = position ? [position] : await db.select(
      'dd_positions',
      'symbol=eq.' + encodeURIComponent(symbol) + '&qty=gt.0&limit=20'
    );
    const trackedPosition = (Array.isArray(rows) ? rows : []).find(row =>
      String(row?.symbol || '').toUpperCase() === String(symbol || '').toUpperCase() &&
      Number(row?.qty) > 0
    );
    if (!trackedPosition) {
      await this.log('ERROR', 'Automatic close blocked because the Engine-owned position row is unavailable', {
        symbol, reason: requestedReason || reason, executionBlocked: true
      });
      return false;
    }

    // Options use a separate lifecycle and will be moved to their dedicated
    // Options exit supervisor in Milestone 4. Do not route an option contract
    // through the perpetual-futures close executor.
    if (String(trackedPosition.strategy || '').toUpperCase() === 'OPTIONS_BUY') {
      if (requestedReason) {
        await db.update('dd_delta_positions',
          'symbol=eq.' + encodeURIComponent(symbol) + '&status=eq.OPEN',
          { requested_exit_reason: requestedReason, updated_at: iso() });
      }
      if (trackedPosition.execution_id) {
        await db.update('dd_positions',
          'execution_id=eq.' + encodeURIComponent(trackedPosition.execution_id),
          { requested_exit_reason: requestedReason || reason, updated_at: iso() });
      }
      const cid = clientId('CLS', symbol);
      if (await this.findExistingClient(cid)) return true;
      await this.adapter.placeOrder({
        product_id: productId,
        size: Math.max(1, Math.floor(qty)),
        side: sideExit(side),
        order_type: 'market_order',
        reduce_only: true,
        client_order_id: cid
      });
      return true;
    }

    try {
      const settingsRows = await db.select('dd_settings', 'id=eq.1&select=exit_lifecycle_deploy_boundary_utc');
      const deploymentBoundaryMs = resolveExitLifecycleBoundary(settingsRows);
      if (deploymentBoundaryMs === null || !Number.isFinite(deploymentBoundaryMs)) {
        await this.log('WARN', '[ExitLifecycle] Stable DB deployment boundary missing; only explicitly enrolled historical positions may auto-exit', {
          symbol, reason: requestedReason, executionBlockedForNewPositions: true
        });
      }
      const closeResult = await closeTrackedPosition({
        database: db,
        executor: deltaExecutor,
        position: trackedPosition,
        symbol,
        productId,
        qty: Math.max(1, Math.floor(qty)),
        side,
        reason: requestedReason,
        deploymentBoundaryMs,
        enrolledPositionIds: parseEnrolledPositionIds(process.env.EXIT_LIFECYCLE_ENROLLED_POSITION_IDS),
        now: () => Date.now(),
        log: (level, message, details) => this.log(level, message, details)
      });
      if (closeResult?.positionClosed === true &&
          closeResult?.order?.exchange_position_flat === true &&
          String(trackedPosition.client_order_id || '').trim()) {
        await this.guardedAuto.release({
          clientOrderId: String(trackedPosition.client_order_id),
          state: 'RELEASED',
          exchangeOrderId: closeResult?.order?.id ?? null,
          metadata: { reason: 'EXCHANGE_CONFIRMED_POSITION_FLAT', symbol }
        });
      }
      return closeResult;
    } catch (error) {
      // closeTrackedPosition writes a durable marker before the exchange call
      // and logs the failure. Leave the row OPEN; reconciliation retries it.
      return { accepted: false, error: String(error?.message || error) };
    }
  }

  async ensurePositionProtection(row, exchangePosition, openOrders = []) {
    const qty = Math.abs(n(exchangePosition?.size));
    const productId = n(row.product_id || exchangePosition?.product_id);
    if (qty <= 0 || !productId) return false;

    const tick = n(this.productMap.get(row.symbol)?.tick_size) || n(row.tick_size) || 0;
    const stop = roundTick(n(row.stop_price), tick);
    const tp1 = roundTick(n(row.tp1_price), tick);
    const tp = roundTick(n(row.tp_price), tick);
    if (!(stop > 0 && tp1 > 0 && tp > 0)) {
      await this.log('ERROR', 'Recovered position has incomplete protection prices', {
        symbol: row.symbol, executionId: row.execution_id, stop, tp1, tp
      });
      return false;
    }

    const sameProduct = (Array.isArray(openOrders) ? openOrders : []).filter(o => n(o.product_id) === productId);
    let protectedOrders = sameProduct.filter(o =>
      o.stop_order_type ||
      o.bracket_order ||
      n(o.bracket_stop_loss_price) ||
      n(o.bracket_take_profit_price)
    );

    const hasBracket = protectedOrders.some(o =>
      n(o.bracket_stop_loss_price) > 0 && n(o.bracket_take_profit_price) > 0
    );

    let bracketExistsByApi = false;
    if (!hasBracket) {
      try {
        await this.adapter.placeBracket({
          product_id: productId,
          stop_loss_order: { order_type: 'market_order', stop_price: cleanPrice(stop) },
          take_profit_order: { order_type: 'market_order', stop_price: cleanPrice(tp) },
          bracket_stop_trigger_method: 'mark_price'
        });
      } catch (e) {
        const details = e?.details || null;
        if (e?.code === 'bracket_order_exists') {
          bracketExistsByApi = true;
          const freshOrders = await this.adapter.openOrders().catch(() => []);
          protectedOrders = (Array.isArray(freshOrders) ? freshOrders : []).filter(o =>
            n(o.product_id) === productId &&
            (o.stop_order_type || o.bracket_order || n(o.bracket_stop_loss_price) || n(o.bracket_take_profit_price))
          );
        } else {
          // Some Delta products can reject a bracket payload even though
          // equivalent standalone reduce-only stop/TP orders are valid.
          // Fall back to exchange-side standalone protection rather than
          // leaving an already-open ENGINE position unprotected.
          await this.log('WARN', 'Bracket rejected; attempting standalone reduce-only protection', {
            symbol: row.symbol, executionId: row.execution_id, error: e.message,
            code: e.code || null, status: e.status || null, details
          });
          try {
            const suffix = String(row.execution_id).replace(/[^a-zA-Z0-9]/g, '').slice(-20);
            const stopCid = ('RSL-' + suffix).slice(0, 32);
            const tpCid = ('RTP-' + suffix).slice(0, 32);
            const freshOrders = await this.adapter.openOrders().catch(() => []);
            const same = (Array.isArray(freshOrders) ? freshOrders : []).filter(o => n(o.product_id) === productId);
            const nearPrice = (a, b) => {
              const x = n(a), y = n(b);
              return x > 0 && y > 0 && Math.abs(x - y) <= Math.max(Math.abs(y) * 0.0005, tick > 0 ? tick * 2 : 1e-9);
            };
            const stopExisting = same.find(o =>
              String(o.client_order_id || '') === stopCid ||
              (o.stop_order_type === 'stop_loss_order' && n(o.size) >= qty && nearPrice(o.stop_price, stop))
            );
            const tpExisting = same.find(o =>
              String(o.client_order_id || '') === tpCid ||
              (o.stop_order_type === 'take_profit_order' && n(o.size) >= qty && nearPrice(o.stop_price, tp))
            );
            if (!stopExisting) {
              await this.adapter.placeOrder({
                product_id: productId, size: qty, side: sideExit(row.side),
                order_type: 'market_order', stop_order_type: 'stop_loss_order',
                stop_price: cleanPrice(stop), stop_trigger_method: 'mark_price',
                reduce_only: true, client_order_id: stopCid
              });
            }
            if (!tpExisting) {
              await this.adapter.placeOrder({
                product_id: productId, size: qty, side: sideExit(row.side),
                order_type: 'market_order', stop_order_type: 'take_profit_order',
                stop_price: cleanPrice(tp), stop_trigger_method: 'mark_price',
                reduce_only: true, client_order_id: tpCid
              });
            }
            const verifiedOrders = await this.adapter.openOrders();
            protectedOrders = (Array.isArray(verifiedOrders) ? verifiedOrders : []).filter(o =>
              n(o.product_id) === productId &&
              (o.stop_order_type || o.bracket_order || n(o.bracket_stop_loss_price) || n(o.bracket_take_profit_price))
            );
          } catch (fallbackError) {
            await this.log('ERROR', 'Standalone reduce-only protection failed', {
              symbol: row.symbol, executionId: row.execution_id,
              error: fallbackError.message, code: fallbackError.code || null,
              status: fallbackError.status || null, details: fallbackError.details || null
            });
            return false;
          }
        }
      }
      const freshOrders = protectedOrders.length
        ? protectedOrders
        : await this.adapter.openOrders().catch(() => []);
      protectedOrders = (Array.isArray(freshOrders) ? freshOrders : []).filter(o =>
        n(o.product_id) === productId &&
        (o.stop_order_type || o.bracket_order || n(o.bracket_stop_loss_price) || n(o.bracket_take_profit_price))
      );
    }

    const near = (a, b) => {
      const x = n(a), y = n(b);
      if (!(x > 0 && y > 0)) return false;
      const tol = Math.max(Math.abs(y) * 0.0005, tick > 0 ? tick * 2 : 1e-9);
      return Math.abs(x - y) <= tol;
    };
    const hasCombinedBracket = protectedOrders.some(o =>
      n(o.bracket_stop_loss_price) > 0 && n(o.bracket_take_profit_price) > 0
    );
    const hasSeparateStop = protectedOrders.some(o =>
      o.stop_order_type === 'stop_loss_order' &&
      near(o.stop_price || o.bracket_stop_loss_price, stop)
    );
    const hasSeparateTakeProfit = protectedOrders.some(o =>
      o.stop_order_type === 'take_profit_order' &&
      near(o.stop_price || o.bracket_take_profit_price, tp)
    );
    const bracketVerified = bracketExistsByApi || hasCombinedBracket || (hasSeparateStop && hasSeparateTakeProfit);
    // Exchange open-orders are authoritative for the actual child order IDs.
    // Persist the SL and TP IDs separately; the parent entry order ID is not a child ID.
    const bracketChildOrderIds = resolveBracketChildOrderIds(protectedOrders, {
      productId, qty, stopPrice: stop, takeProfitPrice: tp, tickSize: tick
    });

    const tp1Cid = ('TP1-' + String(row.execution_id).replace(/[^a-zA-Z0-9]/g, '')).slice(0, 32);
    const tp1Existing = protectedOrders.find(o =>
      o.stop_order_type === 'take_profit_order' &&
      n(o.size) > 0 &&
      n(o.size) < qty &&
      (o.reduce_only === true || String(o.client_order_id || '') === tp1Cid)
    );

    let tp1OrderId = tp1Existing ? String(tp1Existing.id) : null;
    if (!tp1OrderId) {
      const tp1Qty = Math.max(1, Math.min(qty, roundDown(qty * n(this.currentSettings?.tp1_pct || 33) / 100, 1)));
      const prior = await this.findExistingClient(tp1Cid);
      if (prior) {
        tp1OrderId = String(prior.id);
      } else {
        try {
          const tp1Order = await this.adapter.placeOrder({
            product_id: productId,
            size: tp1Qty,
            side: sideExit(row.side),
            order_type: 'market_order',
            stop_order_type: 'take_profit_order',
            stop_price: String(tp1),
            stop_trigger_method: 'mark_price',
            reduce_only: true,
            client_order_id: tp1Cid
          });
          tp1OrderId = String(tp1Order.id);
          await db.upsert('dd_orders', {
            id: String(tp1Order.id), product_id: productId, symbol: row.symbol,
            side: sideExit(row.side), order_type: 'market_order', stop_order_type: 'take_profit_order',
            size: tp1Qty, unfilled_size: n(tp1Order.unfilled_size), state: tp1Order.state,
            client_order_id: tp1Cid, role: 'TP1', strategy: row.strategy, execution_id: row.execution_id, raw: tp1Order
          }, 'client_order_id');
        } catch (e) {
          await this.log('ERROR', 'Recovered position TP1 placement failed', {
            symbol: row.symbol, executionId: row.execution_id, error: e.message,
            code: e.code || null, status: e.status || null, details: e.details || null
          });
          return false;
        }
      }
    }

    const verified = bracketVerified && !!tp1OrderId;
    if (verified) {
      const protectionPatch = {
        protection_verified: true,
        tp1_order_id: tp1OrderId,
        updated_at: iso()
      };
      if (bracketChildOrderIds.stopLossOrderId) {
        protectionPatch.protection_order_id = bracketChildOrderIds.stopLossOrderId;
      }
      if (bracketChildOrderIds.takeProfitOrderId) {
        protectionPatch.tp_order_id = bracketChildOrderIds.takeProfitOrderId;
      }
      await db.update('dd_positions', 'execution_id=eq.' + encodeURIComponent(row.execution_id), protectionPatch);
      await this.log('INFO', 'Recovered TESTNET position protection verified', {
        symbol: row.symbol, executionId: row.execution_id, qty, stop, tp1, tp, tp1OrderId,
        stopLossOrderId: bracketChildOrderIds.stopLossOrderId,
        takeProfitOrderId: bracketChildOrderIds.takeProfitOrderId
      });
    }
    return verified;
  }

  async managePositionRow(row, exchangePosition, setting, openOrders = []) {
    const qty = Math.abs(n(exchangePosition?.size));
    if (qty <= 0) return;

    // Run timeout/exit retries before bracket reconciliation. A persisted
    // timeout must not be stranded by a temporary bracket metadata failure.
    const exitCycle = await runAutomaticPositionExitCycle({
      position: row,
      nowMs: Date.now(),
      maxHoldMinutes: n(setting.max_hold_minutes || 240),
      onExit: reason => this.closePosition(row.symbol, row.product_id, qty, row.side, reason, row)
    });
    if (exitCycle.attempted && !exitCycle.result?.skipped) return;

    let canonicalRows;
    try {
      canonicalRows = await db.select(
        'dd_delta_positions',
        'symbol=eq.' + encodeURIComponent(row.symbol) +
          '&status=eq.OPEN&select=symbol,status,client_order_id,entry_order_id,sl_price,tp_price&limit=10'
      );
    } catch (error) {
      await this.log('ERROR', 'Canonical Delta bracket lookup failed; stale engine position levels were not used', {
        symbol: row.symbol, executionId: row.execution_id,
        error: String(error?.message || error).slice(0, 220),
        executionBlocked: true
      }).catch(() => {});
      return;
    }
    const bracketProjection = projectCanonicalDeltaBrackets(row, canonicalRows);
    if (!bracketProjection.ok) {
      await this.log('ERROR', 'Canonical Delta bracket levels unavailable; stale engine position levels were not used', {
        symbol: row.symbol, executionId: row.execution_id,
        reason: bracketProjection.reason,
        executionBlocked: true
      }).catch(() => {});
      return;
    }
    Object.assign(row, bracketProjection.patch);
    if (bracketProjection.changed) {
      await db.update('dd_positions', 'execution_id=eq.' + encodeURIComponent(row.execution_id), {
        ...bracketProjection.patch, updated_at: iso()
      });
      await this.log('INFO', 'Engine position SL/TP projection aligned to exchange-confirmed Delta bracket', {
        symbol: row.symbol, executionId: row.execution_id,
        stop: bracketProjection.patch.stop_price ?? row.stop_price,
        target: bracketProjection.patch.tp_price ?? row.tp_price,
        entryOrderId: row.entry_order_id
      });
    }
    // Refresh child IDs even for positions already marked protection_verified.
    // The verification flag can predate the child-ID persistence fix.
    const currentBracketChildIds = resolveBracketChildOrderIds(openOrders, {
      productId: n(row.product_id || exchangePosition?.product_id),
      qty,
      stopPrice: row.stop_price,
      takeProfitPrice: row.tp_price,
      tickSize: n(this.productMap.get(row.symbol)?.tick_size) || n(row.tick_size) || 0
    });
    const childIdPatch = {};
    if (currentBracketChildIds.stopLossOrderId &&
        String(row.protection_order_id || '') !== currentBracketChildIds.stopLossOrderId) {
      childIdPatch.protection_order_id = currentBracketChildIds.stopLossOrderId;
    }
    if (currentBracketChildIds.takeProfitOrderId &&
        String(row.tp_order_id || '') !== currentBracketChildIds.takeProfitOrderId) {
      childIdPatch.tp_order_id = currentBracketChildIds.takeProfitOrderId;
    }
    if (Object.keys(childIdPatch).length && row.execution_id) {
      childIdPatch.updated_at = iso();
      await db.update('dd_positions', 'execution_id=eq.' + encodeURIComponent(row.execution_id), childIdPatch);
      Object.assign(row, childIdPatch);
      await this.log('INFO', 'Existing TESTNET bracket child order IDs synchronized from exchange open orders', {
        symbol: row.symbol, executionId: row.execution_id,
        stopLossOrderId: currentBracketChildIds.stopLossOrderId,
        takeProfitOrderId: currentBracketChildIds.takeProfitOrderId
      });
    }
    const mark = n(exchangePosition.mark_price || this.tickerMap.get(row.symbol)?.mark_price || row.current_price);
    const entryPrice = n(row.entry_price);
    // Preserve the entry-time risk independently from the live SL. Once SL
    // moves to breakeven, deriving risk from stop_price would collapse it to 0.
    const originalRisk = resolveInitialPositionRisk({
      entryPrice,
      initialRisk: row.initial_risk,
      initialStopPrice: row.stop_price
    });
    if (!(n(row.initial_risk) > 0) && originalRisk > 0) {
      await db.update('dd_positions', 'execution_id=eq.' + encodeURIComponent(row.execution_id), {
        initial_risk: originalRisk, updated_at: iso()
      });
      row.initial_risk = originalRisk;
    }
    const atBreakeven = Math.abs(n(row.stop_price) - entryPrice) <= Math.max(
      n(this.productMap.get(row.symbol)?.tick_size) || 0, entryPrice * 1e-8
    );
    const reachedHalfR = originalRisk > 0 && (row.side === 'BUY'
      ? mark >= entryPrice + originalRisk * 0.5
      : mark <= entryPrice - originalRisk * 0.5);
    if (!atBreakeven && reachedHalfR) {
      const stopOrderId = Number(row.protection_order_id || currentBracketChildIds.stopLossOrderId);
      if (!Number.isSafeInteger(stopOrderId) || stopOrderId <= 0) {
        await this.log('ERROR', 'Breakeven trigger reached but verified SL child order ID is missing; existing protection left unchanged', {
          symbol: row.symbol, executionId: row.execution_id, mark, entryPrice,
          originalRisk, qty, executionBlocked: true
        });
        return;
      }
      const tick = n(this.productMap.get(row.symbol)?.tick_size);
      const breakeven = roundTick(entryPrice, tick);
      try {
        await deltaExecutor.moveStopLossToPrice({
          symbol: row.symbol, positionSide: row.side, qty,
          stopPrice: breakeven, orderId: stopOrderId,
          expectedProductId: n(row.product_id || exchangePosition?.product_id)
        });
        row.stop_price = breakeven;
        await db.update('dd_positions', 'execution_id=eq.' + encodeURIComponent(row.execution_id), {
          qty, current_price: mark, stop_price: breakeven, initial_risk: originalRisk, updated_at: iso()
        });
        await this.log('INFO', 'Position reached +0.5R; exchange SL moved to breakeven and verified', {
          symbol: row.symbol, executionId: row.execution_id, side: row.side,
          entryPrice, mark, originalRisk, stopPrice: breakeven, stopOrderId
        });
      } catch (error) {
        await this.log('ERROR', 'Breakeven stop modification failed; original exchange SL retained and position management failed closed', {
          symbol: row.symbol, executionId: row.execution_id, stopOrderId,
          error: String(error?.message || error).slice(0, 220), executionBlocked: true
        });
      }
      return;
    }
    const fee = n(this.productMap.get(row.symbol)?.taker_commission_rate);
    if (qty <= 0) return;
    if (!row.protection_verified) {
      const protectedNow = await this.ensurePositionProtection(row, exchangePosition, openOrders);
      if (!protectedNow) {
        await this.log('ERROR', 'Unprotected engine position remains blocked from management', {
          symbol: row.symbol, executionId: row.execution_id, qty
        });
        return;
      }
      row.protection_verified = true;
    }
    const changed = qty < n(row.initial_qty) && !row.tp1_done;
    if (changed) {
      const be = row.side === 'BUY' ? n(row.entry_price) * (1 + 2 * fee) : n(row.entry_price) * (1 - 2 * fee);
      const rounded = roundTick(be, n(this.productMap.get(row.symbol)?.tick_size));
      await this.adapter.editBracket({
        id: Number(row.entry_order_id), product_id: row.product_id,
        bracket_stop_loss_price: String(rounded),
        bracket_stop_trigger_method: 'mark_price'
      });
      await db.update('dd_positions', 'execution_id=eq.' + encodeURIComponent(row.execution_id), {
        qty, tp1_done: true, stop_price: rounded, initial_risk: originalRisk, current_price: mark, updated_at: iso()
      });
      await this.log('INFO', 'TP1 detected; stop moved to break-even plus fees', { symbol: row.symbol, qty, stop: rounded });
      return;
    }
    let stop = n(row.stop_price);
    if (row.tp1_done && originalRisk > 0) {
      const candidate = calculateFavorableTrailingStop({
        side: row.side,
        markPrice: mark,
        initialRisk: originalRisk,
        currentStopPrice: stop
      });
      if (candidate !== null) {
        const rounded = roundTick(candidate, n(this.productMap.get(row.symbol)?.tick_size));
        const stillTightens = row.side === 'BUY' ? rounded > stop : rounded < stop;
        if (stillTightens) {
          await this.adapter.editBracket({
            id: Number(row.entry_order_id), product_id: row.product_id,
            bracket_stop_loss_price: String(rounded),
            bracket_stop_trigger_method: 'mark_price'
          });
          stop = rounded;
          await this.log('INFO', 'Trailing SL tightened using immutable entry risk', {
            symbol: row.symbol, executionId: row.execution_id, side: row.side,
            mark, initialRisk: originalRisk, previousStop: n(row.stop_price), stopPrice: rounded
          });
        }
      }
    }
    await db.update('dd_positions', 'execution_id=eq.' + encodeURIComponent(row.execution_id), {
      qty, current_price: mark, stop_price: stop, updated_at: iso()
    });
  }

  async reconcile() {
    const [positions, orders, fills] = await Promise.all([
      this.adapter.marginedPositions(),
      this.adapter.openOrders(),
      this.adapter.fills()
    ]);
    const exchangePositions = Array.isArray(positions) ? positions.filter(p => Math.abs(n(p.size)) > 0) : [];
    const local = await db.select('dd_positions', 'qty=gt.0&order=updated_at.desc');
    for (const row of local || []) {
      const ep = exchangePositions.find(p => String(p.product_symbol) === String(row.symbol));
      if (row.origin !== 'ENGINE') {
        if (!ep) await db.update('dd_positions', 'execution_id=eq.' + encodeURIComponent(row.execution_id), { qty: 0, updated_at: iso() });
        continue;
      }
      if (ep) {
        if (row.strategy === 'OPTIONS_BUY') {
          await this.manageOptionPositionRow(row, ep, this.currentSettings || {}, Array.isArray(orders) ? orders : []);
        } else {
          await this.managePositionRow(row, ep, this.currentSettings || {}, Array.isArray(orders) ? orders : []);
        }
      } else {
        await this.finalizeClosedTrade(row, Array.isArray(fills) ? fills : [], Array.isArray(orders) ? orders : []);
      }
    }
    const recentHistory = await this.adapter.historyOrders().catch(() => []);
    const allOrders = [...(Array.isArray(orders) ? orders : []), ...(Array.isArray(recentHistory) ? recentHistory : [])];
    for (const ep of exchangePositions) {
      const symbol = String(ep.product_symbol || ep.symbol || '');
      const known = (local || []).some(p => String(p.symbol) === symbol);
      if (known) continue;
      const candidates = allOrders.filter(o => String(o.product_symbol || o.symbol) === symbol);
      const engineOrder = candidates.find(o => {
        const cid = String(o.client_order_id || '');
        return /^(DDM|DDS|DDO)-/.test(cid) && o.reduce_only !== true;
      });
      if (engineOrder) {
        const cid = String(engineOrder.client_order_id);
        const strategy = cid.startsWith('DDM-') ? 'MOMENTUM' : cid.startsWith('DDO-') ? 'OPTIONS_BUY' : 'SCALPING';
        const latest = (await db.select('dd_signals', 'symbol=eq.' + encodeURIComponent(symbol) + '&strategy=eq.' + strategy + '&order=captured_at.desc&limit=1'))?.[0] || {};
        const side = n(ep.size) > 0 ? 'BUY' : 'SELL';
        const protection = candidates.some(o => o.stop_order_type || o.bracket_order || n(o.bracket_stop_loss_price) || n(o.bracket_take_profit_price));
        await db.insert('dd_positions', {
          symbol, product_id: n(ep.product_id || engineOrder.product_id), side,
          qty: Math.abs(n(ep.size)), entry_price: n(ep.entry_price),
          current_price: n(ep.mark_price), stop_price: n(latest.stop_price || engineOrder.bracket_stop_loss_price),
          tp1_price: n(latest.tp1_price), tp_price: n(latest.tp_price || engineOrder.bracket_take_profit_price),
          initial_qty: Math.abs(n(ep.size)), protection_verified: protection,
          entry_order_id: String(engineOrder.id), client_order_id: cid,
          execution_id: cid, strategy, origin: 'ENGINE',
          opened_at: engineOrder.created_at || iso(), updated_at: iso()
        });
        await this.log('WARN', 'Recovered engine position after state gap', { symbol, strategy, clientOrderId: cid });
      } else {
        await db.insert('dd_positions', {
          symbol, product_id: n(ep.product_id), side: n(ep.size) > 0 ? 'BUY' : 'SELL',
          qty: Math.abs(n(ep.size)), entry_price: n(ep.entry_price), current_price: n(ep.mark_price),
          stop_price: 0, tp1_price: 0, tp_price: 0, initial_qty: Math.abs(n(ep.size)),
          strategy: 'EXTERNAL', origin: 'EXTERNAL', execution_id: 'EXTERNAL-' + symbol + '-' + Date.now().toString(36),
          opened_at: ep.created_at || iso(), updated_at: iso()
        });
        await this.log('WARN', 'External Delta position recorded; not auto-managed', { symbol, size: ep.size });
      }
    }
    this.lastReconcile = Date.now();
  }

  async finalizeClosedTrade(row, fills, orders) {
    const executionId = String(row?.execution_id || '');
    if (!executionId) return false;
    const encodedExecutionId = encodeURIComponent(executionId);

    // dd_delta_positions is the canonical exchange lifecycle. The fill/wallet
    // tracker is the only component allowed to publish Delta trade P&L.
    let canonicalRows;
    try {
      canonicalRows = await db.select(
        'dd_delta_positions',
        'or=(client_order_id.eq.' + encodedExecutionId +
          ',entry_order_id.eq.' + encodedExecutionId +
          ')&select=id,status,client_order_id&limit=1'
      );
    } catch (error) {
      await this.log('WARN', 'Canonical Delta position lookup failed; local P&L projection skipped', {
        executionId,
        error: String(error?.message || error).slice(0, 180)
      });
      await db.update('dd_positions', 'execution_id=eq.' + encodedExecutionId, {
        qty: 0, updated_at: iso()
      }).catch(() => {});
      return false;
    }

    // Even when exchange close reconciliation is delayed, never promote a
    // local entry/exit price difference to an exchange-authoritative trade row.
    if (!Array.isArray(canonicalRows) || !canonicalRows.length) {
      await this.log('WARN', 'Canonical Delta position has not arrived; local trade P&L withheld pending fill reconciliation', {
        executionId,
        symbol: row.symbol,
        strategy: row.strategy
      });
      await db.update('dd_positions', 'execution_id=eq.' + encodedExecutionId, {
        qty: 0, updated_at: iso()
      }).catch(() => {});
      return false;
    }

    // A legacy row may have been created by an older worker before the
    // canonical fill materializer completed. Mark it inactive; the tracker
    // owns the one position-keyed row and its verified net result.
    await db.update('dd_trades', 'execution_id=eq.' + encodedExecutionId, {
      result: 'SUPERSEDED',
      net_pnl: null,
      net_pnl_verified: false
    }).catch(() => {});
    await db.remove('dd_rotation_ledger', 'execution_id=eq.' + encodedExecutionId).catch(() => {});
    await db.update('dd_positions', 'execution_id=eq.' + encodedExecutionId, {
      qty: 0, updated_at: iso()
    }).catch(() => {});
    await this.log('INFO', 'Legacy local P&L projection skipped; canonical Delta position ledger owns this lifecycle', {
      executionId,
      deltaPositionId: canonicalRows[0].id,
      deltaPositionStatus: canonicalRows[0].status
    });
    return true;
  }

  syncCandleWebSocketSubscription(socket = this.ws) {
    if (!socket || socket !== this.ws || socket.readyState !== WebSocket.OPEN || !this.running) return false;
    const priorSymbols = this.wsCandleSubscribedSymbols instanceof Set
      ? this.wsCandleSubscribedSymbols : new Set();
    const nextSymbols = new Set(this.candleCacheSymbols);
    const added = [...nextSymbols].filter(symbol => !priorSymbols.has(symbol));
    const removed = [...priorSymbols].filter(symbol => !nextSymbols.has(symbol));
    const resolutions = ['1m', '5m', '15m'];

    const sendSubscription = (type, symbols) => {
      if (!symbols.length) return;
      socket.send(JSON.stringify({
        type,
        payload: {
          channels: resolutions.map(resolution => ({
            name: 'candlestick_' + resolution,
            symbols
          }))
        }
      }));
    };

    try {
      sendSubscription('unsubscribe', removed);
      sendSubscription('subscribe', added);
      this.wsCandleSubscribedSymbols = nextSymbols;
      return true;
    } catch (error) {
      this.wsCandleSubscribedSymbols = new Set();
      void this.log('WARN', 'Bounded candle WebSocket subscription update failed', {
        error: String(error?.message || error).slice(0, 200),
        eligibleSymbols: nextSymbols.size
      }).catch(() => {});
      return false;
    }
  }

  scheduleWsReconnect(delayMs) {
    if (this.ws || this.wsReconnectTimer || !this.running) return;
    this.wsReconnectTimer = setTimeout(() => {
      this.wsReconnectTimer = null;
      if (this.running) this.connectWs();
    }, Math.max(1_000, Number(delayMs) || 1_000));
    this.wsReconnectTimer.unref?.();
  }

  handleMarketWebSocketCallbackFailure(socket, error, source) {
    const message = String(error?.message || error);
    const details = {
      source,
      error: message.slice(0, 500),
      stack: String(error?.stack || '').slice(0, 5000),
      code: error?.code || null,
      pid: process.pid
    };
    const wasCurrent = this.ws === socket;
    if (wasCurrent) {
      this.ws = null;
      this.wsConnected = false;
      this.wsOpenedAt = 0;
      this.wsCandleSubscribedSymbols = new Set();
      const rateLimited = /429|rate.?limit|too many connections/i.test(message);
      const wait = websocketReconnectDelay(this.wsRetry, { baseMs: 1_000, rateLimited });
      this.wsRetry = Math.min(this.wsRetry + 1, 16);
      this.wsRateLimited = false;
      this.scheduleWsReconnect(wait);
      details.retryInMs = wait;
      details.rateLimited = rateLimited;
    }
    void this.log('ERROR', 'WebSocket callback failed safely; reconnect scheduled', details).catch(logError => {
      console.error('[DeltaScanner] Could not persist WebSocket callback error:', String(logError?.message || logError));
    });
    cleanupWebSocketListeners(socket);
    try { socket?.terminate?.(); } catch {}
    try { socket?.close(); } catch {}
  }

  connectWs() {
    if (this.ws || this.wsReconnectTimer || !this.running) return;
    try {
      const ws = new WebSocket(CONFIG.publicWs);
      this.ws = ws;
      this.wsCandleSubscribedSymbols = new Set();
      let openedAt = 0;
      ws.on('open', () => {
        openedAt = Date.now();
        this.wsOpenedAt = openedAt;
        this.wsConnected = true;
        void this.log('INFO', 'WebSocket connected; candle updates use canonical timeframe buckets', {}).catch(() => {});
        if (this.candleRestHealingNeeded) {
          this.candleRestHealingNeeded = false;
          void this.refreshCandleWarmup().catch(error =>
            this.log('WARN', 'Reconnect REST candle rewarm batch failed', {
              error: String(error?.message || error).slice(0, 200)
            })
          );
        }
        try {
          ws.send(JSON.stringify({
            type: 'subscribe',
            payload: {
              channels: [
                { name: 'ticker', symbols: ['perpetual_futures'] },
                { name: 'mark_price', symbols: ['perpetual_futures'] }
              ]
            }
          }));
          this.syncCandleWebSocketSubscription(ws);
          ws.send(JSON.stringify({ type: 'enable_heartbeat' }));
        } catch (error) {
          this.handleMarketWebSocketCallbackFailure(ws, error, 'open/subscription');
        }
      });
      ws.on('message', raw => {
        try {
          const msg = JSON.parse(raw.toString());
          const items = Array.isArray(msg.d) ? msg.d : (msg.d && typeof msg.d === 'object' ? [msg.d] : [msg]);
          for (const x of items) {
            const symbol = String(x.sy || x.symbol || '').replace(/^MARK:/, '').trim().toUpperCase();
            if (!symbol) continue;
            if (msg.type === 'mark_price' || String(msg.type).includes('mark_price')) {
              const t = this.tickerMap.get(symbol);
              const markPrice = n(x.p || x.mark_price || x.c);
              if (t && markPrice > 0) {
                this.tickerMap.set(symbol, { ...t, mark_price: markPrice });
                this.lastTickAt = Date.now();
              }
            } else if (String(msg.type || '').startsWith('candlestick_')) {
              // The exchange can stream candle events for every listed perpetual.
              // Do not build/retain history for symbols outside the bounded cache.
              if (!this.candleCacheSymbols.has(String(symbol).toUpperCase())) continue;
              const match = String(msg.type || '').match(/^candlestick_(.+)$/);
              const resolution = match?.[1] || String(x.res || '');
              if (!resolution || !['1m','5m','15m'].includes(resolution)) continue;
              const key = resolution + ':' + symbol;
              const current = Array.isArray(this.candles.get(key)) ? this.candles.get(key) : [];
              // cst is the stable candle-start timestamp (microseconds). ts is
              // the changing server publish timestamp, also in microseconds.
              const rawCandle = {
                time: x.cst ?? x.candle_start_time ?? x.ts ?? x.timestamp ?? x.t,
                open: x.o, high: x.h, low: x.l, close: x.c, volume: x.v, res: resolution
              };
              const merged = mergeCandleUpdate(current, rawCandle, resolution, {
                maxAgeIntervals: candleMaxAgeIntervals(resolution, CONFIG.deltaExecutionMode === 'testnet')
              });
              if (!merged.ok) {
                // WebSocket feeds can replay duplicates/out-of-order buckets.
                // Log a representative failure per cooldown, not every tick.
                if (this.shouldLogCandleFailure(key)) {
                  void this.log('WARN', 'WebSocket candle update rejected; cached series preserved', {
                    symbol, resolution, reason: merged.reason,
                    incomingTimestamp: rawCandle.time ?? null,
                    latestTimestamp: current.at(-1)?.time ?? null,
                    count: current.length,
                    retryAfterMs: CONFIG.deltaExecutionMode === 'testnet'
                      ? CANDLE_TESTNET_WARMUP_RETRY_MS : CANDLE_WARMUP_RETRY_MS
                  }).catch(() => {});
                }
                if (['invalid_existing_series','stale_candle','future_timestamp'].includes(merged.reason)) {
                  this.scheduleCandleHealing(symbol, resolution, merged.reason);
                }
                continue;
              }
              const series = merged.candles.slice(-120);
              if (this.rejectAtrSpike(symbol, resolution, current, series, 'WebSocket')) continue;
              this.candles.set(key, series);
              this.lastTickAt = Date.now();
              if (merged.action === 'appended') {
                const count = (this.candleUpdateCounts.get(key) || 0) + 1;
                this.candleUpdateCounts.set(key, count);
                if (count % 100 === 0) {
                  void this.log('INFO', 'Candle stream diagnostic (100 new buckets)', {
                    symbol, resolution, bucketCount: count, candleCount: series.length,
                    firstTimestamp: series[0]?.time ?? null,
                    lastTimestamp: series.at(-1)?.time ?? null,
                    atr14: Number(calculateAtr(series).toFixed(8))
                  }).catch(() => {});
                }
              }
            } else if (msg.type === 'ticker' || msg.type === 'v2/ticker') {
              if (!this.productMap.has(symbol)) continue;
              const t = this.tickerMap.get(symbol) || { symbol };
              const markPrice = n(x.mark_price || x.mp || t.mark_price);
              const closePrice = n(x.close || x.c || t.close);
              if (!(markPrice > 0 || closePrice > 0)) continue;
              this.tickerMap.set(symbol, {
                ...t,
                ...x,
                symbol,
                mark_price: markPrice,
                close: closePrice,
                ltp_change_24h: n(x.ltp_change_24h || x.ch || t.ltp_change_24h),
                turnover_usd: n(x.turnover_usd || x.v || t.turnover_usd),
                open_interest: n(x.open_interest || x.oi || t.open_interest)
              });
              this.lastTickAt = Date.now();
            }
          }
        } catch {}
      });
      ws.on('close', (code, reasonBuffer) => {
        const wasCurrent = this.ws === ws;
        const wasConnected = wasCurrent && this.wsConnected;
        if (wasCurrent) {
          this.wsConnected = false;
          this.ws = null;
          this.wsCandleSubscribedSymbols = new Set();
        }
        if (this.wsOpenedAt === openedAt) this.wsOpenedAt = 0;
        const reason = reasonBuffer ? reasonBuffer.toString().slice(0, 160) : '';
        if (wasConnected) this.preserveCandleCacheForHealing('websocket_disconnect');

        const uptimeMs = openedAt > 0 ? Date.now() - openedAt : 0;
        if (uptimeMs >= 60_000) this.wsRetry = 0;
        const rateLimited = this.wsRateLimited || Number(code) === 429 ||
          /429|rate.?limit|too many connections/i.test(reason);
        const wait = websocketReconnectDelay(this.wsRetry, { baseMs: 1_000, rateLimited });
        this.wsRetry = Math.min(this.wsRetry + 1, 16);
        this.wsRateLimited = false;
        if (wasCurrent && this.shouldLogWebSocketWarning()) {
          void this.log('WARN', 'WebSocket disconnected; reconnect scheduled', {
            code, reason, wasConnected, retryInMs: wait, retryAttempt: this.wsRetry,
            rateLimited
          }).catch(() => {});
        }
        if (wasCurrent) this.scheduleWsReconnect(wait);
        cleanupWebSocketListeners(ws);
      });
      ws.on('error', error => {
        const message = String(error?.message || error);
        const wasCurrent = this.ws === ws;
        const wasConnected = wasCurrent && this.wsConnected;
        const rateLimited = /429|rate.?limit|too many connections|unexpected server response: 429/i.test(message);
        if (wasCurrent) {
          this.ws = null;
          this.wsConnected = false;
          this.wsCandleSubscribedSymbols = new Set();
          this.wsRateLimited = rateLimited;
          if (this.wsOpenedAt === openedAt) this.wsOpenedAt = 0;
        }
        if (wasConnected) this.preserveCandleCacheForHealing('websocket_error');
        // Schedule the retry before tearing down this socket so a missing close
        // event cannot strand the scanner without a market-data connection.
        const wait = websocketReconnectDelay(this.wsRetry, { baseMs: 1_000, rateLimited });
        this.wsRetry = Math.min(this.wsRetry + 1, 16);
        if (wasCurrent && this.shouldLogWebSocketWarning()) {
          void this.log('WARN', 'WebSocket error; reconnect scheduled and candle cache preserved', {
            error: message.slice(0, 200),
            retryInMs: wait,
            rateLimited
          }).catch(() => {});
        }
        if (wasCurrent) this.scheduleWsReconnect(wait);
        cleanupWebSocketListeners(ws);
        try { ws.terminate?.(); } catch {}
        try { ws.close(); } catch {}
      });
    } catch (error) {
      this.ws = null;
      const message = String(error?.message || error);
      const rateLimited = /429|rate.?limit|too many connections/i.test(message);
      const wait = websocketReconnectDelay(this.wsRetry, { baseMs: 1_000, rateLimited });
      this.wsRetry = Math.min(this.wsRetry + 1, 16);
      this.wsRateLimited = false;
      if (this.shouldLogWebSocketWarning()) {
        void this.log('WARN', 'WebSocket construction failed; reconnect scheduled', {
          error: message.slice(0, 200), retryInMs: wait, rateLimited
        }).catch(() => {});
      }
      this.scheduleWsReconnect(wait);
    }
  }

  getTradetronBridgeForSymbol(symbol) {
    const selected = String(symbol || '').toUpperCase();
    const configuredRoutes = Array.isArray(CONFIG.tradetronBridgeRoutes) ? CONFIG.tradetronBridgeRoutes : [];
    if (configuredRoutes.length) {
      const route = configuredRoutes.find(item => item.symbols.includes(selected));
      return route ? this.tradetronRouteBridges.get(route.id) || null : null;
    }
    return this.tradetron.supportsFuturesSymbol(selected) ? this.tradetron : null;
  }

  async expireStaleSignalReservations() {
    if (!CONFIG.signalOnly || !CONFIG.tradetronBridgeEnabled) return;
    const nowMs = Date.now();
    if (nowMs - this.lastSignalReservationExpiryAt < 60000) return;
    this.lastSignalReservationExpiryAt = nowMs;
    const cutoff = new Date(nowMs - SIGNAL_RESERVATION_TTL_MS).toISOString();
    try {
      const expired = await db.updateReturning(
        'dd_orders',
        'order_type=eq.tradetron_signal&state=in.(PENDING,SIGNAL_SENT)' +
          '&updated_at=lt.' + encodeURIComponent(cutoff) +
          '&select=id,symbol,state,failure_reason',
        { state: 'EXPIRED', updated_at: new Date(nowMs).toISOString() }
      );
      const rows = Array.isArray(expired) ? expired : [];
      if (rows.length) {
        await Promise.all(rows.filter(row => !String(row?.failure_reason || '').trim()).map(row =>
          db.update('dd_orders',
            'id=eq.' + encodeURIComponent(String(row.id || '')) + '&failure_reason=is.null',
            {
              failure_reason: 'signal_expired',
              failure_detail: 'Signal reservation expired before authenticated confirmation'
            }
          ).catch(() => {})
        ));
        await this.log('INFO', 'Stale Tradetron signal reservations expired', {
          count: rows.length,
          ttlMs: SIGNAL_RESERVATION_TTL_MS,
          symbols: [...new Set(rows.map(row => String(row.symbol || '').toUpperCase()).filter(Boolean))],
          note: 'No authenticated activity confirmation arrived before TTL; expiry is not a fill/close event'
        });
      }
    } catch (error) {
      // The in-memory age filter below still prevents old records from reserving
      // symbols if this best-effort persistence update temporarily fails.
      await this.log('WARN', 'Stale Tradetron reservation cleanup failed; age filter remains active', {
        ttlMs: SIGNAL_RESERVATION_TTL_MS,
        error: error.message
      });
    }
  }

  async getTradetronSnapshotRiskState() {
    if (!CONFIG.tradetronDeveloperApiKey || !this.tradetronDeveloperApi.isConfigured()) {
      return {
        configured: false, trusted: null, reason: 'DEVELOPER_API_NOT_CONFIGURED',
        openPositions: [], positionCount: null, lastSuccessAt: null, ageMs: null
      };
    }
    const now = Date.now();
    if (this.lastTradetronSnapshotRiskState &&
        now - this.lastTradetronSnapshotRiskStateAt < 10000) {
      return this.lastTradetronSnapshotRiskState;
    }
    if (this.tradetronSnapshotRiskStateInFlight) return this.tradetronSnapshotRiskStateInFlight;

    this.tradetronSnapshotRiskStateInFlight = (async () => {
      let result;
      try {
        const [syncRows, snapshotRows] = await Promise.all([
          db.select('dd_tradetron_developer_sync_state', 'id=eq.1&select=id,status,last_success_at,details'),
          db.select('dd_tradetron_developer_snapshots', 'order=deployment_id.asc')
        ]);
        const syncState = Array.isArray(syncRows) ? syncRows[0] || null : null;
        const ids = Array.isArray(syncState?.details?.deploymentIds)
          ? syncState.details.deploymentIds.map(value => String(value))
          : [];
        const snapshots = (Array.isArray(snapshotRows) ? snapshotRows : []).filter(row =>
          ids.includes(String(row?.deployment_id ?? ''))
        );
        result = buildTradetronSnapshotRiskState({
          syncState,
          deployments: snapshots,
          now,
          maxAgeMs: TRADETRON_SNAPSHOT_MAX_AGE_MS
        });
      } catch (error) {
        result = {
          configured: true, trusted: false, reason: 'SNAPSHOT_LOOKUP_FAILED',
          openPositions: [], positionCount: null, lastSuccessAt: null, ageMs: null,
          detail: String(error?.message || error).slice(0, 240)
        };
      }
      this.lastTradetronSnapshotRiskState = result;
      this.lastTradetronSnapshotRiskStateAt = Date.now();
      return result;
    })();
    try {
      return await this.tradetronSnapshotRiskStateInFlight;
    } finally {
      this.tradetronSnapshotRiskStateInFlight = null;
    }
  }

  async getSignalOnlyPositions(openRows) {
    let positions = Array.isArray(openRows) ? [...openRows] : [];
    if (!CONFIG.signalOnly || !CONFIG.tradetronBridgeEnabled) return positions;

    const snapshotSafety = await this.getTradetronSnapshotRiskState();
    this.lastTradetronEntrySafety = snapshotSafety;
    if (snapshotSafety.trusted !== true) {
      if (Date.now() - this.lastTradetronEntrySafetyLogAt >= 60000) {
        this.lastTradetronEntrySafetyLogAt = Date.now();
        await this.log('WARN', 'New Tradetron entries blocked: Developer API position snapshot is not trusted', {
          reason: snapshotSafety.reason,
          lastSuccessAt: snapshotSafety.lastSuccessAt,
          ageMs: snapshotSafety.ageMs,
          detail: snapshotSafety.detail || null,
          note: 'Read-only position snapshots are used only for duplicate-entry safety, never as fills or exit confirmations'
        });
      }
      return null;
    }

    if (snapshotSafety.configured && snapshotSafety.trusted) {
      const occupiedSymbols = new Set(positions
        .filter(row => Math.abs(Number(row?.qty) || 0) > 0)
        .map(row => String(row?.symbol || '').toUpperCase()));
      const snapshotOnly = snapshotSafety.openPositions.filter(position =>
        !occupiedSymbols.has(String(position.symbol || '').toUpperCase())
      );
      positions = positions.concat(snapshotOnly);
    }

    try {
      const cutoff = new Date(Date.now() - SIGNAL_RESERVATION_TTL_MS).toISOString();
      const pendingSignals = await db.select(
        'dd_orders',
        'order_type=eq.tradetron_signal&state=in.(PENDING,SIGNAL_SENT)' +
          '&updated_at=gte.' + encodeURIComponent(cutoff) +
          '&select=symbol,side,strategy,size,execution_id,client_order_id,created_at,updated_at,state' +
          '&order=updated_at.desc&limit=500'
      );
      return withSignalReservations(positions, pendingSignals || []);
    } catch (error) {
      await this.log('ERROR', 'Tradetron slot reservation lookup failed; new entries blocked', {
        error: error.message
      });
      return null;
    }
  }

  async recordGlobalPositionCapBlock(candidate, decision) {
    const symbol = String(candidate?.signal?.symbol || candidate?.item?.ticker?.symbol || '').toUpperCase();
    const strategy = String(candidate?.strategy || '').toUpperCase();
    const reason = decision?.reason || 'global_position_count_untrusted';
    const message = reason === 'global_position_cap_reached'
      ? 'Signal ' + symbol + ' blocked by global cap: openCount=' +
        decision.openCount + '/' + decision.maxOpenPositions
      : 'Signal ' + symbol + ' blocked because global position count is not trusted';

    if (candidate?.signal && typeof candidate.signal === 'object') {
      const priorReasons = Array.isArray(candidate.signal.blocked) ? candidate.signal.blocked : [];
      candidate.signal.blocked = [...new Set([...priorReasons, reason])];
      candidate.signal.ready = false;
    }

    // Persist the gate reason to the live signal cache so the UI explains the
    // block. This write is diagnostic only; the gate remains fail-closed if it fails.
    try {
      const cacheKey = symbol + ':' + strategy;
      const blockedReasons = Array.isArray(candidate?.signal?.blocked)
        ? candidate.signal.blocked : [reason];
      await db.update(
        'dd_signal_cache',
        'cache_key=eq.' + encodeURIComponent(cacheKey),
        { ready: false, blocked_reasons: [...new Set([...blockedReasons, reason])], cached_at: iso() }
      );
    } catch (error) {
      await this.log('ERROR', 'Global position cap block could not be persisted to signal cache', {
        symbol, strategy, reason, error: String(error?.message || error).slice(0, 240)
      });
    }

    const logKey = [symbol, strategy, reason, decision?.openCount ?? 'UNKNOWN', decision?.maxOpenPositions ?? 20].join(':');
    if (!this.globalPositionCapLogged.has(logKey)) {
      this.globalPositionCapLogged.add(logKey);
      await this.log('WARN', message, {
        symbol,
        strategy,
        reason,
        openCount: decision?.openCount ?? null,
        maxOpenPositions: decision?.maxOpenPositions ?? 20,
        snapshotReason: decision?.snapshotReason || null,
        lastSuccessAt: decision?.lastSuccessAt || null,
        source: 'trusted Tradetron Developer API snapshot',
        failClosed: true
      });
    }
  }

  async manageTradetronPositions(rows, settings = {}) {
    if (!CONFIG.signalOnly || !CONFIG.tradetronBridgeEnabled) return;
    const marketAge = Date.now() - Math.max(this.lastTickerFetch || 0, this.lastTickAt || 0);
    if (marketAge > 90000) {
      await this.log('WARN', 'Tradetron exit monitor skipped because market data is stale', { marketAgeMs: marketAge });
      return;
    }

    const now = Date.now();
    const timeoutMs = Math.max(1, n(settings.max_hold_minutes || 240)) * 60000;
    for (const row of Array.isArray(rows) ? rows : []) {
      const symbol = String(row.symbol || '').toUpperCase();
      const strategy = String(row.strategy || '').toUpperCase();
      const qty = Math.abs(n(row.qty));
      const sideValue = String(row.side || '').toUpperCase();
      const side = ['BUY', 'LONG'].includes(sideValue) ? 'BUY'
        : ['SELL', 'SHORT'].includes(sideValue) ? 'SELL' : '';
      // This manager intentionally handles only the existing fixed futures
      // Signal Bridge. Options have separate instrument/hedge semantics.
      if (row.origin !== 'TRADETRON' || qty <= 0 ||
          !/^[A-Z0-9]+USD$/.test(symbol) || symbol === 'USD' ||
          !['MOMENTUM', 'SCALPING'].includes(strategy) || !side) continue;

      const existingReason = String(row.requested_exit_reason || '').toUpperCase();
      const updatedAt = Date.parse(row.updated_at || 0) || 0;
      if (existingReason.startsWith('BRIDGE_EXIT:')) continue;
      if (existingReason && !existingReason.startsWith('BRIDGE_EXIT_PENDING:')) continue;
      if (existingReason.startsWith('BRIDGE_EXIT_PENDING:') && now - updatedAt < 120000) continue;

      const ticker = this.tickerMap.get(symbol);
      const mark = n(ticker?.mark_price || ticker?.close || ticker?.price);
      if (!(mark > 0)) continue;
      const stop = n(row.stop_price);
      const target = n(row.tp_price);
      let reason = '';

      if (side === 'BUY') {
        if (stop > 0 && mark <= stop) reason = 'STOP_LOSS';
        else if (target > 0 && mark >= target) reason = 'TAKE_PROFIT';
      } else {
        if (stop > 0 && mark >= stop) reason = 'STOP_LOSS';
        else if (target > 0 && mark <= target) reason = 'TAKE_PROFIT';
      }

      const openedAt = Date.parse(row.opened_at || 0) || 0;
      if (!reason && openedAt > 0 && now - openedAt >= timeoutMs) reason = 'TIMEOUT';
      if (!reason) continue;

      const bridge = this.getTradetronBridgeForSymbol(symbol);
      if (!bridge || !bridge.isConfigured()) continue;
      const executionId = String(row.execution_id || row.client_order_id || '');
      try {
        await db.update('dd_positions',
          'execution_id=eq.' + encodeURIComponent(executionId),
          { requested_exit_reason: 'BRIDGE_EXIT_PENDING:' + reason, current_price: mark, updated_at: iso() }
        );
        const result = await bridge.emitExit({ symbol, side, reason, executionId });
        if (!result.ok) {
          // A confirmed non-success can be retried on the next loop.
          await db.update('dd_positions',
            'execution_id=eq.' + encodeURIComponent(executionId),
            { requested_exit_reason: null, updated_at: iso() }
          ).catch(() => {});
          await this.log('ERROR', 'Tradetron exit signal was not accepted', {
            symbol, side, qty, reason, executionId, response: result.response || null
          });
          continue;
        }
        await db.update('dd_positions',
          'execution_id=eq.' + encodeURIComponent(executionId),
          { requested_exit_reason: 'BRIDGE_EXIT:' + reason, current_price: mark, updated_at: iso() }
        );
        await this.log('INFO', 'Tradetron exit trigger sent from scanner risk monitor', {
          symbol, side, qty, mark, stop, target, reason, executionId,
          triggerKey: result.triggerKey || null
        });
      } catch (error) {
        // Leave the pending marker for two minutes: the request may have
        // reached Tradetron even if the network response was lost.
        await this.log('ERROR', 'Tradetron exit monitor failed closed', {
          symbol, side, qty, reason, executionId, error: error.message
        });
      }
    }
  }

  async scanOnce() {
    if (!this.leaseManager.isHeld) {
      throw new Error('Trading lease is not confirmed; scan and entry processing fail closed');
    }
    await this.expireStaleSignalReservations();
    const settings = { ...{
      enabled: true, auto_trade: true, emergency_stop: false, continuous_mode: true,
      max_open_positions: 20, risk_pct: 0.3, max_leverage: 3, score_min: 65,
      options_underlyings: 'BTC,ETH,XAUT',
      momentum_sl_min_pct: 0.95, scalping_sl_min_pct: 0.75, momentum_rr: 2.5,
      scalping_rr: 2.5, tp1_pct: 33, max_hold_minutes: 240
    }, ...(await this.loadSettings()) };
    this.currentSettings = settings;
    // Optional read-only account sync runs off the scanner's critical path. The
    // single leased worker coordinates it to at most one run per minute.
    if (Date.now() - this.lastUniverseRefresh > 15 * 60 * 1000 || !this.products.length) await this.refreshProducts();
    if (Date.now() - this.lastTickerFetch > 30000 || !this.tickerMap.size) {
      await this.refreshTickers();
      await this.persistMarketTick();
    }
    await this.refreshCandleWarmup();
    await this.refreshHourlyTrendCandles();
    if (settings.options_enabled !== false &&
        (!this.lastOptionTickerFetch || Date.now() - this.lastOptionTickerFetch >= 60000)) {
      await this.refreshOptionDiagnosticsSafely(settings);
    } else if (settings.options_enabled === false) {
      this.optionTickerMap.clear();
      this.lastOptionsTestnetDiagnostics = {
        executionMode: CONFIG.deltaExecutionMode,
        enabled: false,
        status: 'DISABLED_BY_SETTING',
        testnetProductsAvailable: 0,
        optionTickersAvailable: 0,
        executionLocked: true,
        updatedAt: iso()
      };
    }

    const account = await this.accountSnapshot(settings);
    try {
      await this.manageGridStrategy(settings, account);
    } catch (error) {
      await this.log('ERROR', 'Grid strategy cycle failed without affecting the main scanner', {
        error: error.message, symbol: settings.grid_symbol || 'ETHUSD'
      });
    }
    // In production SIGNAL_ONLY mode, dd_positions are legacy scanner-owned
    // execution records and must never be treated as live positions. Tradetron
    // owns execution; actual Offline positions arrive through the Tradetron
    // activity webhook and are exposed separately by the API.
    let openRows = CONFIG.signalOnly ? await db.select('dd_positions', 'origin=eq.TRADETRON&qty=gt.0&order=updated_at.desc') : await db.select('dd_positions', 'qty=gt.0&order=updated_at.desc');
    if (
      !CONFIG.signalOnly &&
      this.privateExecutionAvailable &&
      Date.now() - this.lastReconcile > 60000 &&
      (!CONFIG.tradetronBridgeEnabled || (openRows || []).length)
    ) {
      try {
        await this.reconcile();
        this.lastReconcile = Date.now();
      } catch (e) {
        await this.log('WARN', 'Legacy Delta position reconciliation unavailable; direct engine remains fail-closed', {
          error: e.message, bridge: CONFIG.tradetronBridgeEnabled
        });
      }
      openRows = await db.select('dd_positions', 'qty=gt.0&order=updated_at.desc');
    }
    // Tradetron exit/risk sync remains the fallback when direct Testnet is disabled.
    if (CONFIG.signalOnly && CONFIG.deltaExecutionMode !== 'testnet') {
      await this.manageTradetronPositions(openRows || [], settings);
    }
    let riskPositions = openRows || [];
    let reservationLookupFailed = false;
    if (CONFIG.signalOnly && CONFIG.deltaExecutionMode !== 'testnet') {
      const merged = await this.getSignalOnlyPositions(openRows || []);
      if (Array.isArray(merged)) riskPositions = merged;
      else reservationLookupFailed = true;
    } else if (CONFIG.deltaExecutionMode === 'testnet') {
      riskPositions = (account.positions || []).map(position => ({
        ...position,
        qty: Math.abs(n(position.qty ?? position.size)),
        side: position.side || (n(position.size) < 0 ? 'SELL' : 'BUY')
      }));
    }
    const trades = await this.recentTrades();
    if (Date.now() - this.lastAnalysis > 55000 || !this.lastSignals.length) {
      await this.analyseUniverse(account, settings, riskPositions, trades || []);
      this.lastAnalysis = Date.now();
    }
    const positions = riskPositions;
    if (settings.enabled && settings.auto_trade && !settings.emergency_stop) {
      const candidates = [];
      const gridStateForRouting = settings.grid_state && typeof settings.grid_state === 'object'
        ? settings.grid_state : {};
      const gridSymbolForRouting = String(settings.grid_symbol || 'ETHUSD').toUpperCase();
      const gridPositionOpen = CONFIG.signalOnly && CONFIG.deltaExecutionMode !== 'testnet' &&
        (Array.isArray(gridStateForRouting.positions) ? gridStateForRouting.positions : [])
          .some(position => !!position?.bridgeExecutionId);
      for (const item of this.lastSignals) {
        // Momentum/Scalping may use the same Tradetron template, but must not
        // race a Grid position on the same netted futures symbol.
        if (CONFIG.signalOnly && CONFIG.deltaExecutionMode !== 'testnet' &&
            String(item.symbol || '').toUpperCase() === gridSymbolForRouting &&
            (gridPositionOpen || settings.grid_bridge_action_this_cycle === true)) continue;
        const futuresChoices = [
          { strategy: 'MOMENTUM', signal: item.mom },
          { strategy: 'SCALPING', signal: item.scalp }
        ].filter(x => x.signal?.stage === 'CONFIRMED' && x.signal?.ready);
        for (const choice of futuresChoices) candidates.push({ item, ...choice });

        const optionBuy = item.options?.buy;
        if (optionBuy?.stage === 'CONFIRMED' && optionBuy?.ready) {
          candidates.push({ item, strategy: 'OPTIONS_BUY', signal: optionBuy });
        }
        const optionSell = item.options?.sell;
        if (optionSell?.stage === 'CONFIRMED' && optionSell?.ready) {
          candidates.push({ item, strategy: 'OPTIONS_SELL', signal: optionSell });
        }
      }

      candidates.sort((a, b) => {
        const scoreDelta = n(b.signal.score) - n(a.signal.score);
        if (scoreDelta) return scoreDelta;
        const rank = { MOMENTUM: 4, SCALPING: 3, OPTIONS_BUY: 2, OPTIONS_SELL: 2 };
        return (rank[b.strategy] || 0) - (rank[a.strategy] || 0);
      });

      // The global cap is a final pre-route gate, separate from riskGate/openTrade
      // and the existing duplicate-symbol blocker. It uses the same trusted
      // Tradetron snapshot source as the dashboard and fails closed on unknown counts.
      let baselineTrustedOpenCount = null;
      let routedThisCycle = 0;
      const testnetSymbolsRoutedThisCycle = new Set();
      for (const c of candidates) {
        const candidateSymbol = String(c.signal?.symbol || c.item?.symbol || '').toUpperCase();
        if (CONFIG.deltaExecutionMode === 'testnet' && testnetSymbolsRoutedThisCycle.has(candidateSymbol)) continue;
        if (CONFIG.signalOnly && reservationLookupFailed) break;
        let capDecision = { blocked: false, reason: null };
        if (CONFIG.signalOnly && CONFIG.tradetronBridgeEnabled && CONFIG.deltaExecutionMode !== 'testnet') {
          const snapshotSafety = await this.getTradetronSnapshotRiskState();
          this.lastTradetronEntrySafety = snapshotSafety;
          if (snapshotSafety?.trusted === true &&
              Number.isSafeInteger(snapshotSafety.positionCount) &&
              snapshotSafety.positionCount >= 0 &&
              baselineTrustedOpenCount === null) {
            baselineTrustedOpenCount = snapshotSafety.positionCount;
          }

          capDecision = evaluateGlobalPositionCap({
            snapshotSafety,
            settings,
            envOverride: process.env.MAX_OPEN_POSITIONS_CAP,
            baselineOpenCount: baselineTrustedOpenCount,
            routedThisCycle
          });
          if (capDecision.blocked) {
            await this.recordGlobalPositionCapBlock(c, capDecision);
            continue;
          }
          this.globalPositionCapLogged.clear();
        }
        const freshAccount = await this.accountSnapshot(settings);
        const storedPositions = CONFIG.deltaExecutionMode === 'testnet'
          ? []
          : CONFIG.signalOnly
            ? await db.select('dd_positions', 'origin=eq.TRADETRON&qty=gt.0&order=updated_at.desc')
            : await db.select('dd_positions', 'qty=gt.0&order=updated_at.desc');
        const freshPositions = CONFIG.deltaExecutionMode === 'testnet'
          ? (freshAccount.positions || []).map(position => ({
              ...position,
              qty: Math.abs(n(position.qty ?? position.size)),
              side: position.side || (n(position.size) < 0 ? 'SELL' : 'BUY')
            }))
          : CONFIG.signalOnly
            ? await this.getSignalOnlyPositions(storedPositions || [])
            : (storedPositions || []);
        if (!Array.isArray(freshPositions)) {
          reservationLookupFailed = true;
          break;
        }
        const routeAttempt = await routeUnlessGlobalPositionCapBlocked(
          capDecision,
          () => this.openTrade(c.item, c.strategy, c.signal, freshAccount, settings, freshPositions, trades)
        );
        if (routeAttempt.blocked) {
          await this.recordGlobalPositionCapBlock(c, { ...capDecision, blocked: true, reason: routeAttempt.reason });
          continue;
        }
        const opened = routeAttempt.result;
        if (opened) {
          if (CONFIG.deltaExecutionMode === 'testnet') testnetSymbolsRoutedThisCycle.add(candidateSymbol);
          if (CONFIG.signalOnly && CONFIG.tradetronBridgeEnabled && CONFIG.deltaExecutionMode !== 'testnet') routedThisCycle++;
          await sleep(1000);
        }
      }
    }

    const heartbeatMemory = summarizeMemoryUsage(process.memoryUsage());
    let heartbeatCandleCount = 0;
    for (const series of this.candles.values()) {
      if (Array.isArray(series)) heartbeatCandleCount += series.length;
    }
    const heartbeatMessage = 'Worker heartbeat scan ' + formatMemoryLog(heartbeatMemory);
    console.log(heartbeatMessage);
    const unrealized = account.positions.reduce((s, p) => s + n(p.unrealized_pnl), 0);
    const closed = trades || [];
    const realized = closed.reduce((s, t) => s + n(t.net_pnl), 0);
    const feesToday = closed.filter(t => indiaDateKey(t.closed_at) === today()).reduce((s, t) => s + n(t.fees), 0);
    const idle = candidatesText(this.lastSignals);
    await this.updateEngineState({
      equity: account.equity, available_balance: account.available, realized_pnl: realized,
      unrealized_pnl: unrealized, fees_today: feesToday,
      last_tick_at: this.lastTickAt > 0 ? new Date(this.lastTickAt).toISOString() : null,
      worker_started_at: new Date(this.startedAt).toISOString(), idle_reason: idle
    });
    await this.log('INFO', heartbeatMessage, {
      // Keep the generic mode alias for dashboard/API consumers; deltaExecutionMode
      // remains the canonical worker configuration key.
      executionMode: CONFIG.deltaExecutionMode,
      deltaExecutionMode: CONFIG.deltaExecutionMode,
      deltaEnvironment: CONFIG.environment,
      // Report this independently of Grid diagnostics so early-return/locked paths
      // cannot make the dashboard mistake a missing diagnostic for a disabled env.
      gridAutoRangeEnvironmentEnabled: CONFIG.gridAutoRangeEnabled === true,
      ...heartbeatMemory,
      candleCacheLimit: this.candleCacheLimit,
      candleCacheSymbols: this.candleCacheSymbols.size,
      candleCacheSeries: this.candles.size,
      cachedCandles: heartbeatCandleCount,
      tickerSymbols: this.tickerMap.size,
      optionTickerSymbols: this.optionTickerMap.size,
      lastTickAt: this.lastTickAt,
      signals: this.lastSignals.length,
      positions: (positions || []).filter(position =>
        Math.abs(n(position?.qty ?? position?.size)) > 0
      ).length,
      gridEntrySafety: this.lastGridEntrySafety || null,
      gridTestnetDiagnostics: this.lastGridTestnetDiagnostics || null,
      optionsTestnetDiagnostics: this.lastOptionsTestnetDiagnostics || null,
      guardedAuto: {
        enabled: settings.guarded_auto_enabled === true,
        momentumEnabled: settings.momentum_enabled === true,
        scalpingEnabled: settings.scalping_enabled === true,
        emergencyStop: settings.guarded_estop_active === true || settings.emergency_stop === true,
        globalPositionCap: 1,
        allowedSymbols: ['XAUTUSD', 'PAXGUSD'],
        signalStage: 'CONFIRMED_ONLY'
      }
    });
  }
  async recordMemoryUsage(reason = 'periodic') {
    const memory = summarizeMemoryUsage(process.memoryUsage());
    let cachedCandleCount = 0;
    for (const series of this.candles.values()) {
      if (Array.isArray(series)) cachedCandleCount += series.length;
    }
    const data = {
      reason,
      ...memory,
      candleCacheLimit: this.candleCacheLimit,
      candleCacheSymbols: this.candleCacheSymbols.size,
      candleCacheSeries: this.candles.size,
      cachedCandles: cachedCandleCount,
      tickerSymbols: this.tickerMap.size,
      optionTickerSymbols: this.optionTickerMap.size
    };
    const message = formatMemoryLog(memory);
    console.log(message + ' | reason=' + reason +
      ' | candles=' + cachedCandleCount +
      ' | candleSeries=' + this.candles.size +
      ' | cacheSymbols=' + this.candleCacheSymbols.size +
      ' | optionTickers=' + this.optionTickerMap.size);
    try {
      await this.log('INFO', message, data);
    } catch (error) {
      console.warn('[Memory] Could not persist memory metrics:', safeMaintenanceError(error));
    }
    return data;
  }

  startMemoryMonitor() {
    if (this.memoryMonitorInterval) return;
    void this.recordMemoryUsage('startup').catch(error => {
      console.warn('[Memory] Startup memory sample failed:', safeMaintenanceError(error));
    });
    this.memoryMonitorInterval = setInterval(() => {
      void this.recordMemoryUsage('periodic').catch(error => {
        console.warn('[Memory] Periodic memory sample failed:', safeMaintenanceError(error));
      });
    }, MEMORY_LOG_INTERVAL_MS);
    this.memoryMonitorInterval.unref?.();
  }

  async run() {
    if (!canStartWorkerInExecutionProfile({
      environment: CONFIG.environment,
      deltaExecutionMode: CONFIG.deltaExecutionMode,
      directDeltaExecutionEnabled: CONFIG.directDeltaExecutionEnabled,
      githubActionsPublicScanOnly: false
    })) {
      throw new Error('DeltaEngine requires SIGNAL_ONLY scan-only or explicit Delta TESTNET execution profile; production/live execution is unsupported.');
    }
    if (this.running) return;
    this.running = true;
    this.leaseEnforced = true;
    try {
      // The lease is acquired once per worker process and renewed by the
      // manager timer; scanOnce must never acquire or release it.
      await this.acquireLease();
      if (!this.running) return;
      this.startMemoryMonitor();
      this.startMaintenanceTasks();
      this.connectWs();
      await this.log('INFO', 'Delta production SIGNAL_ONLY worker started', {
        workerId: CONFIG.workerId,
        leaseTtlSeconds: this.leaseManager.ttlSeconds,
        leaseRenewalIntervalMs: this.leaseManager.renewEveryMs
      });
      await this.hydrateSignalDedupCache();
      // Verify database headroom before the first scan can append a history batch.
      if (hasMaintenanceDatabaseUrl()) await this.runDiskHealthCheckSafely();

      while (this.running) {
        // A failed renewal makes ownership uncertain, not confirmed lost.
        // Pause all scans while the lease manager retries. The final entry gate
        // also remains closed until a successful DB renewal confirms ownership.
        if (this.leaseEnforced && !this.leaseManager.isHeld) {
          if (!this.leaseManager.isAcquired) {
            this.running = false;
            break;
          }
          const now = Date.now();
          if (now - this.lastLeaseUncertainLogAt >= 30_000) {
            this.lastLeaseUncertainLogAt = now;
            await this.log('WARN', 'Worker scan paused until trading lease renewal is confirmed', {
              workerId: CONFIG.workerId,
              leaseTtlSeconds: this.leaseManager.ttlSeconds,
              reason: 'Lease renewal result is uncertain; no scan or entry attempt is permitted'
            }).catch(() => {});
          }
          await sleep(5000);
          continue;
        }
        let cycle = null;
        try {
          cycle = this.scanOnce();
          this.activeScanPromise = cycle;
          await cycle;
          this.consecutiveLeaseFailures = 0;
        } catch (error) {
          const message = String(error?.message || error);
          if (message.includes('Trading lease is held by another worker')) {
            this.consecutiveLeaseFailures += 1;
            if (this.consecutiveLeaseFailures >= 3 && Date.now() - this.lastDuplicateWorkerLogAt >= 60_000) {
              this.lastDuplicateWorkerLogAt = Date.now();
              await this.log('ERROR', 'DUPLICATE WORKER DETECTED', {
                workerId: CONFIG.workerId,
                consecutiveLeaseFailures: this.consecutiveLeaseFailures,
                leaseTtlSeconds: this.leaseManager.ttlSeconds,
                reason: 'Another worker owns the trading lease; this worker made no scan or entry attempt'
              }).catch(logError => {
                console.warn('[DeltaScanner] Could not persist duplicate-worker diagnostic; cycle remains safely skipped:', String(logError?.message || logError));
              });
            }
            if (Date.now() - this.lastLeaseContentionLogAt >= 60_000) {
              this.lastLeaseContentionLogAt = Date.now();
              await this.log('WARN', 'Worker cycle skipped safely: trading lease is held by another worker', {
                workerId: CONFIG.workerId,
                consecutiveLeaseFailures: this.consecutiveLeaseFailures,
                reason: 'Lease contention; no scan or entry attempted'
              }).catch(logError => {
                console.warn('[DeltaScanner] Could not persist lease-skip diagnostic; cycle remains safely skipped:', String(logError?.message || logError));
              });
            }
            this.running = false;
          } else {
            this.consecutiveLeaseFailures = 0;
            await this.log('ERROR', 'Engine failed closed for cycle', {
              error: message, code: error?.code || null, status: error?.status || null, details: error?.details || null
            });
            if (!this.leaseManager.isAcquired) this.running = false;
          }
        } finally {
          if (this.activeScanPromise === cycle) this.activeScanPromise = null;
        }
        if (this.running) await sleep(30000);
      }
    } finally {
      this.running = false;
      // Graceful shutdown waits for the current scan to finish before releasing
      // the process-wide lease, preventing a second worker from overlapping it.
      const activeScan = this.activeScanPromise;
      if (activeScan) {
        try { await activeScan; } catch {}
        if (this.activeScanPromise === activeScan) this.activeScanPromise = null;
      }
      await this.releaseLease();
    }
  }

  async stop() {
    this.running = false;
    if (this.wsReconnectTimer) clearTimeout(this.wsReconnectTimer);
    this.wsReconnectTimer = null;
    if (this.memoryMonitorInterval) clearInterval(this.memoryMonitorInterval);
    this.memoryMonitorInterval = null;
    const socket = this.ws;
    this.ws = null;
    this.wsConnected = false;
    this.wsOpenedAt = 0;
    this.wsCandleSubscribedSymbols = new Set();
    if (socket) {
      cleanupWebSocketListeners(socket);
      try { socket.close(); } catch {}
      try { socket.terminate?.(); } catch {}
    }
    // Do not close scan dependencies or relinquish the lease while scanOnce
    // is still routing work.
    const activeScan = this.activeScanPromise;
    if (activeScan) {
      try { await activeScan; } catch {}
      if (this.activeScanPromise === activeScan) this.activeScanPromise = null;
    }
    await this.stopMaintenanceTasks();
    await this.releaseLease();
  }
}

function candidatesText(signals) {
  const stage = {};
  const blocked = {};
  for (const item of signals || []) {
    for (const s of [item.mom, item.scalp]) {
      stage[s.stage] = (stage[s.stage] || 0) + 1;
      for (const reason of (s.blocked || []).slice(0, 3)) blocked[reason] = (blocked[reason] || 0) + 1;
    }
  }
  const top = Object.entries(blocked).sort((a, b) => b[1] - a[1]).slice(0, 3).map(x => x[0] + ' (' + x[1] + ')').join(', ');
  return 'WATCH ' + (stage.WATCH || 0) + ' · SETUP ' + (stage.SETUP || 0) + ' · CONFIRMED ' + (stage.CONFIRMED || 0) + ' · Top blocks: ' + (top || 'none');
}
