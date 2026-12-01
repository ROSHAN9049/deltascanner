import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './style.css';
import { apiUrl } from './api-url.js';
import { indiaDateKey } from './date-utils.js';
import { filterDeltaTradesByPeriod } from './delta-pnl-period.js';
import GridStrategy from './GridStrategy.jsx';
import OptionsTradeHistory from './OptionsTradeHistory.jsx';
import { DEFAULT_VISIBLE_MARKET_LIMIT, selectOpenPositionSymbols, selectVisibleMarketRows, selectVisibleSignalRows } from './market-view.js';
import { assessDeltaRange, fmtMultiplier, fmtPrice as fmtRawPrice, fmtRsi, safeNum } from './formatters.js';
import { blockersDisplay, gateTooltip } from './gate-result.js';
import { buildRiskGovernorGates, buildNormalizedScoreDiagnostic } from './risk-governor.js';
import { normalizedScoreFromView as normalizedScoreFrom, visibleScoreFrom, passesScoreFilter, normalizedScoreTooltip, showAllPreferenceKey, readShowAllPreference, writeShowAllPreference } from './normalized-score-view.js';
import { resolveDashboardRouteContext } from './dashboard-route-state.js';
import { summarizeRotationLedger } from './rotation-ledger-state.js';
import { assessOptionsCacheFreshness, selectCurrentOptionsCacheRows } from './options-cache-freshness.js';
import { isManualOverrideAllowed, isManualOverrideOptionCandidate } from './options-manual-override.js';
import { formatHealthAge, formatLeaseRemaining, formatRetentionLastRun, getEmergencyStopTooltip, getGlobalPositionCapDisplay, getWorkerStatusDisplay, getExchangeHealthDisplay } from './worker-status-display.js';

const tabs = [
  ['dashboard','Dashboard'],['rotation','Profit Rotation'],['momentum','Momentum'],['momentum-history','Mom History'],
  ['scalping','Scalping'],['grid','Grid Strategy'],['scalp-history','Scalp History'],['options','Options'],['options-trade-history','Options Trade History'],['positions','Positions'],['delta-testnet-positions','Delta Testnet Positions'],['trade-history','Trade History'],
  ['pnl','PNL'],
  // Paper Trading: placeholder only, not implemented.
  // Hidden until a real simulation engine exists.
  // If resurrecting: need dd_paper_trades table, paper engine,
  // and explicit "simulated" labeling distinct from live trades.
  ['testnet','Worker Status'],['live','Live Trading'],['analytics','Analytics'],['settings','Settings']
];
const num = v => Number.isFinite(+v) ? +v : 0;
const pct = v => { const n = safeNum(v); return n === null ? '—' : (n >= 0 ? '+' : '') + n.toFixed(2) + '%'; };
const USD_INR_RATE = Math.max(1, Number(import.meta.env.VITE_USD_INR_RATE || 96.83));
const money = v => { const n = safeNum(v); return n === null ? '—' : '₹' + (n * USD_INR_RATE).toLocaleString('en-IN', { maximumFractionDigits: 2 }); };
const price = v => { const n = safeNum(v); return n === null ? '—' : n.toLocaleString('en-IN', { maximumFractionDigits: 8 }); };
const isPass = v => v === true;
const latestSignals = list => {
  const m = new Map();
  for (const x of list || []) {
    // Keep unaffordable candidates in signal history, but out of current signal tables.
    if (String(x?.stage || '').trim().toUpperCase() === 'SKIPPED_INSUFFICIENT_CAPITAL') continue;
    const key = x.symbol + ':' + x.strategy;
    if (!m.has(key) || new Date(x.captured_at) > new Date(m.get(key).captured_at)) m.set(key, x);
  }
  return [...m.values()];
};

class AppErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error) {
    return { hasError: true, error };
  }

  componentDidCatch(error, info) {
    console.error('[Dashboard] React render error:', error, info?.componentStack || '');
  }

  render() {
    if (this.state.hasError) {
      return <div className="terminal">
        <section className="panel">
          <div className="panelTitle"><h2>Dashboard could not render</h2></div>
          <div className="pad">
            <p>The dashboard caught a rendering error instead of showing a blank screen.</p>
            <pre className="error" role="alert">{String(this.state.error?.message || 'Unknown React rendering error')}</pre>
            <button className="action" type="button" onClick={() => window.location.reload()}>Reload dashboard</button>
          </div>
        </section>
      </div>;
    }
    return this.props.children;
  }
}

function App() {
  const [tab, setTab] = useState('dashboard');
  const [state, setState] = useState(null);
  const [market, setMarket] = useState([]);
  const [testnetProducts, setTestnetProducts] = useState(null);
  const [health, setHealth] = useState(null);
  const [secret, setSecret] = useState('');
  const secretRef = useRef(secret);
  const [error, setError] = useState('');
  const [marketError, setMarketError] = useState('');
  const [busy, setBusy] = useState(false);
  const [clock, setClock] = useState(Date.now());
  const [showEstopReleaseConfirmation, setShowEstopReleaseConfirmation] = useState(false);
  const [estopReleaseVerified, setEstopReleaseVerified] = useState(false);
  const [estopReleaseCountdownEndsAt, setEstopReleaseCountdownEndsAt] = useState(0);
  const [estopReleaseToken, setEstopReleaseToken] = useState('');
  const [inspect, setInspect] = useState('');
  const [optionsPreview, setOptionsPreview] = useState(null);
  const [optionsBusy, setOptionsBusy] = useState(false);
  const [optionsExecutionResult, setOptionsExecutionResult] = useState(null);

  const load = useCallback(async () => {
    const cacheBust = '?t=' + Date.now();
    // Market rendering is independent of the slower health / engine-state requests.
    const marketRequest = (async () => {
      const response = await fetch(apiUrl('/api/market') + cacheBust, { cache: 'no-store' });
      const result = await response.json();
      if (!response.ok || !result.success) throw new Error(result.error || 'Market unavailable');
      setMarket(Array.isArray(result.result) ? result.result : []);
      setMarketError('');
    })().catch(e => setMarketError(e.message || 'Market unavailable'));

    const stateRequest = (async () => {
      const responses = await Promise.all([
        fetch(apiUrl('/api/health') + cacheBust, { cache: 'no-store' }).then(r => r.json()),
        fetch(apiUrl('/api/engine/state') + cacheBust, { cache: 'no-store', credentials: 'include' }).then(r => r.json())
      ]);
      setHealth(responses[0]);
      if (responses[1].success) {
        setState(responses[1]);
        setError('');
      } else {
        throw new Error(responses[1].error || 'Engine state unavailable');
      }
    })().catch(e => setError(e.message || 'Dashboard data unavailable'));

    // This separate catalog is fetched from Delta India TESTNET, not the
    // production market feed. The server caches it and fails closed if
    // pagination is incomplete or the exchange cannot be verified.
    const routeRequest = (async () => {
      try {
        const response = await fetch(apiUrl('/api/market?type=testnet-products&t=' + Date.now()), { cache: 'no-store' });
        const result = await response.json();
        setTestnetProducts(response.ok && result?.success === true
          ? result
          : { ...(result && typeof result === 'object' ? result : {}), success: false, complete: false, result: [] });
      } catch (e) {
        setTestnetProducts({
          success: false,
          environment: 'DELTA_TESTNET',
          complete: false,
          result: [],
          error: String(e?.message || 'Delta Testnet product catalog unavailable')
        });
      }
    })();

    await Promise.allSettled([marketRequest, stateRequest, routeRequest]);
  }, []);
  const unlockSession = async () => {
    const candidate = secretRef.current;
    if (!candidate) {
      setError('Enter ENGINE_SECRET once to unlock private dashboard data.');
      return false;
    }
    setBusy(true);
    try {
      const response = await fetch(apiUrl('/api/engine/session'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        cache: 'no-store',
        body: JSON.stringify({ secret: candidate })
      });
      const data = await response.json();
      if (!response.ok || !data.success) throw new Error(data.error || 'Session authentication failed');
      secretRef.current = '';
      setSecret('');
      setError('');
      await load();
      return true;
    } catch (e) {
      setError(e.message || 'Session authentication failed');
      return false;
    } finally {
      setBusy(false);
    }
  };

  const lockSession = async () => {
    setBusy(true);
    try {
      const response = await fetch(apiUrl('/api/engine/session'), {
        method: 'DELETE',
        credentials: 'include',
        cache: 'no-store'
      });
      const data = await response.json();
      if (!response.ok || !data.success) throw new Error(data.error || 'Could not lock session');
      secretRef.current = '';
      setSecret('');
      setError('');
      await load();
    } catch (e) {
      setError(e.message || 'Could not lock session');
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => { void load(); const id = setInterval(() => { void load(); }, 10000); return () => clearInterval(id); }, [load]);
  useEffect(() => { const id = setInterval(() => setClock(Date.now()), 1000); return () => clearInterval(id); }, []);

  const settings = state?.settings && typeof state.settings === 'object' && !Array.isArray(state.settings) ? state.settings : {};
  const emergencyStopKnown = typeof settings.emergency_stop === 'boolean';
  const emergencyStopActive = emergencyStopKnown && settings.emergency_stop === true;
  const trades = Array.isArray(state?.deltaTestnetTrades) ? state.deltaTestnetTrades : [];
  const positions = Array.isArray(state?.deltaTestnetPositions) ? state.deltaTestnetPositions : [];
  const accountDataProtected = state?.accountDataProtected === true;
  const tradeHistoryComplete = state?.deltaTestnetTradeRowCount != null && Number(state.deltaTestnetTradeRowCount) === trades.length;
  const rotationLedger = Array.isArray(state?.ledger) ? state.ledger : [];
  const rotationLedgerComplete = state?.ledgerRowCount != null && Number(state.ledgerRowCount) === rotationLedger.length;
  const signalRows = Array.isArray(state?.signalCache)
    ? state.signalCache
    : Array.isArray(state?.signals) ? state.signals : [];
  const optionCache = Array.isArray(state?.optionCache) ? state.optionCache : [];
  const optionsTradePositions = Array.isArray(state?.optionsTradePositions) ? state.optionsTradePositions : [];
  const optionsTradeOrders = Array.isArray(state?.optionsTradeOrders) ? state.optionsTradeOrders : [];
  const deltaTestnetOrders = Array.isArray(state?.deltaTestnetOrders) ? state.deltaTestnetOrders : [];
  const telemetryOrders = [...deltaTestnetOrders, ...optionsTradeOrders];
  const orderTelemetry = telemetryOrders.map(row => {
    let raw = row?.raw;
    if (typeof raw === 'string') { try { raw = JSON.parse(raw); } catch { raw = {}; } }
    return { at: row?.updated_at || row?.created_at || '', latency: raw?.signal_to_order_ack_ms == null ? NaN : Number(raw.signal_to_order_ack_ms), slippage: raw?.slippage_bps == null ? NaN : Number(raw.slippage_bps), source: raw?.latency_source };
  }).filter(row => Number.isFinite(row.latency) && row.latency >= 0)
    .sort((a, b) => Date.parse(b.at || 0) - Date.parse(a.at || 0));
  const latestOrderLatencyMs = orderTelemetry[0]?.latency ?? null;
  const latestOrderSlippageBps = Number.isFinite(orderTelemetry[0]?.slippage) ? orderTelemetry[0].slippage : null;
  const logs = Array.isArray(state?.logs) ? state.logs : [];
  const signals = latestSignals(signalRows);
  const today = indiaDateKey(new Date());
  const todayTrades = trades.filter(t => indiaDateKey(t.closed_at) === today);
  const wins = todayTrades.filter(t => num(t.net_pnl) > 0).length;
  const losses = todayTrades.filter(t => num(t.net_pnl) < 0).length;

  const mutate = async patch => {
    if (!state || state.accountDataProtected === true) { setTab('settings'); setError('Unlock the private dashboard session in Settings before using controls.'); return false; }
    setBusy(true);
    try {
      const res = await fetch(apiUrl('/api/engine/toggle'), {
        method: 'POST',
        headers: { 'Content-Type':'application/json' },
        credentials: 'include',
        body: JSON.stringify(patch)
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Control failed');
      if (patch.autoTrade !== undefined &&
          (typeof data.persisted?.auto_trade !== 'boolean' || data.persisted.auto_trade !== patch.autoTrade)) {
        throw new Error('Auto Trade save could not be verified against the persisted database value.');
      }
      if (patch.emergencyStop !== undefined &&
          (typeof data.persisted?.emergency_stop !== 'boolean' || data.persisted.emergency_stop !== patch.emergencyStop)) {
        throw new Error('E-STOP save could not be verified against the persisted database value.');
      }
      if (patch.gridTrailingEnabled !== undefined &&
          (typeof data.persisted?.grid_trailing_enabled !== 'boolean' ||
            data.persisted.grid_trailing_enabled !== patch.gridTrailingEnabled)) {
        throw new Error('Trailing Grid setting could not be verified against the persisted database value.');
      }
      const strategyLimitPersistenceChecks = [
        ['maxMomentumPositions', 'max_momentum_positions'],
        ['maxScalpingPositions', 'max_scalping_positions'],
        ['maxGridPositions', 'max_grid_positions'],
        ['maxOptionsPositions', 'max_options_positions']
      ];
      for (const [inputKey, persistedKey] of strategyLimitPersistenceChecks) {
        if (patch[inputKey] !== undefined &&
            Number(data.persisted?.[persistedKey]) !== patch[inputKey]) {
          throw new Error(inputKey + ' save could not be verified against the persisted database value.');
        }
      }
      if (data.persisted && typeof data.persisted === 'object' && !Array.isArray(data.persisted)) {
        setState(current => current && ({
          ...current,
          settings: { ...(current.settings || {}), ...data.persisted }
        }));
      }
      await load();
      if (data.auditLogPersisted === false) {
        setError(data.warning || 'Settings saved, but the audit log could not be persisted.');
      }
      return true;
    } catch (e) {
      setError(e.message || 'Control failed');
      return false;
    } finally {
      setBusy(false);
    }
  };

  const requestOptionsPreview = async candidate => {
    if (!state || state.accountDataProtected === true) {
      setTab('settings');
      setError('Unlock the private dashboard session before reviewing an Options order.');
      return;
    }
    setOptionsBusy(true);
    setOptionsExecutionResult(null);
    setError('');
    try {
      const response = await fetch(apiUrl('/api/options/preview'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        cache: 'no-store',
        body: JSON.stringify({
          symbol: candidate?.symbol,
          strategy: candidate?.strategy,
          qty: 1,
          manualOverride: candidate?.manualTestOverride === true
        })
      });
      const data = await response.json();
      if (!response.ok || data?.success !== true || !data.preview) {
        throw new Error(data?.error || 'Options preview is unavailable');
      }
      setOptionsPreview(data.preview);
    } catch (e) {
      setError(e.message || 'Options preview is unavailable');
    } finally {
      setOptionsBusy(false);
    }
  };

  const executeOptionsPreview = async () => {
    if (!optionsPreview || optionsPreview.executionAllowed !== true ||
        state?.accountDataProtected !== false) return;
    setOptionsBusy(true);
    setOptionsExecutionResult(null);
    setError('');
    try {
      const response = await fetch(apiUrl('/api/options/execute'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        cache: 'no-store',
        body: JSON.stringify({
          symbol: optionsPreview.symbol,
          strategy: optionsPreview.strategy,
          qty: optionsPreview.qty,
          quoteToken: optionsPreview.quoteToken,
          manualOverride: optionsPreview.manualTestOverride === true
        })
      });
      const data = await response.json();
      if (!data?.result) throw new Error(data?.error || 'Options execution response is incomplete');
      setOptionsExecutionResult(data.result);
      if (data.success === true && data.result.success === true) {
        setOptionsPreview(null);
        await load();
      } else {
        setError(data.error || data.result.reason || 'Options execution did not complete. Check Testnet orders before retrying.');
      }
    } catch (e) {
      setError(e.message || 'Options execution failed. Reconcile Testnet orders before retrying.');
    } finally {
      setOptionsBusy(false);
    }
  };

  const estopReleaseCountdown = Math.max(
    0,
    Math.ceil((estopReleaseCountdownEndsAt - clock) / 1000)
  );
  const requestEmergencyStopChange = async () => {
    if (!emergencyStopKnown) {
      setError('Emergency Stop state is unavailable from the database. The control is disabled until it is verified.');
      return;
    }
    if (emergencyStopActive) {
      setBusy(true);
      setError('');
      try {
        const response = await fetch(apiUrl('/api/engine/toggle'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({ requestEmergencyStopRelease: true })
        });
        const data = await response.json();
        const availableAt = Number(data.emergencyStopReleaseAvailableAt);
        if (!response.ok || !data.success ||
            typeof data.emergencyStopReleaseToken !== 'string' ||
            !data.emergencyStopReleaseToken ||
            !Number.isFinite(availableAt)) {
          throw new Error(data.error || 'Could not start the E-STOP release safety challenge.');
        }
        setEstopReleaseVerified(false);
        setEstopReleaseToken(data.emergencyStopReleaseToken);
        setEstopReleaseCountdownEndsAt(availableAt);
        setShowEstopReleaseConfirmation(true);
      } catch (e) {
        setError(e.message || 'Could not start the E-STOP release safety challenge.');
      } finally {
        setBusy(false);
      }
      return;
    }
    void mutate({ emergencyStop: true });
  };
  const cancelEmergencyStopRelease = () => {
    setShowEstopReleaseConfirmation(false);
    setEstopReleaseVerified(false);
    setEstopReleaseToken('');
    setEstopReleaseCountdownEndsAt(0);
  };
  const confirmEmergencyStopRelease = async () => {
    if (!emergencyStopActive || estopReleaseCountdown > 0 ||
        !estopReleaseVerified || !estopReleaseToken) return;
    const saved = await mutate({
      emergencyStop: false,
      emergencyStopReleaseVerified: true,
      emergencyStopReleaseToken: estopReleaseToken
    });
    if (saved) {
      cancelEmergencyStopRelease();
    } else {
      // A server-side expiry/replay/validation failure requires a fresh challenge.
      setEstopReleaseToken('');
      setEstopReleaseVerified(false);
      setEstopReleaseCountdownEndsAt(0);
    }
  };

  const selected = useMemo(() => {
    const chosen = inspect || signals[0]?.symbol || '';
    const candidates = signals.filter(x => x.symbol === chosen);
    return candidates.find(x => x.strategy === 'MOMENTUM') || candidates[0] || null;
  }, [inspect, signals]);

  const selectedScalp = selected ? signals.find(x => x.symbol === selected.symbol && x.strategy === 'SCALPING') : null;
  const stale = !health?.tickFresh;
  const executionCoverage = state?.executionCoverage && typeof state.executionCoverage === 'object' && !Array.isArray(state.executionCoverage) ? state.executionCoverage : null;
  const dashboardRouteContext = resolveDashboardRouteContext({
    catalog: testnetProducts,
    executionMode: executionCoverage?.deltaExecutionMode || 'unknown',
    accountDataProtected,
    positions: accountDataProtected ? null : positions,
    openPositionCount: state?.deltaTestnetOpenPositionCount ?? null,
    now: clock
  });
  const routeSafetyBlocked = !dashboardRouteContext.routeDataVerified ||
    dashboardRouteContext.entrySafetyTrusted !== true;
  const routeSafetyReason = !dashboardRouteContext.catalogFresh
    ? 'Delta Testnet product catalog is unverified or stale'
    : !dashboardRouteContext.testnetModeConfirmed
      ? 'Worker execution mode is not confirmed as Testnet'
      : dashboardRouteContext.entrySafetyTrusted !== true
        ? 'Delta Testnet position data is locked or inconsistent'
        : null;
  const openPositionSymbols = selectOpenPositionSymbols(positions);

  return <div className="terminal">
    <header className="topbar">
      <div>
        <div className="brand">D <span>DEALDOST</span></div>
        <div className="sub">DELTA INDIA · PERPETUAL FUTURES COMMAND CENTER</div>
      </div>
      <div className="headerRight">
        <span>BUILD v2.0.20261015.01</span>
        <span>UTC {new Date(clock).toISOString().slice(11,19)}</span>
        <span>LOCAL {new Date(clock).toLocaleTimeString('en-IN')}</span>
        <b className="badge test">LIVE MARKET · SIGNAL ONLY</b>
        <b className="badge lock">LIVE LOCKED</b>
        <button className="action" disabled={busy || !state || accountDataProtected} onClick={() => mutate({ autoTrade: !settings.auto_trade })} aria-pressed={settings.auto_trade === true} title="Save Auto Trade to dd_settings and confirm the persisted value">
          {settings.auto_trade === true ? 'AUTO TRADE ON' : 'AUTO TRADE OFF'}
        </button>
        <button
          className={emergencyStopActive ? 'estop' : 'action'}
          disabled={busy || !state || accountDataProtected || !emergencyStopKnown}
          onClick={requestEmergencyStopChange}
          aria-pressed={emergencyStopActive}
          title={!emergencyStopKnown ? 'Emergency Stop state unavailable' : emergencyStopActive ? 'Emergency Stop active in dd_settings' : 'Emergency Stop released in dd_settings'}
        >
          {!emergencyStopKnown ? 'E-STOP STATE UNKNOWN' : emergencyStopActive ? 'RELEASE E-STOP' : 'EMERGENCY STOP'}
        </button>
      </div>
    </header>
    <div className="globalStatusBar" role="status" aria-label="Global system status">
      <span><i className={market?.length && !marketError ? 'statusDot live' : 'statusDot unknown'}/><b>DATA</b> {market?.length && !marketError ? 'LIVE' : 'UNKNOWN'}</span>
      <span><i className={executionCoverage?.deltaExecutionMode === 'testnet' ? 'statusDot live' : 'statusDot unknown'}/><b>EXECUTION</b> {executionCoverage?.deltaExecutionMode === 'testnet' ? 'DEMO' : 'LOCKED / UNKNOWN'}</span>
      <span><i className={emergencyStopKnown ? (emergencyStopActive ? 'statusDot dangerDot' : 'statusDot live') : 'statusDot unknown'}/><b>E-STOP</b> {!emergencyStopKnown ? 'UNKNOWN' : emergencyStopActive ? 'ON' : 'OFF'}</span>
      <span><b>ORDER ACK</b> {latestOrderLatencyMs === null ? 'PENDING TELEMETRY' : latestOrderLatencyMs.toFixed(0) + 'ms'}</span>
    </div>
    {stale ? <div className="danger">⚠ WORKER HEARTBEAT / MARKET TICK STALE FOR MORE THAN 3 MINUTES. NEW ENTRIES MUST BE TREATED AS BLOCKED.</div> : null}
    {error || marketError ? <div className="error">{error || marketError}</div> : null}
    <nav>{tabs.map(([id,label]) => <button key={id} className={tab === id ? 'active' : ''} onClick={() => setTab(id)}>{label}{id === 'live' ? ' 🔒' : ''}</button>)}</nav>
    {accountDataProtected ? <div className="danger">🔒 ACCOUNT DATA LOCKED — Enter ENGINE_SECRET in Settings to view private positions, closed trades, P&amp;L, rotation ledger, Grid state, and account-specific logs. Hidden data is not zero.</div> : null}

    {tab === 'dashboard' && <Dashboard market={market} settings={settings} health={health} positions={positions} accountDataProtected={accountDataProtected} signals={signals} activity={state?.activity || null} deltaTestnetOpenPositionCount={state?.deltaTestnetOpenPositionCount ?? null} deltaTestnetOrders={deltaTestnetOrders} deltaTestnetOrderCount={state?.deltaTestnetOrderCount ?? null} deltaTestnetClosedTodayCount={state?.deltaTestnetClosedTodayCount ?? null} deltaTestnetClosedTodayPnl={state?.deltaTestnetClosedTodayPnl ?? null} deltaTestnetClosedTodayPnlComplete={state?.deltaTestnetClosedTodayPnlComplete === true} executionCoverage={executionCoverage} routeContext={dashboardRouteContext} onInspect={setInspect} inspect={selected} logs={logs} latestOrderLatencyMs={latestOrderLatencyMs ?? null} latestOrderSlippageBps={latestOrderSlippageBps ?? null} orderTelemetry={Array.isArray(orderTelemetry) ? orderTelemetry : []} />}
    {tab === 'rotation' && <Rotation ledger={rotationLedger} accountDataProtected={accountDataProtected} ledgerComplete={rotationLedgerComplete} ledgerRowCount={state?.ledgerRowCount ?? null} fillSyncState={state?.deltaTestnetFillSyncState || null} fillCount={state?.deltaTestnetFillCount ?? null} />}
    {tab === 'momentum' && <EngineView engine="MOMENTUM" signals={signals} entrySafetyBlocked={routeSafetyBlocked} entrySafetyReason={routeSafetyReason} openPositionSymbols={openPositionSymbols} />}
    {tab === 'momentum-history' && <TradeHistory trades={trades.filter(t => t.strategy === 'MOMENTUM')} title="Momentum History" strategy="MOMENTUM" accountDataProtected={accountDataProtected} tradesComplete={tradeHistoryComplete} />}
    {tab === 'scalping' && <EngineView engine="SCALPING" signals={signals} entrySafetyBlocked={routeSafetyBlocked} entrySafetyReason={routeSafetyReason} openPositionSymbols={openPositionSymbols} />}
    {tab === 'grid' && <GridStrategy settings={settings} market={market} busy={busy} mutate={mutate} accountDataProtected={accountDataProtected} gridEntrySafety={executionCoverage?.gridEntrySafety || null} executionMode={executionCoverage?.deltaExecutionMode || 'disabled'} testnetDiagnostics={executionCoverage?.gridTestnetDiagnostics || null} apiGridExecutionAllowed={executionCoverage?.gridExecutionAllowed === true} apiGridTrailingEnvironmentEnabled={executionCoverage?.gridTrailingEnvironmentEnabled === true} workerGridAutoRangeEnvironmentEnabled={executionCoverage?.workerGridAutoRangeEnvironmentEnabled ?? null} workerGridAutoRangeHeartbeatFresh={executionCoverage?.workerGridAutoRangeHeartbeatFresh === true} apiGridSymbols={executionCoverage?.gridRequestedSymbolPool || executionCoverage?.gridSymbols || []} apiGridRejectedPoolSymbols={executionCoverage?.gridRejectedPoolSymbols || []} apiGridMaxConcurrentSymbols={executionCoverage?.gridMaxConcurrentSymbols ?? 2} />}
    {tab === 'options-trade-history' && <OptionsTradeHistory positions={optionsTradePositions} orders={optionsTradeOrders} accountDataProtected={accountDataProtected} complete={state?.optionsTradeHistoryComplete === true} />}
    {tab === 'options' && <OptionsView settings={settings} optionCache={optionCache} executionCoverage={state?.executionCoverage || null} apiHealth={health} accountDataProtected={accountDataProtected} optionsBusy={optionsBusy} onPreview={requestOptionsPreview} />}
    {tab === 'scalp-history' && <TradeHistory trades={trades.filter(t => t.strategy === 'SCALPING')} title="Scalping History" strategy="SCALPING" accountDataProtected={accountDataProtected} tradesComplete={tradeHistoryComplete} />}
    {tab === 'positions' && <Positions rows={positions} accountDataProtected={accountDataProtected} />}
    {tab === 'delta-testnet-positions' && <DeltaTestnetPositions rows={state?.deltaTestnetPositions || []} accountDataProtected={accountDataProtected} mode={executionCoverage?.deltaExecutionMode || 'disabled'} />}
    {tab === 'trade-history' && <TradeHistory trades={trades} title="Trade History · Delta Testnet Ledger" accountDataProtected={accountDataProtected} tradesComplete={tradeHistoryComplete} />}
    {tab === 'pnl' && <PNL trades={trades} settings={settings} accountDataProtected={accountDataProtected} tradesComplete={tradeHistoryComplete} tradeRowCount={state?.deltaTestnetTradeRowCount ?? null} fillSyncState={state?.deltaTestnetFillSyncState || null} fillCount={state?.deltaTestnetFillCount ?? null} walletSyncState={state?.deltaTestnetWalletTransactionSyncState || null} walletTransactionCount={state?.deltaTestnetWalletTransactionCount ?? null} />}
    {tab === 'paper' && <Panel title="Paper Trading"><div className="lockedText">Scanner is signal-only. Paper execution is not enabled. Direct orders are restricted to Delta Exchange Testnet.</div></Panel>}
    {tab === 'testnet' && <Testnet settings={settings} health={health} currentOpenPositionCount={state?.deltaTestnetOpenPositionCount ?? null} accountDataProtected={accountDataProtected} />}
    {tab === 'live' && <Panel title="Live Trading"><div className="liveLock">🔒 DIRECT DELTA EXECUTION LOCKED<br/><small>Direct production/live Delta orders are hard-locked. Only Delta Exchange Testnet execution is allowed.</small></div></Panel>}
    {tab === 'analytics' && <Analytics trades={trades} accountDataProtected={accountDataProtected} tradesComplete={tradeHistoryComplete} tradeRowCount={state?.deltaTestnetTradeRowCount ?? null} />}
    {tab === 'settings' && <Settings settings={settings} currentOpenPositions={state?.deltaTestnetOpenPositionCount ?? null} secret={secret} setSecret={v => { secretRef.current = v; setSecret(v); }} busy={busy} mutate={mutate} onUnlock={unlockSession} onLock={lockSession} authenticated={state?.accountDataProtected === false} />}
    <footer>Delta Exchange India · public market feed · direct execution is Testnet-only when enabled · live orders hard-locked</footer>
    {optionsPreview ? <div className="confirmOverlay">
      <div className="confirmDialog" role="dialog" aria-modal="true" aria-labelledby="optionsConfirmTitle">
        <h3 id="optionsConfirmTitle">Confirm Options Trade · Delta Testnet</h3>
        <p><b>{optionsPreview.side} {optionsPreview.qty} · {optionsPreview.symbol}</b></p>
        {optionsPreview.manualTestOverride === true ? <p role="alert" className="warn">TEST OVERRIDE: Stage/analysis readiness, IV rank/percentile/regime and OI/volume quality checks are log-only for this fresh cached contract. Score ≥80, configured Delta/DTE bands, exact Testnet product and live quote, the 1.50% spread ceiling, verified balance, configured Options risk budget, the 0.5% hard maximum-loss cap, E-STOP, fresh tick, duplicate/position limits, and the SELL protective-hedge lifecycle still apply.</p> : null}
        <p>Limit premium: USD {Number(optionsPreview.premium).toFixed(8)}</p>
        {optionsPreview.hedgeSymbol ? <p>Protective BUY first: {optionsPreview.hedgeSymbol} at USD {Number(optionsPreview.hedgePremium).toFixed(8)}. The short leg is not submitted unless the protective leg is fully filled.</p> : null}
        <p>Maximum loss (including fee allowance): <b>USD {Number(optionsPreview.maxLossUsd).toFixed(6)}</b></p>
        <p>Permitted maximum: USD {Number(optionsPreview.maxAllowedLossUsd).toFixed(6)} · hard cap 0.5% of verified equity</p>
        <p>Testnet product ID: {optionsPreview.contractId}{optionsPreview.hedgeContractId ? ' · Hedge product ID: ' + optionsPreview.hedgeContractId : ''}</p>
        <p>Quote timestamp: {optionsPreview.cachedAt ? new Date(optionsPreview.cachedAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) : '—'} · confirmation token expires after 60 seconds.</p>
        {optionsPreview.executionAllowed === true
          ? <p role="status">Execution gate is enabled for Delta Testnet. Review the values before submitting.</p>
          : <p role="alert" className="warn">Execution remains LOCKED: {optionsPreview.executionLockReason || 'OPTIONS_EXECUTION_ALLOWED is false or Testnet profile is not confirmed.'}</p>}
        {optionsExecutionResult ? <p role="status">Last result: {optionsExecutionResult.state || 'UNKNOWN'} · {optionsExecutionResult.reason || 'See Testnet order and worker logs before any retry.'}</p> : null}
        <div className="confirmActions">
          <button className="action" type="button" disabled={optionsBusy} onClick={() => { setOptionsPreview(null); setOptionsExecutionResult(null); }}>Cancel</button>
          <button className="action" type="button" disabled={optionsBusy || optionsPreview.executionAllowed !== true || accountDataProtected} onClick={executeOptionsPreview}>{optionsBusy ? 'SUBMITTING…' : 'EXECUTE OPTIONS TRADE (TESTNET)'}</button>
        </div>
      </div>
    </div> : null}
    {showEstopReleaseConfirmation ? <div className="confirmOverlay">
      <div className="confirmDialog" role="dialog" aria-modal="true" aria-labelledby="estopReleaseTitle">
        <h3 id="estopReleaseTitle">Confirm E-STOP release</h3>
        <p>E-STOP is currently blocking new entries. Releasing it may allow new entries on a future scan cycle. Verify the exchange position state and worker health before continuing.</p>
        <p role="status" aria-live="polite">{estopReleaseCountdown > 0
          ? 'Safety countdown: ' + estopReleaseCountdown + ' second' + (estopReleaseCountdown === 1 ? '' : 's') + ' remaining.'
          : 'Countdown complete. Verify system state before release.'}</p>
        <label className="gridCheck">
          <input
            type="checkbox"
            checked={estopReleaseVerified}
            onChange={event => setEstopReleaseVerified(event.target.checked)}
            disabled={busy}
          />
          I have verified system state
        </label>
        <div className="confirmActions">
          <button className="action" type="button" onClick={cancelEmergencyStopRelease} disabled={busy}>Keep E-STOP Active</button>
          <button className="estop" type="button" onClick={confirmEmergencyStopRelease} disabled={busy || estopReleaseCountdown > 0 || !estopReleaseVerified || !estopReleaseToken}>Release E-STOP</button>
        </div>
      </div>
    </div> : null}
  </div>;
}

function DeltaTestnetPositions({ rows = [], accountDataProtected = false, mode = 'disabled' }) {
  const positions = Array.isArray(rows) ? rows : [];
  const fmtUsd = value => {
    const amount = safeNum(value);
    if (amount === null) return '—';
    const prefix = amount < 0 ? '-USD ' : 'USD ';
    return prefix + Math.abs(amount).toLocaleString('en-US', { maximumFractionDigits: 4 });
  };
  const timestamp = value => {
    if (!value) return '—';
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
  };
  return <Panel title="Delta Testnet Positions">
    <div className="muted" style={{ marginBottom: 10 }}>
      Private Delta Exchange Testnet position ledger · mode: {String(mode).toUpperCase()}.
    </div>
    {accountDataProtected
      ? <div className="danger">🔒 Testnet account data is locked. Enter ENGINE_SECRET in Settings to view these positions.</div>
      : positions.length === 0
        ? <div className="muted">No Delta Testnet position rows recorded yet.</div>
        : <div className="tablewrap"><table>
          <thead><tr>
            <th>Status</th><th>Symbol</th><th>Side</th><th>Qty</th><th>Entry</th><th>Mark</th>
            <th>Unrealized P&amp;L</th><th>Realized P&amp;L</th><th>Stop Loss</th><th>Take Profit</th>
            <th>Strategy</th><th>Opened (IST)</th><th>Closed (IST)</th><th>Order ID</th>
          </tr></thead>
          <tbody>{positions.map((row, index) => <tr key={String(row.id || row.order_id || row.symbol) + ':' + index}>
            <td><span className={'badge ' + (row.status === 'OPEN' ? 'test' : 'muted')} title={row.status === 'CLOSED_EXTERNALLY' ? 'Position was absent from the authoritative Delta Testnet snapshot. Exit price and realized P&L are not inferred.' : undefined}>{row.status === 'CLOSED_EXTERNALLY' ? 'CLOSED EXTERNALLY' : row.status || 'UNKNOWN'}</span></td>
            <td className="symbol">{row.symbol || '—'}</td>
            <td>{row.side || '—'}</td>
            <td>{safeNum(row.qty) === null ? '—' : safeNum(row.qty)}</td>
            <td>{price(row.entry_price)}</td>
            <td>{price(row.current_price)}</td>
            <td className={num(row.unrealized_pnl) > 0 ? 'up' : num(row.unrealized_pnl) < 0 ? 'down' : ''}>{fmtUsd(row.unrealized_pnl)}</td>
            <td className={num(row.realized_pnl) > 0 ? 'up' : num(row.realized_pnl) < 0 ? 'down' : ''}>{fmtUsd(row.realized_pnl)}</td>
            <td>{price(row.sl_price)}</td>
            <td>{price(row.tp_price)}</td>
            <td>{row.strategy || '—'}</td>
            <td>{timestamp(row.opened_at)}</td>
            <td>{timestamp(row.closed_at)}</td>
            <td className="mono">{row.order_id || '—'}</td>
          </tr>)}</tbody>
        </table></div>}
  </Panel>;
}

function Panel({ title, children }) {
  return <section className="panel"><div className="panelTitle"><h2>{title}</h2></div><div className="pad">{children}</div></section>;
}
function Card({ label, value, sub, title, tone = '' }) {
  const toneClass = tone === 'critical' ? ' card-critical' : tone === 'warning' ? ' card-warning' : '';
  return <div className={'card' + toneClass} title={title}><small>{label}</small><strong>{value}</strong><span>{sub}</span></div>;
}
function activityTimestamp(value) {
  const timestamp = Date.parse(value || '');
  return Number.isFinite(timestamp)
    ? new Date(timestamp).toLocaleString('en-IN', {
        timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short',
        hour: '2-digit', minute: '2-digit', hour12: true
      })
    : '—';
}
function Dashboard({ market, settings, health, positions, accountDataProtected = false, signals, activity = null, deltaTestnetOpenPositionCount = null, deltaTestnetOrders = [], deltaTestnetOrderCount = null, deltaTestnetClosedTodayCount = null, deltaTestnetClosedTodayPnl = null, deltaTestnetClosedTodayPnlComplete = false, executionCoverage = null, routeContext = null, onInspect, inspect, logs, latestOrderLatencyMs = null, latestOrderSlippageBps = null, orderTelemetry = [] }) {
  const deltaMode = String(executionCoverage?.deltaExecutionMode || '').trim().toLowerCase();
  const deltaModeEnabled = deltaMode === 'testnet';
  const deltaModeUnknown = !['testnet', 'disabled'].includes(deltaMode);
  const unavailableLabel = deltaModeUnknown ? 'WORKER MODE UNKNOWN' : 'NOT TESTNET';
  const modeSubtitle = deltaModeUnknown ? 'Waiting for a valid execution-mode heartbeat from the worker in Supabase' : 'Delta Testnet mode is not enabled in the latest worker heartbeat';
  const usd = value => { const n=safeNum(value); return n===null?'NO DATA':(n<0?'-':'')+'$'+Math.abs(n).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2}); };
  const terminal = new Set(['FILLED','CLOSED','CANCELLED','CANCELED','REJECTED','EXPIRED','FAILED','EXITED']);
  const orders = Array.isArray(deltaTestnetOrders)?deltaTestnetOrders:[];
  const orderCountKnown = deltaTestnetOrderCount!==null && deltaTestnetOrderCount!==undefined && Number(deltaTestnetOrderCount)===orders.length;
  const openOrders = orders.filter(o=>!terminal.has(String(o?.state||'').toUpperCase())).length;
  const positionCount = deltaTestnetOpenPositionCount===null||deltaTestnetOpenPositionCount===undefined?null:safeNum(deltaTestnetOpenPositionCount);
  const equityText = accountDataProtected?'LOCKED':!deltaModeEnabled?unavailableLabel:usd(settings.equity);
  const positionText = accountDataProtected?'LOCKED':!deltaModeEnabled?unavailableLabel:positionCount===null?'NO DATA':String(positionCount);
  const orderText = accountDataProtected?'LOCKED':!deltaModeEnabled?unavailableLabel:deltaTestnetOrderCount==null?'NO DATA':!orderCountKnown?'INCOMPLETE DATA':String(openOrders);
  const pnlText = accountDataProtected?'LOCKED':!deltaModeEnabled?unavailableLabel:deltaTestnetClosedTodayPnlComplete?usd(deltaTestnetClosedTodayPnl):deltaTestnetClosedTodayCount==null?'NO DATA':'INCOMPLETE DATA';
  const equitySub = accountDataProtected?'Unlock private dashboard data in Settings to view account balance':!deltaModeEnabled?modeSubtitle:'Available margin: '+usd(settings.available_balance)+' · authenticated worker account snapshot'+(settings.last_tick_at?' · updated '+new Date(settings.last_tick_at).toLocaleTimeString('en-IN',{timeZone:'Asia/Kolkata'}):' · waiting for first worker account snapshot');
  const posSub = accountDataProtected?'Unlock Settings to view positions':!deltaModeEnabled?modeSubtitle:'Delta Testnet exchange open-position count';
  const orderSub = accountDataProtected?'Unlock Settings to view orders':!deltaModeEnabled?modeSubtitle:!orderCountKnown?'Delta Testnet order ledger is incomplete':'Non-terminal Delta Testnet order ledger rows';
  const pnlSub = accountDataProtected?'Unlock Settings to view P&L':!deltaModeEnabled?modeSubtitle:deltaTestnetClosedTodayCount===0?'No Delta Testnet positions recorded as closed today (IST)':deltaTestnetClosedTodayPnlComplete?'Exchange-reported realized P&L across '+deltaTestnetClosedTodayCount+' closed position(s), before this dashboard’s separate fill-fee reconciliation':'Some exchange-reported realized-P&L rows are missing or the result is partial';
  const blocked = {};
  for(const s of signals||[]) for(const reason of String(s.blocked_reasons||'').split(' · ').filter(Boolean)) blocked[reason]=(blocked[reason]||0)+1;
  const top=Object.entries(blocked).sort((a,b)=>b[1]-a[1]).slice(0,3).map(x=>x[0]+' ('+x[1]+')').join(', ');
  const visibleSignals=selectVisibleSignalRows(market,signals,DEFAULT_VISIBLE_MARKET_LIMIT);
  const routedSymbolSet = new Set((routeContext?.routedSymbols || []).map(symbol => String(symbol || '').toUpperCase()));
  const isLiveOnlySignal = signal => routeContext?.routeDataVerified === true && !routedSymbolSet.has(String(signal?.symbol || '').toUpperCase());
  const [signalStageFilter, setSignalStageFilter] = useState('ALL');
  const stageFilteredSignals = visibleSignals.filter(signal => signalStageFilter !== 'LIVE_ONLY' || isLiveOnlySignal(signal));
  const visibleCoinCount=new Set(visibleSignals.map(s=>s.symbol)).size;
  const openSymbols=selectOpenPositionSymbols(positions);
  const dashboardReadiness = new Map(visibleSignals.map(signal => {
    const gateRows = buildRiskGovernorGates({
      selected: signal,
      health,
      settings,
      positions: accountDataProtected ? null : positions,
      pendingOrders: accountDataProtected ? null : deltaTestnetOrders,
      routedSymbols: routeContext?.routedSymbols || [],
      routeDataVerified: routeContext?.routeDataVerified === true,
      entrySafetyTrusted: routeContext?.entrySafetyTrusted === true
    });
    const failedGates = gateRows.filter(gate => gate.result !== 'PASS');
    return [signal.symbol + ':' + signal.strategy, {
      ready: gateRows.length > 0 && failedGates.length === 0,
      failedGates
    }];
  }));
  return <>
    <section className="cards"><Card label="DELTA TESTNET EQUITY" value={equityText} sub={equitySub}/><Card label="DELTA OPEN POSITIONS" value={positionText} sub={posSub}/><Card label="DELTA OPEN ORDERS" value={orderText} sub={orderSub}/><Card label="TODAY'S REALIZED P&L (EXCHANGE)" value={pnlText} sub={pnlSub}/></section>
    <Panel title="System Health · Live Diagnostics">
      <div className="healthGrid">
        <div><small>WORKER CPU</small><b className="muted">NOT EXPOSED</b><span>Hostless Worker CPU metrics are not available through the current heartbeat API</span></div>
        <div><small>API PROCESS CPU</small><b>{safeNum(health?.apiProcessCpuPercent) === null ? '—' : safeNum(health?.apiProcessCpuPercent).toFixed(1) + '%'}</b><span>Measured API process CPU · may exceed 100% on multi-core hosts</span></div>
        <div><small>DATABASE PING</small><b>{health?.databasePingMs == null ? '—' : Number(health.databasePingMs).toFixed(0) + 'ms'}</b><span className={health?.databaseHealthy === true ? 'up' : 'down'}>{health?.databaseHealthy === true ? 'Supabase reachable' : 'Database status unavailable'}</span></div>
        <div><small>DEMO API</small><b className={health?.exchangeHealthy === true ? 'up' : 'down'}>{health?.exchangeHealthy === true ? 'CONNECTED' : 'UNKNOWN / DOWN'}</b><span>Delta Testnet public health probe · {health?.exchangeProbeAt ? new Date(health.exchangeProbeAt).toLocaleTimeString('en-IN') : 'No verified probe'}</span></div>
        <div><small>LIVE MARKET FEED</small><b className={market?.length && !health?.error ? 'up' : 'down'}>{market?.length ? 'DATA LOADED' : 'NO DATA'}</b><span>{market?.length ? market.length + ' perpetual market rows in dashboard cache' : 'Awaiting public Live market snapshot'}</span></div>
        <div><small>LAST ORDER ACK</small><b>{latestOrderLatencyMs === null ? 'NO DATA' : latestOrderLatencyMs.toFixed(0) + 'ms'}</b><span>{orderTelemetry[0]?.source === 'signal_timestamp' ? 'Signal timestamp to Demo acknowledgement' : latestOrderLatencyMs === null ? 'Awaiting first telemetry-bearing order' : 'Submit start to Demo acknowledgement (signal timestamp unavailable)'}</span></div>
        <div><small>LAST VERIFIED SLIPPAGE</small><b>{latestOrderSlippageBps === null ? '—' : latestOrderSlippageBps.toFixed(1) + ' bps'}</b><span>Only available when a filled order has a reference price and average fill price</span></div>
      </div>
    </Panel>
    <Panel title="Last Signal · System Activity">
      <section className="cards">
        <Card label="LAST CONFIRMED SIGNAL" value={activity?.lastConfirmedSignalAvailable === false || !activity ? 'NO DATA' : activity.lastConfirmedSignalAt ? activityTimestamp(activity.lastConfirmedSignalAt) : 'None in last 24h'} sub="CONFIRMED + READY + normalized score ≥ 80 · IST"/>
        <Card label="LAST EXECUTED TRADE" value={accountDataProtected ? 'LOCKED' : activity?.lastExecutedTradeAvailable === true ? (activity.lastExecutedTradeAt ? activityTimestamp(activity.lastExecutedTradeAt) : 'None recorded') : 'NO DATA'} sub={accountDataProtected ? 'Unlock ENGINE_SECRET to view trade timestamps' : 'Most recent executed position opened_at · IST'}/>
        <Card label="TRADES TODAY · EXECUTED" value={accountDataProtected ? 'LOCKED' : activity?.executedTradesTodayCount == null ? 'NO DATA' : Number(activity.executedTradesTodayCount).toLocaleString('en-IN')} sub={accountDataProtected ? 'Unlock ENGINE_SECRET to view private trade counts' : 'Positions opened today (IST), including still-open trades'}/>
        <Card label="SIGNALS TODAY · GENERATED" value={activity?.signalsTodayCount == null ? 'NO DATA' : Number(activity.signalsTodayCount).toLocaleString('en-IN')} sub="Persisted dd_signals observations; history sampling/retention applies"/>
      </section>
      <div className="muted">Visibility only. The signal total is the exact count of stored history observations, not every repeated scan calculation; unchanged observations may be sampled and writes can pause under database storage safeguards.</div>
    </Panel>
    <Panel title={'Full Delta Market Scanner · '+(market?.length||0)+' live perpetuals · Signal Only'}><MarketTable market={market} signals={signals} openPositionSymbols={openSymbols}/></Panel>
    <section className="grid2"><RiskGovernor signals={signals} health={health} settings={settings} positions={accountDataProtected?null:positions} pendingOrders={accountDataProtected?null:deltaTestnetOrders} onInspect={onInspect} inspect={inspect} routedSymbols={routeContext?.routedSymbols || []} routeDataVerified={routeContext?.routeDataVerified === true} entrySafetyTrusted={routeContext?.entrySafetyTrusted === true}/>
      <Panel title={'Signal Stages · '+visibleCoinCount+' coins · WATCH → SETUP → CONFIRMED'}><div className="marketCount">Momentum and Scalping status for the same top {visibleCoinCount} coins shown in the market table. Symbols absent from a fresh, complete Testnet catalog remain visible as LIVE ONLY and are never entry-ready.</div>
        <div className="chips" role="group" aria-label="Signal stage filters"><button className={signalStageFilter === 'ALL' ? 'active' : 'action'} type="button" onClick={() => setSignalStageFilter('ALL')}>ALL</button><button className={signalStageFilter === 'LIVE_ONLY' ? 'active' : 'action'} type="button" onClick={() => setSignalStageFilter('LIVE_ONLY')}>LIVE ONLY</button></div>
        <div className="tablewrap"><table><thead><tr><th>COIN</th><th>ENG</th><th>STAGE</th><th>SIDE</th><th>SCORE</th><th>QTY</th><th>NOTIONAL</th><th>RISK</th><th>READY</th><th>WHY BLOCKED</th></tr></thead><tbody>
        {stageFilteredSignals.map(s => {
          const liveOnly = isLiveOnlySignal(s);
          const positionOpen = openSymbols.has(String(s.symbol || '').toUpperCase());
          const governor = dashboardReadiness.get(s.symbol + ':' + s.strategy);
          const ready = s.ready === true && governor?.ready === true && !positionOpen && !liveOnly;
          const governorReasons = (governor?.failedGates || []).map(gate =>
            gate.gate + ': ' + (gate.blockReason || gate.result)
          );
          const existingReasons = Array.isArray(s.gate_results)
            ? blockersDisplay(s.gate_results)
            : fmtReasons(s.blocked_reasons);
          const whyBlocked = liveOnly
            ? 'TESTNET ROUTE UNAVAILABLE'
            : s.snapshot_missing
            ? 'No signal snapshot available'
            : positionOpen
              ? 'Open Delta Testnet position detected; duplicate entry blocked'
              : [...new Set([...governorReasons, existingReasons === '—' ? '' : existingReasons].filter(Boolean))].join(' · ') || '—';
          return <tr key={s.symbol + ':' + s.strategy}>
            <td className="symbol">{s.symbol}{liveOnly ? <span className="statusTag">TESTNET ROUTE UNAVAILABLE</span> : null}</td>
            <td>{s.strategy === 'MOMENTUM' ? 'MOM' : 'SCALP'}</td>
            <td>{liveOnly ? <span className="statusTag">LIVE ONLY</span> : s.snapshot_missing ? 'WATCH · NO DATA' : s.stage}</td>
            <td className={s.side === 'BUY' ? 'up' : s.side === 'SELL' ? 'down' : 'muted'}>{s.side || '—'}</td>
            <td><b>{s.snapshot_missing ? '—' : safeNum(s.score) === null ? 'NO DATA' : safeNum(s.score).toFixed(0) + '/100'}</b></td>
            <td>{s.snapshot_missing ? '—' : fmtQty(s.qty_contracts)}</td>
            <td>{s.snapshot_missing ? '—' : money(s.notional)}</td>
            <td>{s.snapshot_missing ? '—' : money(s.risk_usd)}</td>
            <td className={s.snapshot_missing ? 'muted' : ready ? 'up' : 'down'}>{s.snapshot_missing ? '—' : ready ? 'YES' : 'NO'}</td>
            <td className="blocker" title={governorReasons.join('\n') || (Array.isArray(s.gate_results) ? s.gate_results.map(gateTooltip).join('\n') : 'Dashboard readiness requires every Risk Governor gate to PASS.')}>{whyBlocked}</td>
          </tr>;
        })}
        </tbody></table></div>
      </Panel>
    </section>
    <Panel title="Signal Mode"><div className="idle">SCANNER → DELTA EXCHANGE (TESTNET) <span>Direct orders are restricted to Delta India Testnet when TESTNET mode is enabled; production/live Delta orders remain hard-locked.</span></div></Panel>
    <Panel title="Idle Reason"><div className="idle">{idleFromSignals(signals)} <span>Top blocks: {top||'none recorded'}</span></div></Panel>
    <Panel title="Engine Log · last 200 lines">{accountDataProtected?<div className="lockedText">Private engine logs are hidden. Enter ENGINE_SECRET in Settings to view them.</div>:<Log rows={logs||[]}/>}</Panel>
    <div className="micro"><span className={health?.workerLeaseActive?'up':'down'}>Worker {health?.workerLeaseActive?'ONLINE':'OFFLINE'}</span><span>Last tick {settings.last_tick_at?new Date(settings.last_tick_at).toLocaleTimeString('en-IN'):'—'}</span><span>Time drift {health?.timeDriftMs==null?'—':Math.round(health.timeDriftMs)+' ms'}</span><span>Auto {settings.auto_trade?'ON':'OFF'}</span><span>Continuous {settings.continuous_mode?'ON':'OFF'}</span></div>
  </>;
}
function idleFromSignals(signals) {
  const c = {WATCH:0,SETUP:0,CONFIRMED:0};
  for (const s of signals) c[s.stage] = (c[s.stage] || 0) + 1;
  return 'Stages: WATCH ' + c.WATCH + ' · SETUP ' + c.SETUP + ' · CONFIRMED ' + c.CONFIRMED;
}
function fmtReasons(v) {
  if (Array.isArray(v)) return v.join(' · ');
  if (!v) return '—';
  return String(v);
}
function formatUnderlying(value) {
  const symbol = String(value || '').toUpperCase().replace(/USD$/, '');
  if (symbol === 'XAUT') return 'GOLD (XAUT)';
  return symbol || '—';
}
function fmtQty(v) {
  return num(v) === 0 ? '—' : num(v).toLocaleString('en-IN', { maximumFractionDigits: 0 });
}

function MarketTable({ market, signals, openPositionSymbols = new Set() }) {
  const visibleMarket = selectVisibleMarketRows(market, DEFAULT_VISIBLE_MARKET_LIMIT);
  const map = new Map();
  for (const signal of Array.isArray(signals) ? signals : []) {
    if (!signal?.symbol) continue;
    if (!map.has(signal.symbol)) map.set(signal.symbol, {});
    map.get(signal.symbol)[signal.strategy] = signal;
  }
  const marketRows = Array.isArray(market) ? market : [];
  return <><div className="marketCount">Showing {visibleMarket.length} of {marketRows.length} instruments · sorted by 24h turnover · full background scanner remains active.</div><div className="tablewrap"><table><thead><tr><th>#</th><th>COIN</th><th>PRICE</th><th>24H %</th><th>TURNOVER</th><th>VOL SPIKE</th><th>MOM</th><th>SCALP</th><th>TREND</th><th>SUPPORT</th><th>RESIST.</th><th>SIGNAL</th><th>POSITION</th></tr></thead><tbody>{visibleMarket.map((marketRow,i) => {
    const x = map.get(marketRow.symbol) || {};
    const best = [x.MOMENTUM,x.SCALPING].filter(Boolean).sort((a,b) => num(b.score)-num(a.score))[0];
    const hasOpenPosition = openPositionSymbols instanceof Set && openPositionSymbols.has(String(marketRow.symbol || '').toUpperCase());
    return <tr key={marketRow.symbol}><td>{i+1}</td><td className="symbol">{marketRow.symbol}</td><td>{price(marketRow.mark_price || marketRow.close)}</td><td className={safeNum(marketRow.ltp_change_24h) === null ? 'muted' : safeNum(marketRow.ltp_change_24h) >= 0 ? 'up' : 'down'}>{pct(marketRow.ltp_change_24h)}</td><td>{money(marketRow.turnover_usd)}</td><td>{fmtMultiplier(best?.volume_spike)}</td><td><span className={x.MOMENTUM?.side==='BUY'?'up':x.MOMENTUM?.side==='SELL'?'down':''}>{x.MOMENTUM ? (safeNum(x.MOMENTUM.score) === null ? 'NO DATA' : safeNum(x.MOMENTUM.score).toFixed(0)) + ' ' + (x.MOMENTUM.side || '') : '—'}</span></td><td><span className={x.SCALPING?.side==='BUY'?'up':x.SCALPING?.side==='SELL'?'down':''}>{x.SCALPING ? (safeNum(x.SCALPING.score) === null ? 'NO DATA' : safeNum(x.SCALPING.score).toFixed(0)) + ' ' + (x.SCALPING.side || '') : '—'}</span></td><td>{best?.trend || '—'} / {best?.confirm_trend || '—'}</td><td>{price(best?.support)}</td><td>{price(best?.resistance)}</td><td><b className={best?.stage==='CONFIRMED'?'up':best?.stage==='SETUP'?'warn':'muted'}>{best?.stage || 'WATCH'}</b></td><td><span className={hasOpenPosition?'warn':'muted'} title={hasOpenPosition?'An open Delta Testnet position exists for this symbol.':'No open Delta Testnet position detected.'}>{hasOpenPosition?'OPEN':'—'}</span></td></tr>;
  })}</tbody></table></div></>;
}

function RiskGovernor({ signals, health, settings = {}, positions, pendingOrders = null, onInspect, inspect, scoreMin = 80, routedSymbols = [], routeDataVerified = false, entrySafetyTrusted = null }) {
  const selected = inspect;
  if (!selected) return <Panel title="Risk Governor"><div className="lockedText">No signal selected yet.</div></Panel>;
  const gates = buildRiskGovernorGates({
    selected,
    health,
    positions,
    routedSymbols,
    routeDataVerified,
    entrySafetyTrusted,
    scoreMin,
    settings,
    pendingOrders
  });
  const normalizedDiagnostic = buildNormalizedScoreDiagnostic(selected);
  const formatScore = value => value === null ? '—' : value.toFixed(2);
  return <Panel title="Risk Governor · Evidence-Based Status">
    <div className="inspectRow"><label>Inspect coin<select value={selected.symbol} onChange={e => onInspect(e.target.value)}>{[...new Set(signals.map(x=>x.symbol))].slice(0,50).map(x => <option key={x}>{x}</option>)}</select></label><span>{selected.strategy} · {selected.side || 'NO SIDE'} · {safeNum(selected.score) === null ? 'NO SCORE DATA' : safeNum(selected.score).toFixed(0) + '/100'}</span></div>
    <div className="lockedText">PASS means the required observation is available and meets the displayed test. UNKNOWN means this view lacks enough evidence; UNKNOWN must not be treated as a pass.</div>
    <div className="gates">{gates.map(gate => <div key={gate.gate}>
      <b className={gate.result === 'PASS' ? 'pass' : gate.result === 'BLOCK' ? 'block' : 'unknown'}>{gate.result}</b>
      <span>{gate.gate}</span>
      <em title={gateTooltip(gate)}>{gateTooltip(gate).replace(gate.gate + ': ', '')}</em>
    </div>)}
      <div>
        <b className={normalizedDiagnostic.status === 'PASS' ? 'pass' : normalizedDiagnostic.status === 'BLOCK' ? 'block' : normalizedDiagnostic.status === 'WARN' ? 'warn' : 'unknown'}>{normalizedDiagnostic.status}</b>
        <span>Normalized Score</span>
        <em title={normalizedDiagnostic.reason}>Original: {formatScore(normalizedDiagnostic.originalScore)} · Normalized: {formatScore(normalizedDiagnostic.normalizedScore)} · {normalizedDiagnostic.reason}</em>
      </div>
    </div>
    <div className="lockedText">Diagnostic only — does not gate live orders.</div>
  </Panel>;
}

function EngineView({ engine, signals, entrySafetyBlocked = false, entrySafetyReason = null, openPositionSymbols = new Set() }) {
  const preferenceKey = showAllPreferenceKey(engine);
  const [showAllSignals, setShowAllSignals] = useState(() => {
    try {
      return readShowAllPreference(window.localStorage, preferenceKey);
    } catch {
      return false;
    }
  });
  useEffect(() => {
    try {
      writeShowAllPreference(window.localStorage, preferenceKey, showAllSignals);
    } catch {
      // Private browsing/storage restrictions must not break the signal table.
    }
  }, [preferenceKey, showAllSignals]);

  const rows = signals
    .filter(x => x.strategy === engine && passesScoreFilter(x, showAllSignals, 80))
    .sort((a, b) => (visibleScoreFrom(b) ?? -Infinity) - (visibleScoreFrom(a) ?? -Infinity));
  return <Panel title={engine + ' · Closed-Candle Signal Engine'}>{entrySafetyBlocked ? <div className="danger">NEW ENTRIES BLOCKED — {entrySafetyReason || 'Delta Testnet position snapshot is not verified'}.</div> : null}<div className="marketCount">Showing {showAllSignals ? 'all signals' : 'signals with normalized score ≥80'}. Rows without a normalized score are excluded unless Show all is enabled. Original score is diagnostic only; hover to compare both.<label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', marginLeft: '12px', cursor: 'pointer' }}><input type="checkbox" checked={showAllSignals} onChange={event => setShowAllSignals(event.target.checked)} /> Show all signals</label></div><div className="tablewrap"><table><thead><tr><th>COIN</th><th>STAGE</th><th>SIDE</th><th>SCORE</th><th>RSI</th><th>VOL</th><th>EMA21</th><th>ATR</th><th>SL</th><th>TP1</th><th>TP</th><th>QTY</th><th>RISK</th><th>BLOCKED / GATES</th></tr></thead><tbody>{rows.map(x => {
    const hasGateResults = Array.isArray(x.gate_results);
    const positionOpen = openPositionSymbols.has(String(x.symbol || '').toUpperCase());
    const safetyReason = entrySafetyBlocked ? 'Delta Testnet entry safety blocked: ' + (entrySafetyReason || 'snapshot not verified') : positionOpen ? 'Open position detected; duplicate entry blocked' : '';
    const rowReasons = [hasGateResults ? blockersDisplay(x.gate_results) : fmtReasons(x.blocked_reasons), safetyReason].filter(value => value && value !== '—').join(' · ') || '—';
    const normalizedScore = normalizedScoreFrom(x);
    const shownScore = visibleScoreFrom(x);
    const scoreTooltip = normalizedScoreTooltip(x);
    return <tr key={x.symbol}>
      <td className="symbol">{x.symbol}</td>
      <td>{x.stage || '—'}</td>
      <td className={x.side==='BUY'?'up':x.side==='SELL'?'down':''}>{x.side || '—'}</td>
      <td title={scoreTooltip}><b>{shownScore === null ? 'NO DATA' : shownScore.toFixed(2)}</b>{shownScore === null ? '' : '/100'}</td>
      <td>{fmtRsi(x.rsi)}</td>
      <td>{fmtMultiplier(x.volume_spike)}</td>
      <td>{fmtRawPrice(x.ema21)}</td>
      <td>{fmtRawPrice(x.atr_5m)}</td>
      <td>{fmtRawPrice(x.stop_price)}</td>
      <td>{fmtRawPrice(x.tp1_price)}</td>
      <td>{fmtRawPrice(x.tp_price)}</td>
      <td>{fmtQty(x.qty_contracts)}</td>
      <td>{safeNum(x.risk_usd) === null ? '—' : money(x.risk_usd)}</td>
      <td className={safetyReason ? 'blocker' : 'muted'} title={(hasGateResults ? x.gate_results.map(gateTooltip).join('\n') : 'Structured gate results are not supplied by the current worker; showing existing block reasons.') + (safetyReason ? '\n' + safetyReason : '')}>{rowReasons}</td>
    </tr>;
  })}{!rows.length ? <tr><td colSpan={14}>{showAllSignals ? 'No signal rows are available for this engine.' : 'No signals have a normalized score or original-score fallback ≥80. Signals without either score cannot pass this filter.'}</td></tr> : null}</tbody></table></div></Panel>;
}

function OptionsView({
  settings, optionCache = [], executionCoverage = null, apiHealth = null,
  accountDataProtected = false, optionsBusy = false, onPreview = () => {}
}) {
  const sourceRows = selectCurrentOptionsCacheRows(optionCache);
  const freshness = assessOptionsCacheFreshness(sourceRows);
  const rows = (freshness.fresh ? [...sourceRows] : []).sort((a,b) => num(b.score) - num(a.score));
  const ageMinutes = freshness.ageMs === null ? null : Math.max(0, Math.floor(freshness.ageMs / 60000));
  const capturedAt = freshness.newestAt
    ? new Date(freshness.newestAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) : null;
  const oldestCapturedAt = freshness.oldestAt
    ? new Date(freshness.oldestAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) : null;
  const freshnessMessage = freshness.status === 'STALE'
    ? 'The oldest cached option row is ' + (ageMinutes >= 60 ? (ageMinutes / 60).toFixed(1) + ' hours old' : ageMinutes + ' minutes old') + '; the entire mixed-age batch is hidden even if newer rows exist.'
    : freshness.status === 'UNKNOWN_TIMESTAMP'
      ? 'Candidate timestamps are missing or invalid; cached rows are hidden because freshness cannot be verified.'
      : freshness.status === 'FUTURE_TIMESTAMP'
        ? 'Candidate timestamps are in the future; cached rows are hidden until the source clock is verified.'
        : freshness.status === 'UNKNOWN_TIME'
          ? 'Dashboard time is unavailable; cached rows are hidden until freshness can be verified.'
          : freshness.status === 'NO_DATA' ? 'No current option candidate snapshot is available.' : '';
  const buys = rows.filter(x => x.strategy === 'OPTIONS_BUY');
  const sells = rows.filter(x => x.strategy === 'OPTIONS_SELL');
  const testnetMode = executionCoverage?.deltaExecutionMode === 'testnet';
  const optionsDiagnostics = executionCoverage?.optionsTestnetDiagnostics || null;
  const optionsExecutionGate = apiHealth?.optionsExecutionGate || null;
  const optionsManualTestOverride = apiHealth?.optionsManualTestOverride || null;
  const optionsAutoTrigger = apiHealth?.optionsAutoTrigger || null;
  const optionsAutoTriggerFresh = optionsAutoTrigger?.heartbeatFresh === true;
  const optionsAutoTriggerEnabled = optionsAutoTriggerFresh && optionsAutoTrigger?.enabled === true;
  const optionsAutoTriggerStatus = typeof optionsAutoTrigger?.status === 'string' ? optionsAutoTrigger.status : 'UNKNOWN';
  const optionsAutoTriggerReadyStatus = ['READY', 'CANDIDATE_READY'].includes(optionsAutoTriggerStatus);
  const optionsAutoTriggerBlocked = optionsAutoTriggerStatus.startsWith('BLOCKED') ||
    ['ERROR', 'EXECUTION_ERROR'].includes(optionsAutoTriggerStatus);
  const optionsAutomaticExecutionEnabled = optionsAutoTriggerEnabled && optionsAutoTrigger?.executionAutoEnabled === true;
  const optionsAutoTriggerReady = testnetMode &&
    settings.auto_trade === true && settings.emergency_stop === false &&
    optionsAutoTriggerEnabled && optionsAutoTrigger?.executionAutoEnabled === false &&
    optionsAutoTrigger?.mode === 'PREVIEW_ONLY' && optionsAutoTriggerReadyStatus;
  const manualOverrideAllowed = isManualOverrideAllowed(apiHealth);
  const optionsEngineStatus = !testnetMode ? 'ANALYSIS ONLY'
    : !optionsAutoTriggerFresh ? 'AUTO-TRIGGER HEARTBEAT STALE'
      : !optionsAutoTriggerEnabled ? 'AUTO-TRIGGER DISABLED'
        : optionsAutomaticExecutionEnabled ? 'OPTIONS AUTO-SUBMIT ENABLED (TESTNET)'
          : optionsAutoTrigger?.executionAutoEnabled === false && optionsAutoTrigger?.mode === 'PREVIEW_ONLY'
            ? optionsAutoTriggerReady ? 'AUTO-TRIGGER READY (PREVIEW ONLY)'
              : optionsAutoTriggerBlocked ? 'PREVIEW POLLER BLOCKED' : 'PREVIEW POLLER ACTIVE'
            : 'EXECUTION MODE UNKNOWN';
  const diagnosticRefreshAt = optionsDiagnostics?.updatedAt
    ? new Date(optionsDiagnostics.updatedAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) : null;
  const productCounts = optionsDiagnostics?.productCountsByUnderlying || {};
  const quoteCounts = optionsDiagnostics?.quoteCountsByUnderlying || {};
  const underlyingCounts = ['BTC', 'ETH', 'XAUT']
    .map(asset => asset + ' products ' + (productCounts[asset] ?? '—') + ' / quotes ' + (quoteCounts[asset] ?? '—'))
    .join(' · ');
  const missingUnderlyings = Array.isArray(optionsDiagnostics?.missingUnderlyings) ? optionsDiagnostics.missingUnderlyings : [];
  const optionsEngineDetail = !testnetMode
    ? 'Options order routing is restricted to Delta Testnet.'
    : !optionsAutoTriggerFresh
      ? 'No Options Auto-Trigger heartbeat is fresh within the 150-second health window. A live Futures scan or lease does not prove that the Options poller started.'
      : !optionsAutoTriggerEnabled
        ? 'The latest Worker heartbeat reports enabled=false. AUTO_EXECUTE_OPTIONS must be true in the Hostless Worker environment; this flag is sampled when the Worker starts.'
        : optionsAutomaticExecutionEnabled
          ? 'Effective Options auto-submit is ON (' + optionsAutoTrigger.mode + '). The Worker may submit Delta Testnet Options orders without an in-dashboard confirmation when candidate, account, E-STOP, quote and API risk gates all pass. FULL_AUTO_EXECUTE=' + String(optionsAutoTrigger.fullAutoExecute) + '; OPTIONS_DEMO_AUTO_EXECUTE=' + String(optionsAutoTrigger.optionsDemoAutoExecuteEnabled) + '. Latest poller status: ' + optionsAutoTriggerStatus + '.'
          : optionsAutoTrigger?.executionAutoEnabled === false && optionsAutoTrigger?.mode === 'PREVIEW_ONLY'
            ? optionsAutoTriggerReady
              ? 'The fresh Worker heartbeat confirms effective preview-only mode. It polls candidates every 60 seconds and obtains a read-only quote token; you must still review and execute manually. The Worker does not submit orders.'
              : 'Effective Options auto-submit is OFF (PREVIEW_ONLY). The Worker cannot submit Options orders automatically; the preview poller is not currently in a ready state. Latest poller status: ' + optionsAutoTriggerStatus + '.'
            : 'The heartbeat is fresh, but effective executionAutoEnabled was not reported. Execution mode is unknown; do not treat the Options worker as verified preview-only or automated.';
  const optionsAutomationBanner = !testnetMode
    ? '⚠ OPTIONS EXECUTION · DELTA TESTNET ONLY'
    : !optionsAutoTriggerFresh
      ? '⚠ OPTIONS AUTO-TRIGGER STATUS UNKNOWN · NO FRESH HEARTBEAT'
      : !optionsAutoTriggerEnabled
        ? '⚠ OPTIONS AUTO-TRIGGER DISABLED · MANUAL CONFIRMATION ONLY'
        : optionsAutomaticExecutionEnabled
          ? '⚠ OPTIONS AUTO-SUBMIT ENABLED · TESTNET ORDERS MAY BE SUBMITTED AUTOMATICALLY'
          : optionsAutoTrigger?.executionAutoEnabled === false && optionsAutoTrigger?.mode === 'PREVIEW_ONLY'
            ? '⚠ OPTIONS TESTNET ROUTE · MANUAL CONFIRMATION ONLY'
            : '⚠ OPTIONS EXECUTION MODE UNKNOWN · MANUAL CONFIRMATION REQUIRED';
  const buyMinDelta = safeNum(settings.options_buy_min_delta) || 0.45;
  const buyMaxDelta = safeNum(settings.options_buy_max_delta) || 0.65;
  const sellMinDelta = safeNum(settings.options_sell_min_delta) || 0.20;
  const sellMaxDelta = safeNum(settings.options_sell_max_delta) || 0.35;
  const dteMin = safeNum(settings.options_min_days_to_expiry) ?? 2;
  const dteMax = safeNum(settings.options_max_days_to_expiry) ?? 14;
  const actionDisabled = !testnetMode || !freshness.fresh || accountDataProtected || optionsBusy;
  return <>
    <section className="cards">
      <Card label="OPTIONS ENGINE" value={optionsEngineStatus} sub={optionsEngineDetail}/>
      <Card label="OPTIONS DATA" value={freshness.status.replaceAll('_', ' ')} sub={freshness.fresh
        ? (capturedAt ? 'Fresh candidate snapshot · ' + capturedAt : 'Fresh timestamped analysis data')
        : (oldestCapturedAt ? 'Oldest cached row · ' + oldestCapturedAt + (capturedAt && capturedAt !== oldestCapturedAt ? ' · newest row · ' + capturedAt : '') : 'Timestamped analysis data required')}/>
      <Card label="BUY CANDIDATES" value={buys.length} sub={freshness.fresh ? 'Delta target ' + buyMinDelta.toFixed(2) + '–' + buyMaxDelta.toFixed(2) : 'Hidden until a fresh snapshot is available'}/>
      <Card label="SELL CANDIDATES" value={sells.length} sub={freshness.fresh ? 'Delta target ' + sellMinDelta.toFixed(2) + '–' + sellMaxDelta.toFixed(2) + ' · spread only' : 'Hidden until a fresh snapshot is available'}/>
      <Card label="OPTIONS ROUTE CONFIG" value={executionCoverage?.optionsRouteConfigured === true ? 'CONFIGURED' : 'NOT CONFIGURED'} sub="Route configuration does not unlock Options execution"/>
    </section>
    {!freshness.fresh ? <div className="lockedText" role="status">
      <b className="warn">⚠ OPTIONS SNAPSHOT {freshness.status.replaceAll('_', ' ')} — CANDIDATES HIDDEN</b>
      <p>{freshnessMessage}</p>
      {oldestCapturedAt ? <p>Oldest cached row: {oldestCapturedAt} IST · age about {ageMinutes >= 60 ? (ageMinutes / 60).toFixed(1) + ' hours' : ageMinutes + ' minutes'}.</p> : null}
      {capturedAt && capturedAt !== oldestCapturedAt ? <p>Newest cached row: {capturedAt} IST. Newer rows do not make an older mixed batch trustworthy.</p> : null}
      <p className="muted">Fresh option quotes and Greeks must be independently verified before reviewing candidates.</p>
    </div> : null}
    <div className="lockedText">
      <b className="warn">{optionsAutomationBanner}</b>
      <p>{optionsEngineDetail} The API re-resolves the Testnet product ID and quote, checks current equity and the 0.5% maximum-loss ceiling, and enforces its risk gates. A SELL spread submits the protective BUY first and will not submit the short leg until that BUY is fully filled.</p>
      <p className={optionsExecutionGate?.allowed === true ? 'up' : 'warn'} role="status">
        {optionsExecutionGate?.allowed === true
          ? 'API Options execution gate: ENABLED for Delta Testnet. Candidate analysis, account checks, Worker safety checks and fresh quote validation still apply; Preview does not submit an order.'
          : optionsExecutionGate?.allowed === false
            ? 'API Options execution gate: LOCKED — ' + (optionsExecutionGate.reason || 'Testnet execution configuration is incomplete.')
            : 'API Options execution gate: STATUS UNKNOWN — /api/health has not confirmed allowed=true; final confirmation must remain disabled.'}
        {' '}Production/live order routing is not supported.
      </p>
      {manualOverrideAllowed ? <p className="warn" role="status"><b>TEST-ONLY MANUAL OVERRIDE ENABLED.</b> TEST EXECUTE makes stage/analysis readiness, IV rank/percentile/regime and OI/volume quality checks log-only. Score ≥80, configured Delta/DTE bands, live Testnet product/quote and 1.50% spread ceiling, verified account balance, risk budgets, the 0.5% hard loss cap, E-STOP, duplicate/position caps and the protected SELL hedge remain mandatory. Turn ALLOW_MANUAL_OVERRIDE_FOR_TEST off immediately after the planned test.</p> : null}
    </div>
    <Panel title="Options BUY · Testnet Candidate Review">
      <OptionTable rows={buys} type="BUY" deltaMin={buyMinDelta} deltaMax={buyMaxDelta}
        dteMin={dteMin} dteMax={dteMax} manualOverrideAllowed={manualOverrideAllowed}
        actionDisabled={actionDisabled} onPreview={onPreview}
        emptyMessage={freshness.fresh ? 'No option BUY candidates for the latest snapshot.' : 'Stale or unverified candidates are hidden.'}/>
    </Panel>
    <Panel title="Options SELL · Defined-Risk Spread Review">
      <OptionTable rows={sells} type="SELL" deltaMin={sellMinDelta} deltaMax={sellMaxDelta}
        dteMin={dteMin} dteMax={dteMax} manualOverrideAllowed={manualOverrideAllowed}
        actionDisabled={actionDisabled} onPreview={onPreview}
        emptyMessage={freshness.fresh ? 'No option SELL candidates for the latest snapshot.' : 'Stale or unverified candidates are hidden.'}/>
    </Panel>
  </>;
}

function OptionTable({
  rows, type, deltaMin, deltaMax, dteMin = 2, dteMax = 14,
  manualOverrideAllowed = false, actionDisabled = true, onPreview = () => {},
  emptyMessage = 'No option candidates returned for the current market snapshot.'
}) {
  const hasSellRiskColumns = type === 'SELL';
  const columnCount = hasSellRiskColumns ? 22 : 20;
  return <div className="tablewrap"><table><thead><tr>
    <th>TIME</th><th>UNDERLYING</th><th>CONTRACT</th><th>TYPE</th><th>STRIKE</th><th>DTE</th><th>Δ</th><th>DELTA RANGE CHECK</th><th>BID</th><th>ASK</th><th>SPREAD</th><th>IV RANK</th><th>IV PERCENTILE</th><th>REGIME</th><th>OI</th><th>VOL</th><th>SCORE</th><th>STAGE</th>{hasSellRiskColumns ? <><th>PROTECTIVE LEG</th><th>MAX LOSS / SPREAD (RAW)</th></> : null}<th>STATUS</th><th>ACTION</th>
  </tr></thead><tbody>{rows.slice(0,30).map(s => {
    let d = s.details || {};
    if (typeof d === 'string') { try { d = JSON.parse(d); } catch { d = {}; } }
    const deltaRaw = d.delta ?? s.delta;
    const deltaValue = safeNum(deltaRaw);
    const deltaMissing = deltaRaw === null || deltaRaw === undefined || (typeof deltaRaw === 'string' && deltaRaw.trim() === '');
    const deltaAssessment = assessDeltaRange(deltaRaw, deltaMin, deltaMax);
    // Cache rows expose DTE at the top level; older cache payloads may also
    // include it in details. Resolve both so the manual Testnet path does not
    // incorrectly show NOT VERIFIED for an otherwise eligible cached row.
    const candidateDte = safeNum(d.dte ?? s.dte);
    const hedgeStrike = safeNum(d.hedgeStrike);
    const hedgeDelta = safeNum(d.hedgeDelta);
    const protectiveLegConfirmed = Boolean(
      typeof d.hedgeSymbol === 'string' && d.hedgeSymbol.trim() &&
      hedgeStrike !== null && hedgeDelta !== null && hedgeDelta !== 0
    );
    const rawMaxLoss = safeNum(d.maxRiskPerSpread);
    const maxLossAvailable = protectiveLegConfirmed && rawMaxLoss !== null && rawMaxLoss > 0;
    const ivRank = safeNum(d.ivRank ?? s.iv_rank);
    const ivPercentile = safeNum(d.ivPercentile ?? s.iv_percentile);
    const ivPercentileDays = safeNum(d.ivPercentileDays);
    const ivPercentileReason = d.ivPercentileBlockReason || 'Daily percentile history is not yet available';
    const marketRegime = String(d.marketRegime ?? s.market_regime ?? 'UNKNOWN').toUpperCase();
    const regimeDetail = [
      d.marketRegimeReason || 'Regime reason unavailable',
      '15m ' + String(d.marketRegime15m || 'UNKNOWN') +
        (safeNum(d.marketRegime15mAdx) === null ? '' : ' ADX ' + safeNum(d.marketRegime15mAdx).toFixed(1)),
      '1h ' + String(d.marketRegime1h || 'UNKNOWN') +
        (safeNum(d.marketRegime1hAdx) === null ? '' : ' ADX ' + safeNum(d.marketRegime1hAdx).toFixed(1))
    ].join(' · ');
    const paperOnly = d.paperOnly === true;
    const candidateVerified = !paperOnly && safeNum(s.product_id) !== null && safeNum(s.product_id) > 0 &&
      s.stage === 'CONFIRMED' && d.analysisReady === true &&
      (!hasSellRiskColumns || protectiveLegConfirmed);
    const manualOverrideCandidate = isManualOverrideOptionCandidate({
      row: s,
      details: d,
      manualOverrideAllowed,
      deltaMin,
      deltaMax,
      dteMin,
      dteMax,
      requiresHedge: hasSellRiskColumns
    });
    const reasonText = fmtReasons(s.blocked_reasons);
    const statusLocked = paperOnly || String(reasonText).toLowerCase().includes('execution') ||
      String(reasonText).toLowerCase().includes('route unavailable') ||
      String(reasonText).toLowerCase().includes('defined-risk hedge unavailable');
    return <tr key={s.id || s.symbol + s.strategy + s.captured_at}>
      <td>{s.cached_at ? new Date(s.cached_at).toLocaleTimeString('en-IN') : (s.captured_at ? new Date(s.captured_at).toLocaleTimeString('en-IN') : '—')}</td>
      <td className="symbol">{formatUnderlying(d.underlyingSymbol || s.underlying)}</td>
      <td className="symbol">{s.symbol || '—'}</td>
      <td>{d.optionType || '—'} / {type}</td>
      <td>{safeNum(d.strike) === null ? '—' : safeNum(d.strike).toLocaleString('en-IN',{maximumFractionDigits:2})}</td>
      <td>{candidateDte === null ? '—' : candidateDte.toFixed(1)}</td>
      <td>{deltaMissing ? 'NO DATA' : deltaValue === null ? 'INVALID' : deltaValue.toFixed(2)}</td>
      <td className={deltaAssessment.status === 'IN_RANGE' ? 'up' : 'warn'} title={deltaAssessment.label}>{deltaAssessment.label}</td>
      <td>{fmtRawPrice(d.bid)}</td>
      <td>{fmtRawPrice(d.ask)}</td>
      <td>{safeNum(s.spread_pct) === null ? '—' : safeNum(s.spread_pct).toFixed(2) + '%'}</td>
      <td title={d.ivRankBlockReason || ''}>{ivRank === null ? '—' : ivRank.toFixed(1) + '%'}</td>
      <td title={ivPercentile === null ? ivPercentileReason : 'Completed IST days: ' + (ivPercentileDays ?? '—')}>{ivPercentile === null
        ? 'WAIT · ' + (ivPercentileDays ?? 0) + '/20d'
        : ivPercentile.toFixed(1) + '%'}</td>
      <td className={marketRegime === 'UNKNOWN' ? 'warn' : 'muted'} title={regimeDetail}>{marketRegime}</td>
      <td>{safeNum(d.openInterest) === null ? '—' : safeNum(d.openInterest).toLocaleString('en-IN',{maximumFractionDigits:0})}</td>
      <td>{safeNum(d.volume) === null ? '—' : safeNum(d.volume).toLocaleString('en-IN',{maximumFractionDigits:0})}</td>
      <td><b>{safeNum(s.score) === null ? '—' : safeNum(s.score).toFixed(0)}</b>/100</td>
      <td>{s.stage || '—'}</td>
      {hasSellRiskColumns ? <>
        <td className="warn">{protectiveLegConfirmed ? 'SPREAD LEG: ' + d.hedgeSymbol + ' · STRIKE ' + hedgeStrike : 'PROTECTIVE LEG: NOT CONFIRMED'}</td>
        <td>{maxLossAvailable ? fmtRawPrice(rawMaxLoss, 2) : 'MAX LOSS: NOT AVAILABLE — SPREAD NOT CONFIRMED'}</td>
      </> : null}
      <td className={statusLocked ? 'warn' : s.ready ? 'up' : 'muted'}>{paperOnly ? 'PAPER_ONLY · NO ORDER' : statusLocked ? 'REVIEW REQUIRED' : s.ready ? 'READY' : 'ANALYSIS ONLY'}</td>
      <td><button className="action" type="button"
        disabled={actionDisabled || paperOnly || (!candidateVerified && !manualOverrideCandidate) || !s.symbol}
        onClick={() => onPreview(manualOverrideCandidate && !candidateVerified ? { ...s, manualTestOverride: true } : s)}>
        {paperOnly ? 'PAPER ONLY' : candidateVerified ? 'PREVIEW TESTNET' : manualOverrideCandidate ? 'TEST EXECUTE' : 'NOT VERIFIED'}
      </button></td>
    </tr>;
  })}{!rows.length ? <tr><td colSpan={columnCount}>{emptyMessage} No missing values are substituted with zero.</td></tr> : null}</tbody></table></div>;
}

function Positions({ rows = [], accountDataProtected = false }) {
  if(accountDataProtected) return <Panel title="Delta Testnet Positions · Protected"><div className="lockedText">Private Delta Testnet position data is locked. Enter ENGINE_SECRET in Settings. Hidden data is not zero.</div></Panel>;
  const list=Array.isArray(rows)?rows:[];
  return <Panel title="Delta Testnet Positions"><div className="lockedText">Exchange-synced Delta Testnet position ledger. Only rows returned by the Testnet worker are displayed.</div>
    <div className="tablewrap"><table><thead><tr><th>STATUS</th><th>COIN</th><th>STRATEGY</th><th>SIDE</th><th>QTY</th><th>ENTRY</th><th>MARK</th><th>UNREALIZED P&amp;L</th><th>REALIZED P&amp;L</th><th>SL</th><th>TP</th><th>ORIGIN</th></tr></thead><tbody>
      {list.map((p,i)=><tr key={p.id||p.execution_id||p.symbol+':'+i}><td>{p.status||'UNKNOWN'}</td><td className="symbol">{p.symbol||'—'}</td><td>{p.strategy||'DELTA TESTNET'}</td><td className={p.side==='BUY'?'up':p.side==='SELL'?'down':'muted'}>{p.side||'—'}</td><td>{safeNum(p.qty)===null?'—':fmtQty(p.qty)}</td><td>{p.entry_price==null?'—':price(p.entry_price)}</td><td>{p.current_price==null?'—':price(p.current_price)}</td><td>{p.unrealized_pnl==null?'—':money(p.unrealized_pnl)}</td><td>{p.realized_pnl==null?'—':money(p.realized_pnl)}</td><td>{p.sl_price==null?'—':price(p.sl_price)}</td><td>{p.tp_price==null?'—':price(p.tp_price)}</td><td>{p.origin||'DELTA TESTNET'}</td></tr>)}
      {!list.length?<tr><td colSpan={12}>No Delta Testnet position rows are available.</td></tr>:null}
    </tbody></table></div></Panel>;
}
function HistoryEmptyState({ engine }) {
 return <div className="lockedText"><b>NO VERIFIED CLOSED TRADE RECORDS — {String(engine||'TRADE').toUpperCase()}</b><p>Data source: verified Delta Testnet close records returned by the Testnet worker.</p><p>Status: Waiting for a verified Delta Testnet close record.</p><p className="muted">No estimated or fabricated trades are shown when close history is unavailable.</p></div>;
}
function TradeHistory({ trades = [], title, strategy = undefined, accountDataProtected = false, tradesComplete = false }) {
 if(accountDataProtected) return <Panel title={title}><div className="lockedText">Closed-trade records are private and currently locked. Enter ENGINE_SECRET in Settings to view history.</div></Panel>;
 const engine=String(title||'Trade History').split('·')[0].replace(/history/i,'').trim()||'Trade';
 const list=(Array.isArray(trades)?trades:[]).filter(row=>!strategy||String(row?.strategy||'').toUpperCase()===String(strategy).toUpperCase());
 return <Panel title={title}>{!tradesComplete?<div className="lockedText">Delta Testnet closed-trade history is unavailable or incomplete. Aggregate totals may therefore be incomplete.</div>:null}
 <div className="tablewrap"><table><thead><tr><th>TIME</th><th>COIN</th><th>MODE</th><th>STRATEGY</th><th>SIDE</th><th>ENTRY</th><th>EXIT</th><th>QTY</th><th>REALIZED</th><th>FUNDING</th><th>FEES</th><th>NET</th><th>PNL%</th><th>R</th><th>EXIT REASON</th><th>RESULT</th></tr></thead><tbody>
 {list.map(t=><tr key={t.execution_id}><td>{t.closed_at?new Date(t.closed_at).toLocaleString('en-IN'):'—'}</td><td className="symbol">{t.symbol||'—'}</td><td>DELTA TESTNET</td><td>{t.strategy||'—'}</td><td className={t.side==='BUY'?'up':t.side==='SELL'?'down':'muted'}>{t.side||'—'}</td><td>{t.entry_price==null?'—':price(t.entry_price)}</td><td>{t.exit_price==null?'—':price(t.exit_price)}</td><td>{t.qty==null?'—':fmtQty(t.qty)}</td><td>{t.gross_pnl_verified===true&&safeNum(t.exchange_realized_pnl??t.gross_pnl)!==null?money(t.exchange_realized_pnl??t.gross_pnl):'—'}</td><td>{t.funding_verified===true&&safeNum(t.realized_funding)!==null?money(t.realized_funding):'—'}</td><td>{t.fees_verified===true&&safeNum(t.fees)!==null?money(t.fees):'—'}</td><td className={t.net_pnl_verified!==true||safeNum(t.net_pnl)===null?'muted':safeNum(t.net_pnl)>=0?'up':'down'}>{t.net_pnl_verified===true&&safeNum(t.net_pnl)!==null?money(t.net_pnl):'—'}</td><td>{t.net_pnl_verified===true&&t.pnl_pct!=null?pct(t.pnl_pct):'—'}</td><td>{safeNum(t.r_multiple)===null?'—':safeNum(t.r_multiple).toFixed(2)}</td><td>{t.exit_reason||'—'}</td><td>{t.status === 'CLOSED_EXTERNALLY' ? <span className="badge muted" title="Reconciled against Delta Testnet REST. Net P&L is not published without verified close and fee evidence.">CLOSED EXTERNALLY · P&amp;L NOT VERIFIED</span> : t.net_pnl_verified === true ? (t.result || '—') : (String(t.result||'').includes('NET UNVERIFIED') ? t.result : 'NET UNVERIFIED')}</td></tr>)}
 {!list.length?<tr><td colSpan={16}><HistoryEmptyState engine={engine}/></td></tr>:null}
 </tbody></table></div></Panel>;
}
function DeltaPnlPeriodControls({ period, setPeriod, fromDate, setFromDate, toDate, setToDate }) {
  const periodLabel = period === 'TODAY' ? 'Today (IST)'
    : period === '7D' ? 'Rolling 7 days'
      : period === '30D' ? 'Rolling 30 days'
        : period === 'CUSTOM' ? 'Custom date range'
          : 'All history';
  return <div className="lockedText" style={{display:'flex',gap:12,alignItems:'center',flexWrap:'wrap',marginBottom:12}}>
    <label>DATE RANGE{' '}
      <select value={period} onChange={event => setPeriod(event.target.value)}>
        <option value="ALL">All history</option>
        <option value="TODAY">Today (IST)</option>
        <option value="7D">Last 7 days</option>
        <option value="30D">Last 30 days</option>
        <option value="CUSTOM">Custom</option>
      </select>
    </label>
    {period === 'CUSTOM' ? <>
      <label>From{' '}<input type="date" value={fromDate} onChange={event => setFromDate(event.target.value)}/></label>
      <label>To{' '}<input type="date" value={toDate} onChange={event => setToDate(event.target.value)}/></label>
    </> : null}
    <span>{periodLabel}</span>
  </div>;
}

function PNL({
  trades = [], settings = {}, accountDataProtected = false, tradesComplete = false,
  tradeRowCount = null, fillSyncState = null, fillCount = null,
  walletSyncState = null, walletTransactionCount = null
}) {
  const [period, setPeriod] = useState('ALL');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  if (accountDataProtected) return <Panel title="PNL · Protected"><div className="lockedText">Private Delta Testnet P&amp;L and account values are hidden. Enter ENGINE_SECRET in Settings to inspect them.</div></Panel>;

  const allTrades = Array.isArray(trades) ? trades : [];
  const closed = filterDeltaTradesByPeriod(allTrades, period, fromDate, toDate);
  const periodLabel = period === 'TODAY' ? 'Today (IST)'
    : period === '7D' ? 'Rolling 7 days'
      : period === '30D' ? 'Rolling 30 days'
        : period === 'CUSTOM' ? ((fromDate || 'Start') + ' to ' + (toDate || 'Today'))
          : 'All history';
  const realizedRaw = closed.map(trade =>
    trade?.gross_pnl_verified === true
      ? safeNum(trade.exchange_realized_pnl ?? trade.gross_pnl)
      : null
  );
  const fundingRaw = closed.map(trade =>
    trade?.funding_verified === true ? safeNum(trade.realized_funding) : null
  );
  const feesRaw = closed.map(trade =>
    trade?.fees_verified === true ? safeNum(trade.fees) : null
  );
  const netRaw = closed.map(trade =>
    trade?.net_pnl_verified === true ? safeNum(trade.net_pnl) : null
  );
  const complete = values => tradesComplete && values.every(value => value !== null);
  const realizedComplete = complete(realizedRaw);
  const fundingComplete = complete(fundingRaw);
  const feesComplete = complete(feesRaw);
  const netComplete = complete(netRaw);
  const sum = values => values.reduce((total, value) => total + value, 0);
  const realized = realizedComplete ? sum(realizedRaw) : null;
  const funding = fundingComplete ? sum(fundingRaw) : null;
  const fees = feesComplete ? sum(feesRaw) : null;
  const net = netComplete ? sum(netRaw) : null;

  const fillDate = fillSyncState?.last_success_at ? new Date(fillSyncState.last_success_at) : null;
  const fillDateValid = fillDate && Number.isFinite(fillDate.getTime());
  const fillStateLabel = fillSyncState?.last_error
    ? 'SYNC DEGRADED' : fillDateValid ? 'SYNC ACTIVE' : 'WAITING FOR FIRST SYNC';
  const fillSub = fillSyncState?.last_error
    ? 'Last sync error: ' + String(fillSyncState.last_error).slice(0, 100)
    : fillDateValid
      ? ((safeNum(fillCount) ?? 'Unknown') + ' fill rows stored · last successful sync ' +
        fillDate.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }))
      : 'Authenticated Delta /v2/fills history and private fill events are not yet confirmed';

  const walletDate = walletSyncState?.last_success_at ? new Date(walletSyncState.last_success_at) : null;
  const walletDateValid = walletDate && Number.isFinite(walletDate.getTime());
  const walletStateLabel = walletSyncState?.last_error
    ? 'SYNC DEGRADED' : walletDateValid ? 'SYNC ACTIVE' : 'WAITING FOR FIRST SYNC';
  const walletSub = walletSyncState?.last_error
    ? 'Last sync error: ' + String(walletSyncState.last_error).slice(0, 100)
    : walletDateValid
      ? ((safeNum(walletTransactionCount) ?? 'Unknown') + ' wallet transaction rows stored · last successful sync ' +
        walletDate.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }))
      : 'Delta /v2/wallet/transactions funding and fee history is not yet verified';

  return <>
    <DeltaPnlPeriodControls period={period} setPeriod={setPeriod} fromDate={fromDate} setFromDate={setFromDate} toDate={toDate} setToDate={setToDate}/>
    <div className="lockedText">Date window: {periodLabel}. USD-denominated exchange values are converted to INR using the configured rate of ₹{USD_INR_RATE.toFixed(2)} per USD.</div>
    <section className="cards">
      <Card label="REALIZED P&L (DELTA)" value={tradesComplete ? money(realized) : 'INCOMPLETE DATA'}
        sub={realizedComplete ? 'Exchange-reported realized P&L before fees and funding'
          : 'At least one exchange realized P&L value is not verified'}/>
      <Card label="FUNDING (DELTA)" value={fundingComplete ? money(funding) : 'UNAVAILABLE'}
        sub={fundingComplete ? 'Signed funding payments from Delta account history'
          : 'Funding is not assumed to be zero until wallet history is complete'}/>
      <Card label="FEES (DELTA)" value={feesComplete ? money(fees) : 'UNAVAILABLE'}
        sub={feesComplete ? 'Matched exchange fill commissions, rebates and verified liquidation fees'
          : 'Exchange fee evidence is incomplete'}/>
      <Card label="NET AFTER FEES + FUNDING" value={netComplete ? money(net) : 'INCOMPLETE DATA'}
        sub={netComplete ? 'Realized P&L + signed funding − fees'
          : 'Net is withheld until realized P&L, fees, and funding are all verified'}/>
      <Card label="TRADES IN SELECTED RANGE" value={tradesComplete ? closed.length : 'PARTIAL'}
        sub={tradesComplete ? 'Canonical Delta position lifecycles in ' + periodLabel
          : 'Loaded ' + closed.length + ' of ' + (tradeRowCount ?? 'an unknown number') + ' stored rows'}/>
      <Card label="FILL HISTORY" value={fillCount == null ? 'NO DATA' : fillStateLabel} sub={fillSub}/>
      <Card label="WALLET HISTORY" value={walletTransactionCount == null ? 'NO DATA' : walletStateLabel} sub={walletSub}/>
      <Card label="DELTA TESTNET EQUITY" value={settings.equity == null ? '—' : money(settings.equity)} sub="Latest Testnet account snapshot"/>
      <Card label="DELTA TESTNET UNREALIZED" value={settings.unrealized_pnl == null ? '—' : money(settings.unrealized_pnl)} sub="Latest Testnet account snapshot"/>
    </section>
    {!tradesComplete ? <div className="lockedText">Trade history is incomplete or exceeds the loaded history limit. Date-range totals remain provisional.</div> : null}
    {!closed.length && tradesComplete ? <div className="lockedText">No closed Delta Testnet position lifecycles exist in the selected date range.</div> : null}
  </>;
}
function Rotation({ ledger = [], accountDataProtected = false, ledgerComplete = false, ledgerRowCount = null, fillSyncState = null, fillCount = null }) {
  const [noticeDismissed, setNoticeDismissed] = useState(false);
  if (accountDataProtected) return <Panel title="Profit Rotation V3 Ledger · Protected"><div className="lockedText">Rotation ledger rows and amounts are private. Enter ENGINE_SECRET in Settings to view them.</div></Panel>;
  const nowDay = indiaDateKey(new Date());
  const todayLedger = ledger.filter(row => indiaDateKey(row.created_at) === nowDay);
  // TODO: When verified fills are available, correlate dd_trades to
  // dd_rotation_ledger with a proper trade_id foreign key.
  const summary = summarizeRotationLedger(todayLedger, ledgerComplete);
  const { hasEvents, releasedComplete, retainedComplete, released, retained } = summary;
  const emptyTodayMessage = ledgerRowCount != null && Number(ledgerRowCount) === 0
    ? 'No rotation events recorded yet. Feature activates when a verified trade closes in profit.'
    : 'No rotation events recorded today.';
  const showDeliveryNotice = ledgerRowCount != null && Number(ledgerRowCount) === 0 && !noticeDismissed;
  const releasedValue = !ledgerComplete
    ? 'INCOMPLETE DATA'
    : !hasEvents
      ? '0.00'
      : releasedComplete
        ? money(released)
        : 'INCOMPLETE DATA';
  const retainedValue = !ledgerComplete
    ? 'INCOMPLETE DATA'
    : !hasEvents
      ? '0.00'
      : retainedComplete
        ? money(retained)
        : 'INCOMPLETE DATA';
  return <>
    {showDeliveryNotice ? <div className="rotationNotice" role="status">
      <div><strong>⚠️ Profit Rotation needs a verified profitable close.</strong>
        {fillSyncState?.last_error
          ? ' Fill-history sync is degraded: ' + String(fillSyncState.last_error).slice(0, 180) + '.'
          : fillSyncState?.last_success_at
            ? ' Fill sync last succeeded at ' + new Date(fillSyncState.last_success_at).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) + ' with ' + (safeNum(fillCount) ?? 'an unknown number of') + ' fill rows. No fill-matched, exchange-net-profitable close has produced a rotation event yet.'
            : ' No successful fill-sync status is available yet. Apply the reviewed fill-ledger migration and verify the Testnet worker sync before expecting rotation rows.'}
        <br/>Events are created only from fill-matched closes with positive exchange-reported net P&amp;L. The ledger records a 90% / 10% accounting split; it does not transfer funds.
      </div>
      <button type="button" className="rotationNoticeDismiss" onClick={() => setNoticeDismissed(true)} aria-label="Dismiss Profit Rotation status notice">Dismiss</button>
    </div> : null}
    <section className="cards">
      <Card label="EVENTS TODAY" value={ledgerComplete ? todayLedger.length : 'INCOMPLETE DATA'} sub={!ledgerComplete ? 'full rotation-ledger row count is not confirmed' : !hasEvents ? emptyTodayMessage : 'recorded profit-rotation ledger rows'}/>
      <Card label="RELEASED 90%" value={releasedValue} sub={!ledgerComplete ? 'full rotation ledger not loaded' : !hasEvents ? emptyTodayMessage : releasedComplete ? 'sum of recorded release values' : 'missing release amount in one or more rows'}/>
      <Card label="ALLOCATED" value={releasedValue} sub={!ledgerComplete ? 'full rotation ledger not loaded' : !hasEvents ? 'No data yet' : releasedComplete ? 'matches the recorded released amount' : 'missing release amount in one or more rows'}/>
      <Card label="RETAINED 10%" value={retainedValue} sub={!ledgerComplete ? 'full rotation ledger not loaded' : !hasEvents ? emptyTodayMessage : retainedComplete ? 'sum of recorded retained values' : 'missing retained amount in one or more rows'}/>
    </section>
    <Panel title="Profit Rotation V3 Ledger">{!ledgerComplete ? <div className="lockedText">Showing {ledger.length} of {ledgerRowCount ?? 'an unknown number of'} stored ledger rows. This table may be partial.</div> : null}<div className="tablewrap"><table><thead><tr><th>TIME</th><th>EXECUTION ID</th><th>PROFIT</th><th>RELEASED</th><th>RETAINED</th><th>ROTATION ID</th></tr></thead><tbody>{ledger.length ? ledger.map(row=><tr key={row.execution_id}>
      <td>{row.created_at ? new Date(row.created_at).toLocaleString('en-IN') : '—'}</td>
      <td className="mono">{row.execution_id || '—'}</td>
      <td className="up">{money(row.profit)}</td><td>{money(row.released)}</td><td>{money(row.retained)}</td><td>{row.rotation_id || '—'}</td>
    </tr>) : <tr><td colSpan={6} className="rotationEmpty">{ledgerComplete ? 'No rotation ledger rows recorded yet.' : 'No rows are currently loaded; the ledger may be partial.'}</td></tr>}</tbody></table></div></Panel>
  </>;
}
function Analytics({ trades = [], accountDataProtected = false, tradesComplete = false, tradeRowCount = null }) {
  const [period, setPeriod] = useState('ALL');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  if (accountDataProtected) return <Panel title="Analytics · Protected"><div className="lockedText">Delta Testnet trade analytics are private. Enter ENGINE_SECRET in Settings to view them.</div></Panel>;
  const periodTrades = filterDeltaTradesByPeriod(trades, period, fromDate, toDate);
  const periodLabel = period === 'TODAY' ? 'Today (IST)'
    : period === '7D' ? 'Rolling 7 days'
      : period === '30D' ? 'Rolling 30 days'
        : period === 'CUSTOM' ? ((fromDate || 'Start') + ' to ' + (toDate || 'Today'))
          : 'All history';
  const realizedValue = trade => trade?.gross_pnl_verified === true
    ? safeNum(trade.exchange_realized_pnl ?? trade.gross_pnl)
    : null;
  const engines = ['MOMENTUM', 'SCALPING'].map(engine => {
    const rows = periodTrades.filter(trade => trade.strategy === engine);
    const realizedRows = rows.filter(trade => realizedValue(trade) !== null);
    const wins = realizedRows.filter(trade => realizedValue(trade) > 0);
    const losses = realizedRows.filter(trade => realizedValue(trade) < 0);
    const avgWin = wins.length
      ? wins.reduce((sum, trade) => sum + realizedValue(trade), 0) / wins.length : null;
    const avgLoss = losses.length
      ? losses.reduce((sum, trade) => sum + realizedValue(trade), 0) / losses.length : null;
    const rs = rows.map(trade => safeNum(trade.r_multiple));
    const avgR = rows.length && rs.every(value => value !== null)
      ? rs.reduce((sum, value) => sum + value, 0) / rows.length : null;
    const netRows = rows.filter(trade => trade?.net_pnl_verified === true && safeNum(trade.net_pnl) !== null);
    const net = tradesComplete && netRows.length === rows.length
      ? netRows.reduce((sum, trade) => sum + safeNum(trade.net_pnl), 0) : null;
    return { engine, rows, realizedRows, wins, avgWin, avgLoss, avgR, net };
  });
  const realizedKnown = tradesComplete && periodTrades.every(trade => realizedValue(trade) !== null);
  const netKnown = tradesComplete && periodTrades.every(trade => trade?.net_pnl_verified === true && safeNum(trade.net_pnl) !== null);
  const sortedNet = netKnown ? [...periodTrades].sort((left, right) => safeNum(right.net_pnl) - safeNum(left.net_pnl)) : [];
  const netExTopFive = netKnown && periodTrades.length
    ? periodTrades.reduce((sum, trade) => sum + safeNum(trade.net_pnl), 0) -
      sortedNet.slice(0, 5).reduce((sum, trade) => sum + safeNum(trade.net_pnl), 0)
    : null;
  const byReason = {};
  for (const trade of periodTrades) {
    const key = trade.exit_reason || 'UNKNOWN';
    byReason[key] = (byReason[key] || 0) + 1;
  }
  return <>
    <DeltaPnlPeriodControls period={period} setPeriod={setPeriod} fromDate={fromDate} setFromDate={setFromDate} toDate={toDate} setToDate={setToDate}/>
    <section className="panel">
      <div className="panelTitle"><h2>Delta Testnet per-engine statistics</h2></div>
      <div className="lockedText">Date window: {periodLabel}. Win rate and average win/loss use Delta-reported realized P&amp;L before fees, matching Delta P&amp;L Analytics. Net includes separately verified fees and funding. INR conversion uses ₹{USD_INR_RATE.toFixed(2)} per USD.</div>
      <div className="engineStats">{engines.map(engine => <div key={engine.engine}>
        <h3>{engine.engine}</h3>
        <b>{!engine.realizedRows.length ? 'NO REALIZED P&L DATA'
          : (!tradesComplete ? 'SAMPLE · ' : '') +
            (engine.wins.length / engine.realizedRows.length * 100).toFixed(1) + '% win rate'}</b>
        <span>{engine.rows.length} loaded rows · {engine.realizedRows.length} with realized P&amp;L · avg win {engine.avgWin === null ? '—' : money(engine.avgWin)} · avg loss {engine.avgLoss === null ? '—' : money(engine.avgLoss)} · avg R {engine.avgR === null ? '—' : engine.avgR.toFixed(2)} · net {engine.net === null ? 'INCOMPLETE DATA' : money(engine.net)}</span>
      </div>)}</div>
    </section>
    <section className="cards">
      <Card label="NET EXCLUDING TOP 5 WINNERS" value={netExTopFive === null ? (periodTrades.length ? 'INCOMPLETE DATA' : '—') : money(netExTopFive)}
        sub={netKnown ? 'All-in net P&L after verified fees and funding' : 'Net history remains incomplete until every exchange cost is verified'}/>
      <Card label="EXIT REASONS" value={Object.keys(byReason).length}
        sub={tradesComplete ? 'Recorded exit reason labels in selected period' : 'Partial data — loaded records only (history incomplete)'}/>
      <Card label="TOTAL DELTA TESTNET TRADES" value={tradesComplete ? periodTrades.length : periodTrades.length ? 'PARTIAL' : '—'}
        sub={tradesComplete ? 'Canonical, non-duplicate Delta position lifecycles in selected period' : 'Loaded ' + periodTrades.length + ' of ' + (tradeRowCount ?? 'an unknown number') + ' stored rows'}/>
    </section>
    {!tradesComplete ? <div className="lockedText">Partial data — loaded records only (history incomplete).</div> : null}
    {!realizedKnown ? <div className="lockedText">Realized P&amp;L statistics are incomplete until each closed position has a verified Delta exchange result.</div> : null}
    <Panel title="Exits by reason"><div className="chips">{Object.entries(byReason).map(([reason, count])=><span key={reason}>{reason}: {count}</span>)}</div></Panel>
    <Panel title="Equity Curve"><div className="curve">{netKnown && periodTrades.length ? equityPoints(periodTrades).map((point, index) => <span key={index} style={{height:Math.max(4,Math.min(150,70+point.delta))}} title={point.label}></span>)
      : <div className="muted">{periodTrades.length ? 'Equity curve hidden until all-in net P&L values are verified.' : 'No closed trades in the selected date range.'}</div>}</div></Panel>
  </>;
}
function equityPoints(trades) {
  let total=0;
  return trades.slice().reverse().flatMap(trade => {
    const pnl = safeNum(trade.net_pnl);
    if (pnl === null) return [];
    total += pnl;
    return [{delta:total,label:money(total)}];
  });
}
function Testnet({settings,health,currentOpenPositionCount=null,accountDataProtected=false}) {
 const count=safeNum(currentOpenPositionCount);
 const emergencyStopKnown=typeof settings.emergency_stop==='boolean';
 const emergencyStopActive=emergencyStopKnown&&settings.emergency_stop===true;
 const status=getWorkerStatusDisplay({scannerEnabled:settings.enabled!==false,autoTrade:settings.auto_trade===true,continuousMode:settings.continuous_mode===true,emergencyStop:emergencyStopKnown?emergencyStopActive:null,currentOpenPositions:count,maxOpenPositions:settings.max_open_positions??null});
 const exchangeHealth=getExchangeHealthDisplay(health);
 const online=health?.workerLeaseActive===true&&health?.heartbeatFresh===true, tone=!emergencyStopKnown?'warning':emergencyStopActive?'critical':status.capReached&&settings.auto_trade===true?'warning':'';
 const ages='Tick: '+formatHealthAge(health?.tickAgeMs)+' · Heartbeat: '+formatHealthAge(health?.heartbeatAgeMs)+' · Lease: '+formatLeaseRemaining(health?.leaseRemainingMs);
 const r=health?.retention||{}, deleted=Number.isSafeInteger(Number(r.rowsDeleted))&&Number(r.rowsDeleted)>=0?Number(r.rowsDeleted):0, days=Number.isSafeInteger(Number(r.configDays))&&Number(r.configDays)>=1?Number(r.configDays):1, fail=Number.isSafeInteger(Number(r.consecutiveFailures))&&Number(r.consecutiveFailures)>=0?Number(r.consecutiveFailures):0;
 const successMs=r.lastSuccess?Date.parse(r.lastSuccess):NaN, success=Number.isFinite(successMs)?new Date(successMs).toLocaleString('en-IN'):'NO DATA';
 return <><section className="cards"><Card label="ENVIRONMENT" value="DELTA TESTNET" sub="Testnet-only execution environment"/><Card label="AUTO TRADE" value={settings.auto_trade===true?'ON':'OFF'} sub={status.autoTradeSubtitle} tone={tone}/><Card label="CONTINUOUS MODE" value={status.continuousValue} sub={status.continuousSubtitle}/><Card label="DELTA OPEN POSITIONS" value={accountDataProtected?'LOCKED':count===null?'NO DATA':count} sub={accountDataProtected?'Unlock Settings to view positions':count===null?'Delta Testnet count unavailable':'Exchange-confirmed Delta Testnet open-position count'}/></section>
 <Panel title="Worker Status · Delta Testnet"><div className="lockedText">Direct order execution is restricted to Delta Exchange Testnet. Production/live Delta orders remain hard-locked.</div><div className="statusLine"><span>Worker {online?'ONLINE':'OFFLINE'}</span>{' · '}<span>Lease {health?.workerLeaseActive?'ACTIVE':'INACTIVE'}</span>{' · '}<span>Heartbeat {health?.heartbeatFresh?'FRESH':'STALE'}</span>{' · '}<span>Tick {health?.tickFresh?'FRESH':'STALE'}</span>{' · '}<span>Worker health {exchangeHealth.label}</span>{' · '}<span>Emergency stop {emergencyStopKnown?(emergencyStopActive?'ACTIVE':'RELEASED'):'UNKNOWN'}</span></div><div className="healthAges">{ages}</div><div className="healthAges" role="status" aria-live="polite">Exchange probe: {exchangeHealth.detail}</div><div className="healthAges" title={'Last successful run: '+(Number.isFinite(successMs)?success:'NO DATA')+' · consecutive failures: '+fail}>Retention: last run {formatRetentionLastRun(r.lastRun)} · deleted {deleted.toLocaleString('en-IN')} rows · config: {days} day{days===1?'':'s'}</div><p className="muted">Testnet entries require a valid signal, fresh market data, acceptable risk/margin, same-symbol duplicate protection, and global position-cap allowance ({status.hasCapData?status.capLabel+' used':'NO DATA'}). Production/live Delta orders remain hard-locked.</p></Panel></>;
}
function Settings({ settings, currentOpenPositions = null, secret, setSecret, busy, mutate, onUnlock, onLock, authenticated = false }) {
  const capStatus = getGlobalPositionCapDisplay({
    maxOpenPositions: settings.max_open_positions,
    currentOpenPositions,
    trusted: safeNum(currentOpenPositions) !== null
  });
  const serverValues = useMemo(() => ({
    riskPct: settings.risk_pct ?? 1,
    momentumRr: settings.momentum_rr ?? 2.5,
    scalpingRr: settings.scalping_rr ?? 2.5,
    tp1Pct: settings.tp1_pct ?? 33,
    maxHoldMinutes: settings.max_hold_minutes ?? 240,
    maxMomentumPositions: settings.max_momentum_positions ?? 5,
    maxScalpingPositions: settings.max_scalping_positions ?? 5,
    maxGridPositions: settings.max_grid_positions ?? 2,
    maxOptionsPositions: settings.max_options_positions ?? 4
  }), [
    settings.risk_pct, settings.momentum_rr, settings.scalping_rr, settings.tp1_pct,
    settings.max_hold_minutes, settings.max_momentum_positions, settings.max_scalping_positions,
    settings.max_grid_positions, settings.max_options_positions
  ]);
  const [draft, setDraft] = useState(serverValues);
  const [dirty, setDirty] = useState(false);
  const dirtyRef = useRef(false);
  const [saveState, setSaveState] = useState('');
  const [showSaveConfirmation, setShowSaveConfirmation] = useState(false);
  const [pendingSettingsPatch, setPendingSettingsPatch] = useState(null);

  useEffect(() => {
    if (!dirtyRef.current) setDraft(serverValues);
  }, [serverValues]);

  const changeDraft = (key, value) => {
    setDraft(current => ({ ...current, [key]: value }));
    dirtyRef.current = true;
    setDirty(true);
    setSaveState('Unsaved changes');
  };
  const discardChanges = () => {
    dirtyRef.current = false;
    setDraft(serverValues);
    setDirty(false);
    setSaveState('Changes discarded');
  };
  const saveSettings = event => {
    event.preventDefault();
    const patch = {
      riskPct: Number(draft.riskPct),
      momentumRr: Number(draft.momentumRr),
      scalpingRr: Number(draft.scalpingRr),
      tp1Pct: Number(draft.tp1Pct),
      maxHoldMinutes: Number(draft.maxHoldMinutes),
      maxMomentumPositions: Number(draft.maxMomentumPositions),
      maxScalpingPositions: Number(draft.maxScalpingPositions),
      maxGridPositions: Number(draft.maxGridPositions),
      maxOptionsPositions: Number(draft.maxOptionsPositions)
    };
    if (!Object.values(patch).every(Number.isFinite)) {
      setSaveState('Enter a valid number in every field.');
      return;
    }
    if (patch.riskPct < 0.1 || patch.riskPct > 5 ||
        patch.momentumRr < 1 || patch.momentumRr > 5 ||
        patch.scalpingRr < 1 || patch.scalpingRr > 5 ||
        patch.tp1Pct < 1 || patch.tp1Pct > 99 ||
        patch.maxHoldMinutes < 1 || patch.maxHoldMinutes > 1440 ||
        ![patch.maxMomentumPositions, patch.maxScalpingPositions, patch.maxGridPositions, patch.maxOptionsPositions]
          .every(value => Number.isSafeInteger(value) && value >= 1 && value <= 20)) {
      setSaveState('Please check the allowed range for each setting.');
      return;
    }
    setPendingSettingsPatch(patch);
    setShowSaveConfirmation(true);
  };

  const cancelSaveSettings = () => {
    setShowSaveConfirmation(false);
    setPendingSettingsPatch(null);
  };

  const confirmSaveSettings = async () => {
    const patch = pendingSettingsPatch;
    if (!patch) {
      setShowSaveConfirmation(false);
      return;
    }
    setShowSaveConfirmation(false);
    setSaveState('Saving settings…');
    const saved = await mutate(patch);
    if (saved) {
      setDraft({
        riskPct: patch.riskPct,
        momentumRr: patch.momentumRr,
        scalpingRr: patch.scalpingRr,
        tp1Pct: patch.tp1Pct,
        maxHoldMinutes: patch.maxHoldMinutes,
        maxMomentumPositions: patch.maxMomentumPositions,
        maxScalpingPositions: patch.maxScalpingPositions,
        maxGridPositions: patch.maxGridPositions,
        maxOptionsPositions: patch.maxOptionsPositions
      });
      dirtyRef.current = false;
      setDirty(false);
      setSaveState('Settings saved to server.');
    } else {
      setSaveState('Save failed. Check the error message above and retry.');
    }
    setPendingSettingsPatch(null);
  };

  const statusClass = dirty ? 'pending' : saveState === 'Settings saved to server.' ? 'saved' : '';
  return <><Panel title="Server Controls"><div className="padSettings"><form className="settingsForm" onSubmit={saveSettings}>
    <div className="settings">
      <label>ENGINE_SECRET<input type="password" value={secret} onChange={e=>setSecret(e.target.value)} placeholder={authenticated ? "Session active — enter again only if needed" : "Enter once to unlock private data"} autoComplete="current-password"/><small className="settingHint">The secret is sent once to establish a signed HttpOnly session cookie. It is not kept in localStorage or sessionStorage. The 7-day session renews while the dashboard is actively used and expires after 7 days of inactivity.</small></label>
      <label>Risk % per trade<input type="number" min="0.1" max="5" step="0.1" value={draft.riskPct} onChange={e=>changeDraft('riskPct',e.target.value)} disabled={busy} required/></label>
      <div className={`lockedText capStatus ${capStatus.className}`} role="status" aria-live="polite">
        {capStatus.state === 'ACTIVE' ? <>
          <b>Global position cap: ACTIVE</b>
          <span>Current: {capStatus.currentOpenPositions}/{capStatus.maxOpenPositions}</span>
          <small>Worker enforces at limit. Fails closed if snapshot unavailable.</small>
        </> : capStatus.state === 'REACHED' ? <>
          <b>⚠️ Global position cap: REACHED</b>
          <span>Current: {capStatus.currentOpenPositions}/{capStatus.maxOpenPositions}</span>
          <small>New signals blocked until positions close.</small>
        </> : <>
          <b>⚠️ Global position cap: STATUS UNKNOWN</b>
          <small>Trusted position snapshot unavailable. Worker fails closed — no new entries will be sent.</small>
        </>}
      </div>
      <label>Max Momentum Positions<input type="number" min="1" max="20" step="1" value={draft.maxMomentumPositions} onChange={e=>changeDraft('maxMomentumPositions',e.target.value)} disabled={busy} required/></label>
      <label>Max Scalping Positions<input type="number" min="1" max="20" step="1" value={draft.maxScalpingPositions} onChange={e=>changeDraft('maxScalpingPositions',e.target.value)} disabled={busy} required/></label>
      <label>Max Grid Positions<input type="number" min="1" max="20" step="1" value={draft.maxGridPositions} onChange={e=>changeDraft('maxGridPositions',e.target.value)} disabled={busy} required/></label>
      <label>Max Options Positions<input type="number" min="1" max="20" step="1" value={draft.maxOptionsPositions} onChange={e=>changeDraft('maxOptionsPositions',e.target.value)} disabled={busy} required/></label>
      <p className="settingHint">Strategy caps apply independently in addition to the global position cap. Grid remains single-slot and Grid/Options execution remain hard-locked until their separate safety requirements are reviewed.</p>
      <label>Momentum RR<input type="number" min="1" max="5" step="0.1" value={draft.momentumRr} onChange={e=>changeDraft('momentumRr',e.target.value)} disabled={busy} required/></label>
      <label>Legacy Scalping RR (unused; Sniper fixed at 3R)<input type="number" min="1" max="5" step="0.1" value={draft.scalpingRr} onChange={e=>changeDraft('scalpingRr',e.target.value)} disabled={busy} required/></label>
      <label>TP1 %<input type="number" min="1" max="99" step="1" value={draft.tp1Pct} onChange={e=>changeDraft('tp1Pct',e.target.value)} disabled={busy} required/></label>
      <label>Max hold minutes<input type="number" min="1" max="1440" step="1" value={draft.maxHoldMinutes} onChange={e=>changeDraft('maxHoldMinutes',e.target.value)} disabled={busy} required/></label>
    </div>
    <div className="settingsActions">
      <span className={`saveStatus ${statusClass}`} aria-live="polite">{saveState || 'Save the current values to the server. Changes are kept only after a successful save.'}</span>
      <div className="settingsButtons"><button className="action" type="button" onClick={onUnlock} disabled={busy || !secret}>{authenticated ? 'Refresh Session' : 'Unlock Private Data'}</button>{authenticated ? <button className="action" type="button" onClick={onLock} disabled={busy}>Lock Session</button> : null}<button className="action" type="button" onClick={discardChanges} disabled={busy || !dirty}>Discard</button><button className="saveSettings" type="submit" disabled={busy} title="Persist these settings to the server">{busy ? 'Saving…' : 'Save Settings'}</button></div>
    </div>
  </form></div></Panel><Panel title="Strategy / Safety Defaults"><div className="ruleGrid"><span>Momentum: EMA9/21/50 + RSI BUY 45–80 / SELL 20–55 + adaptive volume gate + minimum SL distance ≥1.50% (ATR/cost may widen)</span><span>Scalping: 1m liquidity sweep + reclaim + 5m EMA9/21 trend + &gt;2.5x volume + sweep-wick SL (0.1% buffer) + fixed 3R TP (no trailing)</span><span>Confirmed score: ≥80 (hard floor)</span><span>Volume qualification: Momentum default 0.75x with controlled sparse-volume fallback; Sniper Scalping &gt;2.5x previous 20 closed 1m volume SMA</span><span>Sniper trigger: 1m sweep below the previous 20-candle low, reclaim close, body in the top 30%, and lower wick at least body size; 5m EMA9/21 trend</span><span>Sniper protection: sweep-wick stop with 0.1% buffer; fixed 3R exchange TP; no trailing</span><span>BTC regime: FLAT/mixed is neutral; only fully opposing BTC 5m+15m blocks; extreme opposing regimes can use the strong-local override</span><span>Fee + spread budget: 20% of 1R Momentum / 25% Sniper Scalping</span><span>Risk sizing: configurable per-trade equity risk (database default 1%), whole contracts, max 3x configurable notional cap</span><span>BTC override still respects spread, cost, stop, margin and duplicate-symbol prevention; scanner daily loss / trade-count quotas are disabled</span><span>Exits: Verify Delta Testnet exit orders and close events in the Delta Testnet Positions tab. Missing close prices or fees are not estimated.</span><span>⚠️ Trailing stop: Do not assume trailing protection unless it is confirmed by the Delta Testnet execution configuration.</span></div></Panel><p className="settingHint strategyAccuracyNote">ℹ️ These defaults describe scanner signal logic. Confirm active order protections and exit handling in the Delta Testnet execution view.</p><Panel title="Environment Lock"><div className="liveLock">DELTA TESTNET ONLY. Production/live Delta order APIs remain hard-locked.</div></Panel>
    {showSaveConfirmation ? <div className="confirmOverlay">
      <div className="confirmDialog" role="dialog" aria-modal="true" aria-labelledby="saveConfirmTitle">
        <h3 id="saveConfirmTitle">Save settings to server?</h3>
        <p>Changes to risk %, RR, TP1%, max hold, and other settings will take effect on the next scan cycle.</p>
        <div className="confirmActions">
          <button className="action" type="button" onClick={cancelSaveSettings} disabled={busy}>Cancel</button>
          <button className="saveSettings" type="button" onClick={confirmSaveSettings} disabled={busy}>Save</button>
        </div>
      </div>
    </div> : null}</>;
}
function Log({rows=[]}) {
 return <div className="log">{rows.length?rows.map(row=><div key={row.id}><small>{new Date(row.created_at).toLocaleTimeString()}</small><b>{row.level}</b><div className="logBody"><span>{row.message}</span></div></div>):<div className="muted">The dashboard includes the last 200 engine logs when the database is connected.</div>}</div>;
}

createRoot(document.getElementById('root')).render(<AppErrorBoundary><App /></AppErrorBoundary>);