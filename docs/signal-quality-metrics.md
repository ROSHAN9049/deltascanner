# Signal Quality Metrics

## 1. Measure before recalibrating

The scanner persists repeated `dd_signals` observations. A symbol/strategy can appear many times in one day, so raw row counts and score histograms are not counts of distinct actionable opportunities. Review stage, readiness, blockers and recorded trade history separately before changing a threshold or gate.

The signal-frequency report performs aggregation in PostgreSQL. It does not export millions of raw signal rows and does not query any removed integration/event table.

## 2. Score, stage, readiness and blockers

A score is not proof that a signal is actionable.

- **CONFIRMED stage** is a persisted stage label; it does not guarantee `ready=true`.
- **ready=true** is the worker's readiness flag.
- **ready=true and an empty `blocked_reasons` array** is the report's stricter action-ready subset.
- **Unique (symbol, strategy, UTC date) tuples** collapse repeated scans within a day. This is a frequency proxy, not a unique entry or trade ID.

The report keeps `dd_signals.blocked_reasons` and `dd_signals.details.blocked` separate. The former records downstream engine gates; the latter may retain strategy-evaluation reasons. Do not combine the two counts or assume every reason came from the same evaluation stage.

## 3. Seven-day metrics

The report provides:

1. Total signal observations with `captured_at > NOW() - INTERVAL '7 days'`.
2. Unique symbols and unique symbol/strategy combinations.
3. CONFIRMED-stage observations.
4. Observations with `ready=true`.
5. Observations with `ready=true` and an empty blocker array.
6. Unique ready (symbol, strategy) combinations.
7. Unique ready (symbol, strategy, UTC date) tuples, counted once per day.
8. A separate correlation between action-ready signals and recorded `dd_trades`, using symbol, compatible side when available, and a ±5-minute timestamp window.

Trade correlation is heuristic, not proof that a signal caused a trade. If the table, required columns, timestamps or identifiers are incomplete—or matches are ambiguous—the report returns UNKNOWN rather than inventing a zero. `dd_trades` represents recorded closed-trade aggregates, not every raw exchange fill.

## 4. Run the report

### GitHub Actions

1. Open the repository's **Actions** tab.
2. Select **Signal frequency report**.
3. Choose **Run workflow** on the intended branch.
4. Confirm the `DATABASE_URL` repository secret is configured; its value is never printed.
5. Review the run summary and download `signal-frequency-report.json` from the artifact.

The workflow is manually dispatched, uses Node.js 22 and runs SQL aggregates directly against PostgreSQL.

### Manual

Set `DATABASE_URL` in the local environment without including its value in a command or log, then run:

    npm install --no-audit --no-fund
    node scripts/signal-frequency-report.mjs --output=signal-frequency-report.json

The report prints aligned tables and writes a JSON aggregate report. It reads signal/trade history using SELECT-only queries.

## 5. Interpret carefully

- CONFIRMED/day is not actionable opportunity frequency.
- ready=true/day is a repeated-observation count and may be inflated by repeated scans.
- ready=true with no blockers/day is stricter but still counts repeated observations.
- Unique ready (symbol, strategy, UTC date) per day is a conservative frequency proxy. It may undercount multiple legitimate entries on the same day and is not a definitive trade count.
- Recorded `dd_trades` rows are aggregate closed-trade records. One trade can refer to multiple entry/exit fill IDs.
- Correlation is heuristic. Ambiguous or incomplete matches remain UNKNOWN.

For an initial target of 2–8 actionable opportunities/day, use the seven-day unique ready-tuple metric as a monitoring guide—not a performance guarantee or risk recommendation. Below two/day, inspect data coverage and blockers. Within 2–8/day, validate recorded trade evidence. Above eight/day, investigate repeated opportunities and over-signaling before considering any reviewed recalibration.

Do not recalibrate from CONFIRMED counts alone. Review readiness, unique ready-tuple frequency, blocker distributions and recorded trade history together.

## 6. Coverage and retention

- The report aggregates all signal rows in the rolling seven-day window; it does not apply a raw-row export limit.
- The all-time count and oldest timestamp measure the history currently retained in `dd_signals`; they do not independently establish the database retention policy.
- `dd_signal_cache` is a latest snapshot per symbol/strategy and is not historical signal evidence.
- Daily grouping uses UTC calendar dates. A rolling seven-day interval can touch eight UTC dates because its endpoints may fall partway through separate days.
- `dd_trades` contains closed-trade aggregates. `dd_fills` is not used as the report's closed-trade source.
- Missing/out-of-range scores are reported separately from score-band percentages.
- Engine/downstream blockers and strategy-evaluation blockers remain separate.

The current database retention policy is deliberately narrow: `dd_signals` 14 days; `dd_engine_logs` and `dd_option_cache` 3 days; `dd_iv_history` retention deferred. The financial ledgers `dd_trades`, `dd_fills` and `dd_delta_positions` are never retention targets.
