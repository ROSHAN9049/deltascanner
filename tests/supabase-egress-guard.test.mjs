import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSupabaseEgressGuard } from '../server/supabase-egress-guard.mjs';
function fixture(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'delta-egress-')), stateFile = join(dir, 'usage.json');
  const guard = createSupabaseEgressGuard({ stateFile, monthlyBudgetBytes: 10000, dailyBudgetBytes: 5000, maxResponseBytes: 1024, fetchImpl: async () => new Response('[{"ok":true}]'), ...options });
  return { dir, stateFile, guard };
}
test('accounts request and response bytes and persists usage across guard instances', async () => {
  const f = fixture();
  try {
    await f.guard.fetchText('https://example.supabase.co/rest/v1/dd_settings', { headers: { apikey: 'test' } });
    const state = JSON.parse(readFileSync(f.stateFile, 'utf8')); assert.ok(state.monthBytes > 0); assert.equal(state.monthBytes, state.dayBytes);
    const restarted = createSupabaseEgressGuard({ stateFile: f.stateFile, monthlyBudgetBytes: 10000, dailyBudgetBytes: 5000, maxResponseBytes: 1024, fetchImpl: async () => new Response('[]') });
    assert.equal(restarted.usage().monthBytes, state.monthBytes);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});
test('blocks before network request when daily budget would be exceeded', async () => {
  let calls = 0; const f = fixture({ dailyBudgetBytes: 1100, fetchImpl: async () => { calls += 1; return new Response('[]'); } });
  try { await assert.rejects(f.guard.fetchText('https://example.supabase.co/rest/v1/dd_settings'), /daily egress budget exhausted/); assert.equal(calls, 0); }
  finally { rmSync(f.dir, { recursive: true, force: true }); }
});
test('rejects oversized response bodies and accounts consumed bytes', async () => {
  const f = fixture({ maxResponseBytes: 4, fetchImpl: async () => new Response('123456789') });
  try { await assert.rejects(f.guard.fetchText('https://example.supabase.co/rest/v1/dd_settings'), /response exceeded/); assert.ok(f.guard.usage().monthBytes > 0); }
  finally { rmSync(f.dir, { recursive: true, force: true }); }
});
test('corrupt persisted state fails closed without making a network request', async () => {
  let calls = 0; const f = fixture({ fetchImpl: async () => { calls += 1; return new Response('[]'); } });
  try { writeFileSync(f.stateFile, '{bad json'); await assert.rejects(f.guard.fetchText('https://example.supabase.co/rest/v1/dd_settings')); assert.equal(calls, 0); }
  finally { rmSync(f.dir, { recursive: true, force: true }); }
});
