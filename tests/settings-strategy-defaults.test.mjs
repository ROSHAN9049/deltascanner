import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source=await readFile(new URL('../src/main.jsx',import.meta.url),'utf8');
const start=source.indexOf('function Settings({');
const end=source.indexOf('\nfunction Log(',start);
assert.notEqual(start,-1);
assert.notEqual(end,-1);
const settings=source.slice(start,end);

test('Strategy Defaults documents the implemented Momentum RSI gate',()=>{
  assert.match(settings,/Momentum: EMA9\/21\/50 \+ RSI BUY 45–80 \/ SELL 20–55 \+ adaptive volume gate \+ minimum SL distance ≥1\.50%/);
  assert.doesNotMatch(settings,/RSI 54–68 \/ 32–46/);
});

test('Strategy Defaults accurately describes Sniper Scalping',()=>{
  assert.ok(settings.includes('Scalping: 1m liquidity sweep + reclaim + 5m EMA9/21 trend + &gt;2.5x volume + sweep-wick SL (0.1% buffer) + fixed 3R TP (no trailing)'));
  assert.doesNotMatch(settings,/Scalping: 1m EMA entry.*VWAP/);
  assert.ok(settings.includes('Sniper Scalping &gt;2.5x previous 20 closed 1m volume SMA'));
  assert.ok(settings.includes('fixed 3R exchange TP; no trailing'));
  assert.doesNotMatch(settings,/scalping default 1\.25x|Scalping ≤3\.00x ATR|Scalping ≤2\.50x ATR/);
});

test('Strategy Defaults is Delta Testnet-focused and discloses exit-safety limitations',()=>{
  assert.match(settings,/Exits: Verify Delta Testnet exit orders and close events in the Delta Testnet Positions tab/);
  assert.match(settings,/Trailing stop: Do not assume trailing protection unless it is confirmed by the Delta Testnet execution configuration/);
  assert.match(settings,/These defaults describe scanner signal logic/);
  assert.match(settings,/Confirm active order protections and exit handling in the Delta Testnet execution view/);
  assert.doesNotMatch(settings,/Tradetron|tradetron|bridge monitor/i);
});
