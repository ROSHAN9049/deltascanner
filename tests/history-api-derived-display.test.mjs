import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../src/main.jsx', import.meta.url), 'utf8');
const history = await readFile(new URL('../src/UnifiedTradeHistory.jsx', import.meta.url), 'utf8');
const api = await readFile(new URL('../api/engine/state.js', import.meta.url), 'utf8');

test('dashboard exposes one consolidated Trade History tab for all strategy records', () => {
  assert.match(source, /\['trade-history','Trade History'\]/);
  assert.match(source, /tab === 'trade-history' && <>\s*<UnifiedTradeHistory/);
  assert.match(source, /<PNL trades=\{trades\} settings=\{settings\}/);
  assert.match(source, /tab === 'positions' && <DeltaTestnetPositions/);
  assert.match(source, /<th>Order ID<\/th>/);
  assert.doesNotMatch(source, /\['rotation','Profit Rotation'\]|\['live','Live Trading'\]|tab === 'pnl'/);
  assert.match(source, /futuresTrades=\{trades\}/);
  assert.match(source, /optionPositions=\{optionsTradePositions\}/);
  assert.match(source, /fillRows=\{fillRows\}/);
  assert.doesNotMatch(source, /momentum-history|scalp-history|options-trade-history|Mom History|Scalp History|Options Trade History/);
  assert.doesNotMatch(source, /Tradetron|tradetron|apiDerivedTrades|apiDerivedTradeCount/);
});

test('unified history keeps exchange fills distinct from verified trade lifecycle P&L', () => {
  assert.match(history, /FILL ONLY/);
  assert.match(history, /P&L NOT DERIVED/);
  assert.match(history, /CLOSED_EXTERNALLY/);
  assert.match(history, /P&amp;L NOT VERIFIED/);
  assert.match(history, /NET VERIFIED/);
  assert.match(history, /paper_only|PAPER ONLY/);
  assert.match(history, /does not modify or delete database history/);
  assert.match(history, /item\.exchange_order_id/);
  assert.match(api, /select\('dd_fills', 'order=created_at\.desc&limit=1000'\)/);
  assert.match(api, /deltaTestnetFillHistoryComplete/);
});

test('the dashboard no longer renders mirror coverage or signal record sections', () => {
  for (const oldSection of [
    'Tradetron Execution Coverage',
    'Legacy Data · Tradetron Live Mirror',
    'Tradetron Live Mirror',
    'Tradetron Signal Records',
    'function TradetronActivity',
    'function TradetronDeveloperApiPanel',
    '/api/tradetron/webhook'
  ]) assert.equal(source.includes(oldSection), false, oldSection + ' must be removed');
});
