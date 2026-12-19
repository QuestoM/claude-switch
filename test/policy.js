'use strict';

/**
 * The switching policy: decide (SPEC 12.3), the tick, the inputs and the route
 * readers (SPEC 12.4), the launchd plist.
 *
 *   node test/policy.js
 *
 * Isolated CLAUDE_SWITCH_DIR and a fake home; accounts, probes, alerts and
 * clocks are injected. Nothing real is measured, probed, written or run.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-switch-policy-'));
const stateDir = path.join(tmp, 'state');
process.env.CLAUDE_SWITCH_DIR = stateDir;
delete process.env.COFOUNDER_DIR;

const cfg = require('../src/config');
const policy = require('../src/policy');
const tickMod = require('../src/policy-tick');
const service = require('../src/policy-service');
const accounts = require('../src/ui/accounts');

assert.strictEqual(cfg.switchHome, stateDir, 'state dir isolated');

let passed = 0;
let failed = 0;
const queue = [];
function test(name, fn) {
  queue.push({ name, fn });
}

// --- fixtures ---------------------------------------------------------------------

const MIN = 60 * 1000;
const H = 60 * MIN;
const D = 24 * H;
const T = (d, h, m = 0) => new Date(2026, 11, d, h, m).getTime(); // local time, December 2026
const NOW = T(19, 23, 50);

const rd = (percent, resetsAt, at = NOW - 2 * MIN) => ({ percent, resetsAt, at });

/** A home as decide() takes it. */
function home(name, o = {}) {
  return Object.assign(
    {
      home: name,
      dir: name === 'shared' ? null : `/fake/.claude-envs/${name}`,
      accountKey: `key-${name}`,
      email: `${name}@example.com`,
      roles: { main: true, fable: true },
      loginState: 'ok',
      loginExpiresAt: null,
      weekly: null,
      fableWindow: null,
      fiveHour: null,
    },
    o
  );
}
const cand = (route, name) => route.candidates.find((c) => c.home === name);

const UU = {
  office: '11111111-1111-4111-8111-111111111111',
  quds1: '22222222-2222-4222-8222-222222222222',
  quds2: '33333333-3333-4333-8333-333333333333',
  gmail: '44444444-4444-4444-8444-444444444444',
  chared: '55555555-5555-4555-8555-555555555555',
  zed: '66666666-6666-4666-8666-666666666666',
  yon: '77777777-7777-4777-8777-777777777777',
};

const fakeHome = path.join(tmp, 'home');
fs.mkdirSync(path.join(fakeHome, '.claude', 'sessions'), { recursive: true });
for (const n of ['quds1', 'quds2', 'netanel2', 'gmail-max', 'zed', 'yon']) fs.mkdirSync(path.join(fakeHome, '.claude-envs', n, 'sessions'), { recursive: true });

/** One account of AccountsData (collect({forPolicy: true})). */
function acct({ key, email, logins, readings = [], lastMeasure = null }) {
  return {
    key,
    email,
    logins: logins.map((l) => Object.assign({ state: 'ok', loginExpiresAt: null, accessExpiresAt: null, activeShared: false, label: l.id.replace(/^(env|vault):/, '') }, l)),
    windows: [],
    measured: readings.map((r) => Object.assign({ via: null }, r)),
    homeLogins: logins
      .filter((l) => l.kind !== 'vault')
      .map((l) => ({ id: l.id, source: l.source || 'cofounder', feedName: l.id.replace(/^env:/, ''), dir: l.kind === 'shared' ? path.join(fakeHome, '.claude') : path.join(fakeHome, '.claude-envs', l.id.slice(4)), hasRefresh: l.hasRefresh !== false })),
    lastMeasure: lastMeasure || { at: null, state: null, via: null },
    measure: { possible: true, how: 'cofounder', note: null },
  };
}
const W = (kind, percent, resetsAt, at, via) => ({ kind, percent, resetsAt, at, via });

/** Today's live picture (19.12 23:50), optionally at a later instant. */
function livePicture(now, { officeReset = T(20, 12), gmailHome = false } = {}) {
  const at = now - 3 * MIN;
  return {
    cofounder: { available: true, error: null },
    accounts: [
      acct({
        key: UU.office,
        email: 'office@example.com',
        logins: [{ id: 'shared', kind: 'shared', label: 'office' }, { id: 'vault:office', kind: 'vault', activeShared: true }],
        readings: [W('weekly_all', 0, officeReset, at, 'cofounder:shared'), W('weekly_scoped:fable', 0, officeReset, at, 'cofounder:shared')],
      }),
      acct({
        key: UU.quds1,
        email: 'quds1@example.com',
        logins: [{ id: 'env:quds1', kind: 'env' }, { id: 'env:netanel2', kind: 'env', state: 'no_login' }],
        readings: [W('weekly_all', 1.2, T(24, 23), at, 'cofounder:quds1'), W('weekly_scoped:fable', 0, T(24, 23), at, 'cofounder:quds1')],
      }),
      acct({
        key: UU.quds2,
        email: 'quds2@example.com',
        logins: [{ id: 'env:quds2', kind: 'env' }],
        readings: [W('weekly_all', 26, T(25, 21), at, 'cofounder:quds2'), W('weekly_scoped:fable', 36, T(25, 21), at, 'cofounder:quds2')],
      }),
      acct({
        key: UU.gmail,
        email: 'gmail@example.com',
        logins: gmailHome ? [{ id: 'env:gmail-max', kind: 'env', source: 'native' }] : [{ id: 'vault:gmail-max', kind: 'vault' }],
        readings: [W('weekly_all', 0, T(21, 21), at, 'vault:gmail-max'), W('weekly_scoped:fable', 0, T(21, 21), at, 'vault:gmail-max')],
      }),
      acct({
        key: UU.chared,
        email: 'chared@example.com',
        logins: [{ id: 'vault:charediblog', kind: 'vault' }],
        readings: [W('weekly_all', 94.1, T(25, 10), at, 'vault:charediblog'), W('weekly_scoped:fable', 100, T(25, 10), at, 'vault:charediblog')],
      }),
    ],
  };
}
const LIVE_CONFIG = { homes: { quds2: { main: false } } };

function fakeAccounts(getData, rec = {}) {
  rec.measure = rec.measure || [];
  rec.probeHome = rec.probeHome || [];
  rec.autoMeasure = rec.autoMeasure || 0;
  return {
    collect: async () => getData(),
    autoMeasure: async () => {
      rec.autoMeasure++;
      return { results: [] };
    },
    measure: async (target, opts) => {
      rec.measure.push({ target, probe: !!(opts && opts.probe), probeEnv: opts && opts.probeEnv });
      return { results: [{ state: 'ok', stateReason: null }] };
    },
    probeHome: async (loginId) => {
      rec.probeHome.push(loginId);
      return { state: 'ok', probeOk: true };
    },
  };
}

function cleanState() {
  for (const f of ['route.json', 'policy-state.json', 'policy.lock', 'switch.log']) fs.rmSync(path.join(stateDir, f), { force: true });
}
function tickDeps(data, extra = {}) {
  const rec = {};
  const logs = [];
  const deps = Object.assign(
    {
      accounts: fakeAccounts(typeof data === 'function' ? data : () => data, rec),
      config: LIVE_CONFIG,
      home: fakeHome,
      liveHomes: new Set(),
      env: { HOME: '/Users/u', PATH: '/x', ANTHROPIC_API_KEY: 'k', CLAUDE_CODE_OAUTH_TOKEN: 't', HERDR_PANE_ID: 'p' },
      log: (l) => logs.push(l),
    },
    extra
  );
  return { deps, rec, logs };
}

// --- decide: the owner's rule ------------------------------------------------------------

test('soonest reset wins among candidates', () => {
  const r = policy.decide({
    now: NOW,
    homes: [home('a', { weekly: rd(10, NOW + 3 * D) }), home('b', { weekly: rd(80, NOW + 1 * D) }), home('c', { weekly: rd(0, NOW + 5 * D) })],
  });
  assert.strictEqual(r.main.home, 'b');
  assert.strictEqual(r.main.rule, 'soonest_reset');
  assert.strictEqual(r.stayed, false);
  assert.strictEqual(r.alert, null);
  assert(r.candidates.every((c) => c.main.eligible));
});

test('the 1% floor is on what is left: 99% used is out, 98.9% is in', () => {
  const r = policy.decide({ now: NOW, homes: [home('a', { weekly: rd(99, NOW + 1 * D) }), home('b', { weekly: rd(98.9, NOW + 2 * D) })] });
  assert.strictEqual(r.main.home, 'b');
  const a = cand(r, 'a');
  assert.strictEqual(a.main.reason, 'floor');
  assert.strictEqual(a.main.reasonText, 'נשאר אחוז או פחות (99%)');
  const r2 = policy.decide({ now: NOW, homes: [home('a', { weekly: rd(99.2, NOW + 1 * D) })] });
  assert.strictEqual(cand(r2, 'a').main.reasonText, 'נשאר אחוז או פחות (99.2%)');
  assert.strictEqual(r2.main, null);
});

test('a reset that has passed re-queues the account; main moves to the next one', () => {
  const t1 = NOW + 1 * H;
  const later = t1 + 5 * MIN;
  const homesOld = [home('a', { weekly: rd(5, t1, NOW) }), home('b', { weekly: rd(5, NOW + 2 * D, later - MIN) })];
  const before = policy.decide({ now: NOW, homes: homesOld });
  assert.strictEqual(before.main.home, 'a');
  // the old reading of a (taken before its reset) is unknown until measured
  const after = policy.decide({ now: later, homes: homesOld, prev: before });
  assert.strictEqual(after.main.home, 'b');
  assert.strictEqual(cand(after, 'a').main.reason, 'not_measured');
  assert(/התאפס/.test(cand(after, 'a').main.reasonText), cand(after, 'a').main.reasonText);
  assert.strictEqual(cand(after, 'a').weekly, null);
  // with a new reading it sorts last
  const fresh = policy.decide({ now: later, homes: [home('a', { weekly: rd(0, t1 + 7 * D, later - MIN) }), homesOld[1]], prev: after });
  assert.strictEqual(fresh.main.home, 'b');
  assert(cand(fresh, 'a').main.eligible);
});

test('a Fable consumer diverges from main when main has no Fable left, and only Fable diverges', () => {
  const homes = [
    home('a', { weekly: rd(10, NOW + 1 * D), fableWindow: rd(100, NOW + 1 * D) }),
    home('b', { weekly: rd(10, NOW + 3 * D), fableWindow: rd(20, NOW + 3 * D) }),
    home('c', { weekly: rd(10, NOW + 4 * D), fableWindow: rd(0, NOW + 2 * D) }),
  ];
  const r = policy.decide({ now: NOW, homes });
  assert.strictEqual(r.main.home, 'a', 'main unchanged');
  assert.strictEqual(r.fable.home, 'c', 'soonest Fable reset among Fable-eligible');
  assert.strictEqual(r.fable.rule, 'soonest_fable_reset');
  assert.strictEqual(cand(r, 'a').fable.reason, 'fable_floor');
  assert(cand(r, 'a').main.eligible);
});

test('main has Fable -> fable equals main', () => {
  const r = policy.decide({ now: NOW, homes: [home('a', { weekly: rd(10, NOW + 1 * D), fableWindow: rd(50, NOW + 1 * D) }), home('b', { weekly: rd(0, NOW + 2 * D), fableWindow: rd(0, NOW + 1 * H) })] });
  assert.strictEqual(r.main.home, 'a');
  assert.strictEqual(r.fable.home, 'a');
  assert.strictEqual(r.fable.rule, 'main_has_fable');
});

test('no Fable candidate while main exists: fable null, no alert, explain says Fable work waits', () => {
  const r = policy.decide({ now: NOW, homes: [home('a', { weekly: rd(10, NOW + 1 * D), fableWindow: rd(99.5, NOW + 1 * D) })] });
  assert.strictEqual(r.main.home, 'a');
  assert.strictEqual(r.fable, null);
  assert.strictEqual(r.alert, null);
  assert(policy.explain(Object.assign({ tickAt: NOW }, r)).some((l) => l.includes(policy.FABLE_NONE)));
});

test('Fable with no candidate: explain, resolve and the route agree that Fable work starts on main', () => {
  cleanState();
  const dir = path.join(fakeHome, '.claude-envs', 'quds1');
  const r = Object.assign(policy.decide({ now: NOW, homes: [home('quds1', { dir, weekly: rd(10, NOW + D), fableWindow: rd(100, NOW + D) })] }), { tickAt: NOW });
  assert.strictEqual(r.fable, null, 'fable stays null');
  assert.strictEqual(r.fableNote, 'אין כרגע חשבון עם Fable; עבודה כזו מתחילה על החשבון הכללי');
  assert(policy.explain(r).some((l) => l.includes(r.fableNote)), 'explain');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(tickMod.routeFile(), JSON.stringify(r));
  const res = tickMod.resolve('fable', { now: NOW + MIN });
  assert.deepStrictEqual([res.home, res.dir, res.source, res.why], ['quds1', dir, 'route', r.fableNote], 'resolve');
  assert(!policy.explain(r).some((l) => /ממתינה/.test(l)), 'nothing says it waits');
  cleanState();
});

test('an unknown or stale measurement is never selected, even alone and even at 0%', () => {
  const stale = policy.decide({ now: NOW, homes: [home('a', { weekly: rd(0, NOW + 1 * D, NOW - 31 * MIN) })] });
  assert.strictEqual(stale.main, null);
  assert.strictEqual(stale.stayed, true);
  assert.strictEqual(cand(stale, 'a').main.reason, 'not_measured');
  assert.strictEqual(cand(stale, 'a').weekly, null);
  const none = policy.decide({ now: NOW, homes: [home('a', { loginState: 'expired' })] });
  assert.strictEqual(none.main, null);
  assert.strictEqual(cand(none, 'a').main.reasonText, 'לא נמדד: הטוקן פג');
  const fresh = policy.decide({ now: NOW, homes: [home('a', { weekly: rd(0, NOW + 1 * D, NOW - 29 * MIN) })] });
  assert.strictEqual(fresh.main.home, 'a', 'a 29-minute-old reading still counts');
  const noReset = policy.decide({ now: NOW, homes: [home('a', { weekly: rd(0, NOW - 1, NOW - 2 * MIN) })] });
  assert.strictEqual(noReset.main, null, 'resetsAt not after now: unknown');
  const future = policy.decide({ now: NOW, homes: [home('a', { weekly: rd(0, NOW + D, NOW + 2 * MIN) })] });
  assert.strictEqual(future.main, null, 'a reading dated more than 60 s ahead is unknown');
  assert.strictEqual(cand(future, 'a').main.reason, 'not_measured');
  const skew = policy.decide({ now: NOW, homes: [home('a', { weekly: rd(0, NOW + D, NOW + 30 * 1000) })] });
  assert.strictEqual(skew.main.home, 'a', '30 s of clock skew is tolerated');
  for (const bad of [-5, 100.5, NaN, Infinity]) {
    const rb = policy.decide({ now: NOW, homes: [home('a', { weekly: rd(bad, NOW + D) }), home('b', { weekly: rd(50, NOW + 5 * D) })] });
    assert.strictEqual(rb.main.home, 'b', `percent ${bad} is unknown`);
    assert.strictEqual(cand(rb, 'a').main.reason, 'not_measured');
  }
});

test('stay only on a live login: a dead previous main gives way to the shared home, else to none', () => {
  const t0 = NOW;
  const r1 = policy.decide({ now: t0, homes: [home('a', { weekly: rd(10, NOW + D) }), home('shared', { weekly: rd(99.5, NOW + D) })] });
  assert.strictEqual(r1.main.home, 'a');
  // a still alive (token expired is alive) but out: stay on a
  const r2 = policy.decide({ now: t0 + 5 * MIN, prev: r1, homes: [home('a', { loginState: 'expired', weekly: rd(99.5, NOW + D) }), home('shared', { weekly: rd(99.5, NOW + D) })] });
  assert.deepStrictEqual([r2.main.home, r2.main.rule, r2.stayed], ['a', 'stay', true]);
  assert(/נשארים על a/.test(r2.alert.text));
  // a's login is dead: shared, whose login is alive, with rule stay
  const r3 = policy.decide({ now: t0 + 10 * MIN, prev: r2, homes: [home('a', { loginState: 'invalid', weekly: rd(10, NOW + D) }), home('shared', { email: 'office@example.com', weekly: rd(99.5, NOW + D) })] });
  assert.deepStrictEqual([r3.main.home, r3.main.rule, r3.main.dir, r3.stayed], ['shared', 'stay', null, true]);
  assert(/a: כניסה מתה, לכן לא נשארים עליו; עבודה חדשה מתחילה בתיקייה המשותפת/.test(r3.alert.text), r3.alert.text);
  assert.strictEqual(r3.alert.since, r2.alert.since, 'same episode');
  // a gone and the shared login dead too: none
  const r4 = policy.decide({ now: t0 + 15 * MIN, prev: r2, homes: [home('shared', { loginState: 'no_login' })] });
  assert.strictEqual(r4.main, null);
  assert(/a: כבר לא בית/.test(r4.alert.text) && /גם לתיקייה המשותפת אין כניסה חיה/.test(r4.alert.text), r4.alert.text);
  // a dead previous Fable route is not kept either
  const r5 = policy.decide({ now: t0, prev: Object.assign({}, r1, { fable: Object.assign({}, r1.main, { home: 'a' }) }), homes: [home('a', { loginState: 'no_login' }), home('shared', { weekly: rd(99.5, NOW + D) })] });
  assert.strictEqual(r5.fable, null);
});

test('a failed measurement (state unreachable) is unknown', async () => {
  const r = policy.decide({ now: NOW, homes: [home('a', { measure: { state: 'unreachable', at: NOW - MIN } })] });
  assert.strictEqual(r.main, null);
  assert.strictEqual(cand(r, 'a').main.reasonText, 'לא נמדד: שרת השימוש לא נגיש');
  // through the inputs: the only reading is 40 minutes old and the last measurement failed
  const data = {
    accounts: [acct({ key: UU.zed, email: 'z@example.com', logins: [{ id: 'env:zed', kind: 'env' }], readings: [W('weekly_all', 0, NOW + D, NOW - 40 * MIN, 'cofounder:zed')], lastMeasure: { at: NOW - MIN, state: 'unreachable', via: 'cofounder:zed' } })],
  };
  const ins = await tickMod.inputs({ now: NOW, deps: { data, config: {}, home: fakeHome } });
  assert.strictEqual(ins.homes[0].weekly, null);
  const r2 = policy.decide({ now: NOW, homes: ins.homes });
  assert.strictEqual(r2.main, null);
  assert.strictEqual(cand(r2, 'zed').main.reasonText, 'לא נמדד: שרת השימוש לא נגיש');
  // a Keychain read that failed makes the home unknown for this tick
  const r3 = policy.decide({ now: NOW, homes: [home('a', { loginState: 'unknown', weekly: rd(0, NOW + D) })] });
  assert.strictEqual(r3.main, null);
  assert.strictEqual(cand(r3, 'a').main.reasonText, 'לא נמדד: קריאת ה-Keychain נכשלה');
});

test('a 5-hour window at 100% excludes the account until that reset, and it returns afterwards without being called exhausted', () => {
  const fhReset = T(20, 14, 30);
  const now = T(20, 12, 0);
  const homes = [home('a', { weekly: rd(10, T(21, 9), now - MIN), fiveHour: rd(100, fhReset, now - MIN) }), home('b', { weekly: rd(10, T(23, 9), now - MIN) })];
  const r = policy.decide({ now, homes });
  assert.strictEqual(r.main.home, 'b');
  const a = cand(r, 'a');
  assert.strictEqual(a.main.reason, 'five_hour');
  assert.strictEqual(a.main.reasonText, 'מוגבל ל-5 שעות עד 14:30');
  const after = T(20, 14, 31);
  const homes2 = [home('a', { weekly: rd(10, T(21, 9), after - MIN), fiveHour: rd(100, fhReset, now - MIN) }), home('b', { weekly: rd(10, T(23, 9), after - MIN) })];
  const r2 = policy.decide({ now: after, homes: homes2, prev: r });
  assert.strictEqual(r2.main.home, 'a');
  assert.strictEqual(cand(r2, 'a').main.reason, null);
  assert(!/נשאר אחוז/.test(JSON.stringify(cand(r, 'a'))), 'never called exhausted');
});

test('a login ending within 8 hours, a dead login and a home without a login are not candidates and carry their reason text', () => {
  const w = rd(0, NOW + D);
  const r = policy.decide({
    now: NOW,
    homes: [
      home('ending', { weekly: w, loginExpiresAt: NOW + 5 * H + 10 * MIN }),
      home('dead', { weekly: w, loginState: 'invalid' }),
      home('none', { weekly: w, loginState: 'no_login' }),
      home('ok', { weekly: rd(50, NOW + 6 * D), loginExpiresAt: NOW + 9 * H }),
    ],
  });
  assert.strictEqual(r.main.home, 'ok');
  assert.deepStrictEqual([cand(r, 'ending').main.reason, cand(r, 'ending').main.reasonText], ['login_ending', 'הכניסה פגה בעוד 5 שעות']);
  assert.deepStrictEqual([cand(r, 'dead').main.reason, cand(r, 'dead').main.reasonText], ['login_dead', 'כניסה מתה']);
  assert.deepStrictEqual([cand(r, 'none').main.reason, cand(r, 'none').main.reasonText], ['no_login', 'אין כניסה']);
  assert.strictEqual(cand(r, 'ending').fable.reason, 'login_ending', 'Fable takes the same login tests');
});

test('role main:false is never main but can be the Fable route', () => {
  const r = policy.decide({
    now: NOW,
    homes: [
      home('q2', { roles: { main: false, fable: true }, weekly: rd(26, NOW + 1 * H), fableWindow: rd(36, NOW + 1 * H) }),
      home('a', { weekly: rd(10, NOW + 2 * D), fableWindow: rd(100, NOW + 2 * D) }),
    ],
  });
  assert.strictEqual(r.main.home, 'a');
  assert.strictEqual(cand(r, 'q2').main.reason, 'role');
  assert.strictEqual(cand(r, 'q2').main.reasonText, 'מחוץ לסבב הכללי');
  assert.strictEqual(r.fable.home, 'q2');
  const only = policy.decide({ now: NOW, homes: [home('q2', { roles: { main: false, fable: true }, weekly: rd(26, NOW + 1 * H), fableWindow: rd(36, NOW + 1 * H) })] });
  assert.strictEqual(only.main, null, 'never main, even alone');
});

test('next names the reset instant and who is first then', () => {
  const r = policy.decide({
    now: NOW,
    homes: [
      home('a', { weekly: rd(0, T(20, 12)) }),
      home('b', { weekly: rd(1.2, T(24, 23)) }),
      home('c', { weekly: rd(0, T(20, 11)), loginState: 'no_login' }),
      home('d', { weekly: rd(5, T(22, 9)), fiveHour: rd(100, T(20, 2)) }), // 5-hour limit is over by then
    ],
  });
  assert.strictEqual(r.main.home, 'a');
  assert.deepStrictEqual(r.next, { at: T(20, 12), reason: 'main_resets', then: { home: 'd', email: 'd@example.com' } });
  const solo = policy.decide({ now: NOW, homes: [home('a', { weekly: rd(0, T(20, 12)) })] });
  assert.deepStrictEqual(solo.next, { at: T(20, 12), reason: 'main_resets', then: null });
  const stale = policy.decide({ now: NOW, homes: [home('a', { weekly: rd(0, T(20, 12)) }), home('b', { weekly: rd(0, T(24, 23), NOW - 40 * MIN) })] });
  assert.strictEqual(stale.next.then, null, 'a reading that is unknown today is not a plan');
});

test('ties are deterministic: higher percent first, then the home name, a null reset last', () => {
  const R = NOW + D;
  const homes = [home('b', { weekly: rd(10, R) }), home('a', { weekly: rd(10, R) }), home('c', { weekly: rd(40, R) }), home('z', { weekly: rd(0, null) })];
  const r1 = policy.decide({ now: NOW, homes });
  assert.strictEqual(r1.main.home, 'c', 'the fuller one first');
  const r2 = policy.decide({ now: NOW, homes: homes.slice(0, 2) });
  assert.strictEqual(r2.main.home, 'a', 'then by name');
  const r3 = policy.decide({ now: NOW, homes: homes.slice(0, 2).reverse() });
  assert.strictEqual(r3.main.home, 'a', 'input order does not matter');
  const r4 = policy.decide({ now: NOW, homes: [home('a', { weekly: rd(0, null) }), home('b', { weekly: rd(90, NOW + 6 * D) })] });
  assert.strictEqual(r4.main.home, 'b', 'a null reset sorts last');
});

test('decidedAt and since carry over while the choice is unchanged', () => {
  const homes = [home('a', { weekly: rd(10, NOW + D) })];
  const r1 = policy.decide({ now: NOW, homes });
  const r2 = policy.decide({ now: NOW + 5 * MIN, homes, prev: r1 });
  assert.strictEqual(r2.decidedAt, NOW);
  assert.strictEqual(r2.main.since, NOW);
  const r3 = policy.decide({ now: NOW + 10 * MIN, homes: [home('a', { weekly: rd(10, NOW + D) }), home('b', { weekly: rd(10, NOW + H) })], prev: r2 });
  assert.strictEqual(r3.main.home, 'b');
  assert.strictEqual(r3.decidedAt, NOW + 10 * MIN);
  assert.strictEqual(r3.main.since, NOW + 10 * MIN);
});

test('logLine is null when nothing changed and names the rule, the numbers and their ages when it did', () => {
  const t0 = T(20, 11, 50);
  const r1 = Object.assign(policy.decide({ now: t0, homes: [home('shared', { email: 'office@example.com', weekly: rd(0, T(20, 12), t0 - MIN) }), home('gmail-max', { weekly: rd(0, T(21, 21), t0 - MIN) })] }), { tickAt: t0 });
  assert.strictEqual(policy.logLine(r1, r1), null);
  const t1 = T(20, 12, 5);
  const r2 = Object.assign(
    policy.decide({ now: t1, prev: r1, homes: [home('shared', { email: 'office@example.com', weekly: rd(0, T(27, 12), t1 - MIN) }), home('gmail-max', { weekly: rd(0, T(21, 21), t1 - 2 * MIN) })] }),
    { tickAt: t1 }
  );
  const line = policy.logLine(r1, r2);
  assert(line, 'a change gives a line');
  assert(line.startsWith('policy: main shared(office@example.com) -> gmail-max | rule soonest-reset | shared(office@example.com) reset passed 12:00 (new reset 27.12 12:00) | gmail-max weekly 0% measured 2 min ago, resets 21.12 21:00'), line);
  const r3 = Object.assign(policy.decide({ now: t1 + 5 * MIN, prev: r2, homes: [home('shared', { email: 'office@example.com', weekly: rd(0, T(27, 12), t1) }), home('gmail-max', { weekly: rd(0, T(21, 21), t1) })] }), { tickAt: t1 + 5 * MIN });
  assert.strictEqual(policy.logLine(r2, r3), null, 'same choice: no line');
});

test('decide is pure: it never reads the clock', () => {
  const real = Date.now;
  Date.now = () => {
    throw new Error('clock read');
  };
  try {
    const r = policy.decide({ now: NOW, homes: [home('a', { weekly: rd(1, NOW + D) })] });
    policy.explain(Object.assign({ tickAt: NOW }, r));
    policy.logLine(null, r);
  } finally {
    Date.now = real;
  }
});

// --- no candidate: stay, alert once per episode -------------------------------------------------

test('no usable account: stay on the previous main with stayed and an alert; the alert runs once per episode and clears', async () => {
  cleanState();
  let mode = 'ok';
  const at0 = NOW;
  const data = () => ({
    accounts: [
      acct({
        key: UU.zed,
        email: 'z@example.com',
        logins: [{ id: 'env:zed', kind: 'env' }],
        readings: [W('weekly_all', mode === 'out' ? 99.5 : 10, NOW + 2 * D, (mode === 'back' ? at0 + 10 * MIN : at0) - MIN, 'cofounder:zed')],
      }),
    ],
  });
  const calls = [];
  const execFile = (bin, args, opts, cb) => {
    calls.push([bin].concat(args));
    setImmediate(() => cb(null, '', ''));
    return { stdin: { end() {} } };
  };
  const { deps, logs } = tickDeps(data, { execFile, config: { policy: { alertCommand: ['/usr/bin/true', '--desk'] } } });
  const t1 = await tickMod.tick({ now: at0, deps });
  assert.strictEqual(t1.route.main.home, 'zed');
  assert.strictEqual(calls.length, 0);

  mode = 'out';
  const t2 = await tickMod.tick({ now: at0 + 5 * MIN, deps });
  assert.strictEqual(t2.route.stayed, true);
  assert.strictEqual(t2.route.main.home, 'zed');
  assert.strictEqual(t2.route.main.rule, 'stay');
  assert(t2.route.alert && t2.route.alert.since === at0 + 5 * MIN);
  assert(/zed: נשאר אחוז או פחות \(99.5%\)/.test(t2.route.alert.text), t2.route.alert.text);
  assert.strictEqual(calls.length, 1, 'alert command ran once');
  assert.deepStrictEqual(calls[0].slice(0, 2), ['/usr/bin/true', '--desk']);
  assert.strictEqual(calls[0][2], t2.route.alert.text, 'the text is the last argument');
  assert.strictEqual(t2.route.alert.notifiedAt, at0 + 5 * MIN);
  assert(logs.some((l) => /no candidate: stay on zed \| rule stay/.test(l)), logs.join('\n'));

  const t3 = await tickMod.tick({ now: at0 + 10 * MIN, deps });
  assert.strictEqual(calls.length, 1, 'not again on the next tick');
  assert.strictEqual(t3.route.alert.since, at0 + 5 * MIN, 'the episode keeps its start');
  assert.strictEqual(t3.route.alert.notifiedAt, at0 + 5 * MIN);

  mode = 'back';
  const t4 = await tickMod.tick({ now: at0 + 10 * MIN, deps });
  assert.strictEqual(t4.route.alert, null, 'clears when a candidate returns');
  assert.strictEqual(t4.route.stayed, false);
  assert.strictEqual(t4.route.main.rule, 'soonest_reset');

  // no previous route at all: main null, still an alert
  const r = policy.decide({ now: NOW, homes: [home('a')] });
  assert.strictEqual(r.main, null);
  assert.strictEqual(r.stayed, true);
  assert(r.alert && r.alert.notifiedAt === null);
});

// --- inputs ---------------------------------------------------------------------------------------

test('inputs: homes from shared and env logins, measured readings of their own account only, roles from config', async () => {
  const data = livePicture(NOW);
  // a reading another account's login took must not count for this account
  data.accounts[1].measured.push({ kind: 'five_hour', percent: 100, resetsAt: NOW + H, at: NOW - MIN, via: 'cofounder:quds2' });
  // a merged window that is a sample never counts (only `measured` is read)
  data.accounts[0].windows = [{ kind: 'weekly_all', percent: 92, resetsAt: NOW + D, provenance: 'sample', at: NOW - MIN, expired: false }];
  const ins = await tickMod.inputs({ now: NOW, deps: { data, config: LIVE_CONFIG, home: fakeHome } });
  assert.deepStrictEqual(ins.homes.map((h) => h.home), ['netanel2', 'quds1', 'quds2', 'shared']);
  const sh = ins.homes.find((h) => h.home === 'shared');
  assert.strictEqual(sh.dir, null);
  assert.strictEqual(sh.weekly.percent, 0);
  assert.strictEqual(ins.homes.find((h) => h.home === 'quds1').fiveHour, null, 'foreign reading dropped');
  assert.deepStrictEqual(ins.homes.find((h) => h.home === 'quds2').roles, { main: false, fable: true });
  assert.strictEqual(ins.homes.find((h) => h.home === 'quds1').dir, path.join(fakeHome, '.claude-envs', 'quds1'));
  assert.strictEqual(ins.homes.find((h) => h.home === 'netanel2').loginState, 'no_login');
  // without forPolicy data, the merged windows' measured ones are used
  const plain = { accounts: [{ key: UU.zed, email: 'z@example.com', logins: [{ id: 'env:zed', kind: 'env', state: 'ok' }], windows: [{ kind: 'weekly_all', percent: 3, resetsAt: NOW + D, provenance: 'measured', at: NOW - MIN, expired: false, via: 'env:zed (Keychain)' }, { kind: 'weekly_scoped:fable', percent: 4, resetsAt: NOW + D, provenance: 'estimate', at: NOW - MIN, expired: false }], lastMeasure: {} }] };
  const ins2 = await tickMod.inputs({ now: NOW, deps: { data: plain, config: {}, home: fakeHome } });
  assert.strictEqual(ins2.homes[0].weekly.percent, 3);
  assert.strictEqual(ins2.homes[0].fableWindow, null, 'an estimate is never a reading');
});

test('parked vault accounts are listed and never chosen', async () => {
  const data = livePicture(NOW);
  const ins = await tickMod.inputs({ now: NOW, deps: { data, config: LIVE_CONFIG, home: fakeHome } });
  assert.deepStrictEqual(ins.parked.map((p) => p.vaultId), ['charediblog', 'gmail-max']);
  assert(ins.parked.every((p) => /אין לו בית/.test(p.why)));
  assert(!ins.parked.some((p) => p.vaultId === 'office'), 'the active shared vault entry is the shared home, not parked');
  const r = policy.decide({ now: NOW, homes: ins.homes, parked: ins.parked });
  assert.deepStrictEqual(r.parked.map((p) => p.vaultId), ['charediblog', 'gmail-max']);
  assert(!r.candidates.some((c) => c.home === 'gmail-max' || c.home === 'charediblog'));
  assert(policy.explain(Object.assign({ tickAt: NOW }, r)).some((l) => /gmail-max/.test(l)));
});

test("today's live picture: main and Fable are shared(office); at 20.12 12:01 main is quds1, gmail-max once it has a home", async () => {
  const ins = await tickMod.inputs({ now: NOW, deps: { data: livePicture(NOW), config: LIVE_CONFIG, home: fakeHome } });
  const r = policy.decide({ now: NOW, homes: ins.homes, parked: ins.parked });
  assert.strictEqual(r.main.home, 'shared');
  assert.strictEqual(r.main.email, 'office@example.com');
  assert.strictEqual(r.fable.home, 'shared');
  assert.strictEqual(r.fable.rule, 'main_has_fable');
  assert.deepStrictEqual(r.next, { at: T(20, 12), reason: 'main_resets', then: { home: 'quds1', email: 'quds1@example.com' } });
  assert.strictEqual(cand(r, 'quds2').main.reason, 'role');

  const t = T(20, 12, 1);
  const ins2 = await tickMod.inputs({ now: t, deps: { data: livePicture(t, { officeReset: T(27, 12) }), config: LIVE_CONFIG, home: fakeHome } });
  const r2 = Object.assign(policy.decide({ now: t, homes: ins2.homes, parked: ins2.parked, prev: Object.assign({ tickAt: NOW }, r) }), { tickAt: t });
  assert.strictEqual(r2.main.home, 'quds1');
  assert.strictEqual(r2.fable.home, 'quds1');
  assert(r2.parked.some((p) => p.vaultId === 'gmail-max'), 'gmail-max still parked');
  assert(/main shared\(office@example.com\) -> quds1 \| rule soonest-reset/.test(policy.logLine(r, r2)));

  const ins3 = await tickMod.inputs({ now: t, deps: { data: livePicture(t, { officeReset: T(27, 12), gmailHome: true }), config: LIVE_CONFIG, home: fakeHome } });
  const r3 = policy.decide({ now: t, homes: ins3.homes, parked: ins3.parked });
  assert.strictEqual(r3.main.home, 'gmail-max');
  assert.strictEqual(r3.main.weekly.resetsAt, T(21, 21));
  assert(!r3.parked.some((p) => p.vaultId === 'gmail-max'));
});

// --- tick: lock, probes, dry run ------------------------------------------------------------------

function probeWorld(now) {
  return {
    accounts: [
      acct({ key: UU.zed, email: 'z@example.com', logins: [{ id: 'env:zed', kind: 'env', state: 'expired', source: 'native' }] }),
      acct({ key: UU.yon, email: 'y@example.com', logins: [{ id: 'env:yon', kind: 'env', state: 'expired', source: 'cofounder' }] }),
      acct({ key: UU.quds1, email: 'q@example.com', logins: [{ id: 'env:quds1', kind: 'env', state: 'ok' }], readings: [W('weekly_all', 5, now + D, now - MIN, 'cofounder:quds1')] }),
    ],
  };
}

test('the tick lock: a held lock makes the second tick exit quietly; a stale or dead one is taken over', async () => {
  cleanState();
  fs.mkdirSync(stateDir, { recursive: true });
  const { deps, rec } = tickDeps(probeWorld(NOW));
  fs.writeFileSync(tickMod.lockFile(), JSON.stringify({ pid: process.ppid, at: Date.now() }));
  const r = await tickMod.tick({ now: NOW, deps });
  assert(r.skipped && /lock/.test(r.skipped), JSON.stringify(r));
  assert.strictEqual(rec.autoMeasure, 0, 'nothing measured under a held lock');
  assert(!fs.existsSync(tickMod.routeFile()));
  fs.writeFileSync(tickMod.lockFile(), JSON.stringify({ pid: process.ppid, at: Date.now() - 6 * MIN }));
  const held = await tickMod.tick({ now: NOW, deps });
  assert(held.skipped, 'a live pid holds it at 6 minutes (a probe can take 2)');
  fs.writeFileSync(tickMod.lockFile(), JSON.stringify({ pid: process.ppid, at: Date.now() - 16 * MIN }));
  const r2 = await tickMod.tick({ now: NOW, deps });
  assert.strictEqual(r2.skipped, null, 'stale after 15 minutes');
  assert(!fs.existsSync(tickMod.lockFile()), 'released');
  fs.writeFileSync(tickMod.lockFile(), JSON.stringify({ pid: 999999, at: Date.now() }));
  const r3 = await tickMod.tick({ now: NOW, deps: Object.assign({}, deps, { pidAlive: () => false }) });
  assert.strictEqual(r3.skipped, null, 'dead pid');
  assert(fs.existsSync(tickMod.routeFile()));
});

test('one probe per tick, none for a home with a live session, none inside the minimum interval', async () => {
  cleanState();
  const { deps, rec } = tickDeps(probeWorld(NOW));
  const r1 = await tickMod.tick({ now: NOW, deps });
  assert.strictEqual(rec.probeHome.length + rec.measure.length, 1, 'one probe');
  assert.strictEqual(r1.probe.home, 'yon', 'oldest attempt, then name');
  assert.deepStrictEqual(rec.measure.map((m) => [m.target, m.probe]), [['env:yon', true]], 'a login the feed knows goes through COFOUNDER --probe');
  assert.strictEqual(rec.measure[0].probeEnv.PATH, '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin');
  assert(!Object.keys(rec.measure[0].probeEnv).some((k) => /^(ANTHROPIC_|CLAUDE_CODE_|HERDR_)/.test(k) || k === 'CLAUDE_CONFIG_DIR'), 'feed probe env from scratch');
  const r2 = await tickMod.tick({ now: NOW + 5 * MIN, deps });
  assert.strictEqual(r2.probe.home, 'zed');
  assert.deepStrictEqual(rec.probeHome, ['env:zed'], 'any other home: the native probe');
  const r3 = await tickMod.tick({ now: NOW + 10 * MIN, deps });
  assert.strictEqual(r3.probe, null, 'inside the 6-hour interval');
  const st = JSON.parse(fs.readFileSync(tickMod.stateFile(), 'utf8'));
  assert.strictEqual(st.probes.yon.at, NOW);
  assert.strictEqual(st.probes.zed.at, NOW + 5 * MIN);
  const r4 = await tickMod.tick({ now: NOW + 6 * H + 1, deps });
  assert.strictEqual(r4.probe.home, 'yon', 'after the interval');

  cleanState();
  const live = tickDeps(probeWorld(NOW), { liveHomes: new Set(['yon', 'zed']) });
  const r5 = await tickMod.tick({ now: NOW, deps: live.deps });
  assert.strictEqual(r5.probe, null, 'a home with a live session is not probed');
  assert.strictEqual(live.rec.measure.length + live.rec.probeHome.length, 0);

  // the default live-session reader: <dir>/sessions/<pid>.json with a live pid
  cleanState();
  fs.writeFileSync(path.join(fakeHome, '.claude-envs', 'zed', 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid }));
  const dflt = tickDeps(probeWorld(NOW), { liveHomes: undefined, psList: () => '  1 /sbin/launchd\n' });
  delete dflt.deps.liveHomes;
  const r6 = await tickMod.tick({ now: NOW, deps: dflt.deps });
  assert.strictEqual(r6.probe.home, 'yon');
  const r7 = await tickMod.tick({ now: NOW + 5 * MIN, deps: dflt.deps });
  assert.strictEqual(r7.probe, null, 'zed has a live session');
  fs.rmSync(path.join(fakeHome, '.claude-envs', 'zed', 'sessions', `${process.pid}.json`));
});

test('a headless claude without a session file counts as a live session; an unreadable process list blocks every probe', async () => {
  const homes = [
    { home: 'shared', configDir: path.join(fakeHome, '.claude') },
    { home: 'zed', configDir: path.join(fakeHome, '.claude-envs', 'zed') },
    { home: 'yon', configDir: path.join(fakeHome, '.claude-envs', 'yon') },
  ];
  const zedDir = path.join(fakeHome, '.claude-envs', 'zed');
  const ps = [
    `  101 /opt/homebrew/bin/claude -p hello --model x HOME=/Users/u CLAUDE_CONFIG_DIR=${zedDir} PATH=/usr/bin`,
    `  102 /usr/bin/python3 -m something CLAUDE_CONFIG_DIR=${path.join(fakeHome, '.claude-envs', 'yon')}`,
    '  103 /Applications/Claude.app/Contents/MacOS/Claude HOME=/Users/u',
  ].join('\n');
  const live = tickMod.defaultLiveHomes(homes, { psList: () => ps, pidAlive: () => false });
  assert.deepStrictEqual([...live].sort(), ['zed'], 'only a claude process counts; python with the dir does not; the desktop app is not shared');
  const sharedPs = '  104 /opt/homebrew/Caskroom/claude-code@latest/2.1.348/claude --agent-id x HOME=/Users/u\n  105 /opt/homebrew/bin/node /x/node_modules/@anthropic-ai/claude-code/cli.js CLAUDE_CONFIG_DIR=' + path.join(fakeHome, '.claude-envs', 'yon');
  assert.deepStrictEqual([...tickMod.defaultLiveHomes(homes, { psList: () => sharedPs, pidAlive: () => false })].sort(), ['shared', 'yon'], 'no CLAUDE_CONFIG_DIR: shared; node running Claude Code counts');
  const blind = tickMod.defaultLiveHomes(homes, { psList: () => { throw new Error('ps failed'); } });
  assert.deepStrictEqual([...blind].sort(), ['shared', 'yon', 'zed'], 'unreadable: every home may have one');
  cleanState();
  const t = tickDeps(probeWorld(NOW), { psList: () => { throw new Error('ps failed'); } });
  delete t.deps.liveHomes;
  const r = await tickMod.tick({ now: NOW, deps: t.deps });
  assert.strictEqual(r.probe, null, 'no probe when the process list cannot be read');
  assert.strictEqual(t.rec.measure.length + t.rec.probeHome.length, 0);
  cleanState();
});

test('a dry run is read only: no measurement, probe, file, log or alert; --measure may measure', async () => {
  cleanState();
  const calls = [];
  const { deps, rec, logs } = tickDeps(probeWorld(NOW), {
    execFile: (...a) => calls.push(a),
    config: { policy: { alertCommand: ['/usr/bin/true'] } },
  });
  const r = await tickMod.tick({ now: NOW, dryRun: true, deps });
  assert.strictEqual(rec.autoMeasure, 0, 'no measurement: no network, no usage store write');
  assert.strictEqual(r.route.dryRun, true);
  assert.deepStrictEqual(r.probe, { home: 'yon', how: 'cofounder', wouldProbe: true });
  assert.strictEqual(rec.measure.length + rec.probeHome.length, 0);
  assert.strictEqual(r.wrote, false);
  assert(!fs.existsSync(tickMod.routeFile()));
  assert(!fs.existsSync(tickMod.stateFile()));
  assert(!fs.existsSync(tickMod.lockFile()));
  assert.strictEqual(logs.length, 0);
  assert.strictEqual(r.route.main.home, 'quds1', 'the would-be route is returned, from stored readings');
  const m = await tickMod.tick({ now: NOW, dryRun: true, measure: true, deps });
  assert.strictEqual(rec.autoMeasure, 1, '--measure measures');
  assert.strictEqual(m.wrote, false);
  assert(!fs.existsSync(tickMod.routeFile()));
  const none = tickDeps({ accounts: [] }, { execFile: (...a) => calls.push(a), config: { policy: { alertCommand: ['/usr/bin/true'] } } });
  const r2 = await tickMod.tick({ now: NOW, dryRun: true, deps: none.deps });
  assert(r2.route.alert, 'alert computed');
  assert.strictEqual(calls.length, 0, 'but not run');
  assert.strictEqual(r2.route.alert.notifiedAt, null);
});

test('the native probe: the COFOUNDER command in the home dir, then the Keychain measurement', async () => {
  const dir = path.join(fakeHome, '.claude-envs', 'zed');
  const svc = accounts.envService(dir);
  const AT1 = 'sk-ant-oat01-OLDZED';
  const AT2 = 'sk-ant-oat01-NEWZED';
  let probed = false;
  const blob = (at, exp) => JSON.stringify({ claudeAiOauth: { accessToken: at, refreshToken: 'sk-ant-ort01-RTZED', expiresAt: exp, accountUuid: UU.zed } });
  const seen = {};
  const deps = {
    home: fakeHome,
    vault: { load: () => ({ accounts: [] }), readActiveId: () => null },
    cofounder: { available: () => false, call: async () => ({ ok: false }) },
    keychainRead: async (s) => (s === svc ? (probed ? blob(AT2, NOW + 8 * H) : blob(AT1, NOW - H)) : null),
    fetch: async (url, init) => {
      seen.auth = init.headers.Authorization;
      return { status: 200, json: async () => ({ limits: [{ kind: 'weekly_all', percent: 7, resets_at: new Date(NOW + 3 * D).toISOString() }] }) };
    },
    fetchProfile: async () => ({ ok: true, accountUuid: UU.zed, emailAddress: 'z@example.com' }),
    probeExec: (bin, args, opts, cb) => {
      Object.assign(seen, { bin, args, opts });
      probed = true;
      setImmediate(() => cb(null, '', ''));
      return { stdin: { end: () => (seen.stdinClosed = true) } };
    },
    env: { PATH: '/usr/bin', HOME: '/Users/u', USER: 'u', LOGNAME: 'u', LANG: 'he_IL.UTF-8', TMPDIR: '/tmp/x', CLAUDE_CONFIG_DIR: '/somewhere/else', ANTHROPIC_API_KEY: 'k', CLAUDE_CODE_OAUTH_TOKEN: 'tok', CLAUDE_CODE_ENTRYPOINT: 'cli', HERDR_PANE_ID: 'p1', OTHER: 'x' },
  };
  const data = await accounts.collect({ now: NOW, deps, forPolicy: true });
  const zed = data.accounts.find((a) => a.key === UU.zed);
  assert.strictEqual(zed.logins[0].state, 'expired');
  assert.deepStrictEqual(zed.homeLogins.map((h) => [h.id, h.source, h.hasRefresh]), [['env:zed', 'native', true]]);
  const plain = await accounts.collect({ now: NOW, deps });
  assert(!('measured' in plain.accounts[0]) && !('homeLogins' in plain.accounts[0]), 'existing callers see the same shape');

  const r = await accounts.probeHome('env:zed', { now: NOW, deps });
  assert.strictEqual(seen.bin, '/opt/homebrew/bin/claude');
  assert.deepStrictEqual(seen.args, ['-p', 'ok', '--model', 'claude-haiku-5-5', '--max-budget-usd', '0.05', '--permission-mode', 'dontAsk', '--tools', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--settings', '{"disableAllHooks": true}']);
  assert.strictEqual(seen.opts.env.CLAUDE_CONFIG_DIR, dir);
  assert.strictEqual(seen.opts.env.CLAUDE_SWITCH_ACTIVE, '1');
  assert.deepStrictEqual(seen.opts.env, { HOME: '/Users/u', USER: 'u', LOGNAME: 'u', LANG: 'he_IL.UTF-8', TMPDIR: '/tmp/x', PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin', CLAUDE_SWITCH_ACTIVE: '1', CLAUDE_CONFIG_DIR: dir }, 'env built from scratch');
  assert.strictEqual(seen.opts.timeout, 120000);
  assert.strictEqual(seen.opts.cwd, path.join(stateDir, 'probe'));
  assert(fs.statSync(seen.opts.cwd).isDirectory());
  assert(seen.stdinClosed, 'stdin ignored');
  assert.strictEqual(seen.auth, `Bearer ${AT2}`, 'measured with the renewed token');
  assert.strictEqual(r.state, 'ok');
  assert(!JSON.stringify(r).includes('sk-ant'), 'no token in the result');
  const after = await accounts.collect({ now: NOW + 1000, deps, forPolicy: true });
  const w = after.accounts.find((a) => a.key === UU.zed).measured.find((x) => x.kind === 'weekly_all');
  assert.strictEqual(w.percent, 7);
  // shared: no CLAUDE_CONFIG_DIR at all
  const env = accounts.probeEnv('shared', null, { CLAUDE_CONFIG_DIR: '/x', HOME: '/h' });
  assert(!('CLAUDE_CONFIG_DIR' in env));
  assert.strictEqual(env.CLAUDE_SWITCH_ACTIVE, '1');
});

// --- resolve ------------------------------------------------------------------------------------------

test('resolve falls back to shared on a missing, unreadable or stale route file and on a missing home dir', () => {
  cleanState();
  const f = tickMod.routeFile();
  let r = tickMod.resolve('any', { now: NOW });
  assert.deepStrictEqual([r.home, r.dir, r.source], ['shared', null, 'fallback']);
  assert(/missing/.test(r.why));
  fs.writeFileSync(f, '{not json');
  r = tickMod.resolve('any', { now: NOW });
  assert.strictEqual(r.source, 'fallback');
  assert(/unreadable/.test(r.why));
  const dir = path.join(fakeHome, '.claude-envs', 'quds1');
  const route = { v: 1, tickAt: NOW - 21 * MIN, decidedAt: NOW, main: { home: 'quds1', dir, email: 'q@example.com', rule: 'soonest_reset' }, fable: null };
  fs.writeFileSync(f, JSON.stringify(route));
  r = tickMod.resolve('any', { now: NOW });
  assert.strictEqual(r.source, 'fallback');
  assert(/stale/.test(r.why));
  route.tickAt = NOW - 19 * MIN;
  fs.writeFileSync(f, JSON.stringify(route));
  r = tickMod.resolve('any', { now: NOW });
  assert.deepStrictEqual([r.home, r.dir, r.source], ['quds1', dir, 'route']);
  r = tickMod.resolve('fable', { now: NOW });
  assert.deepStrictEqual([r.home, r.source], ['quds1', 'route']);
  assert.strictEqual(r.why, policy.FABLE_NONE);
  route.main.dir = path.join(fakeHome, '.claude-envs', 'gone');
  fs.writeFileSync(f, JSON.stringify(route));
  r = tickMod.resolve('any', { now: NOW });
  assert.deepStrictEqual([r.home, r.source], ['shared', 'fallback']);
  assert(/does not exist/.test(r.why));
  route.main = { home: 'shared', dir: null, email: 'office@example.com', rule: 'soonest_reset' };
  fs.writeFileSync(f, JSON.stringify(route));
  r = tickMod.resolve('any', { now: NOW });
  assert.deepStrictEqual([r.home, r.dir, r.source], ['shared', null, 'route']);
  const rr = tickMod.readRoute({ now: NOW });
  assert.strictEqual(rr.fresh, true);
  assert.strictEqual(rr.ageMs, 19 * MIN);
  assert.doesNotThrow(() => tickMod.resolve('any', { now: NOW, deps: { fs: { readFileSync: () => { throw new Error('boom'); } } } }));
  cleanState();
});

test('a tick writes route.json atomically with tickAt and appends the log line once', async () => {
  cleanState();
  const { deps, logs } = tickDeps(livePicture(NOW));
  const r = await tickMod.tick({ now: NOW, deps });
  const onDisk = JSON.parse(fs.readFileSync(tickMod.routeFile(), 'utf8'));
  assert.strictEqual(onDisk.tickAt, NOW);
  assert.strictEqual(onDisk.v, 1);
  assert.strictEqual(onDisk.main.home, 'shared');
  assert.strictEqual(r.wrote, true);
  assert.strictEqual(logs.filter((l) => l.startsWith('policy: main')).length, 1);
  await tickMod.tick({ now: NOW + 5 * MIN, deps });
  assert.strictEqual(logs.filter((l) => l.startsWith('policy: main')).length, 1, 'no line when nothing changed');
  assert(!fs.readdirSync(stateDir).some((n) => n.includes('.tmp-')), 'no temp file left');
  cleanState();
});

// --- launchd plist ---------------------------------------------------------------------------------------

test('the policy plist: node, bin, policy tick; every 300 s and at load; no KeepAlive', () => {
  const x = service.plistXml({ nodePath: '/opt/homebrew/bin/node', binPath: '/repo/bin/claude-switch.js', home: '/Users/u', log: '/s/policy.log' });
  assert(x.includes('<string>com.claude-switch.policy</string>'));
  assert(/<array>\s*<string>\/opt\/homebrew\/bin\/node<\/string>\s*<string>\/repo\/bin\/claude-switch.js<\/string>\s*<string>policy<\/string>\s*<string>tick<\/string>\s*<\/array>/.test(x));
  assert(/<key>StartInterval<\/key>\s*<integer>300<\/integer>/.test(x));
  assert(/<key>RunAtLoad<\/key>\s*<true\/>/.test(x));
  assert(/<key>ProcessType<\/key>\s*<string>Background<\/string>/.test(x));
  assert(/<key>StandardOutPath<\/key>\s*<string>\/s\/policy.log<\/string>/.test(x));
  assert(/<key>StandardErrorPath<\/key>\s*<string>\/s\/policy.log<\/string>/.test(x));
  assert(/<key>HOME<\/key>\s*<string>\/Users\/u<\/string>/.test(x));
  assert(x.includes('<string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>'));
  assert(!x.includes('KeepAlive'));
  const dflt = service.plistXml();
  assert(dflt.includes(path.join(stateDir, 'policy.log')));
  assert(dflt.includes(path.resolve(__dirname, '..', 'bin', 'claude-switch.js')));
  const st = service.status({ launchctl: false });
  assert.strictEqual(st.loaded, null, 'no launchctl when asked not to');
});

test('policy install refuses unless mode is route, and lists the other claude-switch jobs it leaves in place', () => {
  const h = path.join(tmp, 'insthome');
  const la = path.join(h, 'Library', 'LaunchAgents');
  fs.mkdirSync(la, { recursive: true });
  fs.writeFileSync(path.join(la, 'com.claude-switch.watch.plist'), 'x');
  fs.writeFileSync(path.join(la, 'com.claude-switch.handover-2026-12-20.plist'), 'x');
  fs.writeFileSync(path.join(la, 'com.other.thing.plist'), 'x');
  const runs = [];
  const run = (...a) => (runs.push(a), { status: 0, stdout: '', stderr: '' });
  let text = '';
  const out = { write: (x) => (text += x) };
  const code = process.exitCode;
  const refused = service.install({ run, out, home: h, config: { mode: 'swap' } });
  assert.strictEqual(refused.installed, false);
  assert(text.includes(service.MODE_REFUSAL), text);
  assert.strictEqual(runs.length, 0, 'no launchctl');
  assert(!fs.existsSync(path.join(la, 'com.claude-switch.policy.plist')), 'nothing written');
  const none = service.install({ run, out, home: h, config: {} });
  assert.strictEqual(none.installed, false, 'no mode: refused');
  process.exitCode = code;
  text = '';
  const okr = service.install({ run, out, home: h, config: { mode: 'route' } });
  assert.strictEqual(okr.installed, true);
  assert(fs.existsSync(path.join(la, 'com.claude-switch.policy.plist')));
  assert.deepStrictEqual(okr.others.map((j) => j.label), ['com.claude-switch.handover-2026-12-20', 'com.claude-switch.watch']);
  assert(/each still acts on its own/.test(text) && text.includes('com.claude-switch.watch') && !text.includes('com.other.thing'), text);
  assert(fs.existsSync(path.join(la, 'com.claude-switch.watch.plist')), 'others not removed');
  assert(runs.every((r) => r[0] === 'launchctl'));
});

test('a login end from the COFOUNDER feed (login_expires_at) reaches loginExpiresAt and the 8-hour rule', async () => {
  const cofounder = require('../src/ui/cofounder');
  assert(cofounder.TIME_KEYS.has('login_expires_at'));
  assert.deepStrictEqual(cofounder.toMillis({ login_expires_at: 1797700000, x: { login_expires_at: null } }), { login_expires_at: 1797700000000, x: { login_expires_at: null } });
  const feed = {
    available: () => true,
    call: async (cmd) =>
      cmd === 'accounts'
        ? {
            ok: true,
            logins: [
              { name: 'quds1', env: true, dir: path.join(fakeHome, '.claude-envs', 'quds1'), account: UU.quds1, state: 'ok', token_expires_at: NOW + 4 * H, login_expires_at: NOW + 5 * H, has_refresh: true, measured_at: NOW - MIN, windows: [{ kind: 'weekly_all', percent: 1.2, resets_at: T(24, 23) }], users: [] },
              { name: 'quds2', env: true, dir: path.join(fakeHome, '.claude-envs', 'quds2'), account: UU.quds2, state: 'ok', token_expires_at: NOW + 4 * H, has_refresh: true, measured_at: NOW - MIN, windows: [{ kind: 'weekly_all', percent: 26, resets_at: T(25, 21) }], users: [] },
            ],
          }
        : { ok: true, results: [] },
  };
  const adeps = { home: fakeHome, vault: { load: () => ({ accounts: [] }), readActiveId: () => null }, cofounder: feed, keychainRead: async () => null };
  const data = await accounts.collect({ now: NOW, deps: adeps, forPolicy: true });
  const l1 = data.accounts.find((a) => a.key === UU.quds1).logins.find((l) => l.id === 'env:quds1');
  const l2 = data.accounts.find((a) => a.key === UU.quds2).logins.find((l) => l.id === 'env:quds2');
  assert.strictEqual(l1.loginExpiresAt, NOW + 5 * H);
  assert.strictEqual(l2.loginExpiresAt, null, 'absent stays null');
  const ins = await tickMod.inputs({ now: NOW, deps: { data, config: {}, home: fakeHome } });
  const r = policy.decide({ now: NOW, homes: ins.homes });
  assert.strictEqual(cand(r, 'quds1').main.reasonText, 'הכניסה פגה בעוד 5 שעות');
  assert.strictEqual(r.main.home, 'quds2');
});

// --- run -------------------------------------------------------------------------------------------------

(async () => {
  for (const t of queue) {
    try {
      await t.fn();
      passed++;
      process.stdout.write(`  ok ${t.name}\n`);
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
