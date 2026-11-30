import { test } from 'node:test';
import assert from 'node:assert/strict';

test('Hostless API, worker and execution policy modules import without legacy platform services', async () => {
  const [config, engine, api, routePolicy] = await Promise.all([
    import('../server/config.js'),
    import('../worker/engine.mjs'),
    import('../server/hostless-api.mjs'),
    import('../worker/execution/execution-route-policy.mjs')
  ]);

  assert.ok(config.CONFIG);
  assert.equal(typeof engine.DeltaEngine, 'function');
  assert.ok(api);
  assert.equal(typeof routePolicy.assertDirectDeltaExecutionMode, 'function');
  assert.equal(routePolicy.isDirectDeltaExecutionMode('live'), false);
});
