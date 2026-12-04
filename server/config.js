import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseGridMaxConcurrentSymbols, resolveDeltaTestnetGridSymbolPool, resolveDirectDeltaExecutionEnabled } from '../worker/execution/execution-route-policy.mjs';

// Support a local .env file without overwriting injected runtime environment values.
function loadLocalEnvFile() {
  const envPath = fileURLToPath(new URL('../.env', import.meta.url));
  let contents;
  try { contents = readFileSync(envPath, 'utf8'); }
  catch (error) { if (error?.code === 'ENOENT') return; throw error; }
  for (const line of contents.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!match || process.env[match[1]] !== undefined) continue;
    let value = match[2] || '';
    if (value.length >= 2 && ((value[0] === '"' && value.at(-1) === '"') ||
        (value[0] === "'" && value.at(-1) === "'"))) {
      const quote = value[0];
      value = value.slice(1, -1);
      if (quote === '"') value = value.replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\"/g, '"');
    } else {
      value = value.replace(/\s+#.*$/, '').trim();
    }
    process.env[match[1]] = value;
  }
}
loadLocalEnvFile();

export function parseDeltaExecutionMode(value) {
  const mode = String(value ?? 'disabled').trim().toLowerCase();
  if (mode === 'live') throw new Error('Live mode requires explicit user approval via code change');
  if (!['testnet', 'disabled'].includes(mode)) {
    throw new Error('DELTA_EXECUTION_MODE must be either "testnet" or "disabled" for now');
  }
  return mode;
}

const deltaExecutionMode = parseDeltaExecutionMode(process.env.DELTA_EXECUTION_MODE);
const deltaTestnetRestBase = String(process.env.DELTA_TESTNET_REST_BASE || 'https://cdn-ind.testnet.deltaex.org').trim().replace(/\/+$/, '');
const deltaTestnetWsUrl = String(process.env.DELTA_TESTNET_WS_URL || 'wss://socket-ind.testnet.deltaex.org').trim();
// Scanner prices/candles always come from the liquid production public feed.
// Testnet is reserved for authenticated account, order and position operations.
const marketDataRestBase = 'https://api.india.delta.exchange';
const publicMarketDataWs = 'wss://public-socket.india.delta.exchange';
if (deltaExecutionMode === 'testnet' && deltaTestnetRestBase !== 'https://cdn-ind.testnet.deltaex.org') {
  throw new Error('DELTA_TESTNET_REST_BASE must use the hardcoded Delta India Testnet endpoint');
}
if (deltaExecutionMode === 'testnet' && deltaTestnetWsUrl !== 'wss://socket-ind.testnet.deltaex.org') {
  throw new Error('DELTA_TESTNET_WS_URL must use the private Delta India Testnet WebSocket endpoint');
}

const requested = String(process.env.DELTA_ENVIRONMENT || 'SIGNAL_ONLY').toUpperCase();
const environment = requested === 'TESTNET' ? 'TESTNET' : 'SIGNAL_ONLY';
const signalOnly = environment === 'SIGNAL_ONLY';

let gridPoolResolution;
try {
  gridPoolResolution = resolveDeltaTestnetGridSymbolPool(
    process.env.GRID_SYMBOL_POOL,
    process.env.GRID_SYMBOLS
  );
} catch (error) {
  // A stale legacy GRID_SYMBOLS value must not prevent the API from booting.
  // Keep explicit GRID_SYMBOL_POOL errors strict; only fall back when the
  // deprecated two-symbol override is invalid. The fallback is still bounded
  // by the verified Delta India Testnet allowlist and product metadata checks.
  if (String(process.env.GRID_SYMBOL_POOL || '').trim()) throw error;
  console.warn('[Config] Ignoring invalid legacy GRID_SYMBOLS; using the verified default Grid pool:', error?.message || error);
  gridPoolResolution = resolveDeltaTestnetGridSymbolPool('', '');
}
const gridSymbols = gridPoolResolution.symbols;
const gridMaxConcurrentSymbols = parseGridMaxConcurrentSymbols(
  process.env.GRID_MAX_CONCURRENT_SYMBOLS,
  gridSymbols.length
);
const gridExecutionFlag = String(process.env.GRID_EXECUTION_ALLOWED || '').trim().toLowerCase();
const gridExecutionRequested = gridExecutionFlag === 'true' ||\n  (gridExecutionFlag === '' && environment === 'TESTNET' && deltaExecutionMode === 'testnet');
const gridTrailingEnabled = String(process.env.GRID_TRAILING_ENABLED || '').trim().toLowerCase() === 'true';
const gridAutoRangeEnabled = String(process.env.GRID_AUTO_RANGE_ENABLED || '').trim().toLowerCase() === 'true';
const gridAtrMultiplier = Number.isFinite(Number(process.env.GRID_ATR_MULTIPLIER)) && Number(process.env.GRID_ATR_MULTIPLIER) > 0
  ? Number(process.env.GRID_ATR_MULTIPLIER) : 2.5;
const gridMinRangePct = Number.isFinite(Number(process.env.GRID_MIN_RANGE_PCT)) && Number(process.env.GRID_MIN_RANGE_PCT) > 0
  ? Number(process.env.GRID_MIN_RANGE_PCT) : 2;
const gridMaxRangePct = Number.isFinite(Number(process.env.GRID_MAX_RANGE_PCT)) && Number(process.env.GRID_MAX_RANGE_PCT) >= gridMinRangePct
  ? Number(process.env.GRID_MAX_RANGE_PCT) : 20;
const directDeltaExecutionEnabled = resolveDirectDeltaExecutionEnabled(environment, deltaExecutionMode);
// Grid has an additional explicit opt-in, and can never run outside the
// worker's already-locked Delta India TESTNET execution profile.
const gridExecutionAllowed = gridExecutionRequested &&
  directDeltaExecutionEnabled === true &&
  deltaExecutionMode === 'testnet' &&
  environment === 'TESTNET' &&
  gridSymbols.length >= 1 && gridSymbols.length <= 6;

export const CONFIG = Object.freeze({
  environment,
  signalOnly,
  deltaExecutionMode,
  deltaTestnetRestBase,
  deltaTestnetWsUrl,
  marketDataRestBase,
  // Direct order routing is enabled only in the explicit Demo/Testnet profile.
  directDeltaExecutionEnabled,
  gridExecutionAllowed,
  gridTrailingEnabled,
  gridAutoRangeEnabled,
  gridAtrMultiplier,
  gridMinRangePct,
  gridMaxRangePct,
  gridSymbols,
  gridSymbolPool: gridSymbols,
  gridRequestedSymbolPool: gridPoolResolution.requestedSymbols,
  gridSymbolPoolSource: gridPoolResolution.source,
  gridRejectedPoolSymbols: gridPoolResolution.rejectedSymbols,
  gridMaxConcurrentSymbols,
  // Keep private REST operations on the environment-specific API base. Public
  // scanner data has an explicit production feed, independent of execution mode.
  restBase: signalOnly ? 'https://api.india.delta.exchange' : 'https://cdn-ind.testnet.deltaex.org',
  publicWs: publicMarketDataWs,
  privateWs: signalOnly ? '' : 'wss://socket-ind.testnet.deltaex.org',
  apiKey: signalOnly ? '' : String(process.env.DELTA_TESTNET_API_KEY || '').trim(),
  apiSecret: signalOnly ? '' : String(process.env.DELTA_TESTNET_API_SECRET || '').trim(),
  engineSecret: process.env.ENGINE_SECRET || '',
  supabaseUrl: process.env.SUPABASE_URL || '',
  supabaseSecretKey: process.env.SUPABASE_SECRET_KEY || '',
  supabaseServiceRoleKey: process.env.SUPABASE_SERVICE_ROLE_KEY || '',
  supabaseAdminKey: process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '',
  workerId: process.env.WORKER_ID || ('delta-signal-worker-' + process.pid),
});
