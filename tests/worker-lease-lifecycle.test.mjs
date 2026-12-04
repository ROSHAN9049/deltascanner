// NOTE: Tests not executed by AI. User runs locally with:
//   node --test tests/worker-lease-lifecycle.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createLeaseManager, getLeaseTtlSeconds } from '../worker/lease-manager.mjs';
import {
  createDeltaTestnetHealthProbe,
  DELTA_TESTNET_HEALTH_URL,
  DELTA_TESTNET_HEALTH_CACHE_TTL_MS
} from '../server/delta-testnet-health.js';

function timerHarness() {
  const scheduled = [];
  const cleared = new Set();
  return {
    scheduled, cleared,
    setIntervalFn(callback, ms) {
      const timer = { callback, ms, unref() { this.unrefed = true; } };
      scheduled.push(timer);
      return timer;
    },
    clearIntervalFn(timer) { cleared.add(timer); }
  };
}
function httpResponse(status, payload) {
  return { status, ok: status >= 200 && status < 300, async json() { return payload; } };
}

test('lease TTL defaults to 60 seconds and validates an environment override', () => {
  assert.equal(getLeaseTtlSeconds(''), 60);
  assert.equal(getLeaseTtlSeconds('120'), 120);
  assert.throws(() => getLeaseTtlSeconds('20'), /between 30 and 3600/);
  assert.throws(() => getLeaseTtlSeconds('not-a-number'), /between 30 and 3600/);
});

test('lease is acquired once, renews on a 15-second timer, and is not released per scan', async () => {
  const timers = timerHarness();
  let acquireCalls = 0, renewCalls = 0, releaseCalls = 0;
  const manager = createLeaseManager({
    leaseId: 'lease-a', workerId: 'worker-a', ttlSeconds: 60,
    renewEveryMs: 15_000, setIntervalFn: timers.setIntervalFn, clearIntervalFn: timers.clearIntervalFn,
    async acquireFn() { acquireCalls += 1; return true; },
    async renewFn() { renewCalls += 1; return true; },
    async releaseFn() { releaseCalls += 1; return true; }
  });
  await manager.start();
  assert.equal(acquireCalls, 1);
  assert.equal(manager.isHeld, true);
  assert.equal(timers.scheduled.length, 1);
  assert.equal(timers.scheduled[0].ms, 15_000);
  assert.equal(timers.scheduled[0].unrefed, true);
  await manager.renewNow();
  assert.equal(renewCalls, 1);
  assert.equal(releaseCalls, 0);
  assert.equal(manager.isHeld, true);
  await manager.release();
});

test('denied renewal marks ownership lost and stops the renewal timer', async () => {
  const timers = timerHarness(), lost = [];
  const manager = createLeaseManager({
    leaseId: 'lease-b', workerId: 'worker-b', ttlSeconds: 60,
    setIntervalFn: timers.setIntervalFn, clearIntervalFn: timers.clearIntervalFn,
    async acquireFn() { return true; }, async renewFn() { return false; },
    async releaseFn() { return true; },
    async onLeaseLost(error) { lost.push(error.message); }
  });
  await manager.start();
  assert.equal(await manager.renewNow(), false);
  assert.equal(manager.isHeld, false);
  assert.equal(manager.isAcquired, false);
  assert.equal(timers.cleared.has(timers.scheduled[0]), true);
  assert.match(lost[0], /ownership was lost/);
});

test('transient renewal error fails closed until a later confirmed renewal', async () => {
  const timers = timerHarness(), errors = [];
  let attempts = 0;
  const manager = createLeaseManager({
    leaseId: 'lease-c', workerId: 'worker-c', ttlSeconds: 60,
    setIntervalFn: timers.setIntervalFn, clearIntervalFn: timers.clearIntervalFn,
    async acquireFn() { return true; },
    async renewFn() { attempts += 1; if (attempts === 1) throw new Error('temporary database timeout'); return true; },
    async releaseFn() { return true; }, async onError(error) { errors.push(error.message); }
  });
  await manager.start();
  assert.equal(await manager.renewNow(), false);
  assert.equal(manager.isAcquired, true);
  assert.equal(manager.isHealthy, false);
  assert.equal(manager.isHeld, false);
  assert.equal(await manager.renewNow(), true);
  assert.equal(manager.isHeld, true);
  assert.deepEqual(errors, ['temporary database timeout']);
  await manager.release();
});

test('release stops timers and calls the database release callback at most once', async () => {
  const timers = timerHarness();
  let releases = 0;
  const manager = createLeaseManager({
    leaseId: 'lease-d', workerId: 'worker-d', ttlSeconds: 60,
    setIntervalFn: timers.setIntervalFn, clearIntervalFn: timers.clearIntervalFn,
    async acquireFn() { return true; }, async renewFn() { return true; },
    async releaseFn() { releases += 1; return true; }
  });
  await manager.start();
  assert.equal(await manager.release(), true);
  assert.equal(await manager.release(), true);
  assert.equal(releases, 1);
  assert.equal(timers.cleared.has(timers.scheduled[0]), true);
  assert.equal(manager.isHeld, false);
});

test('Delta Testnet health probe reports a valid public API response', async () => {
  let requestedUrl = '';
  const probe = createDeltaTestnetHealthProbe({
    now: () => 1_790_000_000_000,
    async fetchImpl(url) { requestedUrl = url; return httpResponse(200, { success: true, result: [] }); }
  });
  const result = await probe();
  assert.equal(requestedUrl, DELTA_TESTNET_HEALTH_URL);
  assert.equal(result.healthy, true);
  assert.equal(result.status, 200);
  assert.equal(result.source, 'delta-testnet-public-api');
  assert.equal(result.cached, false);
  assert.equal(result.error, null);
});

test('Delta Testnet health cache suppresses repeated pings for 20 seconds', async () => {
  let now = 1_790_000_000_000, calls = 0;
  const probe = createDeltaTestnetHealthProbe({
    now: () => now,
    async fetchImpl() { calls += 1; return httpResponse(200, { success: true, result: [] }); }
  });
  assert.equal((await probe()).cached, false);
  assert.equal((await probe()).cached, true);
  assert.equal(calls, 1);
  assert.equal(DELTA_TESTNET_HEALTH_CACHE_TTL_MS, 20_000);
  now += 20_001;
  assert.equal((await probe()).cached, false);
  assert.equal(calls, 2);
});

test('HTTP errors and explicit API failure both report exchange unhealthy', async () => {
  const httpFailure = createDeltaTestnetHealthProbe({
    now: () => 1_790_000_000_000,
    async fetchImpl() { return httpResponse(503, { success: false }); }
  });
  const failedResponse = await httpFailure();
  assert.equal(failedResponse.healthy, false);
  assert.equal(failedResponse.status, 503);
  assert.match(failedResponse.error, /HTTP 503/);
  const apiFailure = createDeltaTestnetHealthProbe({
    now: () => 1_790_000_000_000,
    async fetchImpl() { return httpResponse(200, { success: false }); }
  });
  const failedPayload = await apiFailure();
  assert.equal(failedPayload.healthy, false);
  assert.match(failedPayload.error, /success=false/);
});


test('malformed HTTP 200 payloads do not report exchange healthy', async () => {
  for (const payload of [
    {},
    { error: 'upstream unavailable' },
    { success: true },
    { success: true, result: {} },
    { success: null, result: [] }
  ]) {
    const probe = createDeltaTestnetHealthProbe({
      now: () => 1_790_000_000_000,
      async fetchImpl() { return httpResponse(200, payload); }
    });
    const result = await probe();
    assert.equal(result.healthy, false, JSON.stringify(payload));
    assert.match(result.error, /invalid health response/);
  }
});

test('network errors, invalid JSON, and timed-out requests all fail closed', async () => {
  const networkFailure = createDeltaTestnetHealthProbe({
    async fetchImpl() { throw new Error('network unreachable'); }
  });
  assert.equal((await networkFailure()).healthy, false);
  const jsonFailure = createDeltaTestnetHealthProbe({
    async fetchImpl() { return { ok: true, status: 200, async json() { throw new Error('invalid JSON'); } }; }
  });
  assert.equal((await jsonFailure()).healthy, false);
  let fireTimeout;
  const timeoutFailure = createDeltaTestnetHealthProbe({
    maxAttempts: 1,
    setTimeoutFn(callback) { fireTimeout = callback; return { unref() {} }; },
    clearTimeoutFn() {},
    async fetchImpl(_url, options) {
      return new Promise((resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(new Error('request aborted by timeout')), { once: true });
      });
    }
  });
  const pending = timeoutFailure();
  await Promise.resolve();
  assert.equal(typeof fireTimeout, 'function');
  fireTimeout();
  const timedOut = await pending;
  assert.equal(timedOut.healthy, false);
  assert.match(timedOut.error, /timeout|aborted/i);
});

test('maintenance resources are drained and re-created after engine recovery', async () => {
  const engine = await readFile(new URL('../worker/engine.mjs', import.meta.url), 'utf8');
  assert.match(engine, /this\.diskMonitorInFlight = null/);
  assert.match(engine, /runDiskHealthCheckSafely\(\)/);
  assert.match(engine, /this\.diskMonitorInterval = setInterval\(\(\) => \{\s*void this\.runDiskHealthCheckSafely\(\)/);
  const stopStart = engine.indexOf('  async stopMaintenanceTasks() {');
  const stopEnd = engine.indexOf('\\n  isDuplicateSignalObservation', stopStart);
  const stopBody = engine.slice(stopStart, stopEnd);
  assert.match(stopBody, /const pendingMaintenance = \[this\.diskMonitorInFlight, this\.retentionInFlight\]/);
  assert.match(stopBody, /await Promise\.allSettled\(pendingMaintenance\)/);
  assert.match(stopBody, /this\.maintenanceStarted = false/);
  assert.match(engine, /if \(hasMaintenanceDatabaseUrl\(\)\) await this\.runDiskHealthCheckSafely\(\)/);
});

test('engine pauses scans while lease ownership is uncertain and exits only after confirmed loss', async () => {
  const source = await readFile(new URL('../worker/engine.mjs', import.meta.url), 'utf8');
  const runStart = source.indexOf('  async run() {');
  const loopStart = source.indexOf('      while (this.running) {', runStart);
  const pauseGuard = source.indexOf('if (this.leaseEnforced && !this.leaseManager.isHeld)', loopStart);
  const scanCycle = source.indexOf('cycle = this.scanOnce()', loopStart);
  assert.ok(runStart >= 0 && loopStart > runStart);
  assert.ok(pauseGuard > loopStart && scanCycle > pauseGuard);
  assert.ok(source.includes('Worker scan paused until trading lease renewal is confirmed'));
  assert.ok(source.includes('await sleep(5000);'));
  assert.ok(source.includes('if (!this.leaseManager.isAcquired) this.running = false;'));
  assert.ok(source.includes('no scan or entry attempt is permitted'));
});

test('startup waits and retries on lease contention without scanning or stealing ownership', async () => {
  const source = await readFile(new URL('../worker/engine.mjs', import.meta.url), 'utf8');
  const runStart = source.indexOf('  async run() {');
  const loopStart = source.indexOf('while (this.running && !this.leaseManager.isHeld)', runStart);
  const acquire = source.indexOf('await this.acquireLease();', loopStart);
  const sleepRetry = source.indexOf('await sleep(retryInMs);', loopStart);
  const scanLoop = source.indexOf('while (this.running) {', sleepRetry);
  assert.ok(runStart >= 0 && loopStart > runStart);
  assert.ok(acquire > loopStart && sleepRetry > acquire && scanLoop > sleepRetry);
  assert.match(source, /Worker startup waiting for trading lease owner to release it/);
  assert.match(source, /no scan or entry attempt is permitted/);
  assert.match(source, /if \(!this\.running \|\| !this\.leaseManager\.isHeld\) return;/);
});

test('health is lease-independent and schema ties renewal to lease plus worker ownership', async () => {
  const [engineSource, health, schema, migration] = await Promise.all([
    readFile(new URL('../worker/engine.mjs', import.meta.url), 'utf8'),
    readFile(new URL('../api/health.js', import.meta.url), 'utf8'),
    readFile(new URL('../db/schema.sql', import.meta.url), 'utf8'),
    readFile(new URL('../db/migrations/20261029100000_worker_lease_ownership.sql', import.meta.url), 'utf8')
  ]);
  const scanStart = engineSource.indexOf('  async scanOnce() {');
  const scanEnd = engineSource.indexOf('\n  async recordMemoryUsage', scanStart);
  const scanBody = engineSource.slice(scanStart, scanEnd);
  assert.doesNotMatch(scanBody, /await this\.acquireLease\(\)|await this\.releaseLease\(\)/);
  assert.match(engineSource, /renewEveryMs: 15_000/);
  assert.match(engineSource, /this\.activeScanPromise = cycle/);
  assert.match(engineSource, /Do not close scan dependencies or relinquish the lease while scanOnce/);
  assert.match(health, /const exchangeHealthy = exchangeProbeResult\?\.healthy === true/);
  assert.match(health, /const databaseHealthy = settingsResult\.ok && leaseResult\.ok/);
  assert.match(health, /execution health is UNKNOWN/);
  assert.match(health, /const workerLeaseActive = Number\.isFinite\(leaseExpiresMs\) && leaseExpiresMs > nowMs/);
  assert.match(schema, /lease_id = p_lease_id and worker_id = p_worker_id/);
  assert.match(migration, /lease_id = p_lease_id and worker_id = p_worker_id/);
});

test('migration runner explicitly includes worker lease ownership migration after base lease schema', async () => {
  const runner = await readFile(new URL('../scripts/apply-all-migrations.mjs', import.meta.url), 'utf8');
  const schemaIndex = runner.indexOf("'db/schema.sql'");
  const basePositionIndex = runner.indexOf("'db/migrations/20261024100000_delta_testnet_positions.sql'");
  const externalCloseIndex = runner.indexOf("'db/migrations/20261026120000_delta_position_external_close.sql'");
  const leaseMigrationIndex = runner.indexOf("'db/migrations/20261029100000_worker_lease_ownership.sql'");

  assert.ok(schemaIndex >= 0, 'base schema must run first');
  assert.ok(basePositionIndex > schemaIndex, 'Delta positions table migration follows the base schema');
  assert.ok(externalCloseIndex > basePositionIndex, 'external-close migration follows the positions table');
  assert.ok(leaseMigrationIndex > externalCloseIndex, 'lease ownership migration must be registered after its table exists');
});
