const safeText = value => String(value ?? '')
  .replace(/(api[-_ ]?key|api[-_ ]?secret|signature|authorization|password|token)\s*[:=]\s*(?:Bearer\s+)?["']?[^,\s"'&]+/gi, '$1=[REDACTED]')
  .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
  .replace(/[\r\n\t]+/g, ' ')
  .slice(0, 240);

const SAFE_DETAIL_KEYS = new Set([
  'code', 'name', 'message', 'error', 'error_code', 'error_message',
  'status', 'success', 'reason', 'type', 'field', 'parameter'
]);

function safeDeltaDetails(value, depth = 0) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || depth > 1) return null;
  const output = {};
  for (const [key, item] of Object.entries(value)) {
    if (!SAFE_DETAIL_KEYS.has(key.toLowerCase())) continue;
    if (item === null || ['string', 'number', 'boolean'].includes(typeof item)) {
      output[key] = typeof item === 'string' ? safeText(item) : item;
    } else if (key.toLowerCase() === 'error') {
      const nested = safeDeltaDetails(item, depth + 1);
      if (nested && Object.keys(nested).length) output.error = nested;
    }
  }
  return Object.keys(output).length ? output : null;
}

/**
 * Produces an allowlisted, credential-redacted diagnostic for a failed
 * Testnet entry. Never serialize request headers, signatures, or raw bodies.
 */
export function buildExecutionFailureDiagnostics(error) {
  const statusValue = Number(error?.status ?? error?.statusCode);
  const status = Number.isInteger(statusValue) && statusValue >= 100 && statusValue <= 599
    ? statusValue : null;
  return {
    failureStage: safeText(error?.failureStage || 'ENTRY_PREFLIGHT_OR_ORDER_SUBMIT'),
    errorName: safeText(error?.name || 'Error'),
    errorCode: safeText(error?.code || 'unknown'),
    httpStatus: status,
    reason: safeText(error?.message || error || 'Unknown execution failure'),
    deltaError: safeDeltaDetails(error?.details),
    orderRoutingAttempted: error?.orderRoutingAttempted === true,
    ambiguous: error?.ambiguous === true,
    doNotBlindlyRetry: error?.ambiguous === true || (error?.orderRoutingAttempted === true && status === null)
  };
}
