import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
const MiB = 1024 * 1024, GiB = 1024 * MiB;
const DEFAULT_MONTHLY_BUDGET = 3 * GiB, DEFAULT_DAILY_BUDGET = 100 * MiB, DEFAULT_MAX_RESPONSE = 2 * MiB;
function positiveInteger(value, fallback, name) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new Error('Invalid Supabase egress guard setting: ' + name);
  return parsed;
}
function utcPeriods(date) { return { month: date.toISOString().slice(0, 7), day: date.toISOString().slice(0, 10) }; }
function readState(stateFile, date) {
  const periods = utcPeriods(date);
  try {
    const parsed = JSON.parse(readFileSync(stateFile, 'utf8'));
    if (parsed?.version !== 1 || !Number.isSafeInteger(parsed.monthBytes) || !Number.isSafeInteger(parsed.dayBytes) || parsed.monthBytes < 0 || parsed.dayBytes < 0) throw new Error('Invalid persisted Supabase egress state');
    return { version: 1, month: parsed.month === periods.month ? parsed.month : periods.month, day: parsed.day === periods.day ? parsed.day : periods.day, monthBytes: parsed.month === periods.month ? parsed.monthBytes : 0, dayBytes: parsed.day === periods.day ? parsed.dayBytes : 0 };
  } catch (error) { if (error?.code === 'ENOENT') return { version: 1, ...periods, monthBytes: 0, dayBytes: 0 }; throw error; }
}
function writeState(stateFile, state) {
  mkdirSync(dirname(stateFile), { recursive: true, mode: 0o700 });
  const temporary = stateFile + '.tmp';
  writeFileSync(temporary, JSON.stringify(state), { encoding: 'utf8', mode: 0o600 });
  renameSync(temporary, stateFile);
}
function requestBytes(url, init = {}) {
  const headers = new Headers(init.headers || {});
  let bytes = Buffer.byteLength(String(url)) + 256;
  for (const [name, value] of headers) bytes += Buffer.byteLength(name) + Buffer.byteLength(value) + 4;
  if (typeof init.body === 'string') bytes += Buffer.byteLength(init.body);
  else if (init.body && ArrayBuffer.isView(init.body)) bytes += init.body.byteLength;
  else if (init.body instanceof ArrayBuffer) bytes += init.body.byteLength;
  return bytes;
}
async function readBoundedBody(response, maxBytes) {
  const headers = response?.headers && typeof response.headers.get === 'function' ? response.headers : new Headers();
  const declared = Number(headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    try { await response.body?.cancel(); } catch {}
    throw Object.assign(new Error('Supabase response exceeded configured per-request byte cap'), { code: 'SUPABASE_RESPONSE_TOO_LARGE', bytesRead: declared });
  }
  // Lightweight fetch mocks used by unit tests expose text() rather than a
  // WHATWG ReadableStream. Keep the same byte cap and accounting for both.
  if (!response?.body && typeof response?.text === 'function') {
    const text = await response.text();
    const bytes = Buffer.byteLength(String(text ?? ''));
    if (bytes > maxBytes) throw Object.assign(new Error('Supabase response exceeded configured per-request byte cap'), { code: 'SUPABASE_RESPONSE_TOO_LARGE', bytesRead: bytes });
    return { text: String(text ?? ''), bytes, headers };
  }
  if (!response?.body) return { text: '', bytes: 0, headers };
  if (typeof response.body.getReader !== 'function') throw new TypeError('Supabase response body is not a readable stream');
  const reader = response.body.getReader(), chunks = []; let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read(); if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw Object.assign(new Error('Supabase response exceeded configured per-request byte cap'), { code: 'SUPABASE_RESPONSE_TOO_LARGE', bytesRead: bytes });
      }
      chunks.push(Buffer.from(value));
    }
  } finally { reader.releaseLock(); }
  return { text: Buffer.concat(chunks, bytes).toString('utf8'), bytes, headers };
}
export function createSupabaseEgressGuard({ stateFile, monthlyBudgetBytes = DEFAULT_MONTHLY_BUDGET, dailyBudgetBytes = DEFAULT_DAILY_BUDGET, maxResponseBytes = DEFAULT_MAX_RESPONSE, fetchImpl, now = () => new Date() } = {}) {
  if (fetchImpl !== undefined && typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function when provided');
  const monthlyLimit = positiveInteger(monthlyBudgetBytes, DEFAULT_MONTHLY_BUDGET, 'monthlyBudgetBytes');
  const dailyLimit = positiveInteger(dailyBudgetBytes, DEFAULT_DAILY_BUDGET, 'dailyBudgetBytes');
  const responseLimit = positiveInteger(maxResponseBytes, DEFAULT_MAX_RESPONSE, 'maxResponseBytes');
  const file = stateFile || join(process.cwd(), '.runtime', 'supabase-usage.json');
  async function fetchText(url, init = {}) {
    const state = readState(file, now()), outgoingBytes = requestBytes(url, init), reservation = outgoingBytes + responseLimit;
    if (state.monthBytes + reservation > monthlyLimit) throw new Error('Supabase monthly egress budget exhausted; request blocked fail-closed');
    if (state.dayBytes + reservation > dailyLimit) throw new Error('Supabase daily egress budget exhausted; request blocked fail-closed');
    state.monthBytes += reservation; state.dayBytes += reservation; writeState(file, state);
    let response, body;
    try {
      const fetcher = fetchImpl || globalThis.fetch;
      if (typeof fetcher !== 'function') throw new TypeError('A fetch implementation is required');
      response = await fetcher(url, init);
      body = await readBoundedBody(response, responseLimit);
    }
    catch (error) {
      const actual = outgoingBytes + Math.max(0, Number(error?.bytesRead) || 0), refund = Math.max(0, reservation - actual);
      const latest = readState(file, now()); latest.monthBytes = Math.max(0, latest.monthBytes - refund) + Math.max(0, actual - reservation); latest.dayBytes = Math.max(0, latest.dayBytes - refund) + Math.max(0, actual - reservation); writeState(file, latest); throw error;
    }
    const actual = outgoingBytes + body.bytes, refund = Math.max(0, reservation - actual), latest = readState(file, now());
    latest.monthBytes = Math.max(0, latest.monthBytes - refund); latest.dayBytes = Math.max(0, latest.dayBytes - refund); writeState(file, latest);
    return { ok: response.ok, status: response.status, headers: body.headers, text: body.text };
  }
  return { fetchText, usage: () => readState(file, now()) };
}
const defaultGuard = createSupabaseEgressGuard({
  stateFile: process.env.SUPABASE_USAGE_STATE_FILE || join(process.cwd(), '.runtime', 'supabase-usage.json'),
  monthlyBudgetBytes: positiveInteger(process.env.SUPABASE_EGRESS_MONTHLY_BUDGET_BYTES, DEFAULT_MONTHLY_BUDGET, 'SUPABASE_EGRESS_MONTHLY_BUDGET_BYTES'),
  dailyBudgetBytes: positiveInteger(process.env.SUPABASE_EGRESS_DAILY_BUDGET_BYTES, DEFAULT_DAILY_BUDGET, 'SUPABASE_EGRESS_DAILY_BUDGET_BYTES'),
  maxResponseBytes: positiveInteger(process.env.SUPABASE_EGRESS_MAX_RESPONSE_BYTES, DEFAULT_MAX_RESPONSE, 'SUPABASE_EGRESS_MAX_RESPONSE_BYTES')
});
export const fetchSupabaseText = defaultGuard.fetchText;
export const getSupabaseEgressUsage = defaultGuard.usage;
