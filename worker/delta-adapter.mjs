import crypto from 'node:crypto';
import { CONFIG } from '../server/config.js';
import { resolveHybridDeltaRequest } from './hybrid-market-policy.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function encodeQuery(params) {
  const pairs = [];
  for (const key of Object.keys(params || {}).sort()) {
    const value = params[key];
    if (value === undefined || value === null || value === '') continue;
    pairs.push(encodeURIComponent(key) + '=' + encodeURIComponent(String(value)));
  }
  return pairs.length ? '?' + pairs.join('&') : '';
}
function bodyText(body) {
  return body === undefined || body === null ? '' : JSON.stringify(body);
}
function hmac(secret, text) {
  return crypto.createHmac('sha256', secret).update(text, 'utf8').digest('hex');
}

/**
 * Public tickers and candles remain production-sourced. In Testnet execution
 * mode, product metadata must come from the Testnet catalog even when the
 * scanner's public-data environment is SIGNAL_ONLY.
 */
export function resolveDeltaRequestBase({
  method = 'GET',
  auth = false,
  productCatalog = false
} = {}, {
  base = CONFIG.restBase,
  marketDataBase = CONFIG.marketDataRestBase || 'https://api.india.delta.exchange',
  productCatalogBase = CONFIG.deltaTestnetRestBase || 'https://cdn-ind.testnet.deltaex.org'
} = {}) {
  const route = resolveHybridDeltaRequest({
    method,
    authenticated: auth,
    executionMetadata: productCatalog,
    testnetBase: auth ? base : productCatalogBase
  });
  if (route.purpose === 'LIVE_PUBLIC_MARKET_DATA' &&
      marketDataBase !== 'https://api.india.delta.exchange') {
    throw new Error('Hybrid live market data must use the fixed Delta India public endpoint');
  }
  return route.base;
}

export class DeltaAdapter {
  constructor() {
    if (!['TESTNET', 'SIGNAL_ONLY'].includes(CONFIG.environment)) throw new Error('Unsupported scanner environment');
    this.base = CONFIG.restBase;
    this.marketDataBase = CONFIG.marketDataRestBase || 'https://api.india.delta.exchange';
    this.productCatalogBase = CONFIG.deltaExecutionMode === 'testnet'
      ? CONFIG.deltaTestnetRestBase
      : this.base;
    this.apiKey = CONFIG.apiKey;
    this.apiSecret = CONFIG.apiSecret;
    this.privateAuthConfigured = !!this.apiKey && !!this.apiSecret;
    // Missing Testnet credentials must never prevent the public scanner from
    // starting. Private REST calls remain fail-closed in request() until both
    // credentials are configured and a wallet/positions preflight succeeds.
    if (!CONFIG.signalOnly && !this.privateAuthConfigured) {
      console.error('[DeltaScanner] WARNING: Delta TESTNET API credentials are missing; continuing in SCAN_ONLY mode with executionLocked=true.');
    }
    this.offsetMs = 0;
    this.queue = Promise.resolve();
    this.lastStatus = 0;
  }
  enqueue(task) {
    const run = this.queue.then(task);
    this.queue = run.catch(() => {});
    return run;
  }
  async request(method, path, params, body, auth, options = {}) {
    if (auth && !this.privateAuthConfigured) {
      throw new Error('Delta Testnet private API unavailable: DELTA_TESTNET_API_KEY and/or DELTA_TESTNET_API_SECRET is missing');
    }
    const execute = async () => {
      let expiredSignatureRetryUsed = false;
      for (let attempt = 0; attempt < 6; attempt++) {
        const query = encodeQuery(params);
        const payload = bodyText(body);
        const ts = String(Math.floor((Date.now() + this.offsetMs) / 1000));
        const signature = auth ? hmac(this.apiSecret, method + ts + path + query + payload) : '';
        const headers = {
          Accept: 'application/json',
          'User-Agent': 'DealDost-Delta-India/2.0'
        };
        if (auth) {
          headers['api-key'] = this.apiKey;
          headers.signature = signature;
          headers.timestamp = ts;
        }
        if (body !== undefined && body !== null) headers['Content-Type'] = 'application/json';
        const requestBase = resolveDeltaRequestBase({
          method,
          auth,
          productCatalog: options.productCatalog === true
        }, {
          base: this.base,
          marketDataBase: this.marketDataBase,
          productCatalogBase: this.productCatalogBase
        });
        const response = await fetch(requestBase + path + query, {
          method,
          headers,
          body: body === undefined || body === null ? undefined : payload
        });
        this.lastStatus = response.status;
        const serverDate = response.headers.get('date');
        if (serverDate) {
          const parsed = Date.parse(serverDate);
          if (Number.isFinite(parsed)) this.offsetMs = parsed - Date.now();
        }
        const text = await response.text();
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch {}
        if (response.ok && data && data.success !== false) {
          if (options.withMeta) return { result: data.result, meta: data.meta || {}, date: serverDate || null };
          return data.result;
        }
        if (response.status === 429 || response.status >= 500) {
          const reset = Number(response.headers.get('x-rate-limit-reset') || 0);
          const wait = reset > 0 ? Math.min(30000, reset) : Math.min(10000, 500 * Math.pow(2, attempt));
          await sleep(wait);
          continue;
        }
        const apiErrorCode = String((data && data.error && data.error.code) || '');
        const apiErrorMessage = String((data && data.error && (data.error.message || data.error.code)) || ('HTTP_' + response.status));
        // Delta signs requests with epoch seconds. If the first private call
        // reveals server clock skew via its Date header and Delta rejects the
        // signature as expired, retry once using the offset just learned.
        // Never retry indefinitely or downgrade an authentication failure.
        if (apiErrorCode.toLowerCase() === 'expired_signature' &&
            Number.isFinite(Date.parse(String(serverDate || ''))) &&
            !expiredSignatureRetryUsed && attempt < 5) {
          expiredSignatureRetryUsed = true;
          continue;
        }
        const err = new Error(apiErrorMessage);
        err.code = apiErrorCode || 'http_error';
        err.status = response.status;
        err.details = data;
        throw err;
      }
      const err = new Error('rate_limit_or_server_retry_exhausted');
      err.code = 'retry_exhausted';
      err.status = 503;
      throw err;
    };
    if (auth || method !== 'GET') return this.enqueue(execute);
    return execute();
  }
  async health() { return this.request('GET', '/v2/tickers', { contract_types: 'perpetual_futures' }, null, false, { marketData: true }); }
  // Scanner universe remains production-sourced. Perpetual product metadata
  // used for execution is joined separately from the Delta Testnet catalogue.
  async products() {
    const all = [];
    let after = '';
    let previousAfter = '';
    for (let page = 0; page < 20; page++) {
      const response = await this.request(
        'GET',
        '/v2/products',
        { contract_types: 'perpetual_futures', states: 'live', page_size: 100, after },
        null,
        false,
        { withMeta: true, marketData: true }
      );
      const rows = Array.isArray(response?.result) ? response.result : [];
      all.push(...rows);
      const nextAfter = String(response?.meta?.after || '');
      if (!nextAfter || nextAfter === previousAfter || nextAfter === after || !rows.length) break;
      previousAfter = after;
      after = nextAfter;
    }
    return all;
  }
  async executionProducts() {
    if (CONFIG.deltaExecutionMode !== 'testnet') return [];
    const all = [];
    let after = '';
    let previousAfter = '';
    let complete = false;
    for (let page = 0; page < 20; page++) {
      const response = await this.request(
        'GET',
        '/v2/products',
        { contract_types: 'perpetual_futures', states: 'live', page_size: 100, after },
        null,
        false,
        { withMeta: true, productCatalog: true }
      );
      if (!Array.isArray(response?.result)) {
        throw new Error('Delta Testnet product catalogue response is malformed');
      }
      all.push(...response.result);
      const nextAfter = String(response?.meta?.after || '');
      if (!nextAfter) {
        complete = true;
        break;
      }
      if (nextAfter === previousAfter || nextAfter === after) {
        throw new Error('Delta Testnet product catalogue pagination cursor repeated');
      }
      previousAfter = after;
      after = nextAfter;
    }
    if (!complete) throw new Error('Delta Testnet product catalogue exceeded the page limit');
    return all;
  }
  async optionProducts() {
    const all = [];
    let after = '';
    const seenCursors = new Set();
    for (let page = 0; page < 20; page++) {
      const response = await this.request(
        'GET',
        '/v2/products',
        { contract_types: 'call_options,put_options', states: 'live', page_size: 100, after: after || undefined },
        null,
        false,
        { withMeta: true, productCatalog: true }
      );
      if (!Array.isArray(response?.result) || !response?.meta || typeof response.meta !== 'object') {
        throw new Error('Delta Testnet Options product catalogue response is malformed; execution product map cleared');
      }
      all.push(...response.result);
      const nextAfter = String(response.meta.after || '');
      if (!nextAfter) {
        return all.filter(row => {
          const contractType = String(row?.contract_type || '').toLowerCase();
          return contractType === 'call_options' || contractType === 'put_options';
        });
      }
      if (seenCursors.has(nextAfter) || nextAfter === after) {
        throw new Error('Delta Testnet Options product catalogue pagination cursor repeated');
      }
      seenCursors.add(nextAfter);
      after = nextAfter;
    }
    throw new Error('Delta Testnet Options product catalogue exceeded the page limit; execution product map cleared');
  }
  tickers() { return this.request('GET', '/v2/tickers', { contract_types: 'perpetual_futures' }, null, false, { marketData: true }); }
  optionTickers(underlying) {
    const asset = String(underlying || '').trim().toUpperCase();
    if (!/^[A-Z0-9]+$/.test(asset)) throw new Error('Invalid option underlying');
    // Quotes, Greeks, OI and turnover are public market data and must match
    // the live India Options Chain shown in the exchange app. In Testnet
    // execution mode, worker/engine.mjs separately joins each symbol to an
    // exact LIVE Testnet product before retaining its Testnet product_id.
    return this.request('GET', '/v2/tickers', {
      contract_types: 'call_options,put_options',
      underlying_asset_symbols: asset
    }, null, false, { marketData: true });
  }
  candles(symbol, resolution, limit, endTimeSeconds) {
    // Resolution → seconds per candle. Unknown resolutions fall back
    // to 300s (5m) with a 20% safety margin on the request window.
    // endTimeSeconds allows callers to page backwards when the exchange caps
    // a single history response below the requested candle count.
    const seconds = ({
      '1m': 60,
      '5m': 300,
      '15m': 900,
      '1h': 3600,
      '1d': 86400
    })[resolution] || 300;
    const end = Number.isFinite(Number(endTimeSeconds))
      ? Math.floor(Number(endTimeSeconds))
      : Math.floor((Date.now() + this.offsetMs) / 1000);
    const start = end - seconds * ((limit || 120) + 3);
    return this.request('GET', '/v2/history/candles', { resolution, symbol, start, end }, null, false, { marketData: true });
  }
  positions(identifier) {
    const raw = String(identifier ?? '').trim();
    if (!raw) return Promise.reject(Object.assign(new Error('Position lookup requires product_id or underlying_asset_symbol'), { code: 'bad_schema', status: 400 }));
    let params;
    if (/^\\d+$/.test(raw)) {
      params = { product_id: Number(raw) };
    } else {
      const parts = raw.split('-');
      const underlying = parts.length >= 2 && /^[CP]$/.test(parts[0]) ? parts[1] : raw.replace(/USD$/i, '');
      if (!/^[A-Z0-9]+$/i.test(underlying)) {
        return Promise.reject(Object.assign(new Error('Invalid position lookup identifier'), { code: 'bad_schema', status: 400 }));
      }
      params = { underlying_asset_symbol: underlying.toUpperCase() };
    }
    return this.request('GET', '/v2/positions', params, null, true);
  }
  marginedPositions(contractTypes = 'perpetual_futures,call_options,put_options') {
    return this.request('GET', '/v2/positions/margined', { contract_types: contractTypes }, null, true);
  }
  openOrders(contractTypes = 'perpetual_futures,call_options,put_options') {
    return this.request('GET', '/v2/orders', { contract_types: contractTypes, state: 'open', page_size: 100 }, null, true);
  }
  historyOrders(contractTypes = 'perpetual_futures,call_options,put_options') {
    return this.request('GET', '/v2/orders/history', { contract_types: contractTypes, page_size: 100 }, null, true);
  }
  clientOrder(clientId) { return this.request('GET', '/v2/orders/client_order_id/' + encodeURIComponent(clientId), {}, null, true); }
  fills(contractTypes = 'perpetual_futures,call_options,put_options') {
    return this.request('GET', '/v2/fills', { contract_types: contractTypes, page_size: 100 }, null, true);
  }
  wallet() { return this.request('GET', '/v2/wallet/balances', {}, null, true); }
  heartbeatCreate(body) { return this.request('POST', '/v2/heartbeat/create', {}, body, true); }
  heartbeat(body) { return this.request('POST', '/v2/heartbeat', {}, body, true); }
  placeOrder() {
    throw new Error('Generic DeltaAdapter order routing remains disabled; use the dedicated allowlisted Delta Testnet futures executor');
  }
  cancelOrder() {
    throw new Error('Generic DeltaAdapter order routing remains disabled; use the dedicated allowlisted Delta Testnet futures executor');
  }
  placeBracket() {
    throw new Error('Generic DeltaAdapter order routing remains disabled; use the dedicated allowlisted Delta Testnet futures executor');
  }
  editBracket() {
    throw new Error('Generic DeltaAdapter order routing remains disabled; use the dedicated allowlisted Delta Testnet futures executor');
  }
  setOrderLeverage() {
    throw new Error('Generic DeltaAdapter leverage changes remain disabled in this phase');
  }
}