import test from 'node:test';
import assert from 'node:assert/strict';
import { buildExecutionFailureDiagnostics } from '../worker/execution/execution-error-diagnostics.mjs';

test('execution failure diagnostics retain safe Delta rejection context', () => {
  const error = new Error('Delta Testnet POST /v2/orders failed (403): ip_not_whitelisted_for_api_key');
  error.status = 403;
  error.code = 'ip_not_whitelisted_for_api_key';
  error.failureStage = 'DELTA_ORDER_SUBMIT';
  error.orderRoutingAttempted = true;
  error.details = { error: { code: 'ip_not_whitelisted_for_api_key', message: 'IP not whitelisted' }, signature: 'must-not-leak' };

  assert.deepEqual(buildExecutionFailureDiagnostics(error), {
    failureStage: 'DELTA_ORDER_SUBMIT',
    errorName: 'Error',
    errorCode: 'ip_not_whitelisted_for_api_key',
    httpStatus: 403,
    reason: 'Delta Testnet POST /v2/orders failed (403): ip_not_whitelisted_for_api_key',
    deltaError: { error: { code: 'ip_not_whitelisted_for_api_key', message: 'IP not whitelisted' } },
    orderRoutingAttempted: true,
    ambiguous: false,
    doNotBlindlyRetry: false
  });
});

test('execution failure diagnostics redact credential-like values and preserve preflight stage', () => {
  const error = new Error('request failed api_secret=top-secret');
  error.details = { message: 'authorization=Bearer private-token', raw_body: 'not allowed' };

  const result = buildExecutionFailureDiagnostics(error);
  assert.equal(result.failureStage, 'ENTRY_PREFLIGHT_OR_ORDER_SUBMIT');
  assert.equal(result.orderRoutingAttempted, false);
  assert.doesNotMatch(result.reason, /top-secret/);
  assert.deepEqual(result.deltaError, { message: 'authorization=Bearer [REDACTED]' });
});
