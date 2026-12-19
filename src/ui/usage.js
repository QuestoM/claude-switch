'use strict';

/**
 * Client and parser for the OAuth usage endpoint (SPEC section 1 and 2).
 *
 *   GET https://api.anthropic.com/api/oauth/usage
 *   Authorization: Bearer <access token>, anthropic-beta: oauth-2025-04-20
 *
 * It is what Claude Code's own /usage screen calls. It costs no model turn and
 * is the only source that carries the model-scoped weekly window (Fable).
 * Undocumented and internal: the parser is a faithful port of COFOUNDER's
 * ops/reset_watch.py `parse`, which is known to work on this machine.
 *
 * Token rule: the token goes only into the Authorization header. It is never
 * logged, returned, written or put on argv. The throttle keys on a holder name
 * when the caller gives one; otherwise on the token itself, in memory only.
 */

const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const BETA = 'oauth-2025-04-20';
const THROTTLE_MS = 20 * 1000;

/** ISO string (or epoch seconds/ms number) -> epoch ms, or null. */
function toMs(raw) {
  if (raw == null || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
  }
  const t = Date.parse(String(raw));
  return Number.isFinite(t) ? t : null;
}

function num(x) {
  return typeof x === 'number' && Number.isFinite(x) ? x : null;
}

/**
 * [{kind, percent, resetsAt}] from an endpoint body. Kind is the limit kind,
 * with ":<scope_key>" for a model-scoped one. `percent_precise` wins over
 * `percent`. The legacy top-level `five_hour` / `seven_day` objects fill any
 * kind `limits[]` did not carry; `seven_day` is `weekly_all`. Garbage -> [].
 */
function parseUsage(body) {
  const out = [];
  const seen = new Set();
  if (!body || typeof body !== 'object' || Array.isArray(body)) return out;
  const limits = Array.isArray(body.limits) ? body.limits : [];
  for (const w of limits) {
    if (!w || typeof w !== 'object' || !w.kind) continue;
    let kind = String(w.kind);
    if (w.scope_key) kind += ':' + String(w.scope_key);
    const pct = num(w.percent_precise) != null ? w.percent_precise : w.percent;
    const entry = { kind, percent: num(pct), resetsAt: toMs(w.resets_at) };
    const model = w.scope && typeof w.scope === 'object' && w.scope.model;
    if (model && typeof model.display_name === 'string' && model.display_name) entry.scopeName = model.display_name;
    out.push(entry);
    seen.add(kind);
  }
  for (const [key, kind] of [['five_hour', 'five_hour'], ['seven_day', 'weekly_all']]) {
    const w = body[key];
    if (w && typeof w === 'object' && !Array.isArray(w) && !seen.has(kind)) {
      const pct = num(w.utilization_precise) != null ? w.utilization_precise : w.utilization;
      out.push({ kind, percent: num(pct), resetsAt: toMs(w.resets_at) });
      seen.add(kind);
    }
  }
  return out;
}

// holder -> {at, result}. In memory only; a holder is a login id or the token.
const lastCalls = new Map();

function resetThrottle() {
  lastCalls.clear();
}

/**
 * One reading. Returns
 *   {status, ok, state, windows, windowStartedAt, rateLimited, at, throttled}
 * state: "ok" | "invalid" (401/403) | "rate_limited" (429) | "unreachable"
 * (network, timeout, 5xx, unparseable). Never throws, never logs the token.
 * A second call for the same holder inside 20 s returns the previous result
 * with `throttled: true` and makes no request.
 */
async function fetchUsage(accessToken, { fetchImpl, timeoutMs = 10000, now, holder } = {}) {
  const at = typeof now === 'number' ? now : Date.now();
  const base = { status: 0, ok: false, state: 'unreachable', windows: [], windowStartedAt: null, rateLimited: false, at, throttled: false };
  if (!accessToken || typeof accessToken !== 'string') return Object.assign(base, { state: 'no_token' });

  const key = holder ? 'h:' + String(holder) : accessToken;
  const prev = lastCalls.get(key);
  if (prev && at - prev.at >= 0 && at - prev.at < THROTTLE_MS) {
    return Object.assign({}, prev.result, { throttled: true });
  }

  const doFetch = fetchImpl || (typeof fetch === 'function' ? fetch : null);
  if (!doFetch) return base;
  const record = (r) => {
    lastCalls.set(key, { at, result: r });
    return r;
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  try {
    res = await doFetch(USAGE_URL, {
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}`, 'anthropic-beta': BETA, Accept: 'application/json' },
      signal: controller.signal,
    });
  } catch (_) {
    clearTimeout(timer);
    return record(base);
  }
  // The timer stays armed through the body read: a stalled body is aborted too
  // (it used to be cleared here, so a body that never ended held its socket open).

  const status = typeof res.status === 'number' ? res.status : 0;
  const discard = () => {
    clearTimeout(timer);
    // release the connection instead of leaving an unread body open
    try {
      if (res.body && typeof res.body.cancel === 'function') res.body.cancel().catch(() => {});
    } catch (_) {
      /* nothing to release */
    }
  };
  if (status === 401 || status === 403) return discard(), record(Object.assign(base, { status, state: 'invalid' }));
  if (status === 429) return discard(), record(Object.assign(base, { status, state: 'rate_limited', rateLimited: true }));
  if (status !== 200) return discard(), record(Object.assign(base, { status }));
  let body;
  try {
    body = await res.json();
  } catch (_) {
    clearTimeout(timer);
    return record(Object.assign(base, { status }));
  }
  clearTimeout(timer);
  if (!body || typeof body !== 'object') return record(Object.assign(base, { status }));
  const started = body.seven_day_breakdown && body.seven_day_breakdown.window_started_at;
  return record({
    status,
    ok: true,
    state: 'ok',
    windows: parseUsage(body),
    windowStartedAt: toMs(started),
    rateLimited: false,
    at,
    throttled: false,
  });
}

module.exports = { parseUsage, fetchUsage, resetThrottle, toMs, USAGE_URL, BETA, THROTTLE_MS };
