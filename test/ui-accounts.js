'use strict';

/**
 * Accounts panel: usage parser, throttle, provenance merge, grouping by uuid,
 * token-handling rules, COFOUNDER feed vs native path, no token leaks.
 *
 *   node test/ui-accounts.js
 *
 * Runs in an isolated CLAUDE_SWITCH_DIR and a fake home; every Keychain read,
 * HTTP call and refresh goes through injected fakes. Nothing real is touched.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Isolate state before requiring any src module.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-switch-ui-accounts-'));
const stateDir = path.join(tmp, 'state');
process.env.CLAUDE_SWITCH_DIR = stateDir;
// Any default credential read or write in this file lands on a throwaway Keychain service, never the real login.
process.env.CLAUDE_SWITCH_KEYCHAIN_SERVICE = `claude-switch-ui-accounts-test-${process.pid}-unused`;
delete process.env.COFOUNDER_DIR;

const cfg = require('../src/config');
const vault = require('../src/vault');
const usage = require('../src/ui/usage');
const cofounder = require('../src/ui/cofounder');
const accounts = require('../src/ui/accounts');
const cliUsage = require('../src/ui/cli-usage');

assert.strictEqual(cfg.switchHome, stateDir, 'state dir isolated');

let passed = 0;
let failed = 0;
const queue = [];
function test(name, fn) {
  queue.push({ name, fn });
}
function ok(name) {
  passed++;
  process.stdout.write(`  ok ${name}\n`);
}

// --- fixtures ------------------------------------------------------------------

const H = 3600 * 1000;
const UUID_A = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa'; // shared login's account (charediblog)
const UUID_B = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb'; // gmail-max + netanel
const UUID_Q = 'cccccccc-3333-4333-8333-cccccccccccc'; // env quds2
const UUID_N = 'dddddddd-4444-4444-8444-dddddddddddd'; // env quds1 + env netanel2

// Every token value used anywhere in the fakes; the leak scan looks for each.
const TOKENS = {
  sharedAT: 'sk-ant-oat01-SHAREDACCESS-xyz1',
  sharedRT: 'sk-ant-ort01-SHAREDREFRESH-xyz2',
  q2AT: 'sk-ant-oat01-QUDS2ACCESS-xyz3',
  q2RT: 'sk-ant-ort01-QUDS2REFRESH-xyz4',
  q1AT: 'sk-ant-oat01-QUDS1ACCESS-xyz5',
  q1RT: 'sk-ant-ort01-QUDS1REFRESH-xyz6',
  gmAT: 'sk-ant-oat01-GMAILACCESS-xyz7',
  gmRT: 'sk-ant-ort01-GMAILREFRESH-xyz8',
  ntAT: 'sk-ant-oat01-NETANELACCESS-xyz9',
  ntRT: 'sk-ant-ort01-NETANELREFRESH-xy10',
  cbAT: 'sk-ant-oat01-CHAREDIVAULTACCESS-11',
  cbRT: 'sk-ant-ort01-CHAREDIVAULTREFRESH-12',
  ofAT: 'sk-ant-oat01-OFFICEACCESS-xy13',
  newAT: 'sk-ant-oat01-REFRESHEDACCESS-xy14',
  newRT: 'sk-ant-ort01-REFRESHEDREFRESH-xy15',
};

function blob(at, rt, expiresAt, accountUuid, extra) {
  return JSON.stringify({
    claudeAiOauth: Object.assign(
      { accessToken: at, refreshToken: rt, expiresAt, scopes: ['user:inference'], subscriptionType: 'max', rateLimitTier: 'default_claude_max_20x', accountUuid },
      extra || {}
    ),
    mcpOAuth: { secretish: 'mcp-' + at },
  });
}

const home = path.join(tmp, 'home');
function mkdirp(p) {
  fs.mkdirSync(p, { recursive: true });
}
mkdirp(path.join(home, '.claude', 'sessions'));
mkdirp(path.join(home, '.claude', 'projects', 'p1'));
for (const n of ['quds2', 'quds1', 'netanel2']) {
  mkdirp(path.join(home, '.claude-envs', n, 'sessions'));
  mkdirp(path.join(home, '.claude-envs', n, 'projects', 'p1'));
}
fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'chared@example.com', accountUuid: UUID_A, organizationName: 'Chared Org', planDisplayName: 'Ultra' } }));
fs.writeFileSync(path.join(home, '.claude-envs', 'quds2', '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'quds@example.com', accountUuid: UUID_Q } }));

const SVC = {
  shared: 'Claude Code-credentials',
  quds2: accounts.envService(path.join(home, '.claude-envs', 'quds2')),
  quds1: accounts.envService(path.join(home, '.claude-envs', 'quds1')),
  netanel2: accounts.envService(path.join(home, '.claude-envs', 'netanel2')),
};

function writeVault(now, mutate) {
  const v = vault.emptyVault();
  vault.upsertAccount(v, 'charediblog', {
    credentials: blob(TOKENS.cbAT, TOKENS.cbRT, now - 30 * H, UUID_A),
    identity: { emailAddress: 'chared@example.com', accountUuid: UUID_A },
    lastActivatedAt: now - 48 * H,
  });
  vault.upsertAccount(v, 'gmail-max', {
    credentials: blob(TOKENS.gmAT, TOKENS.gmRT, now - 5 * H, UUID_B),
    identity: { emailAddress: 'gmail@example.com', accountUuid: UUID_B, organizationName: 'Gmail Org', planDisplayName: 'Ultra' },
  });
  vault.upsertAccount(v, 'netanel', {
    credentials: blob(TOKENS.ntAT, TOKENS.ntRT, now - 50 * 24 * H, UUID_B),
    identity: { emailAddress: 'gmail@example.com', accountUuid: UUID_B },
    invalidSince: now - 40 * 24 * H,
    invalidReason: 'refresh token past its expiry',
  });
  v.activeId = 'charediblog';
  if (mutate) mutate(v);
  vault.save(v);
  return v;
}

function makeWorld(now, opts = {}) {
  const kc = {
    [SVC.shared]: blob(TOKENS.sharedAT, TOKENS.sharedRT, now + 4 * H, UUID_A),
    [SVC.quds2]: blob(TOKENS.q2AT, TOKENS.q2RT, now + 2 * H, UUID_Q),
    [SVC.quds1]: blob(TOKENS.q1AT, TOKENS.q1RT, now - 1 * H, UUID_N),
  };
  Object.assign(kc, opts.keychain || {});
  const calls = { keychain: [], fetch: [], profile: [], refresh: [], refreshBlobs: [], cofounder: [] };
  const bodies = Object.assign(
    {
      [TOKENS.sharedAT]: { limits: [{ kind: 'weekly_all', percent: 94, percent_precise: 93.7, resets_at: new Date(now + 5 * 24 * H).toISOString() }, { kind: 'weekly_scoped', scope_key: 'fable', percent: 100, percent_precise: 100, resets_at: new Date(now + 5 * 24 * H).toISOString(), scope: { model: { display_name: 'Fable' } } }] },
      [TOKENS.q2AT]: { five_hour: { utilization: 12, resets_at: new Date(now + 3 * H).toISOString() }, seven_day: { utilization: 40, utilization_precise: 40.4, resets_at: new Date(now + 2 * 24 * H).toISOString() } },
      [TOKENS.gmAT]: { limits: [{ kind: 'weekly_all', percent: 70, resets_at: new Date(now + 3 * 24 * H).toISOString() }] },
      [TOKENS.newAT]: { limits: [{ kind: 'weekly_all', percent: 71, resets_at: new Date(now + 3 * 24 * H).toISOString() }] },
      [TOKENS.ofAT]: { limits: [{ kind: 'weekly_all', percent: 5, resets_at: new Date(now + 3 * 24 * H).toISOString() }] },
    },
    opts.bodies || {}
  );
  const owners = { [TOKENS.sharedAT]: [UUID_A, 'chared@example.com'], [TOKENS.q2AT]: [UUID_Q, 'quds@example.com'], [TOKENS.gmAT]: [UUID_B, 'gmail@example.com'], [TOKENS.newAT]: [UUID_B, 'gmail@example.com'], [TOKENS.q1AT]: [UUID_N, 'n@example.com'] };
  Object.assign(owners, opts.owners || {});
  const deps = {
    home,
    keychainRead: async (service) => {
      calls.keychain.push(service);
      return kc[service] == null ? null : kc[service];
    },
    fetch: async (url, init) => {
      const auth = (init && init.headers && init.headers.Authorization) || '';
      const tok = auth.replace(/^Bearer /, '');
      calls.fetch.push({ url, token: tok, beta: init.headers['anthropic-beta'] });
      if (opts.fetchStatus) return { status: opts.fetchStatus, json: async () => ({}) };
      const b = bodies[tok];
      if (!b) return { status: 401, json: async () => ({}) };
      return { status: 200, json: async () => JSON.parse(JSON.stringify(b)) };
    },
    fetchProfile: async (tok) => {
      calls.profile.push(tok);
      const o = owners[tok];
      return o ? { ok: true, status: 200, accountUuid: o[0], emailAddress: o[1] } : null;
    },
    refreshBlob: async (b, { now: n } = {}) => {
      calls.refresh.push(JSON.parse(b).claudeAiOauth.refreshToken);
      calls.refreshBlobs.push(JSON.parse(b).claudeAiOauth);
      calls.inFlight = (calls.inFlight || 0) + 1;
      calls.maxInFlight = Math.max(calls.maxInFlight || 0, calls.inFlight);
      calls.lockSeen = fs.existsSync(path.join(stateDir, 'vault-refresh.lock'));
      if (opts.refreshDelay) await new Promise((r) => setTimeout(r, opts.refreshDelay));
      calls.inFlight--;
      if (opts.onRefresh) opts.onRefresh();
      if (opts.refreshResult) return opts.refreshResult;
      const o = JSON.parse(b);
      o.claudeAiOauth.accessToken = TOKENS.newAT;
      o.claudeAiOauth.refreshToken = TOKENS.newRT;
      o.claudeAiOauth.expiresAt = (n || Date.now()) + 8 * H;
      return { ok: true, blob: JSON.stringify(o) };
    },
    cofounder: opts.cofounder || { available: () => false, call: async () => ({ ok: false, error: 'unavailable' }) },
    psList: opts.psList || (async () => `  ${process.pid} node test/ui-accounts.js\n  1 /sbin/launchd\n`),
    pidAlive: opts.pidAlive || ((pid) => pid === process.pid),
  };
  if (opts.sessions) deps.sessions = opts.sessions;
  return { deps, calls, kc };
}

function rmrf(p) {
  fs.rmSync(p, { recursive: true, force: true });
}
function resetState() {
  rmrf(path.join(stateDir, 'usage'));
  rmrf(path.join(stateDir, 'estimates'));
  rmrf(path.join(stateDir, 'rate'));
  usage.resetThrottle();
}

const findAcc = (data, key) => data.accounts.find((a) => a.key === key);
const win = (acc, kind) => acc && acc.windows.find((w) => w.kind === kind);

// --- usage parser ----------------------------------------------------------------

test('parseUsage: limits[] with weekly_all and weekly_scoped fable (recorded live shape)', () => {
  const body = {
    five_hour: null,
    seven_day: { utilization: 94, utilization_precise: 93.7, resets_at: '2026-12-25T08:00:00+00:00' },
    limits: [
      { kind: 'weekly_all', group: 'weekly', percent: 94, severity: 'critical', resets_at: '2026-12-25T08:00:00+00:00', scope: null, is_active: false, percent_precise: 93.7 },
      { kind: 'weekly_scoped', group: 'weekly', percent: 100, resets_at: '2026-12-25T08:00:00+00:00', scope: { model: { id: null, display_name: 'Fable' }, surface: null }, is_active: true, percent_precise: 100, scope_key: 'fable' },
    ],
    seven_day_breakdown: { window_started_at: '2026-12-18T08:00:00+00:00' },
  };
  const w = usage.parseUsage(body);
  assert.strictEqual(w.length, 2, 'seven_day not duplicated when limits carries weekly_all');
  assert.deepStrictEqual(w[0], { kind: 'weekly_all', percent: 93.7, resetsAt: Date.parse('2026-12-25T08:00:00Z') });
  assert.strictEqual(w[1].kind, 'weekly_scoped:fable');
  assert.strictEqual(w[1].percent, 100);
  assert.strictEqual(w[1].resetsAt, Date.parse('2026-12-25T08:00:00Z'));
  assert.strictEqual(w[1].scopeName, 'Fable');
  // percent without percent_precise
  const w2 = usage.parseUsage({ limits: [{ kind: 'weekly_all', percent: 50, resets_at: null }] });
  assert.deepStrictEqual(w2, [{ kind: 'weekly_all', percent: 50, resetsAt: null }]);
  ok('parseUsage: limits[] body');
});

test('parseUsage: legacy top-level body', () => {
  const w = usage.parseUsage({
    five_hour: { utilization: 12, resets_at: '2026-12-19T23:00:00Z' },
    seven_day: { utilization: 41, utilization_precise: 40.5, resets_at: '2026-12-22T10:00:00.123456+00:00' },
  });
  assert.deepStrictEqual(w, [
    { kind: 'five_hour', percent: 12, resetsAt: Date.parse('2026-12-19T23:00:00Z') },
    { kind: 'weekly_all', percent: 40.5, resetsAt: Date.parse('2026-12-22T10:00:00.123Z') },
  ]);
  ok('parseUsage: legacy five_hour / seven_day (seven_day -> weekly_all)');
});

test('parseUsage: garbage never throws', () => {
  for (const g of [null, undefined, 'x', 42, [], { limits: 'no' }, { limits: [null, 3, {}, { kind: '' }] }, { five_hour: 'x', seven_day: [] }]) {
    assert.deepStrictEqual(usage.parseUsage(g), [], `garbage ${JSON.stringify(g)}`);
  }
  const w = usage.parseUsage({ limits: [{ kind: 'weekly_all', percent: 'lots', resets_at: 'not a date' }] });
  assert.deepStrictEqual(w, [{ kind: 'weekly_all', percent: null, resetsAt: null }]);
  ok('parseUsage: garbage -> [] or nulls');
});

// --- fetchUsage --------------------------------------------------------------------

test('fetchUsage: headers, states, 20 s throttle', async () => {
  usage.resetThrottle();
  const seen = [];
  let status = 200;
  const f = async (url, init) => {
    seen.push({ url, init });
    if (status === 'throw') throw new Error('ECONNRESET');
    return { status, json: async () => ({ limits: [{ kind: 'weekly_all', percent: 10, resets_at: '2026-12-25T08:00:00Z' }] }) };
  };
  const t0 = 1_800_000_000_000;
  const r1 = await usage.fetchUsage('tok-1', { fetchImpl: f, now: t0, holder: 'shared' });
  assert(r1.ok && r1.state === 'ok' && r1.windows[0].percent === 10 && !r1.throttled);
  assert.strictEqual(seen[0].url, 'https://api.anthropic.com/api/oauth/usage');
  assert.strictEqual(seen[0].init.headers.Authorization, 'Bearer tok-1');
  assert.strictEqual(seen[0].init.headers['anthropic-beta'], 'oauth-2025-04-20');
  assert(!JSON.stringify(r1).includes('tok-1'), 'token not in the result');

  const r2 = await usage.fetchUsage('tok-1', { fetchImpl: f, now: t0 + 19000, holder: 'shared' });
  assert.strictEqual(seen.length, 1, 'second call inside 20 s made no request');
  assert(r2.throttled && r2.ok && r2.windows[0].percent === 10, 'previous result flagged throttled');
  const r3 = await usage.fetchUsage('tok-1', { fetchImpl: f, now: t0 + 21000, holder: 'shared' });
  assert.strictEqual(seen.length, 2, 'after 20 s a new request');
  assert(!r3.throttled);
  const r4 = await usage.fetchUsage('tok-2', { fetchImpl: f, now: t0 + 21500, holder: 'env:quds2' });
  assert.strictEqual(seen.length, 3, 'another holder is not throttled');
  assert(r4.ok);

  status = 401;
  assert.strictEqual((await usage.fetchUsage('a', { fetchImpl: f, now: t0, holder: 'h401' })).state, 'invalid');
  status = 403;
  assert.strictEqual((await usage.fetchUsage('a', { fetchImpl: f, now: t0, holder: 'h403' })).state, 'invalid');
  status = 429;
  const rl = await usage.fetchUsage('a', { fetchImpl: f, now: t0, holder: 'h429' });
  assert(rl.rateLimited && rl.state === 'rate_limited' && !rl.ok);
  status = 'throw';
  const un = await usage.fetchUsage('a', { fetchImpl: f, now: t0, holder: 'hthrow' });
  assert(un.state === 'unreachable' && !un.ok && un.status === 0);
  status = 500;
  assert.strictEqual((await usage.fetchUsage('a', { fetchImpl: f, now: t0, holder: 'h500' })).state, 'unreachable');
  ok('fetchUsage: Bearer + beta header, 401/403 invalid, 429 rateLimited, network unreachable, 20 s throttle per holder');
});

// --- provenance merge ----------------------------------------------------------------

test('mergeWindows: provenance rules', () => {
  const now = 1_800_000_000_000;
  const later = now + 3 * 24 * H;
  const m = (percent, ageMin, prov, extra) => Object.assign({ kind: 'weekly_all', percent, resetsAt: later, at: now - ageMin * 60000, provenance: prov, origin: prov }, extra || {});

  let w = accounts.mergeWindows([m(40, 20, 'measured'), m(45, 5, 'measured')], now)[0];
  assert.strictEqual(w.percent, 45, 'newest measurement wins');
  assert.strictEqual(w.provenance, 'measured');

  w = accounts.mergeWindows([m(40, 31, 'measured')], now)[0];
  assert.strictEqual(w.provenance, 'estimate', 'measured older than 30 min is an estimate');
  assert.strictEqual(w.percent, 40);

  w = accounts.mergeWindows([m(5, 1, 'estimate'), m(70, 20, 'measured')], now)[0];
  assert.strictEqual(w.percent, 70, 'an estimate never outranks a fresh measurement, even when the estimate is newer');
  assert.strictEqual(w.provenance, 'measured');

  w = accounts.mergeWindows([m(5, 600, 'estimate'), m(70, 20, 'measured')], now)[0];
  assert.strictEqual(w.percent, 70, 'nor an older estimate');

  w = accounts.mergeWindows([m(5, 10, 'estimate'), m(70, 120, 'measured')], now)[0];
  assert.strictEqual(w.provenance, 'estimate', 'both are estimates: newest wins');
  assert.strictEqual(w.percent, 5);

  w = accounts.mergeWindows([m(60, 3, 'sample'), m(55, 8, 'measured')], now)[0];
  assert.strictEqual(w.percent, 55, 'a fresh measurement keeps the headline over a newer sample');
  assert.strictEqual(w.provenance, 'measured');

  w = accounts.mergeWindows([m(60, 3, 'sample'), m(55, 40, 'measured')], now)[0];
  assert.strictEqual(w.percent, 60, 'a sample stands in only when no measurement is under 30 minutes old');
  assert.strictEqual(w.provenance, 'sample');

  w = accounts.mergeWindows([m(5, 28 * 60, 'estimate', { resetsAt: now - H })], now)[0];
  assert.strictEqual(w.percent, null, 'past its reset: percent null');
  assert.strictEqual(w.expired, true);
  assert.strictEqual(w.provenance, 'estimate');
  assert.strictEqual(w.at, now - 28 * 60 * 60000, 'keeps its at');

  w = accounts.mergeWindows([m(99, 2, 'measured', { resetsAt: now - 60000 }), m(5, 400, 'estimate')], now)[0];
  assert.strictEqual(w.percent, 5, 'an expired reading never hides one that is still a number');
  assert.strictEqual(w.provenance, 'estimate');

  const all = accounts.mergeWindows([m(1, 1, 'measured', { kind: 'weekly_scoped:fable' }), m(2, 1, 'measured', { kind: 'five_hour' }), m(3, 1, 'measured')], now);
  assert.deepStrictEqual(all.map((x) => x.kind), ['five_hour', 'weekly_all', 'weekly_scoped:fable']);
  assert.deepStrictEqual(all.map((x) => x.label), ['5 שעות', 'שבועי (הכל)', 'שבועי Fable']);
  ok('mergeWindows: newest wins, >30 min measured = estimate, estimate never outranks a measurement, past reset = null/expired');
});

// --- collect -----------------------------------------------------------------------

test('collect (native): grouping by uuid, logins, states, estimates', async () => {
  resetState();
  const now = Date.now();
  writeVault(now);
  // An old estimate whose reset passed (the 17.12 case) and one still in its window.
  mkdirp(cfg.estimatesDir);
  fs.writeFileSync(path.join(cfg.estimatesDir, 'gmail-max.json'), JSON.stringify({ fhPct: null, sdPct: 5, sdResetsAt: now - 2 * 24 * H, updatedAt: now - 28 * H }));
  fs.writeFileSync(path.join(cfg.estimatesDir, 'charediblog.json'), JSON.stringify({ fhPct: 30, fhResetsAt: now + 2 * H, sdPct: 80, sdResetsAt: now + 3 * 24 * H, updatedAt: now - 60000 }));
  const { deps, calls } = makeWorld(now, { sessions: { sessions: [{ login: { id: 'shared' } }, { login: { id: 'shared' } }, { login: { id: 'env:quds2' } }] } });
  const data = await accounts.collect({ now, deps });
  assert.strictEqual(calls.fetch.length, 0, 'collect makes no network call');
  assert.strictEqual(calls.refresh.length, 0);
  assert.strictEqual(data.cofounder.available, false);

  const b = findAcc(data, UUID_B);
  assert(b, 'gmail-max/netanel account by uuid');
  assert.deepStrictEqual(b.logins.map((l) => l.id).sort(), ['vault:gmail-max', 'vault:netanel']);
  assert.strictEqual(data.accounts.filter((a) => a.email === 'gmail@example.com').length, 1, 'one card for two vault labels');
  assert.strictEqual(b.plan, 'Ultra');
  const nt = b.logins.find((l) => l.id === 'vault:netanel');
  assert.strictEqual(nt.state, 'invalid');
  assert(nt.invalidSince && /כניסה מתה מאז/.test(nt.stateReason));
  assert.strictEqual(b.logins.find((l) => l.id === 'vault:gmail-max').state, 'expired');
  assert.strictEqual(b.measure.how, 'vault_refresh');
  const est = win(b, 'weekly_all');
  assert.strictEqual(est.provenance, 'estimate');
  assert.strictEqual(est.percent, null, 'estimate past its reset shows no number');
  assert.strictEqual(est.expired, true);
  assert.strictEqual(est.at, now - 28 * H);

  const a = findAcc(data, UUID_A);
  const sh = a.logins.find((l) => l.id === 'shared');
  assert.strictEqual(sh.label, 'shared', 'a home is named by its dir; the vault slot name is not its identity');
  assert.strictEqual(sh.state, 'ok');
  assert.strictEqual(sh.sessionCount, 2);
  const cbv = a.logins.find((l) => l.id === 'vault:charediblog');
  assert.strictEqual(cbv.activeShared, true);
  assert.strictEqual(cbv.state, 'ok', 'the active vault entry mirrors the live Keychain login, not its stale copy');
  assert.strictEqual(a.measure.how, 'keychain');
  assert.strictEqual(a.email, 'chared@example.com');
  assert.strictEqual(win(a, 'five_hour').provenance, 'estimate', 'estimates/ is always an estimate, however fresh');
  assert.strictEqual(win(a, 'five_hour').percent, 30);

  const q2 = findAcc(data, UUID_Q);
  assert.strictEqual(q2.logins[0].id, 'env:quds2');
  assert.strictEqual(q2.logins[0].sessionCount, 1);
  assert.strictEqual(q2.email, 'quds@example.com');
  const q1 = findAcc(data, UUID_N);
  assert.strictEqual(q1.logins[0].state, 'expired');
  assert.strictEqual(q1.measure.how, 'none', 'an expired Keychain login is never refreshed natively');
  const n2 = data.accounts.find((x) => x.logins.some((l) => l.id === 'env:netanel2'));
  assert.strictEqual(n2.logins[0].state, 'no_login');
  assert(calls.keychain.includes(SVC.quds2) && calls.keychain.includes(SVC.shared), 'native Keychain discovery');
  ok('collect: one account per uuid, vault labels grouped, states, estimate past reset = unknown');
});

test('collect: status-line samples attributed by the session-owner record of the transcript', async () => {
  resetState();
  const now = Date.now();
  writeVault(now);
  mkdirp(cfg.rateDir);
  const rs = Math.round((now + 3 * 24 * H) / 1000);
  const sample = (sid, ppid, pct, ts) => fs.writeFileSync(path.join(cfg.rateDir, `${sid}.json`), JSON.stringify({ ts, session_id: sid, ppid, five_hour: null, seven_day: { used_percentage: pct, resets_at: rs } }));
  const sess = (dir, pid, sid, startedAt) => fs.writeFileSync(path.join(dir, 'sessions', `${pid}.json`), JSON.stringify({ pid, sessionId: sid, cwd: '/x/p1', startedAt }));
  const ORG = { A: 'a0a0a0a0-0000-4000-8000-00000000000a', B: 'b0b0b0b0-0000-4000-8000-00000000000b', Q: 'c0c0c0c0-0000-4000-8000-00000000000c' };
  const transcript = (dir, sid, mtime, owner, extra = []) => {
    const p = path.join(dir, 'projects', 'p1', `${sid}.jsonl`);
    const lines = [JSON.stringify({ type: 'attachment', attachment: { type: 'credential_org', organizationUuid: owner ? owner[1] : ORG.A } })];
    if (owner) lines.push(JSON.stringify({ type: 'session-owner', accountUuid: owner[0], organizationUuid: owner[1], via: 'login', sessionId: sid }));
    lines.push(...extra, '{}');
    fs.writeFileSync(p, lines.join('\n') + '\n');
    fs.utimesSync(p, mtime / 1000, mtime / 1000);
  };
  const shDir = path.join(home, '.claude');
  const q2Dir = path.join(home, '.claude-envs', 'quds2');
  // s1: in the shared dir (logged in as A now) but owned by B -> B's account, never A's
  sess(shDir, 101, 's1', now - H); transcript(shDir, 's1', now - 2 * 60000, [UUID_B, ORG.B]); sample('s1', 101, 91, now - 1000);
  // s2: owned by A, silent for 3 h -> stale, dropped
  sess(shDir, 102, 's2', now - 5 * H); transcript(shDir, 's2', now - 3 * H, [UUID_A, ORG.A]); sample('s2', 102, 23, now - 1000);
  // s3: env quds2 session owned by Q
  sess(q2Dir, 103, 's3', now - H); transcript(q2Dir, 's3', now - 60000, [UUID_Q, ORG.Q]); sample('s3', 103, 44, now - 500);
  // s4: owned by A, idle 40 min: file fresh, numbers old -> dropped
  sess(shDir, 104, 's4', now - H); transcript(shDir, 's4', now - 40 * 60000, [UUID_A, ORG.A]); sample('s4', 104, 50, now - 200);
  // s5: no session file anywhere -> dropped
  sample('s5', 105, 77, now - 100);
  // s6: fresh, in the shared dir, but no session-owner record -> dropped (never "the dir's login")
  sess(shDir, 106, 's6', now - H); transcript(shDir, 's6', now - 60000, null); sample('s6', 106, 12, now - 100);
  // s7: owned by B but moved to another organization through the chooser -> owner unknown, dropped
  sess(shDir, 107, 's7', now - H); transcript(shDir, 's7', now - 30000, [UUID_B, ORG.B], [JSON.stringify({ type: 'attachment', attachment: { type: 'credential_org', organizationUuid: ORG.A } })]); sample('s7', 107, 66, now - 50);

  const { deps } = makeWorld(now);
  const data = await accounts.collect({ now, deps });
  const b = win(findAcc(data, UUID_B), 'weekly_all');
  assert.strictEqual(b && b.provenance, 'sample');
  assert.strictEqual(b.percent, 91, 'the owner record decides, not the login in the dir');
  assert.strictEqual(b.at, now - 2 * 60000, "age is the session's last transcript write");
  const a = win(findAcc(data, UUID_A), 'weekly_all');
  assert(!a || a.provenance !== 'sample', 'nothing filed under the dir\'s current account: ' + JSON.stringify(a));
  const q = win(findAcc(data, UUID_Q), 'weekly_all');
  assert.strictEqual(q.percent, 44);
  assert.strictEqual(q.provenance, 'sample');
  ok('collect: samples belong to the account of the session-owner record; no record, a moved session, stale ones dropped');
});

// --- measure (native) ------------------------------------------------------------

test('measure: shared login through the Keychain, identity verified, store written', async () => {
  resetState();
  const now = Date.now();
  writeVault(now);
  const { deps, calls } = makeWorld(now);
  const r = await accounts.measure(UUID_A, { now, deps, allowRefresh: true });
  assert.strictEqual(r.results.length, 1);
  const x = r.results[0];
  assert.strictEqual(x.state, 'ok');
  assert.strictEqual(calls.fetch.length, 1);
  assert.strictEqual(calls.fetch[0].token, TOKENS.sharedAT, 'measured with the live Keychain token');
  assert.strictEqual(calls.refresh.length, 0, 'active shared login is never refreshed from the vault');
  assert(!calls.fetch.some((c) => c.token === TOKENS.cbAT), 'the vault copy of the active login is never used');
  assert.deepStrictEqual(x.identity, { email: 'chared@example.com', accountUuid: UUID_A, matches: true });
  assert.strictEqual(win({ windows: x.after }, 'weekly_all').percent, 93.7);
  assert.strictEqual(win({ windows: x.after }, 'weekly_all').provenance, 'measured');
  assert.strictEqual(win({ windows: x.after }, 'weekly_scoped:fable').label, 'שבועי Fable');
  assert(fs.existsSync(path.join(stateDir, 'usage', `${UUID_A}.json`)));

  // same account again at once: throttled, no request
  const r2 = await accounts.measure(UUID_A, { now: now + 5000, deps });
  assert.strictEqual(calls.fetch.length, 1, 'no second call inside 20 s');
  assert.strictEqual(r2.results[0].throttled, true);
  ok('measure: active shared login via Keychain only, identity.matches, before/after, 20 s throttle across calls');
});

test('measure: active shared vault login with an expired vault copy is still never refreshed', async () => {
  resetState();
  const now = Date.now();
  writeVault(now);
  // Shared Keychain item without accountUuid: the vault entry is then the only uuid source.
  const noUuid = JSON.parse(blob(TOKENS.sharedAT, TOKENS.sharedRT, now + 4 * H, undefined));
  delete noUuid.claudeAiOauth.accountUuid;
  const { deps, calls } = makeWorld(now, { keychain: { [SVC.shared]: JSON.stringify(noUuid) } });
  const r = await accounts.measure(UUID_A, { now, deps, allowRefresh: true });
  assert(!calls.refresh.includes(TOKENS.cbRT), 'the active login is never refreshed from the vault');
  assert(!calls.refresh.includes(TOKENS.ntRT), 'a dead login is never refreshed');
  const cb = r.results.find((x) => x.key === UUID_A);
  assert(cb && cb.state === 'ok' && /^shared/.test(cb.via), 'measured via the shared Keychain item: ' + (cb && cb.via));
  assert(calls.fetch.some((c) => c.token === TOKENS.sharedAT));
  assert(!calls.fetch.some((c) => c.token === TOKENS.cbAT), 'vault copy of the active login never used');
  ok('measure: active shared login measured through the Keychain even when grouping cannot join it');
});

test('measure: live-holder guard (vault refresh token == a Keychain refresh token)', async () => {
  resetState();
  const now = Date.now();
  // "office" holds the SAME refresh token as env quds2's Keychain item, no identity, expired access.
  writeVault(now, (v) => {
    vault.upsertAccount(v, 'office', { credentials: blob(TOKENS.ofAT, TOKENS.q2RT, now - 3 * H, undefined), identity: null });
  });
  const { deps, calls } = makeWorld(now);
  const data = await accounts.collect({ now, deps });
  const of = data.accounts.find((a) => a.key === 'label:office');
  assert(of, 'account without uuid keyed by label');
  assert.strictEqual(of.measure.how, 'vault_refresh');
  const r = await accounts.measure('label:office', { now, deps, allowRefresh: true });
  assert.strictEqual(calls.refresh.length, 0, 'no refresh call for a login with a live holder');
  assert.strictEqual(calls.fetch.length, 1);
  assert.strictEqual(calls.fetch[0].token, TOKENS.q2AT, 'measured with the Keychain item\'s access token');
  assert(/env:quds2/.test(r.results[0].via) && /אותו טוקן רענון/.test(r.results[0].via), 'via says so: ' + r.results[0].via);
  assert.strictEqual(r.results[0].refreshedToken, false);
  const v = vault.load();
  assert.strictEqual(vault.getAccount(v, 'office').credentials, blob(TOKENS.ofAT, TOKENS.q2RT, now - 3 * H, undefined), 'vault untouched');
  ok('measure: vault refresh token equal to a Keychain one -> no refresh, measured through the Keychain token');
});

test('measure: vault refresh only with allowRefresh, load-mutate-save of one account', async () => {
  resetState();
  const now = Date.now();
  writeVault(now);
  let world = makeWorld(now);
  let r = await accounts.measure(UUID_B, { now, deps: world.deps });
  assert.strictEqual(world.calls.refresh.length, 0, 'no refresh without allowRefresh');
  assert.strictEqual(world.calls.fetch.length, 0);
  assert.strictEqual(r.results[0].state, 'expired');
  assert(/רענון/.test(r.results[0].stateReason));

  // Another claude-switch process writes the vault while the refresh runs.
  usage.resetThrottle();
  world = makeWorld(now, {
    onRefresh: () => {
      const v = vault.load();
      vault.getAccount(v, 'charediblog').exhaustedUntil = 12345;
      vault.save(v);
    },
  });
  r = await accounts.measure(UUID_B, { now: now + 30000, deps: world.deps, allowRefresh: true });
  assert.deepStrictEqual(world.calls.refresh, [TOKENS.gmRT], 'one refresh, of gmail-max only (netanel is dead)');
  const x = r.results[0];
  assert.strictEqual(x.state, 'ok');
  assert.strictEqual(x.refreshedToken, true);
  assert.strictEqual(world.calls.fetch[0].token, TOKENS.newAT);
  assert.strictEqual(x.identity.matches, true);
  const v = vault.load();
  assert.strictEqual(vault.getAccount(v, 'charediblog').exhaustedUntil, 12345, 'the other process\'s write survived');
  const gm = JSON.parse(vault.getAccount(v, 'gmail-max').credentials).claudeAiOauth;
  assert.strictEqual(gm.accessToken, TOKENS.newAT, 'rotated token persisted');
  assert.strictEqual(gm.refreshToken, TOKENS.newRT);
  assert(JSON.parse(vault.getAccount(v, 'gmail-max').credentials).mcpOAuth, 'rest of the blob preserved');
  assert.strictEqual(win({ windows: x.before }, 'weekly_all'), undefined);
  assert.strictEqual(win({ windows: x.after }, 'weekly_all').percent, 71);
  ok('measure: vault refresh only on allowRefresh, through health.verifyAccount, other writers preserved');
});

test('measure: identity mismatch is reported and the reading goes to the real account', async () => {
  resetState();
  const now = Date.now();
  writeVault(now, (v) => {
    vault.getAccount(v, 'gmail-max').credentials = blob(TOKENS.gmAT, TOKENS.gmRT, now + 3 * H, UUID_B);
  });
  const { deps } = makeWorld(now, { owners: { [TOKENS.gmAT]: [UUID_Q, 'quds@example.com'] } });
  const r = await accounts.measure(UUID_B, { now, deps });
  const x = r.results[0];
  assert.strictEqual(x.identity.matches, false);
  assert.strictEqual(x.identity.accountUuid, UUID_Q);
  assert(/חשבון אחר/.test(x.stateReason));
  assert(fs.existsSync(path.join(stateDir, 'usage', `${UUID_Q}.json`)), 'stored under the account the token really is');
  assert(!fs.existsSync(path.join(stateDir, 'usage', `${UUID_B}.json`)));
  ok('measure: identity verified with the profile endpoint, mismatch reported');
});

test('measure: 429 keeps the last reading and says so', async () => {
  resetState();
  const now = Date.now();
  writeVault(now);
  let world = makeWorld(now);
  await accounts.measure(UUID_A, { now, deps: world.deps });
  usage.resetThrottle();
  world = makeWorld(now, { fetchStatus: 429 });
  const r = await accounts.measure(UUID_A, { now: now + 60000, deps: world.deps });
  const x = r.results[0];
  assert.strictEqual(x.state, 'rate_limited');
  assert.strictEqual(x.stateReason, 'השרת הגביל את הקריאה');
  assert.strictEqual(win({ windows: x.after }, 'weekly_all').percent, 93.7, 'last reading kept');
  ok('measure: 429 -> rate_limited, last reading kept');
});

test('autoMeasure: only valid tokens with readings older than 10 min; no refresh, no probe', async () => {
  resetState();
  const now = Date.now();
  writeVault(now);
  const world = makeWorld(now);
  const r = await accounts.autoMeasure({ now, deps: world.deps });
  const tokens = world.calls.fetch.map((c) => c.token).sort();
  assert.deepStrictEqual(tokens, [TOKENS.q2AT, TOKENS.sharedAT].sort(), 'shared and quds2 only (quds1 expired, vault ones need refresh)');
  assert.strictEqual(world.calls.refresh.length, 0);
  assert.strictEqual(r.results.length, 2);
  usage.resetThrottle();
  const r2 = await accounts.autoMeasure({ now: now + 5 * 60000, deps: world.deps });
  assert.strictEqual(r2.results.length, 0, 'fresh readings are not measured again');
  assert.strictEqual(world.calls.fetch.length, 2);
  const data = await accounts.collect({ now: now + 5 * 60000, deps: world.deps });
  const q = win(findAcc(data, UUID_Q), 'five_hour');
  assert.strictEqual(q.percent, 12);
  assert.strictEqual(q.provenance, 'measured');
  assert(/דרך env:quds2/.test(q.origin));
  const later = await accounts.collect({ now: now + 31 * 60000, deps: world.deps });
  assert.strictEqual(win(findAcc(later, UUID_Q), 'five_hour').provenance, 'estimate', 'stored reading turns into an estimate after 30 min');
  ok('autoMeasure: measures stale valid logins once, never refreshes; stored readings age into estimates');
});

// --- COFOUNDER feed ----------------------------------------------------------------

test('cofounder: unavailable without the dir; call converts seconds to ms', async () => {
  const empty = path.join(tmp, 'nocofounder');
  mkdirp(empty);
  process.env.COFOUNDER_DIR = empty;
  assert.strictEqual(cofounder.dir(), empty);
  assert.strictEqual(cofounder.available(), false);
  const r0 = await cofounder.call('accounts');
  assert.strictEqual(r0.ok, false);
  mkdirp(path.join(empty, 'ops'));
  fs.writeFileSync(path.join(empty, 'ops', 'switch_panel.py'), '# fake\n');
  assert.strictEqual(cofounder.available(), true);
  const argvSeen = [];
  const execFile = (cmd, argv, opts, cb) => {
    argvSeen.push({ cmd, argv, cwd: opts.cwd });
    cb(null, JSON.stringify({ ok: true, generated_at: 1797708123, logins: [{ name: 'quds2', measured_at: 1797708000, token_expires_at: 1797720000, windows: [{ kind: 'weekly_all', percent: 9, resets_at: 1798185600, last_roll: { from: 1, to: 2, slip_s: 3, confirmed_at: 4 } }] }] }) + '\n', '');
  };
  const r = await cofounder.call('measure', ['quds2'], { deps: { execFile } });
  assert.deepStrictEqual(argvSeen[0].argv, ['-m', 'ops.switch_panel', 'measure', 'quds2']);
  assert.strictEqual(argvSeen[0].cwd, empty);
  assert.strictEqual(r.generated_at, 1797708123000);
  assert.strictEqual(r.logins[0].measured_at, 1797708000000);
  assert.strictEqual(r.logins[0].token_expires_at, 1797720000000);
  assert.strictEqual(r.logins[0].windows[0].resets_at, 1798185600000);
  assert.strictEqual(r.logins[0].windows[0].percent, 9);
  assert.strictEqual(r.logins[0].windows[0].last_roll.slip_s, 3);
  assert.strictEqual(r.logins[0].windows[0].last_roll.confirmed_at, 4000);
  const bad = await cofounder.call('x', [], { deps: { execFile: (c, a, o, cb) => cb(Object.assign(new Error('boom'), { code: 2 }), '', 'usage: ...') } });
  assert.strictEqual(bad.ok, false);
  assert(/exit 2/.test(bad.error));
  delete process.env.COFOUNDER_DIR;
  ok('cofounder: available() false without ops/switch_panel.py; call() argv, cwd, seconds -> ms, errors never reject');
});

test('collect/measure with the COFOUNDER feed: its windows, no native fetch for its logins', async () => {
  resetState();
  const now = Date.now();
  writeVault(now);
  const fcalls = [];
  const feedLogins = [
    { name: 'shared', dir: path.join(home, '.claude'), env: false, account: UUID_A, label: 'chared@example.com', state: 'ok', measured_at: now - 5 * 60000, token_expires_at: now + 4 * H, keychain: true, has_refresh: true, windows: [{ kind: 'weekly_all', percent: 93.5, resets_at: now + 5 * 24 * H }, { kind: 'weekly_scoped:fable', percent: 100, resets_at: now + 5 * 24 * H }], users: [], switch_label: 'charediblog' },
    { name: 'quds2', dir: path.join(home, '.claude-envs', 'quds2'), env: true, account: UUID_Q, label: 'quds@example.com', state: 'ok', measured_at: now - 20 * 60000, token_expires_at: now + 2 * H, keychain: true, has_refresh: true, windows: [{ kind: 'weekly_scoped:fable', percent: 25.5, resets_at: now + 6 * 24 * H }], users: ['donna'] },
    { name: 'quds1', dir: path.join(home, '.claude-envs', 'quds1'), env: true, account: UUID_N, label: null, state: 'expired', measured_at: now - 3 * H, token_expires_at: now - H, keychain: true, has_refresh: true, windows: [{ kind: 'weekly_all', percent: 10, resets_at: now - 60000 }], users: [] },
    { name: 'netanel2', dir: path.join(home, '.claude-envs', 'netanel2'), env: true, account: UUID_N, label: null, state: null, measured_at: null, token_expires_at: now + H, keychain: true, has_refresh: true, windows: [], users: [] },
  ];
  const fake = {
    available: () => true,
    call: async (cmd, args) => {
      fcalls.push([cmd].concat(args || []));
      if (cmd === 'accounts') return { ok: true, generated_at: now, logins: feedLogins };
      if (cmd === 'measure') {
        return { ok: true, results: args.filter((a) => !a.startsWith('--')).map((n) => ({ login: n, account: feedLogins.find((l) => l.name === n).account, label: 'x@example.com', state: 'ok', source: 'usage_endpoint', measured_at: now, windows: [{ kind: 'weekly_scoped:fable', percent: 26, resets_at: now + 6 * 24 * H }], changes: [] })) };
      }
      return { ok: false, error: 'unknown' };
    },
  };
  const world = makeWorld(now, { cofounder: fake });
  const data = await accounts.collect({ now, deps: world.deps });
  assert.strictEqual(data.cofounder.available, true);
  assert.deepStrictEqual(world.calls.keychain, [], 'no native Keychain read for logins the feed knows');
  const a = findAcc(data, UUID_A);
  assert.strictEqual(win(a, 'weekly_all').percent, 93.5);
  assert.strictEqual(win(a, 'weekly_all').provenance, 'measured');
  assert(/COFOUNDER/.test(win(a, 'weekly_all').origin));
  assert.strictEqual(a.measure.how, 'cofounder');
  const q = findAcc(data, UUID_Q);
  assert.deepStrictEqual(q.logins[0].users, ['דונה']);
  const n = findAcc(data, UUID_N);
  assert.deepStrictEqual(n.logins.map((l) => l.id).sort(), ['env:netanel2', 'env:quds1'], 'two env logins, one account');
  assert.strictEqual(win(n, 'weekly_all').percent, null, 'feed reading past its reset is unknown');
  assert.strictEqual(win(n, 'weekly_all').expired, true);
  assert.strictEqual(n.measure.how, 'cofounder', 'netanel2 has a valid token');

  const r = await accounts.measure('all', { now, deps: world.deps });
  const measureCalls = fcalls.filter((c) => c[0] === 'measure');
  assert.strictEqual(measureCalls.length, 1, 'one batched feed call');
  assert(!measureCalls[0].includes('--probe'), 'never probes unless asked');
  assert.deepStrictEqual(measureCalls[0].slice(1).sort(), ['netanel2', 'quds2', 'shared']);
  assert.strictEqual(world.calls.fetch.filter((c) => [TOKENS.sharedAT, TOKENS.q2AT, TOKENS.q1AT].includes(c.token)).length, 0, 'no native fetch for feed logins');
  const rq = r.results.find((x) => x.key === UUID_Q);
  assert.strictEqual(rq.via, 'cofounder:quds2');
  assert.strictEqual(rq.identity.matches, true);
  assert.strictEqual(win({ windows: rq.after }, 'weekly_scoped:fable').percent, 26);

  fcalls.length = 0;
  await accounts.measure(UUID_Q, { now: now + 60000, deps: world.deps, probe: true });
  assert.deepStrictEqual(fcalls.filter((c) => c[0] === 'measure')[0], ['measure', 'quds2', '--probe'], '--probe only when asked');
  ok('cofounder feed: its windows are shown, one batched measure call, no native fetch, --probe only on request');
});

test('cofounder feed failing -> native path, error reported', async () => {
  resetState();
  const now = Date.now();
  writeVault(now);
  const world = makeWorld(now, { cofounder: { available: () => true, call: async () => ({ ok: false, error: 'timed out after 15000 ms' }) } });
  const data = await accounts.collect({ now, deps: world.deps });
  assert.strictEqual(data.cofounder.available, false);
  assert(/timed out/.test(data.cofounder.error));
  assert.strictEqual(findAcc(data, UUID_A).measure.how, 'keychain');
  ok('cofounder feed failing: native discovery takes over');
});

// --- CLI and leaks ------------------------------------------------------------------

test('cli-usage: text and --json, filter, no emojis', async () => {
  resetState();
  const now = Date.now();
  writeVault(now);
  const world = makeWorld(now);
  let text = '';
  await cliUsage.run(['usage'], { deps: world.deps, out: { write: (s) => (text += s) } });
  assert(/chared@example\.com/.test(text));
  assert(/שבועי Fable/.test(text) && /נמדד (לפני|עכשיו)/.test(text) && /שרת השימוש/.test(text), text);
  assert(/כניסה מתה/.test(text));
  assert(!/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(text), 'no emojis');
  let js = '';
  usage.resetThrottle();
  await cliUsage.run(['gmail-max', '--json', '--no-measure'], { deps: world.deps, out: { write: (s) => (js += s) } });
  const parsed = JSON.parse(js);
  assert.strictEqual(parsed.accounts.length, 1);
  assert.strictEqual(parsed.accounts[0].key, UUID_B);
  assert(Array.isArray(parsed.results) && parsed.results.length === 0);
  global.__cliOutput = text + js;
  ok('cli-usage: Hebrew table with origin and age, --json with filter and --no-measure');
});

test('no token appears in any output or in any file written under the state dir', async () => {
  const outputs = [global.__cliOutput || ''];
  const now = Date.now();
  resetState();
  writeVault(now);
  const world = makeWorld(now);
  outputs.push(JSON.stringify(await accounts.collect({ now, deps: world.deps })));
  outputs.push(JSON.stringify(await accounts.measure('all', { now, deps: world.deps })));
  outputs.push(JSON.stringify(await accounts.measure(UUID_B, { now: now + 30000, deps: world.deps, allowRefresh: true })));
  assert(world.calls.refresh.length === 1, 'the leak scan covers a real rotation');
  outputs.push(JSON.stringify(await accounts.collect({ now, deps: world.deps })));
  const files = [];
  (function walk(dir) {
    for (const n of fs.readdirSync(dir)) {
      const p = path.join(dir, n);
      if (fs.statSync(p).isDirectory()) walk(p);
      else files.push(p);
    }
  })(stateDir);
  // vault.json is the credential store itself (the fixtures put the tokens there);
  // everything else under the state dir must be token-free.
  const scanned = files.filter((f) => path.basename(f) !== 'vault.json');
  assert(scanned.some((f) => f.includes(`${path.sep}usage${path.sep}`)), 'usage store was written');
  const all = outputs.concat(scanned.map((f) => fs.readFileSync(f, 'utf8')));
  for (const [name, tok] of Object.entries(TOKENS)) {
    for (let i = 0; i < all.length; i++) {
      assert(!all[i].includes(tok), `token ${name} leaked into ${i < outputs.length ? 'output #' + i : scanned[i - outputs.length]}`);
    }
  }
  assert(!all.some((s) => s.includes('claudeAiOauth') || s.includes('mcpOAuth')), 'no blob leaked');
  ok(`no token in ${outputs.length} outputs and ${scanned.length} state files`);
});

// --- refresh token expiry (creds.refreshBlob) and logins dead only by date -----------

const creds = require('../src/creds');
const health = require('../src/health');
const UUID_E = 'eeeeeeee-5555-4555-8555-eeeeeeeeeeee';

test('creds.refreshBlob: refreshTokenExpiresAt follows the token response', async () => {
  const now = 1_800_000_000_000;
  const old = blob('at-old', 'rt-old', now - H, UUID_E, { refreshTokenExpiresAt: now - 24 * H });
  const respond = (json) => async () => ({ status: 200, json: async () => json });

  let r = await creds.refreshBlob(old, { now, fetchImpl: respond({ access_token: 'at-new', refresh_token: 'rt-new', expires_in: 28800, refresh_token_expires_in: 2592000 }) });
  let o = JSON.parse(r.blob).claudeAiOauth;
  assert.strictEqual(o.refreshTokenExpiresAt, now + 2592000 * 1000, 'server expiry taken');
  assert.strictEqual(o.refreshToken, 'rt-new');
  assert.strictEqual(o.expiresAt, now + 28800 * 1000);

  r = await creds.refreshBlob(old, { now, fetchImpl: respond({ access_token: 'at-new', refresh_token: 'rt-new', expires_in: 28800 }) });
  o = JSON.parse(r.blob).claudeAiOauth;
  assert(!('refreshTokenExpiresAt' in o), 'rotated refresh token without an expiry: the stale instant is dropped');
  assert.strictEqual(creds.tokenMeta(r.blob).refreshTokenExpiresAt, null, 'tokenMeta reports it as unknown');
  assert.strictEqual(health.plan({ meta: creds.tokenMeta(r.blob), now: now + 365 * 24 * H, allowRefresh: true }), 'refresh', 'health.plan treats an unknown expiry as "try"');

  r = await creds.refreshBlob(old, { now, fetchImpl: respond({ access_token: 'at-new', expires_in: 28800 }) });
  o = JSON.parse(r.blob).claudeAiOauth;
  assert.strictEqual(o.refreshTokenExpiresAt, now - 24 * H, 'no rotation, no field: left as it was');
  r = await creds.refreshBlob(old, { now, fetchImpl: respond({ access_token: 'at-new', refresh_token: 'rt-old', expires_in: 28800 }) });
  assert.strictEqual(JSON.parse(r.blob).claudeAiOauth.refreshTokenExpiresAt, now - 24 * H, 'same refresh token echoed back: left as it was');
  assert(JSON.parse(r.blob).mcpOAuth, 'rest of the blob preserved');
  ok('creds.refreshBlob: refresh_token_expires_in taken; rotated without it -> dropped; not rotated -> kept');
});

function writeDatedVault(now, extra) {
  writeVault(now, (v) => {
    vault.upsertAccount(v, 'dated', Object.assign({
      credentials: blob('sk-ant-oat01-DATEDACCESS-xy16', 'sk-ant-ort01-DATEDREFRESH-xy17', now - 30 * 24 * H, UUID_E, { refreshTokenExpiresAt: now - 6 * H }),
      identity: { emailAddress: 'dated@example.com', accountUuid: UUID_E },
      invalidSince: now - 5 * H,
      invalidReason: 'refresh token past its expiry',
    }, extra || {}));
  });
}
TOKENS.datedAT = 'sk-ant-oat01-DATEDACCESS-xy16';
TOKENS.datedRT = 'sk-ant-ort01-DATEDREFRESH-xy17';

test('collect: a login dead only by its stored date says so; measure retries only on retryDead', async () => {
  resetState();
  const now = Date.now();
  writeDatedVault(now);
  // Also one never marked, whose stored instant just passed.
  const v0 = vault.load();
  vault.upsertAccount(v0, 'dated2', { credentials: blob('x-at', 'x-rt', now - H, undefined, { refreshTokenExpiresAt: now - 60000 }), identity: null });
  vault.save(v0);
  let world = makeWorld(now);
  const data = await accounts.collect({ now, deps: world.deps });
  const e = findAcc(data, UUID_E);
  const l = e.logins[0];
  assert.strictEqual(l.state, 'invalid');
  assert(l.stateReason.includes('לפי התאריך השמור; לא נבדק מול השרת'), l.stateReason);
  assert.strictEqual(l.loginExpiresAt, now - 6 * H);
  assert.strictEqual(e.measure.how, 'vault_refresh');
  assert.strictEqual(e.measure.retryDead, true);
  const d2 = data.accounts.find((a) => a.key === 'label:dated2').logins[0];
  assert.strictEqual(d2.state, 'invalid');
  assert(d2.stateReason.includes('לפי התאריך השמור; לא נבדק מול השרת'));
  const elish = findAcc(data, UUID_B).logins.find((x) => x.id === 'vault:netanel');
  assert(elish.stateReason.includes('לפי התאריך השמור'), 'netanel was marked dead by date too');

  // Without retryDead nothing changes, even with allowRefresh.
  let r = await accounts.measure(UUID_E, { now, deps: world.deps, allowRefresh: true });
  assert.strictEqual(world.calls.refresh.length, 0);
  assert.strictEqual(r.results[0].state, 'invalid');
  r = await accounts.measure(UUID_E, { now, deps: world.deps, retryDead: true });
  assert.strictEqual(world.calls.refresh.length, 0, 'retryDead alone (no allowRefresh) does nothing');
  assert.strictEqual(vault.getAccount(vault.load(), 'dated').invalidSince, now - 5 * H);

  // Server rejects: stays dead, server status in the reason, blob untouched.
  usage.resetThrottle();
  const before = vault.getAccount(vault.load(), 'dated').credentials;
  world = makeWorld(now, { refreshResult: { ok: false, invalid: true, status: 400 } });
  r = await accounts.measure(UUID_E, { now: now + 30000, deps: world.deps, allowRefresh: true, retryDead: true });
  assert.strictEqual(world.calls.refresh.length, 1, 'one attempt');
  assert(!('refreshTokenExpiresAt' in world.calls.refreshBlobs[0]), 'the attempt is not short-circuited by the stale date');
  assert.strictEqual(r.results[0].state, 'invalid');
  let a = vault.getAccount(vault.load(), 'dated');
  assert(/400/.test(a.invalidReason), 'server status recorded: ' + a.invalidReason);
  assert.strictEqual(a.invalidSince, now - 5 * H, 'dead since the first mark');
  assert.strictEqual(a.credentials, before, 'stored blob unchanged on rejection');
  const after = await accounts.collect({ now: now + 31000, deps: world.deps });
  assert(!findAcc(after, UUID_E).logins[0].stateReason.includes('לפי התאריך השמור'), 'now dead by the server');
  assert.strictEqual(findAcc(after, UUID_E).measure.how, 'none', 'no further retry offered');

  // Server accepts: dead mark cleared through the same save path, reading taken.
  resetState();
  writeDatedVault(now);
  world = makeWorld(now, { owners: { [TOKENS.newAT]: [UUID_E, 'dated@example.com'] } });
  r = await accounts.measure(UUID_E, { now: now + 60000, deps: world.deps, allowRefresh: true, retryDead: true });
  assert.strictEqual(world.calls.refresh.length, 1);
  assert.strictEqual(r.results[0].state, 'ok', JSON.stringify(r.results[0].stateReason));
  assert.strictEqual(r.results[0].refreshedToken, true);
  a = vault.getAccount(vault.load(), 'dated');
  assert.strictEqual(a.invalidSince, undefined, 'invalidSince cleared');
  assert.strictEqual(a.invalidReason, undefined, 'invalidReason cleared');
  assert.strictEqual(JSON.parse(a.credentials).claudeAiOauth.accessToken, TOKENS.newAT);
  assert.strictEqual(vault.getAccount(vault.load(), 'gmail-max').credentials, blob(TOKENS.gmAT, TOKENS.gmRT, now - 5 * H, UUID_B), 'other accounts untouched');
  ok('dead by stored date: reported as such, one refresh attempt only with allowRefresh + retryDead, rejection keeps it dead with the status, success clears the mark');
});

test('loginExpiresAt: vault and native Keychain values, null through the feed; CLI warns within 14 days', async () => {
  resetState();
  const now = Date.now();
  writeVault(now, (v) => {
    vault.getAccount(v, 'gmail-max').credentials = blob(TOKENS.gmAT, TOKENS.gmRT, now - 5 * H, UUID_B, { refreshTokenExpiresAt: now + 6 * 24 * H });
  });
  const world = makeWorld(now, { keychain: { [SVC.quds2]: blob(TOKENS.q2AT, TOKENS.q2RT, now + 2 * H, UUID_Q, { refreshTokenExpiresAt: now + 40 * 24 * H }) } });
  const data = await accounts.collect({ now, deps: world.deps });
  const gm = findAcc(data, UUID_B).logins.find((l) => l.id === 'vault:gmail-max');
  assert.strictEqual(gm.loginExpiresAt, now + 6 * 24 * H);
  assert.strictEqual(findAcc(data, UUID_Q).logins[0].loginExpiresAt, now + 40 * 24 * H);
  assert.strictEqual(findAcc(data, UUID_A).logins.find((l) => l.id === 'shared').loginExpiresAt, null, 'no value in the blob -> null');
  for (const a of data.accounts) for (const l of a.logins) assert('loginExpiresAt' in l, 'field always present');
  const line = cliUsage.loginLine(gm, now);
  assert(line.includes(`הכניסה עצמה פגה ב-${accounts.fmtLocal(now + 6 * 24 * H)}`), line);
  assert(!cliUsage.loginLine(findAcc(data, UUID_Q).logins[0], now).includes('הכניסה עצמה'), 'not printed beyond 14 days');

  const fake = { available: () => true, call: async () => ({ ok: true, generated_at: now, logins: [{ name: 'quds2', env: true, dir: path.join(home, '.claude-envs', 'quds2'), account: UUID_Q, state: 'ok', measured_at: now, token_expires_at: now + H, keychain: true, has_refresh: true, windows: [], users: [] }] }) };
  const viaFeed = await accounts.collect({ now, deps: makeWorld(now, { cofounder: fake }).deps });
  assert.strictEqual(findAcc(viaFeed, UUID_Q).logins[0].loginExpiresAt, null, 'the feed does not carry it');
  ok('loginExpiresAt: vault blob, native Keychain blob, null via the feed; printed when within 14 days');
});

test('cli-usage: --refresh retries a login dead by date only with --retry-dead', async () => {
  resetState();
  const now = Date.now();
  writeDatedVault(now);
  let world = makeWorld(now, { owners: { [TOKENS.newAT]: [UUID_E, 'dated@example.com'] } });
  let out = '';
  await cliUsage.run(['dated', '--refresh'], { deps: world.deps, out: { write: (x) => (out += x) } });
  assert.strictEqual(world.calls.refresh.length, 0, '--refresh alone does not retry a dead login');
  assert(out.includes('לפי התאריך השמור'));
  usage.resetThrottle();
  world = makeWorld(now, { owners: { [TOKENS.newAT]: [UUID_E, 'dated@example.com'] } });
  out = '';
  await cliUsage.run(['dated', '--refresh', '--retry-dead'], { deps: world.deps, out: { write: (x) => (out += x) } });
  assert.deepStrictEqual(world.calls.refresh, [TOKENS.datedRT], 'one retry with --retry-dead');
  assert.strictEqual(vault.getAccount(vault.load(), 'dated').invalidSince, undefined);
  assert(/נמדד/.test(out), out);
  assert.deepStrictEqual(cliUsage.parseArgs(['--refresh']).retryDead, false);
  assert.deepStrictEqual(cliUsage.parseArgs(['--refresh', '--retry-dead']).retryDead, true);
  ok('cli-usage: --retry-dead gates the retry of a login dead by date');
});

test('Hebrew durations: singular, dual and plural', () => {
  const M = 60000;
  const cases = [
    [cliUsage.ageWords(M), 'לפני דקה'],
    [cliUsage.ageWords(2 * M), 'לפני שתי דקות'],
    [cliUsage.ageWords(5 * M), 'לפני 5 דקות'],
    [cliUsage.ageWords(H), 'לפני שעה'],
    [cliUsage.ageWords(2 * H), 'לפני שעתיים'],
    [cliUsage.ageWords(3 * H), 'לפני 3 שעות'],
    [cliUsage.ageWords(24 * H), 'לפני יום'],
    [cliUsage.ageWords(48 * H), 'לפני יומיים'],
    [cliUsage.ageWords(9 * 24 * H), 'לפני 9 ימים'],
    [cliUsage.ageWords(30000), 'לפני 30 שניות'],
    [cliUsage.inWords(M), 'בעוד דקה'],
    [cliUsage.inWords(2 * H), 'בעוד שעתיים'],
    [cliUsage.inWords(H + M), 'בעוד שעה ודקה'],
    [cliUsage.inWords(H + 2 * M), 'בעוד שעה ושתי דקות'],
    [cliUsage.inWords(3 * H + 15 * M), 'בעוד 3 שעות ו-15 דקות'],
    [cliUsage.inWords(24 * H), 'בעוד יום'],
    [cliUsage.inWords(26 * H), 'בעוד יום ושעתיים'],
    [cliUsage.inWords(2 * 24 * H + H), 'בעוד יומיים ושעה'],
    [cliUsage.inWords(5 * 24 * H + 12 * H), 'בעוד 5 ימים ו-12 שעות'],
    [cliUsage.inWords(-1), 'עבר'],
  ];
  for (const [got, want] of cases) assert.strictEqual(got, want);
  ok(`Hebrew durations: ${cases.length} cases (דקה, שעתיים, יום, יומיים, ...)`);
});

// --- review fixes: guard fails closed, other writers, serialized refresh, save step ------

function officeVault(now) {
  // "office" shares quds2's refresh token only when `shared` is true; no identity.
  return (shared) => writeVault(now, (v) => {
    vault.upsertAccount(v, 'office', { credentials: blob(TOKENS.ofAT, shared ? TOKENS.q2RT : 'sk-ant-ort01-OFFICEREFRESH-xy18', now - 3 * H, undefined), identity: null });
  });
}
TOKENS.ofRT = 'sk-ant-ort01-OFFICEREFRESH-xy18';
const REFUSE_KC = 'לא ניתן לוודא שאף כניסה חיה לא מחזיקה את אותו טוקן';

test('live-holder guard fails closed on any Keychain read failure (injected reader)', async () => {
  const now = Date.now();
  const failures = {
    'read error': async () => { throw new Error('User interaction is not allowed.'); },
    'rejected promise': () => Promise.reject(new Error('security timed out')),
    'garbled blob': async () => 'not json {',
    'blob without oauth': async () => JSON.stringify({ mcpOAuth: {} }),
    'empty output': async () => '',
  };
  for (const [name, bad] of Object.entries(failures)) {
    resetState();
    officeVault(now)(true);
    const world = makeWorld(now);
    const good = world.deps.keychainRead;
    world.deps.keychainRead = (svc) => (svc === SVC.quds2 ? bad() : good(svc));
    const r = await accounts.measure('label:office', { now, deps: world.deps, allowRefresh: true });
    assert.strictEqual(world.calls.refresh.length, 0, `${name}: no refresh`);
    assert.strictEqual(r.results[0].state, 'unknown', name);
    assert(r.results[0].stateReason.includes(REFUSE_KC) && r.results[0].stateReason.includes('env:quds2'), `${name}: ${r.results[0].stateReason}`);
    const data = await accounts.collect({ now, deps: world.deps });
    const q = data.accounts.find((a) => a.logins.some((l) => l.id === 'env:quds2')).logins.find((l) => l.id === 'env:quds2');
    assert.strictEqual(q.state, 'unknown', `${name}: a failed read is "unknown", never "no login"`);
    assert(/קריאת ה-Keychain נכשלה/.test(q.stateReason));
  }
  // A fresh vault access token needs no refresh: measuring with it stays allowed.
  resetState();
  writeVault(now, (v) => {
    vault.getAccount(v, 'gmail-max').credentials = blob(TOKENS.gmAT, TOKENS.gmRT, now + 3 * H, UUID_B);
  });
  const world = makeWorld(now);
  world.deps.keychainRead = async () => { throw new Error('locked'); };
  const r = await accounts.measure(UUID_B, { now, deps: world.deps, allowRefresh: true });
  assert.strictEqual(r.results[0].state, 'ok');
  assert.strictEqual(world.calls.fetch[0].token, TOKENS.gmAT);
  assert.strictEqual(world.calls.refresh.length, 0);
  ok('guard: read error, rejection, garbled, no oauth key, empty -> zero refresh calls and the refusal reason; fresh token still measured');
});

test('live-holder guard through `security` itself: timeout, other exit status, clean 44', async () => {
  const now = Date.now();
  const run = async (behaviour) => {
    resetState();
    officeVault(now)(false);
    const world = makeWorld(now);
    delete world.deps.keychainRead;
    world.deps.execFile = (cmd, argv, opts, cb) => {
      assert.strictEqual(cmd, 'security');
      assert(!argv.some((x) => x.startsWith('sk-ant')), 'no token on argv');
      const svc = argv[argv.indexOf('-s') + 1];
      const b = behaviour(svc);
      setImmediate(() => cb(b.err || null, b.stdout || '', b.stderr || ''));
    };
    const r = await accounts.measure('label:office', { now, deps: world.deps, allowRefresh: true });
    return { r: r.results[0], world };
  };
  const notFound = { err: Object.assign(new Error('Command failed'), { code: 44 }), stderr: 'security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.' };
  let x = await run((svc) => (svc === SVC.quds1 ? { err: Object.assign(new Error('killed'), { killed: true, signal: 'SIGTERM' }) } : notFound));
  assert.strictEqual(x.world.calls.refresh.length, 0, 'timeout -> no refresh');
  assert(x.r.stateReason.includes(REFUSE_KC) && x.r.stateReason.includes('env:quds1'), x.r.stateReason);
  x = await run((svc) => (svc === SVC.shared ? { err: Object.assign(new Error('Command failed'), { code: 36 }), stderr: 'User interaction is not allowed.' } : notFound));
  assert.strictEqual(x.world.calls.refresh.length, 0, 'locked keychain -> no refresh');
  assert(x.r.stateReason.includes('shared'));
  x = await run((svc) => (svc === SVC.netanel2 ? { stdout: '' } : notFound));
  assert.strictEqual(x.world.calls.refresh.length, 0, 'empty output with status 0 -> no refresh');
  x = await run(() => notFound);
  assert.deepStrictEqual(x.world.calls.refresh, [TOKENS.ofRT], 'clean not-found on every holder -> the refresh proceeds');
  ok('guard via security: timeout, exit 36, empty stdout refuse; exit 44 everywhere lets the refresh run');
});

test('refresh refused while another claude-switch writer lives', async () => {
  const now = Date.now();
  const cases = [
    { name: 'run.lock live', setup: () => fs.writeFileSync(cfg.runLockFile, JSON.stringify({ pid: 4242, ts: now })), pidAlive: (p) => p === 4242 || p === process.pid, want: /pid 4242/ },
    { name: 'watch.lock live', setup: () => fs.writeFileSync(cfg.watchLockFile, JSON.stringify({ pid: 4343, ts: now })), pidAlive: (p) => p === 4343 || p === process.pid, want: /pid 4343/ },
    { name: 'ps shows a watcher', psList: async () => `${process.pid} node test\n  777 /opt/homebrew/bin/node /Users/x/claude-switch/bin/claude-switch.js watch\n`, want: /pid 777/ },
    { name: 'ps shows run', psList: async () => `  888 claude-switch run -- claude\n`, want: /pid 888/ },
    { name: 'ps unreadable', psList: async () => { throw new Error('ps: operation not permitted'); }, want: /רשימת התהליכים/ },
  ];
  for (const c of cases) {
    resetState();
    for (const f of [cfg.runLockFile, cfg.watchLockFile]) rmrf(f);
    writeVault(now);
    if (c.setup) c.setup();
    const world = makeWorld(now, { psList: c.psList, pidAlive: c.pidAlive });
    const r = await accounts.measure(UUID_B, { now, deps: world.deps, allowRefresh: true });
    assert.strictEqual(world.calls.refresh.length, 0, `${c.name}: no refresh`);
    assert.strictEqual(r.results[0].state, 'unknown', c.name);
    assert(c.want.test(r.results[0].stateReason), `${c.name}: ${r.results[0].stateReason}`);
    if (!/רשימת/.test(r.results[0].stateReason)) assert(r.results[0].stateReason.includes('claude-switch אחר רץ עכשיו'));
    assert(!fs.existsSync(path.join(stateDir, 'vault-refresh.lock')), `${c.name}: lock released`);
  }
  for (const f of [cfg.runLockFile, cfg.watchLockFile]) rmrf(f);
  // A lock naming a dead pid does not block.
  resetState();
  writeVault(now);
  fs.writeFileSync(cfg.watchLockFile, JSON.stringify({ pid: 1047, ts: now - 90 * 24 * H }));
  const world = makeWorld(now);
  await accounts.measure(UUID_B, { now, deps: world.deps, allowRefresh: true });
  assert.strictEqual(world.calls.refresh.length, 1, 'dead pid in watch.lock: refresh runs');
  rmrf(cfg.watchLockFile);
  ok('other writers: live run.lock / watch.lock, ps listing, unreadable ps -> refused; dead lock pid ignored');
});

test('panel refreshes are serialized and hold vault-refresh.lock', async () => {
  const now = Date.now();
  resetState();
  officeVault(now)(false);
  const lockFile = path.join(stateDir, 'vault-refresh.lock');
  const world = makeWorld(now, { refreshDelay: 60, owners: { [TOKENS.newAT]: [UUID_B, 'gmail@example.com'] } });
  const [r1, r2] = await Promise.all([
    accounts.measure(UUID_B, { now, deps: world.deps, allowRefresh: true }),
    accounts.measure('label:office', { now, deps: world.deps, allowRefresh: true }),
  ]);
  assert.strictEqual(world.calls.refresh.length, 2, 'both refreshed');
  assert.strictEqual(world.calls.maxInFlight, 1, 'the refresh calls never overlap');
  assert.strictEqual(world.calls.lockSeen, true, 'the lock is held during the refresh call');
  assert(!fs.existsSync(lockFile), 'released after the save');
  assert.strictEqual(r1.results[0].refreshedToken, true);
  assert.strictEqual(r2.results[0].refreshedToken, true);

  // A stale lock (dead pid, or older than 60 s) is replaced.
  for (const stale of [{ pid: 99999, at: Date.now() }, { pid: process.pid + 1, at: Date.now() - 61000 }]) {
    resetState();
    writeVault(now);
    fs.writeFileSync(lockFile, JSON.stringify(stale));
    const w = makeWorld(now, { pidAlive: (p) => p === process.pid || p === process.pid + 1 });
    const r = await accounts.measure(UUID_B, { now, deps: w.deps, allowRefresh: true });
    assert.strictEqual(w.calls.refresh.length, 1, 'stale lock replaced: ' + JSON.stringify(stale));
    assert.strictEqual(r.results[0].state, 'ok');
    assert(!fs.existsSync(lockFile));
  }
  // A live foreign lock refuses.
  resetState();
  writeVault(now);
  fs.writeFileSync(lockFile, JSON.stringify({ pid: 5151, at: Date.now() }));
  const w = makeWorld(now, { pidAlive: (p) => p === 5151 || p === process.pid });
  const r = await accounts.measure(UUID_B, { now, deps: w.deps, allowRefresh: true });
  assert.strictEqual(w.calls.refresh.length, 0, 'live foreign lock: no refresh');
  assert.strictEqual(r.results[0].state, 'unknown');
  assert(/pid 5151/.test(r.results[0].stateReason), r.results[0].stateReason);
  assert(fs.existsSync(lockFile), 'a foreign lock is never removed');
  rmrf(lockFile);
  ok('serialized refreshes: no overlap, lock held across refresh and save, stale lock replaced, live foreign lock refuses');
});

test('save step: a rotation survives other field changes; a re-captured login is kept', async () => {
  const now = Date.now();
  // Another writer changes other fields AND the credentials string, but not the refresh token.
  resetState();
  writeVault(now);
  let world = makeWorld(now, {
    onRefresh: () => {
      const v = vault.load();
      const a = vault.getAccount(v, 'gmail-max');
      const o = JSON.parse(a.credentials);
      o.mcpOAuth = { other: 'changed' };
      a.credentials = JSON.stringify(o);
      a.exhaustedUntil = 4242;
      vault.save(v);
    },
  });
  let r = await accounts.measure(UUID_B, { now, deps: world.deps, allowRefresh: true });
  let a = vault.getAccount(vault.load(), 'gmail-max');
  assert.strictEqual(JSON.parse(a.credentials).claudeAiOauth.refreshToken, TOKENS.newRT, 'rotated blob written');
  assert.strictEqual(a.exhaustedUntil, 4242, 'their other field kept');
  assert.strictEqual(r.results[0].state, 'ok');
  assert.strictEqual(r.results[0].refreshedToken, true);

  // Another writer re-captures the login (new refresh token) during the refresh.
  resetState();
  writeVault(now);
  const recaptured = blob('sk-ant-oat01-RECAPTURED-xy19', 'sk-ant-ort01-RECAPTURED-xy20', now + 8 * H, UUID_B);
  world = makeWorld(now, {
    onRefresh: () => {
      const v = vault.load();
      vault.getAccount(v, 'gmail-max').credentials = recaptured;
      vault.save(v);
    },
  });
  r = await accounts.measure(UUID_B, { now: now + 1000, deps: world.deps, allowRefresh: true });
  a = vault.getAccount(vault.load(), 'gmail-max');
  assert.strictEqual(a.credentials, recaptured, 'theirs kept');
  assert(r.results[0].stateReason.includes('הכספת קיבלה כניסה חדשה בזמן הרענון; נשמרה החדשה'), r.results[0].stateReason);
  ok('save step: same refresh token -> rotation written despite other changes; new refresh token -> theirs kept and reported');
});

test('measure("all") never fans out a refresh, a probe or a retry', async () => {
  const now = Date.now();
  resetState();
  writeDatedVault(now);
  const fcalls = [];
  const world = makeWorld(now);
  const r = await accounts.measure('all', { now, deps: world.deps, allowRefresh: true, probe: true, retryDead: true });
  assert.strictEqual(world.calls.refresh.length, 0, 'no refresh through "all"');
  const gm = r.results.find((x) => x.key === UUID_B);
  assert.strictEqual(gm.state, 'expired');
  assert(/מדוד עם רענון/.test(gm.stateReason), gm.stateReason);
  assert.strictEqual(r.results.find((x) => x.key === UUID_E).state, 'invalid');
  const fake = {
    available: () => true,
    call: async (cmd, args) => {
      fcalls.push([cmd].concat(args || []));
      if (cmd === 'accounts') return { ok: true, generated_at: now, logins: [{ name: 'quds1', env: true, dir: path.join(home, '.claude-envs', 'quds1'), account: UUID_N, state: 'expired', measured_at: now - H, token_expires_at: now - H, keychain: true, has_refresh: true, windows: [], users: [] }] };
      return { ok: true, results: [] };
    },
  };
  const w2 = makeWorld(now, { cofounder: fake });
  const r2 = await accounts.measure('all', { now, deps: w2.deps, probe: true });
  assert(!fcalls.some((c) => c[0] === 'measure'), 'no probe through "all"');
  assert(/Haiku/.test(r2.results.find((x) => x.key === UUID_N).stateReason));
  ok('measure("all"): allowRefresh, probe and retryDead ignored; results carry the needs-refresh reason');
});

// --- the shared login: identity from the credential, never from a label ---------------------

const sharedLogin = require('../src/shared-login');
const swap = require('../src/swap');

const UU_OF = 'eeeeeeee-5555-4555-8555-eeeeeeeeeeee'; // office
const UU_GM = 'ffffffff-6666-4666-8666-ffffffffffff'; // gmail
const UU_C = '99999999-7777-4777-8777-999999999999'; // a third account
const UU_NEW = '88888888-8888-4888-8888-888888888888'; // never seen by the vault
const SL = {
  ofAT: 'sk-ant-oat01-SL-OFFICE-A1', ofRT: 'sk-ant-ort01-SL-OFFICE-R1', ofAT2: 'sk-ant-oat01-SL-OFFICE-A2', ofRT2: 'sk-ant-ort01-SL-OFFICE-R2', ofAT0: 'sk-ant-oat01-SL-OFFICE-A0', ofRT0: 'sk-ant-ort01-SL-OFFICE-R0',
  gmAT: 'sk-ant-oat01-SL-GMAIL-A1', gmRT: 'sk-ant-ort01-SL-GMAIL-R1', gmAT2: 'sk-ant-oat01-SL-GMAIL-A2', gmRT2: 'sk-ant-ort01-SL-GMAIL-R2', gmAT3: 'sk-ant-oat01-SL-GMAIL-A3',
  cAT: 'sk-ant-oat01-SL-THIRD-A1', cRT: 'sk-ant-ort01-SL-THIRD-R1',
  nwAT: 'sk-ant-oat01-SL-NEW-A1', nwRT: 'sk-ant-ort01-SL-NEW-R1',
};
const slBlob = (at, rt, exp, uuid, rtExp) => blob(at, rt, exp, uuid, rtExp != null ? { refreshTokenExpiresAt: rtExp } : {});

function slVault(now, mutate) {
  const v = vault.emptyVault();
  vault.upsertAccount(v, 'office', { credentials: slBlob(SL.ofAT, SL.ofRT, now + H, UU_OF, now + 2 * 24 * H), identity: { emailAddress: 'office@example.com', accountUuid: UU_OF }, lastCapturedAt: now - 12 * H });
  vault.upsertAccount(v, 'gmail-max', { credentials: slBlob(SL.gmAT, SL.gmRT, now - 3 * H, UU_GM, now + 5 * 24 * H), identity: { emailAddress: 'gmail@example.com', accountUuid: UU_GM }, invalidSince: now - 24 * H, invalidReason: 'refresh rejected' });
  vault.upsertAccount(v, 'third', { credentials: slBlob(SL.cAT, SL.cRT, now + 6 * H, UU_C, now + 20 * 24 * H), identity: { emailAddress: 'third@example.com', accountUuid: UU_C } });
  v.activeId = 'office';
  if (mutate) mutate(v);
  vault.save(v);
  return v;
}

/** One world for src/shared-login.js: the shared blob, the profile server, the identity file, the log. */
function slWorld(now, { live, owners = {}, identityFile = null, profile = null, otherWriter = null } = {}) {
  const calls = { profile: [], log: [], lockHeld: null };
  const state = { live };
  const deps = {
    readShared: () => {
      if (state.live instanceof Error) throw state.live;
      return state.live;
    },
    readIdentity: () => identityFile,
    fetchProfile: async (tok) => {
      calls.profile.push(tok);
      if (profile) return profile(tok);
      const o = owners[tok];
      return o ? { ok: true, status: 200, accountUuid: o[0], emailAddress: o[1], organizationName: null } : null;
    },
    log: (l) => calls.log.push(l),
    guard: {
      take: (n) => accounts.takeRefreshLock(n, {}),
      release: () => accounts.releaseRefreshLock(),
      otherWriter: async () => {
        calls.lockHeld = fs.existsSync(path.join(stateDir, 'vault-refresh.lock'));
        if (otherWriter) otherWriter();
        return null;
      },
    },
  };
  return { deps, calls, state };
}
const slotJson = (id) => JSON.stringify(vault.getAccount(vault.load(), id));
const slState = () => JSON.parse(fs.readFileSync(path.join(stateDir, 'shared-login.json'), 'utf8'));
function slReset() {
  fs.rmSync(path.join(stateDir, 'shared-login.json'), { force: true });
  fs.rmSync(path.join(stateDir, 'vault-refresh.lock'), { force: true });
}
function noTokenIn(text, what) {
  for (const t of Object.values(SL)) assert(!String(text).includes(t), `${what}: no token value`);
}

test('shared login: an outside /login to a known account moves the blob to that account\'s slot; the old active slot is byte-identical', async () => {
  resetState();
  slReset();
  const now = Date.now();
  slVault(now);
  const officeBefore = slotJson('office');
  const live = slBlob(SL.gmAT2, SL.gmRT2, now + 8 * H, UU_GM, now + 30 * 24 * H);
  // a concurrent update of another slot, made while the reconcile holds the lock, must survive
  const w = slWorld(now, { live, owners: { [SL.gmAT2]: [UU_GM, 'gmail@example.com'], [SL.gmAT3]: [UU_GM, 'gmail@example.com'] }, otherWriter: () => {
    const v = vault.load();
    vault.getAccount(v, 'third').lastVerifiedAt = 12345;
    vault.save(v);
  } });
  const r = await sharedLogin.reconcile({ now, deps: w.deps });
  assert.strictEqual(r.action, 'followed-outside-login', JSON.stringify(r));
  const v = vault.load();
  assert.strictEqual(v.activeId, 'gmail-max');
  const gm = vault.getAccount(v, 'gmail-max');
  assert.strictEqual(gm.credentials, live, 'the slot of the account the blob belongs to holds it');
  assert(!gm.invalidSince && gm.lastCapturedAt === now && gm.lastActivatedAt === now, 'invalid mark cleared, times set');
  assert.strictEqual(gm.identity.accountUuid, UU_GM);
  assert.strictEqual(slotJson('office'), officeBefore, 'the previously active slot is byte-identical');
  assert.strictEqual(vault.getAccount(v, 'third').lastVerifiedAt, 12345, 'a concurrent update made under the lock is not lost (re-loaded inside it)');
  assert.strictEqual(w.calls.lockHeld, true, 'vault-refresh.lock held during the write');
  assert(!fs.existsSync(path.join(stateDir, 'vault-refresh.lock')), 'lock released');
  const lines = w.calls.log.filter((l) => /^shared-login:/.test(l));
  assert.strictEqual(lines.length, 1, 'one switch.log line');
  assert(/gmail@example\.com/.test(lines[0]) && /office@example\.com/.test(lines[0]) && /"gmail-max"/.test(lines[0]), lines[0]);
  assert(/\d{4}-\d\d-\d\dT[\d:.]+Z -> \d{4}-\d\d-\d\dT[\d:.]+Z/.test(lines[0]), 'login end before and after as ISO dates: ' + lines[0]);
  const st = slState();
  assert.deepStrictEqual(
    { action: st.lastEvent.action, from: st.lastEvent.from, to: st.lastEvent.to, after: st.lastEvent.loginEndAfter, before: st.lastEvent.loginEndBefore },
    { action: 'followed-outside-login', from: { slot: 'office', email: 'office@example.com', accountUuid: UU_OF }, to: { slot: 'gmail-max', email: 'gmail@example.com', accountUuid: UU_GM }, after: now + 30 * 24 * H, before: now + 5 * 24 * H }
  );
  assert.strictEqual(st.current.accountUuid, UU_GM);
  noTokenIn(fs.readFileSync(path.join(stateDir, 'shared-login.json'), 'utf8'), 'shared-login.json');
  noTokenIn(lines.join('\n'), 'log');
  noTokenIn(JSON.stringify(r), 'result');
  // the same refresh token with a new access token: the cached answer, no network call
  const n0 = w.calls.profile.length;
  w.state.live = slBlob(SL.gmAT3, SL.gmRT2, now + 9 * H, UU_GM, now + 30 * 24 * H);
  const r2 = await sharedLogin.reconcile({ now: now + 60000, deps: w.deps });
  assert.strictEqual(r2.action, 'adopted-rotation');
  assert.strictEqual(w.calls.profile.length, n0, 'cached per refresh-token fingerprint: no profile call');
  assert.strictEqual(w.calls.log.length, 1, 'a rotation is not logged');
  ok('shared login: outside /login to a known account -> its slot, active; the old slot byte-identical; one log line; lastEvent; lock + reload');
});

test('shared login: an outside /login to an account the vault never saw adds a slot named from the email, active', async () => {
  resetState();
  slReset();
  const now = Date.now();
  slVault(now);
  const officeBefore = slotJson('office');
  const live = slBlob(SL.nwAT, SL.nwRT, now + 8 * H, UU_NEW, now + 30 * 24 * H);
  const w = slWorld(now, { live, owners: { [SL.nwAT]: [UU_NEW, 'new.person@example.com'] } });
  const r = await sharedLogin.reconcile({ now, deps: w.deps });
  assert.strictEqual(r.action, 'added-outside-login');
  const v = vault.load();
  assert.strictEqual(v.activeId, 'new-person');
  const a = vault.getAccount(v, 'new-person');
  assert.strictEqual(a.credentials, live);
  assert.deepStrictEqual([a.identity.accountUuid, a.identity.emailAddress], [UU_NEW, 'new.person@example.com']);
  assert.strictEqual(slotJson('office'), officeBefore, 'the old active slot is byte-identical');
  assert.strictEqual(w.calls.log.filter((l) => /^shared-login: added-outside-login/.test(l)).length, 1);
  assert.strictEqual(slState().lastEvent.to.slot, 'new-person');
  ok('shared login: outside /login to a new account -> a new active slot from the email; the old slot byte-identical');
});

test('a switch right after an outside login: the outgoing blob goes to the slot of its own account, the active one is untouched', async () => {
  resetState();
  slReset();
  const now = Date.now();
  slVault(now);
  const officeBefore = slotJson('office');
  const outgoing = slBlob(SL.gmAT2, SL.gmRT2, now + 8 * H, UU_GM, now + 30 * 24 * H);
  let live = outgoing;
  const writes = [];
  const fakeCreds = {
    readActive: () => live,
    writeActive: (b) => {
      writes.push(b);
      live = b;
    },
    writeIdentity: () => writes.push('identity'),
    readIdentity: () => ({ accountUuid: UU_GM, emailAddress: 'gmail@example.com' }),
    fetchProfile: async (tok) => (tok === SL.gmAT2 ? { ok: true, status: 200, accountUuid: UU_GM, emailAddress: 'gmail@example.com' } : null),
  };
  const v = vault.load();
  assert.strictEqual(v.activeId, 'office');
  const cBlob = vault.getAccount(v, 'third').credentials;
  await swap.applyAccount(v, 'third', { deps: { creds: fakeCreds, log: () => {} } });
  const v2 = vault.load();
  assert.strictEqual(vault.getAccount(v2, 'gmail-max').credentials, outgoing, "the outgoing blob is in its own account's slot");
  assert.strictEqual(slotJson('office'), officeBefore, 'the active slot is byte-identical');
  assert(!vault.getAccount(v2, 'office').credentials.includes(SL.gmRT2), 'nothing of gmail is in office');
  assert.strictEqual(live, cBlob, 'the target is live');
  assert.strictEqual(v2.activeId, 'third');
  ok('applyAccount after an outside login: outgoing blob -> its owner\'s slot; the recorded active slot untouched');
});

test('shared login: a rotation is adopted, an older generation is not, and no path writes the Keychain', async () => {
  resetState();
  slReset();
  const now = Date.now();
  slVault(now);
  const saved = { writeActive: creds.writeActive, writeIdentity: creds.writeIdentity };
  creds.writeActive = () => {
    throw new Error('writeActive must never be called by shared-login');
  };
  creds.writeIdentity = () => {
    throw new Error('writeIdentity must never be called by shared-login');
  };
  try {
    const newer = slBlob(SL.ofAT2, SL.ofRT2, now + 8 * H, UU_OF, now + 2 * 24 * H);
    const w = slWorld(now, { live: newer, owners: { [SL.ofAT2]: [UU_OF, 'office@example.com'], [SL.ofAT0]: [UU_OF, 'office@example.com'] } });
    const r = await sharedLogin.reconcile({ now, deps: w.deps });
    assert.strictEqual(r.action, 'adopted-rotation');
    const of = vault.getAccount(vault.load(), 'office');
    assert.strictEqual(of.credentials, newer);
    assert.strictEqual(of.lastCapturedAt, now);
    assert.strictEqual(w.calls.log.length, 0, 'a rotation is not logged');
    // an older generation of the same account (access token ends 6 h before the stored one)
    const before = fs.readFileSync(cfg.vaultFile, 'utf8');
    w.state.live = slBlob(SL.ofAT0, SL.ofRT0, now + 2 * H, UU_OF, now + 2 * 24 * H);
    const r2 = await sharedLogin.reconcile({ now: now + 1000, deps: w.deps });
    assert.strictEqual(r2.action, 'older-generation');
    assert.strictEqual(fs.readFileSync(cfg.vaultFile, 'utf8'), before, 'nothing written');
  } finally {
    Object.assign(creds, saved);
  }
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'shared-login.js'), 'utf8');
  assert(!/writeActive|writeIdentity|keychainWrite|add-generic-password/.test(src), 'shared-login.js has no Keychain or identity-file write');
  ok('shared login: newer same-account blob adopted, older one leaves the vault byte-identical; writeActive never called');
});

test('shared login: server unreachable with a mismatching identity file -> unknown, nothing written; capture and switch refuse; a rejected token writes nothing', async () => {
  resetState();
  slReset();
  const now = Date.now();
  slVault(now);
  const before = fs.readFileSync(cfg.vaultFile, 'utf8');
  const live = slBlob(SL.gmAT2, SL.gmRT2, now + 8 * H, UU_GM, now + 30 * 24 * H);
  const w = slWorld(now, { live, identityFile: { accountUuid: UU_GM, emailAddress: 'gmail@example.com' } });
  const r = await sharedLogin.reconcile({ now, deps: w.deps });
  assert.strictEqual(r.action, 'unknown');
  assert.strictEqual(fs.readFileSync(cfg.vaultFile, 'utf8'), before, 'vault unchanged');
  const st = slState();
  assert.strictEqual(st.lastResult.action, 'unknown');
  assert(st.lastResult.nextTryAt > now, 'tried again later');
  // the identity file naming the active slot's account: a rotation, even offline
  const w2 = slWorld(now, { live: slBlob(SL.ofAT2, SL.ofRT2, now + 8 * H, UU_OF, now + 2 * 24 * H), identityFile: { accountUuid: UU_OF, emailAddress: 'office@example.com' } });
  assert.strictEqual((await sharedLogin.reconcile({ now, deps: w2.deps })).action, 'adopted-rotation');
  slVault(now);
  // capture and a switch refuse while the owner is unknown
  const writes = [];
  const fakeCreds = {
    readActive: () => live,
    writeActive: (b) => writes.push(b),
    writeIdentity: () => writes.push('identity'),
    readIdentity: () => ({ accountUuid: UU_GM, emailAddress: 'gmail@example.com' }),
    fetchProfile: async () => null,
  };
  const before2 = fs.readFileSync(cfg.vaultFile, 'utf8');
  await assert.rejects(() => swap.captureActiveWithIdentity(vault.load(), { strict: true, deps: { creds: fakeCreds, log: () => {} } }), /Cannot tell whose login is live/);
  await assert.rejects(() => swap.applyAccount(vault.load(), 'third', { deps: { creds: fakeCreds, log: () => {} } }), /Cannot tell whose login is live/);
  assert.deepStrictEqual(writes, [], 'nothing written to the live login');
  assert.strictEqual(fs.readFileSync(cfg.vaultFile, 'utf8'), before2, 'nothing captured');
  // the server rejects the (unexpired) access token: nothing written
  const w3 = slWorld(now, { live, profile: () => ({ ok: false, status: 401, invalid: true }) });
  const r3 = await sharedLogin.reconcile({ now, deps: w3.deps });
  assert.strictEqual(r3.action, 'shared-dead');
  assert.strictEqual(fs.readFileSync(cfg.vaultFile, 'utf8'), before2, 'vault unchanged');
  ok('shared login: unknown owner -> nothing written, retried later; capture/use refuse before writing; a 401 writes nothing');
});

test('shared login: a /login of the same account in the terminal is a renewal; the slot\'s login end moves 30 days on', async () => {
  resetState();
  slReset();
  const now = Date.now();
  slVault(now);
  const live = slBlob(SL.ofAT2, SL.ofRT2, now + 8 * H, UU_OF, now + 32 * 24 * H);
  const w = slWorld(now, { live, owners: { [SL.ofAT2]: [UU_OF, 'office@example.com'] } });
  const r = await sharedLogin.reconcile({ now, deps: w.deps });
  assert.strictEqual(r.action, 'renewed');
  const of = vault.getAccount(vault.load(), 'office');
  assert.strictEqual(creds.tokenMeta(of.credentials).refreshTokenExpiresAt, now + 32 * 24 * H, 'expiry in the slot extended');
  const ev = slState().lastEvent;
  assert.deepStrictEqual([ev.action, ev.loginEndBefore, ev.loginEndAfter, ev.to.slot], ['renewed', now + 2 * 24 * H, now + 32 * 24 * H, 'office']);
  assert.strictEqual(w.calls.log.filter((l) => /^shared-login: renewed/.test(l)).length, 1);
  ok('shared login: same account, login end 30 days later -> renewed, slot extended, event recorded');
});

test('panel: the "shared Keychain belongs to another account" text cannot persist: gone after reconcile, and an unknown says when it is tried again', async () => {
  resetState();
  slReset();
  const now = Date.now();
  writeVault(now); // activeId charediblog (UUID_A)
  const liveGm = blob(TOKENS.gmAT, TOKENS.gmRT, now + 4 * H, UUID_B);
  const world = makeWorld(now, { keychain: { [SVC.shared]: liveGm } });
  const shRow = (data) => data.accounts.flatMap((a) => a.logins).find((l) => l.id === 'shared');
  const d0 = await accounts.collect({ now, deps: world.deps });
  assert(!/שייך לחשבון אחר/.test(String(shRow(d0).stateReason)), 'the old text is gone: ' + shRow(d0).stateReason);
  assert.strictEqual(shRow(d0).label, 'shared', 'the shared home is named shared, not by a vault slot');
  // the reconcile could not decide: say exactly that, and when it is tried again
  const wu = slWorld(now, { live: liveGm });
  assert.strictEqual((await sharedLogin.reconcile({ now, deps: wu.deps })).action, 'unknown');
  const d1 = await accounts.collect({ now, deps: world.deps });
  assert(/עוד לא נקבע של מי הכניסה/.test(shRow(d1).stateReason) && /ניסיון נוסף ב-/.test(shRow(d1).stateReason), shRow(d1).stateReason);
  // the reconcile decides: the blob goes to gmail-max, which becomes active; no mismatch text at all
  const wk = slWorld(now, { live: liveGm, owners: { [TOKENS.gmAT]: [UUID_B, 'gmail@example.com'] } });
  assert.strictEqual((await sharedLogin.reconcile({ now, deps: wk.deps })).action, 'followed-outside-login');
  const d2 = await accounts.collect({ now, deps: world.deps });
  assert.strictEqual(shRow(d2).stateReason, null, 'nothing to say after reconcile');
  const b = d2.accounts.find((a) => a.key === UUID_B);
  assert(b.logins.some((l) => l.id === 'shared') && b.logins.find((l) => l.id === 'vault:gmail-max').activeShared, 'the shared home is shown as the account it holds');
  slReset();
  ok('panel: the stale-mismatch text never renders; unknown says when it retries; after reconcile the row is the real account');
});

test('add --force over a slot marked invalid stores the live login and clears the invalid mark', async () => {
  resetState();
  slReset();
  const now = Date.now();
  slVault(now); // gmail-max is marked invalid
  const live = slBlob(SL.gmAT2, SL.gmRT2, now + 8 * H, UU_GM, now + 30 * 24 * H);
  const fakeCreds = { readActive: () => live, readIdentity: () => null, buildIdentity: async () => ({ emailAddress: 'gmail@example.com', accountUuid: UU_GM, source: 'token' }) };
  const v = vault.load();
  assert(vault.isInvalid(vault.getAccount(v, 'gmail-max')), 'fixture: invalid before');
  await swap.addFromLive(v, 'gmail-max', { deps: { creds: fakeCreds } });
  const a = vault.getAccount(vault.load(), 'gmail-max');
  assert.strictEqual(a.credentials, live);
  assert(!a.invalidSince && !a.invalidReason, 'invalid mark cleared');
  const binSrc = fs.readFileSync(path.join(__dirname, '..', 'bin', 'claude-switch.js'), 'utf8');
  assert(/swap\.addFromLive\(v, label\)/.test(binSrc), 'cmdAdd goes through addFromLive');
  ok('add --force over an invalid slot: live login stored, invalid mark cleared');
});

test('panel: sessions of a home that began on another account are counted on that home\'s row', async () => {
  resetState();
  const now = Date.now();
  writeVault(now);
  const dir = path.join(home, '.claude');
  const mk = (sid, owner) => {
    const f = path.join(dir, 'projects', 'p1', `${sid}.jsonl`);
    fs.writeFileSync(f, JSON.stringify({ type: 'session-owner', accountUuid: owner, organizationUuid: 'org-x', sessionId: sid }) + '\n');
  };
  mk('fs-1', UUID_B);
  mk('fs-2', UUID_B);
  mk('fs-3', UUID_A);
  const sessions = { sessions: ['fs-1', 'fs-2', 'fs-3'].map((sid) => ({ login: { id: 'shared' }, sessionId: sid, cwd: null })) };
  const world = makeWorld(now, { sessions });
  const data = await accounts.collect({ now, deps: world.deps });
  const sh = data.accounts.flatMap((a) => a.logins).find((l) => l.id === 'shared');
  assert.deepStrictEqual(sh.foreignSessions, [{ accountUuid: UUID_B, email: 'gmail@example.com', count: 2 }]);
  for (const sid of ['fs-1', 'fs-2', 'fs-3']) fs.rmSync(path.join(dir, 'projects', 'p1', `${sid}.jsonl`), { force: true });
  ok('panel: a home\'s sessions owned by another account are counted with that account\'s email');
});

// --- run -----------------------------------------------------------------------------

(async () => {
  for (const t of queue) {
    try {
      await t.fn();
    } catch (e) {
      failed++;
      process.stdout.write(`  FAIL ${t.name}\n    ${(e && e.stack) || e}\n`);
    }
  }
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch (_) {}
  process.stdout.write(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})();
