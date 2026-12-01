import React, { useMemo, useState } from 'react';

const text = value => value === null || value === undefined || value === '' ? '—' : String(value);
const number = value => value === null || value === undefined || value === '' || !Number.isFinite(Number(value)) ? null : Number(value);
const dateValue = value => {
  if (!value) return '';
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }) : '';
};
const timestamp = value => {
  const parsed = Date.parse(value || '');
  return Number.isFinite(parsed) ? parsed : 0;
};
const rawOf = row => {
  if (row?.raw && typeof row.raw === 'object') return row.raw;
  if (typeof row?.raw === 'string') { try { return JSON.parse(row.raw); } catch { return {}; } }
  return {};
};

function normalizeFutures(row) {
  return {
    key: 'futures:' + String(row.execution_id || row.id || row.closed_at || ''),
    at: row.closed_at || row.updated_at || row.created_at,
    symbol: row.symbol, mode: 'DELTA TESTNET', strategy: row.strategy || 'UNKNOWN',
    side: row.side, entry: row.entry_price, exit: row.exit_price, qty: row.qty,
    pnl: row.net_pnl_verified === true ? number(row.net_pnl) : null,
    pnlLabel: row.net_pnl_verified === true && number(row.net_pnl) !== null ? 'NET VERIFIED' : 'UNVERIFIED',
    status: row.status || 'CLOSED', exitReason: row.exit_reason,
    orderId: row.execution_id || row.id, source: 'FUTURES', paper: false
  };
}

function normalizeOption(position, orders) {
  const raw = rawOf(position);
  const entryId = String(position.entry_order_id || '');
  const matching = (Array.isArray(orders) ? orders : []).filter(order => String(order.symbol || '') === String(position.symbol || ''));
  const exit = matching.filter(order => String(order.role || order.raw?.role || '').toUpperCase() === 'EXIT')
    .filter(order => !position.opened_at || timestamp(order.created_at) >= timestamp(position.opened_at))
    .sort((a, b) => timestamp(b.created_at) - timestamp(a.created_at))[0];
  const exitRaw = rawOf(exit);
  const exitPrice = position.short_exit_premium ?? raw.exit_fill_price ?? exitRaw.average_fill_price ?? exitRaw.fill_price ?? exit?.limit_price;
  const paper = position.paper_only === true;
  const pnlValue = paper
    ? number(position.status === 'CLOSED' ? position.realized_pnl : position.unrealized_pnl)
    : position.realized_pnl_verified === true ? number(position.realized_pnl) : null;
  const orderIds = [entryId, raw.exit_order_id, exitRaw.exchange_order_id, exit?.id, exit?.raw?.exchange_order_id]
    .filter(Boolean).filter((id, index, list) => list.indexOf(id) === index).join(' / ');
  return {
    key: 'options:' + String(position.position_key || entryId || position.opened_at || ''),
    at: position.opened_at || position.updated_at, symbol: position.symbol,
    mode: paper ? 'PAPER ONLY' : 'DELTA TESTNET', strategy: position.strategy || 'OPTIONS',
    side: position.side, entry: position.entry_premium ?? raw.entry_premium,
    exit: exitPrice, qty: position.qty, pnl: pnlValue,
    pnlLabel: paper ? 'SIMULATED PREMIUM PTS' : pnlValue === null ? 'UNVERIFIED' : 'VERIFIED',
    status: position.status || 'UNKNOWN', exitReason: position.exit_reason || (paper ? 'SIMULATED' : ''),
    orderId: orderIds, source: 'OPTIONS', paper
  };
}

function normalizeFill(row, orders) {
  const orderId = String(row.order_id || '');
  const order = (Array.isArray(orders) ? orders : []).find(item =>
    [item.id, item.order_id, item.exchange_order_id, item.raw?.id, item.raw?.order_id, item.raw?.exchange_order_id]
      .some(value => String(value || '') === orderId)
  );
  return {
    key: 'fill:' + String(row.id || orderId + ':' + row.created_at),
    at: row.created_at, symbol: row.symbol || row.product_symbol,
    mode: 'DELTA TESTNET', strategy: order?.strategy || order?.raw?.strategy || 'FILL EVENT',
    side: String(row.side || '').toUpperCase(), entry: row.price, exit: null, qty: row.size,
    pnl: null, pnlLabel: 'FILL ONLY · P&L NOT DERIVED',
    status: 'FILL', exitReason: row.fill_type || row.reason || 'EXCHANGE FILL',
    orderId, source: 'FILL', paper: false
  };
}

export default function UnifiedTradeHistory({
  futuresTrades = [], optionPositions = [], optionOrders = [], fillRows = [], deltaOrders = [],
  accountDataProtected = false, futuresComplete = false, optionsComplete = false, fillComplete = false,
  defaultFromDate = '2026-12-01'
}) {
  const [strategyFilter, setStrategyFilter] = useState('ALL');
  const [statusFilter, setStatusFilter] = useState('ALL');
  const [fromDate, setFromDate] = useState(defaultFromDate);
  const [toDate, setToDate] = useState('');

  const rows = useMemo(() => [
    ...(Array.isArray(futuresTrades) ? futuresTrades : []).map(normalizeFutures),
    ...(Array.isArray(optionPositions) ? optionPositions : []).map(row => normalizeOption(row, optionOrders)),
    ...(Array.isArray(fillRows) ? fillRows : []).map(row => normalizeFill(row, deltaOrders))
  ].sort((a, b) => timestamp(b.at) - timestamp(a.at)), [futuresTrades, optionPositions, optionOrders, fillRows, deltaOrders]);

  const strategies = useMemo(() => [...new Set(rows.map(row => String(row.strategy || 'UNKNOWN').toUpperCase()))].sort(), [rows]);
  const visible = rows.filter(row => {
    const strategyOk = strategyFilter === 'ALL' || String(row.strategy || '').toUpperCase() === strategyFilter;
    const status = String(row.status || '').toUpperCase();
    const statusOk = statusFilter === 'ALL' || (statusFilter === 'OPEN' ? status === 'OPEN' : statusFilter === 'CLOSED' ? ['CLOSED', 'CLOSED_EXTERNALLY', 'FILLED', 'EXITED'].includes(status) : statusFilter === 'FILL' ? row.source === 'FILL' : ['FAILED', 'REJECTED', 'CANCELLED', 'CANCELED', 'EXPIRED'].includes(status));
    const day = dateValue(row.at);
    return strategyOk && statusOk && (!fromDate || (day && day >= fromDate)) && (!toDate || (day && day <= toDate));
  });

  if (accountDataProtected) return <section className="panel"><div className="panelTitle"><h2>Trade History</h2></div><div className="pad lockedText">Private trading history is locked. Unlock the dashboard session in Settings. Hidden data is not zero.</div></section>;

  const complete = futuresComplete && optionsComplete && fillComplete;
  return <section className="panel unifiedTradeHistory">
    <div className="panelTitle"><h2>Trade History</h2><span className="muted">{visible.length} / {rows.length} records</span></div>
    <div className="pad">
      {!complete ? <p className="warn">One or more history sources are incomplete. Visible records are not a complete account history; no missing values are treated as zero.</p> : null}
      <div className="historyFilters" role="group" aria-label="Trade history filters">
        <label>STRATEGY <select value={strategyFilter} onChange={event => setStrategyFilter(event.target.value)}><option value="ALL">All strategies</option>{strategies.map(strategy => <option key={strategy} value={strategy}>{strategy}</option>)}</select></label>
        <label>STATUS <select value={statusFilter} onChange={event => setStatusFilter(event.target.value)}><option value="ALL">All statuses</option><option value="OPEN">Open</option><option value="CLOSED">Closed</option><option value="FILL">Fill events</option><option value="FAILED">Failed / Cancelled</option></select></label>
        <label>FROM <input type="date" value={fromDate} onChange={event => setFromDate(event.target.value)} /></label>
        <label>TO <input type="date" value={toDate} onChange={event => setToDate(event.target.value)} /></label>
        <button type="button" onClick={() => { setStrategyFilter('ALL'); setStatusFilter('ALL'); setFromDate(defaultFromDate); setToDate(''); }}>RESET</button>
      </div>
      <div className="tablewrap"><table><thead><tr><th>TIME (IST)</th><th>SYMBOL</th><th>MODE</th><th>STRATEGY</th><th>SIDE</th><th>ENTRY</th><th>EXIT</th><th>QTY</th><th>NET P&amp;L (USD / PTS)</th><th>STATUS</th><th>EXIT REASON</th><th>ORDER / EXECUTION ID</th></tr></thead><tbody>
        {visible.map(row => {
          const pnlText = row.pnl === null
            ? row.pnlLabel
            : row.source === 'OPTIONS' && row.paper
              ? row.pnl.toLocaleString('en-IN', { maximumFractionDigits: 8 }) + ' pts'
              : ((row.source === 'FUTURES' || row.source === 'OPTIONS') ? '$' : '') + row.pnl.toLocaleString('en-IN', { maximumFractionDigits: 8 });
          return <tr key={row.key}>
            <td>{row.at ? new Date(row.at).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) : '—'}</td>
            <td className="symbol">{text(row.symbol)}</td><td>{row.mode}</td><td>{text(row.strategy)}</td>
            <td className={row.side === 'BUY' ? 'up' : row.side === 'SELL' ? 'down' : 'muted'}>{text(row.side)}</td>
            <td>{text(row.entry)}</td><td>{text(row.exit)}</td><td>{text(row.qty)}</td>
            <td className={row.pnl === null ? 'muted' : row.pnl >= 0 ? 'up' : 'down'}>{pnlText}</td>
            <td>{row.paper ? <span className="historyStatus pending">PAPER ONLY · SIMULATED</span> : null}{row.status === 'CLOSED_EXTERNALLY' ? <span className="badge muted">CLOSED EXTERNALLY · P&amp;L NOT VERIFIED</span> : null}<span className="historyStatus">{text(row.status).toUpperCase()}</span></td>
            <td>{text(row.exitReason)}</td><td>{text(row.orderId)}</td>
          </tr>;
        })}
        {!visible.length ? <tr><td colSpan={12}>No trade records match the selected filters.</td></tr> : null}
      </tbody></table></div>
      <p className="muted">Futures and Options lifecycle P&amp;L is shown only when verified. Exchange fill events are listed separately as execution evidence and are not assigned standalone P&amp;L. Paper-only rows are clearly marked as simulated. This tab combines records for display and does not modify or delete database history.</p>
    </div>
  </section>;
}
