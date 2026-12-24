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
const LIVE_VAULT = {
  activeId: 'office',
  accounts: [
    { id: 'office', identity: { accountUuid: UU.office, emailAddress: 'office@example.com' } },
    { id: 'gmail-max', identity: { accountUuid: UU.gmail, emailAddress: 'gmail@example.com' } },
    { id: 'charediblog', identity: { accountUuid: UU.chared, emailAddress: 'chared@example.com' } },
  ],
};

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
    dueForMeasure: () => (rec.due !== undefined ? rec.due : ['due-key']),
    measure: async (target, opts) => {
      if (target === 'all') {
        rec.autoMeasure++;
        rec.measureAllOpts = opts;
        if (rec.hangMeasure) return new Promise(() => {});
        return { results: (opts.only || []).map((key) => ({ key, state: 'ok' })) };
      }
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
  for (const f of ['route.json', 'policy-state.json', 'policy.lock', 'switch.log', 'policy.log', 'login-facts.json', 'policy-health.json', 'usage']) fs.rmSync(path.join(stateDir, f), { force: true, recursive: true });
}
function tickDeps(data, extra = {}) {
  const rec = {};
  const logs = [];
  const deps = Object.assign(
    {
      accounts: fakeAccounts(typeof data === 'function' ? data : () => data, rec),
      config: LIVE_CONFIG,
      home: fakeHome,
      vaultSnapshot: LIVE_VAULT,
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
  assert(/^לא נמדד ב-30 הדקות האחרונות \(אין קריאה מדודה; הטוקן פג/.test(cand(none, 'a').main.reasonText), cand(none, 'a').main.reasonText);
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
  assert.strictEqual(cand(r, 'a').main.reasonText, 'לא נמדד ב-30 הדקות האחרונות (אין קריאה מדודה; המדידה האחרונה: שרת השימוש לא נגיש)');
  // through the inputs: the only reading is 40 minutes old and the last measurement failed
  const data = {
    accounts: [acct({ key: UU.zed, email: 'z@example.com', logins: [{ id: 'env:zed', kind: 'env' }], readings: [W('weekly_all', 0, NOW + D, NOW - 40 * MIN, 'cofounder:zed')], lastMeasure: { at: NOW - MIN, state: 'unreachable', via: 'cofounder:zed' } })],
  };
  const ins = await tickMod.inputs({ now: NOW, deps: { data, config: {}, home: fakeHome } });
  assert.strictEqual(ins.homes[0].weekly, null);
  const r2 = policy.decide({ now: NOW, homes: ins.homes });
  assert.strictEqual(r2.main, null);
  assert.strictEqual(cand(r2, 'zed').main.reasonText, 'לא נמדד ב-30 הדקות האחרונות (קריאה אחרונה לפני 40 דקות; המדידה האחרונה: שרת השימוש לא נגיש)');
  // a measurement that came back 401/403 is definite: the login is dead
  const r3 = policy.decide({ now: NOW, homes: [home('a', { weekly: rd(0, NOW + D, NOW - 5 * MIN), measure: { state: 'invalid', at: NOW - MIN } })] });
  assert.strictEqual(r3.main, null);
  assert.strictEqual(cand(r3, 'a').main.reason, 'login_dead');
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
  assert.strictEqual(cand(r, 'q2').main.reasonText, 'מחוץ לסבב הכללי; משתתף רק כיעד לעבודה שצריכה Fable');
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
  const spawnAlert = (argv, text) => {
    calls.push(argv.concat([text]));
    return { started: true };
  };
  cleanState();
  const { deps, logs } = tickDeps(data, { spawnAlert, config: { policy: { alertCommand: ['/usr/bin/true', '--desk'] } } });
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
  cleanState();
  const data = livePicture(NOW);
  // a reading another account's login took must not count for this account
  data.accounts[1].measured.push({ kind: 'five_hour', percent: 100, resetsAt: NOW + H, at: NOW - MIN, via: 'cofounder:quds2' });
  // a merged window that is a sample never counts (only `measured` is read)
  data.accounts[0].windows = [{ kind: 'weekly_all', percent: 92, resetsAt: NOW + D, provenance: 'sample', at: NOW - MIN, expired: false }];
  const ins = await tickMod.inputs({ now: NOW, deps: { data, config: LIVE_CONFIG, home: fakeHome, vaultSnapshot: LIVE_VAULT } });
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
  const ins = await tickMod.inputs({ now: NOW, deps: { data, config: LIVE_CONFIG, home: fakeHome, vaultSnapshot: LIVE_VAULT } });
  assert.deepStrictEqual(ins.parked.map((p) => p.vaultId), ['charediblog', 'gmail-max']);
  assert(ins.parked.every((p) => /אין לו בית/.test(p.why)));
  assert(!ins.parked.some((p) => p.vaultId === 'office'), 'the active shared vault entry is the shared home, not parked');
  const r = policy.decide({ now: NOW, homes: ins.homes, parked: ins.parked });
  assert.deepStrictEqual(r.parked.map((p) => p.vaultId), ['charediblog', 'gmail-max']);
  assert(!r.candidates.some((c) => c.home === 'gmail-max' || c.home === 'charediblog'));
  assert(policy.explain(Object.assign({ tickAt: NOW }, r)).some((l) => /gmail-max/.test(l)));
});

test("today's live picture: main and Fable are shared(office); at 20.12 12:01 main is quds1, gmail-max once it has a home", async () => {
  const ins = await tickMod.inputs({ now: NOW, deps: { data: livePicture(NOW), config: LIVE_CONFIG, home: fakeHome, vaultSnapshot: LIVE_VAULT } });
  const r = policy.decide({ now: NOW, homes: ins.homes, parked: ins.parked });
  assert.strictEqual(r.main.home, 'shared');
  assert.strictEqual(r.main.email, 'office@example.com');
  assert.strictEqual(r.fable.home, 'shared');
  assert.strictEqual(r.fable.rule, 'main_has_fable');
  assert.deepStrictEqual(r.next, { at: T(20, 12), reason: 'main_resets', then: { home: 'quds1', email: 'quds1@example.com' } });
  assert.strictEqual(cand(r, 'quds2').main.reason, 'role');

  const t = T(20, 12, 1);
  const ins2 = await tickMod.inputs({ now: t, deps: { data: livePicture(t, { officeReset: T(27, 12) }), config: LIVE_CONFIG, home: fakeHome, vaultSnapshot: LIVE_VAULT } });
  const r2 = Object.assign(policy.decide({ now: t, homes: ins2.homes, parked: ins2.parked, prev: Object.assign({ tickAt: NOW }, r) }), { tickAt: t });
  assert.strictEqual(r2.main.home, 'quds1');
  assert.strictEqual(r2.fable.home, 'quds1');
  assert(r2.parked.some((p) => p.vaultId === 'gmail-max'), 'gmail-max still parked');
  assert(/main shared\(office@example.com\) -> quds1 \| rule soonest-reset/.test(policy.logLine(r, r2)));

  const ins3 = await tickMod.inputs({ now: t, deps: { data: livePicture(t, { officeReset: T(27, 12), gmailHome: true }), config: LIVE_CONFIG, home: fakeHome, vaultSnapshot: LIVE_VAULT } });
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
  fs.writeFileSync(tickMod.lockFile(), JSON.stringify({ pid: process.ppid, at: Date.now() - 5 * MIN }));
  const held = await tickMod.tick({ now: NOW, deps });
  assert(held.skipped, 'a live pid holds it at 5 minutes (90 s + a 150 s probe fit)');
  assert(/pid \d+, held 30\d s/.test(held.skipped), 'the skip line names the holder and its age: ' + held.skipped);
  assert(/skipped=another tick holds the lock/.test(held.line), 'and it is the tick line');
  fs.writeFileSync(tickMod.lockFile(), JSON.stringify({ pid: process.ppid, at: Date.now() - 8 * MIN - 1000 }));
  const r2 = await tickMod.tick({ now: NOW, deps });
  assert.strictEqual(r2.skipped, null, 'stale after 6 minutes with a live pid');
  assert.strictEqual(tickMod.LOCK_STALE_MS, 8 * MIN);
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
    spawnAlert: (...a) => calls.push(a),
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
  const none = tickDeps(livePicture(NOW - 2 * H), { spawnAlert: (...a) => calls.push(a), config: { policy: { alertCommand: ['/usr/bin/true'] } } });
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

// --- bounded tick ------------------------------------------------------------------------------------

test('a measure that never resolves does not stop the route being written within the deadline', async () => {
  cleanState();
  const { deps, rec, logs } = tickDeps(livePicture(NOW), { config: Object.assign({}, LIVE_CONFIG, { policy: { tickDeadlineMs: 1200 } }), policyLog: () => {} });
  rec.hangMeasure = true;
  const t0 = Date.now();
  const r = await tickMod.tick({ now: NOW, deps });
  const ms = Date.now() - t0;
  assert(ms < 3000, `bounded: ${ms} ms`);
  assert.strictEqual(r.wrote, true, 'route written');
  assert.strictEqual(JSON.parse(fs.readFileSync(tickMod.routeFile(), 'utf8')).main.home, 'shared', 'from what is known');
  assert.deepStrictEqual(r.timedOut, ['measure:due-key'], 'the stage is named');
  assert(logs.some((l) => /timed out: measure:due-key/.test(l)), logs.join('\n'));
  assert(rec.measureAllOpts.bounded === true && rec.measureAllOpts.deps.measureTimeoutMs === 13000, 'each login under 15 s, in its own killable group');
  cleanState();
});

test('a feed that times out is not called twice: the native reads run and the tick decides', async () => {
  cleanState();
  const w = storeWorld(NOW);
  const run = async (feedMs) => {
    const given = [];
    w.deps.feedBudgetMs = 100;
    w.deps.cofounder = {
      available: () => true,
      call: async (cmd, args, o) => {
        given.push(o.timeoutMs);
        await new Promise((r) => setTimeout(r, Math.min(feedMs, o.timeoutMs)));
        return { ok: false, error: 'feed failed' };
      },
    };
    const r = await tickMod.tick({ now: NOW, deps: { accountsDeps: w.deps, home: w.h, config: {}, vaultSnapshot: { accounts: [], activeId: null }, liveHomes: new Set(), log: () => {}, policyLog: () => {} } });
    return { r, given };
  };
  const slow = await run(1e6);
  assert.deepStrictEqual(slow.given, [100], 'the budget is spent: no second call');
  assert.strictEqual(slow.r.gathered, true);
  assert.strictEqual(slow.r.route.main.home, 'shared', 'decided from the native reads');
  const fast = await run(0);
  assert.strictEqual(fast.given.length, 2, 'a fast failure is tried once more');
  assert(fast.given[1] <= 100, 'inside the same budget');
  cleanState();
});

test('a collect that never resolves leaves route.json as it was and says so', async () => {
  cleanState();
  fs.mkdirSync(stateDir, { recursive: true });
  const old = { v: 1, tickAt: NOW - 10 * MIN, decidedAt: NOW - H, main: { home: 'shared', dir: null }, fable: null };
  fs.writeFileSync(tickMod.routeFile(), JSON.stringify(old));
  const logs = [];
  const deps = { accounts: { collect: () => new Promise(() => {}), dueForMeasure: () => [], measure: async () => ({ results: [] }) }, config: { policy: { tickDeadlineMs: 300 } }, liveHomes: new Set(), log: (l) => logs.push(l), policyLog: () => {} };
  const r = await tickMod.tick({ now: NOW, deps });
  assert.strictEqual(r.noData, true);
  assert.deepStrictEqual(r.timedOut, ['collect1']);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(tickMod.routeFile(), 'utf8')), old, 'untouched: it ages, consumers fall back after 20 min');
  assert(logs.some((l) => /gathering failed \(collect1: timed out\); route.json left as it was/.test(l)), logs.join('\n'));
  cleanState();
});

test('one line per tick in policy.log: time, total, stages, measured, timeouts, main and fable', async () => {
  cleanState();
  const { deps } = tickDeps(livePicture(NOW));
  delete deps.policyLog;
  const r = await tickMod.tick({ now: NOW, deps });
  const text = fs.readFileSync(tickMod.policyLogFile(), 'utf8');
  const lines = text.trim().split('\n');
  assert.strictEqual(lines.length, 1);
  const l = lines[0];
  assert.strictEqual(l, r.line);
  assert(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z policy tick \| total=\d+ms \| lock=\d+ shared=- collect1=\d+ measure=\d+ collect2=\d+ decide=\d+ write=\d+ probe=- rescue=- \| sharedLogin=- \| gather=ok \| measured=1 \| timedOut=none \| main=shared \| fable=shared$/.test(l), l);
  const dry = await tickMod.tick({ now: NOW, dryRun: true, deps });
  assert(/\(dry run\)/.test(dry.line));
  assert.strictEqual(fs.readFileSync(tickMod.policyLogFile(), 'utf8').trim().split('\n').length, 1, 'a dry run writes no line');
  cleanState();
  fs.rmSync(tickMod.policyLogFile(), { force: true });
});

test('policy.log past 2 MB keeps its last 500 KB, in place', () => {
  const f = path.join(tmp, 'plog.log');
  const big = Buffer.alloc(2 * 1024 * 1024 + 10, 'a');
  big.write('THE-END', big.length - 7);
  fs.writeFileSync(f, big);
  const ino = fs.statSync(f).ino;
  tickMod.policyLog('new line', { file: f });
  const after = fs.readFileSync(f, 'utf8');
  assert.strictEqual(after.length, 500 * 1024 + 'new line\n'.length);
  assert(after.endsWith('THE-ENDnew line\n'));
  assert.strictEqual(fs.statSync(f).ino, ino, 'same file');
  tickMod.policyLog('second', { file: f });
  assert(fs.readFileSync(f, 'utf8').endsWith('new line\nsecond\n'), 'under the limit: appended only');
  fs.symlinkSync(f, path.join(tmp, 'plog-link'));
  assert.throws(() => tickMod.truncateTail(path.join(tmp, 'plog-link'), 10), 'never through a symlink');
});

test('the tick CLI exits when its work is done (spawned, temp state dir, fake security)', () => {
  const { spawnSync } = require('child_process');
  const sd = path.join(tmp, 'cli-state');
  const hd = path.join(tmp, 'cli-home');
  const bin = path.join(tmp, 'cli-bin');
  fs.mkdirSync(sd, { recursive: true });
  fs.mkdirSync(path.join(hd, '.claude'), { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'security'), '#!/bin/sh\nexit 44\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'ps'), '#!/bin/sh\necho "  1 /sbin/launchd"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(sd, 'config.json'), JSON.stringify({ cofounderDir: path.join(tmp, 'no-cofounder') }));
  const env = { PATH: bin, HOME: hd, CLAUDE_SWITCH_DIR: sd, USER: process.env.USER || 'u' };
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [path.resolve(__dirname, '..', 'bin', 'claude-switch.js'), 'policy', 'tick', '--dry-run', '--json'], { env, encoding: 'utf8', timeout: 10000 });
  const ms = Date.now() - t0;
  assert.strictEqual(r.status, 0, `exit 0: ${r.status} ${r.signal} ${r.stderr}`);
  assert(ms < 5000, `ended in ${ms} ms`);
  const j = JSON.parse(r.stdout);
  assert.strictEqual(j.dryRun, true);
  assert(!fs.existsSync(path.join(sd, 'route.json')), 'dry run wrote no route');
});

// --- 01:16: failing to look is not a finding ---------------------------------------------------------

const readRouteRaw = () => fs.readFileSync(tickMod.routeFile(), 'utf8');

test('the 01:16 scene: collect returns nothing while the store holds five accounts measured within 10 minutes -> the route is unchanged and still names office', async () => {
  cleanState();
  const good = tickDeps(livePicture(NOW));
  const r1 = await tickMod.tick({ now: NOW, deps: good.deps });
  assert.strictEqual(r1.route.main.email, 'office@example.com');
  const before = readRouteRaw();
  const calls = [];
  const bad = tickDeps({ accounts: [], cofounder: { available: true, error: 'timed out' } }, { spawnAlert: (...a) => calls.push(a), config: Object.assign({}, LIVE_CONFIG, { policy: { alertCommand: ['/usr/bin/true'] } }) });
  const r2 = await tickMod.tick({ now: NOW + 5 * MIN, deps: bad.deps });
  assert.strictEqual(r2.gathered, false);
  assert.strictEqual(readRouteRaw(), before, 'route.json byte for byte as it was');
  assert.strictEqual(JSON.parse(before).main.email, 'office@example.com');
  assert.strictEqual(calls.length, 0, 'no alert');
  assert(/gather=failed/.test(r2.line));
  // and the store plus the cache still give the same answer to the panel
  const pv = tickMod.preview({ now: NOW + 5 * MIN, deps: { config: LIVE_CONFIG, vaultSnapshot: LIVE_VAULT } });
  assert.strictEqual(pv.main.home, 'shared');
  assert.strictEqual(pv.main.email, 'office@example.com');
  assert(typeof pv.computedAt === 'number');
  cleanState();
});

test('a failed gathering leaves the route untouched and raises no alert', async () => {
  cleanState();
  fs.mkdirSync(stateDir, { recursive: true });
  const old = { v: 1, tickAt: NOW - 5 * MIN, decidedAt: NOW - H, main: { home: 'shared', dir: null, email: 'office@example.com' }, fable: null, alert: null, stayed: false, candidates: [] };
  fs.writeFileSync(tickMod.routeFile(), JSON.stringify(old));
  const before = readRouteRaw();
  for (const data of [{ accounts: [] }, { accounts: [acct({ key: UU.gmail, email: 'g@example.com', logins: [{ id: 'vault:gmail-max', kind: 'vault' }] })] }]) {
    const calls = [];
    const { deps, logs } = tickDeps(data, { spawnAlert: (...a) => calls.push(a), config: { policy: { alertCommand: ['/usr/bin/true'] } } });
    const r = await tickMod.tick({ now: NOW, deps });
    assert.strictEqual(r.gathered, false, 'no home logins returned: a failed gathering');
    assert.strictEqual(readRouteRaw(), before);
    assert.strictEqual(calls.length, 0);
    assert(logs.some((l) => /gathering failed/.test(l)));
  }
  const thrown = tickDeps(null, {});
  thrown.deps.accounts.collect = async () => {
    throw new Error('feed exploded');
  };
  const r = await tickMod.tick({ now: NOW, deps: thrown.deps });
  assert.strictEqual(r.gathered, false);
  assert.strictEqual(readRouteRaw(), before);
  const h = JSON.parse(fs.readFileSync(tickMod.healthFile(), 'utf8'));
  assert.strictEqual(h.consecutiveFailures, 3);
  assert.deepStrictEqual([h.lastError.stage, h.lastError.text], ['collect1', 'feed exploded']);
  assert.strictEqual(h.lastOkAt, null);
  assert.strictEqual(h.nextTryAt, NOW + 5 * MIN);
  cleanState();
});

test('a single failed Keychain read does not zero the candidate list', async () => {
  cleanState();
  const ok1 = tickDeps(livePicture(NOW));
  await tickMod.tick({ now: NOW, deps: ok1.deps });
  const t = NOW + 5 * MIN;
  const pic = livePicture(t);
  pic.accounts[0].logins[0].state = 'unknown'; // this tick's shared read failed
  pic.accounts[0].logins[0].stateReason = 'security timed out';
  const r = await tickMod.tick({ now: t, deps: tickDeps(pic).deps });
  assert.strictEqual(r.gathered, true);
  assert.strictEqual(r.route.main.home, 'shared', 'still main on its fresh measurement');
  assert(cand(r.route, 'shared').main.eligible);
  assert.strictEqual(cand(r.route, 'shared').loginState, 'ok', 'the cached state, never an invented one');
  assert.strictEqual(r.route.candidates.filter((c) => c.main.eligible).length, 2);
  assert.strictEqual(r.route.alert, null);
  // a home that was never read and has no fresh reading says what is true
  const r2 = policy.decide({ now: t, homes: [home('x', { loginState: 'unknown', lastWeekly: rd(5, t + D, t - 41 * MIN), readError: { at: T(20, 1, 16), what: 'security timed out' }, retryAt: T(20, 1, 18) })] });
  assert.strictEqual(cand(r2, 'x').main.reasonText, 'לא נמדד ב-30 הדקות האחרונות (קריאה אחרונה לפני 41 דקות; הקריאה מה-Keychain נכשלה ב-01:16, ניסיון הבא 01:18)');
  assert(!r2.candidates.some((c) => c.main.reasonText === 'לא נמדד: קריאת ה-Keychain נכשלה'));
  cleanState();
});

/** A real accounts.collect over a fake home: shared (UU.office) and env zed, readings in the store. */
function storeWorld(now, { failShared = () => false, calls = { kc: 0 } } = {}) {
  const h = path.join(tmp, 'storehome');
  fs.mkdirSync(path.join(h, '.claude', 'sessions'), { recursive: true });
  fs.mkdirSync(path.join(h, '.claude-envs', 'zed', 'sessions'), { recursive: true });
  const zdir = path.join(h, '.claude-envs', 'zed');
  const svcZ = accounts.envService(zdir);
  const blob = (uuid) => JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-oat01-X' + uuid.slice(0, 4), refreshToken: 'sk-ant-ort01-Y', expiresAt: now + 6 * H, refreshTokenExpiresAt: now + 20 * D, accountUuid: uuid } });
  const deps = {
    home: h,
    vault: { load: () => ({ accounts: [] }), readActiveId: () => null },
    cofounder: { available: () => false, call: async () => ({ ok: false }) },
    keychainRead: async (svc) => {
      if (svc === 'Claude Code-credentials') {
        calls.kc++;
        if (failShared()) throw new Error('security timed out');
        return blob(UU.office);
      }
      if (svc === svcZ) return blob(UU.zed);
      return null;
    },
    fetch: async () => ({ status: 500, json: async () => ({}) }),
    fetchProfile: async () => null,
  };
  const ud = path.join(stateDir, 'usage');
  fs.mkdirSync(ud, { recursive: true });
  const put = (key, email, list) => fs.writeFileSync(path.join(ud, `${key}.json`), JSON.stringify({ key, email, updatedAt: now - 2 * MIN, readings: list, lastMeasure: { at: now - 2 * MIN, state: 'ok', via: 'x' } }));
  put(UU.office, 'office@example.com', [W('weekly_all', 1.2, T(20, 12), now - 2 * MIN, 'shared (Keychain)'), W('weekly_scoped:fable', 0.9, T(20, 12), now - 2 * MIN, 'shared (Keychain)')]);
  put(UU.zed, 'z@example.com', [W('weekly_all', 30, T(24, 23), now - 3 * MIN, 'env:zed (Keychain)'), W('weekly_scoped:fable', 10, T(24, 23), now - 3 * MIN, 'env:zed (Keychain)')]);
  return { deps, h, calls };
}

test('a timed-out read is retried, then backs off, and the home stays eligible on its fresh measurement', async () => {
  cleanState();
  let fail = false;
  const w = storeWorld(NOW, { failShared: () => fail });
  const tdeps = { accountsDeps: w.deps, home: w.h, config: {}, vaultSnapshot: { accounts: [], activeId: null }, liveHomes: new Set(), log: () => {}, policyLog: () => {} };
  const r1 = await tickMod.tick({ now: NOW, deps: tdeps });
  assert.strictEqual(r1.route.main.home, 'shared');
  fail = true;
  w.calls.kc = 0;
  const r2 = await tickMod.tick({ now: NOW + MIN, deps: tdeps });
  assert.strictEqual(w.calls.kc, 3, 'retried twice before it counts as failed');
  assert.strictEqual(r2.route.main.home, 'shared', 'eligible on its fresh measurement');
  assert(cand(r2.route, 'shared').main.eligible);
  let h = JSON.parse(fs.readFileSync(tickMod.healthFile(), 'utf8'));
  assert.strictEqual(h.perHome.shared.retryAt, NOW + MIN + 30 * 1000, 'first backoff 30 s');
  assert.strictEqual(h.perHome.shared.lastReadOkAt, NOW);
  assert.strictEqual(h.perHome.shared.lastReadError.what.includes('security timed out'), true);
  assert.strictEqual(h.perHome.zed.lastReadError, null);
  await tickMod.tick({ now: NOW + 2 * MIN, deps: tdeps });
  h = JSON.parse(fs.readFileSync(tickMod.healthFile(), 'utf8'));
  assert.strictEqual(h.perHome.shared.retryAt, NOW + 2 * MIN + 60 * 1000, 'then 1 min');
  await tickMod.tick({ now: NOW + 3 * MIN, deps: tdeps });
  await tickMod.tick({ now: NOW + 4 * MIN, deps: tdeps });
  h = JSON.parse(fs.readFileSync(tickMod.healthFile(), 'utf8'));
  assert.strictEqual(h.perHome.shared.retryAt, NOW + 4 * MIN + 5 * MIN, 'then 2 min, then 5 min');
  assert.strictEqual(JSON.parse(fs.readFileSync(tickMod.factsFile(), 'utf8')).homes.shared.loginState, 'ok', 'the cache keeps the last read that succeeded');
  fail = false;
  await tickMod.tick({ now: NOW + 5 * MIN, deps: tdeps });
  h = JSON.parse(fs.readFileSync(tickMod.healthFile(), 'utf8'));
  assert.deepStrictEqual([h.perHome.shared.lastReadError, h.perHome.shared.retryAt], [null, null], 'cleared by a good read');
  cleanState();
});

test('policy and cards given the same store never disagree', async () => {
  cleanState();
  const w = storeWorld(NOW);
  const tdeps = { accountsDeps: w.deps, home: w.h, config: {}, vaultSnapshot: { accounts: [], activeId: null }, liveHomes: new Set(), log: () => {}, policyLog: () => {} };
  const r = await tickMod.tick({ now: NOW, deps: tdeps });
  const cards = await accounts.collect({ now: NOW, deps: w.deps });
  const pv = tickMod.preview({ now: NOW, deps: { config: {}, vaultSnapshot: { accounts: [], activeId: null } } });
  for (const c of pv.candidates) {
    const card = cards.accounts.find((a) => a.key === c.accountKey);
    assert(card, `a card for ${c.home}`);
    const cw = card.windows.find((x) => x.kind === 'weekly_all');
    const cf = card.windows.find((x) => x.kind === 'weekly_scoped:fable');
    assert.strictEqual(cw.percent, c.weekly.percent, `${c.home} weekly`);
    assert.strictEqual(cw.provenance, 'measured');
    assert.strictEqual(cf.percent, c.fableWindow.percent, `${c.home} Fable`);
    const login = card.logins.find((l) => l.id === (c.home === 'shared' ? 'shared' : `env:${c.home}`));
    assert.strictEqual(login.state, c.loginState, `${c.home} login state`);
  }
  assert.deepStrictEqual([pv.main.home, pv.fable.home], [r.route.main.home, r.route.fable.home]);
  assert.deepStrictEqual([pv.main.home, pv.fable.home], ['shared', 'shared']);
  cleanState();
});

test('Fable candidates come from measured Fable windows, and a main:false home is a Fable destination', async () => {
  cleanState();
  const at = NOW - 2 * MIN;
  const pic = (officeFable) => ({
    accounts: [
      acct({ key: UU.office, email: 'office@example.com', logins: [{ id: 'shared', kind: 'shared' }], readings: [W('weekly_all', 1.2, T(20, 12), at, 'cofounder:shared'), W('weekly_scoped:fable', officeFable, T(20, 12), at, 'cofounder:shared')] }),
      acct({ key: UU.quds1, email: 'quds1@example.com', logins: [{ id: 'env:quds1', kind: 'env' }], readings: [W('weekly_all', 1.2, T(24, 23), at, 'cofounder:quds1')] }),
      acct({ key: UU.quds2, email: 'quds2@example.com', logins: [{ id: 'env:quds2', kind: 'env' }], readings: [W('weekly_all', 36.7, T(25, 21), at, 'cofounder:quds2'), W('weekly_scoped:fable', 47.6, T(25, 21), at, 'cofounder:quds2')] }),
    ],
  });
  const d = { config: LIVE_CONFIG, home: fakeHome, vaultSnapshot: LIVE_VAULT };
  let ins = await tickMod.inputs({ now: NOW, deps: Object.assign({ data: pic(0.9) }, d) });
  let r = policy.decide({ now: NOW, homes: ins.homes });
  assert.deepStrictEqual([r.main.home, r.fable.home, r.fable.rule], ['shared', 'shared', 'main_has_fable']);
  ins = await tickMod.inputs({ now: NOW, deps: Object.assign({ data: pic(100) }, d) });
  r = Object.assign(policy.decide({ now: NOW, homes: ins.homes }), { tickAt: NOW });
  assert.strictEqual(r.main.home, 'shared', 'main unchanged');
  assert.deepStrictEqual([r.fable.home, r.fable.rule], ['quds2', 'soonest_fable_reset'], 'quds1 has no measured Fable window, quds2 is main:false but a Fable destination');
  assert.strictEqual(cand(r, 'quds1').fable.reason, 'no_fable_reading');
  assert.strictEqual(cand(r, 'quds2').main.reasonText, 'מחוץ לסבב הכללי; משתתף רק כיעד לעבודה שצריכה Fable');
  const line = policy.explain(r).find((l) => l.trim().startsWith('quds2'));
  assert(line.includes('quds2') && line.includes('מחוץ לסבב הכללי; משתתף רק כיעד לעבודה שצריכה Fable'), line);
  assert.strictEqual(r.fable.fableWindow.percent, 47.6);
  cleanState();
});

test('the active vault entry is never parked', async () => {
  cleanState();
  const pic = livePicture(NOW);
  pic.accounts[0].logins[0].state = 'unknown'; // the shared read failed and nothing is cached
  pic.accounts[0].key = 'login:shared';
  pic.accounts[0].email = null;
  // Nothing read from the credential is known: the shared home's account stays unknown (never vault.activeId),
  // and the active slot, which cannot be told apart from it, is not parked.
  const ins0 = await tickMod.inputs({ now: NOW, deps: { data: pic, config: LIVE_CONFIG, home: fakeHome, vaultSnapshot: LIVE_VAULT, sharedLoginState: null } });
  assert(!ins0.parked.some((p) => p.vaultId === 'office'), JSON.stringify(ins0.parked));
  const sh0 = ins0.homes.find((h) => h.home === 'shared');
  assert.deepStrictEqual([sh0.accountKey, sh0.email], [null, null], 'no identity from a label');
  // shared-login.json read the credential before: that identity is the shared home's.
  const slState = { current: { accountUuid: UU.office, email: 'office@example.com', slot: 'office', at: NOW - H } };
  const ins = await tickMod.inputs({ now: NOW, deps: { data: pic, config: LIVE_CONFIG, home: fakeHome, vaultSnapshot: LIVE_VAULT, sharedLoginState: slState } });
  assert(!ins.parked.some((p) => p.vaultId === 'office'), JSON.stringify(ins.parked));
  const sh = ins.homes.find((h) => h.home === 'shared');
  assert.deepStrictEqual([sh.accountKey, sh.email, sh.factsSource], [UU.office, 'office@example.com', 'shared-login'], 'identity from the credential, cached in shared-login.json');
  assert.deepStrictEqual(ins.parked.map((p) => p.vaultId), ['charediblog', 'gmail-max']);
  // even when another vault entry has the same account as the active one, the active one is not parked
  const v2 = { activeId: 'office', accounts: LIVE_VAULT.accounts.concat([{ id: 'office-old', identity: { accountUuid: UU.office } }]) };
  const ins2 = await tickMod.inputs({ now: NOW, deps: { data: livePicture(NOW), config: LIVE_CONFIG, home: fakeHome, vaultSnapshot: v2 } });
  assert(!ins2.parked.some((p) => p.vaultId === 'office' || p.vaultId === 'office-old'), 'its account has a home');
  cleanState();
});

test('gathering failing for 30 minutes alerts once, about measuring', async () => {
  cleanState();
  const good = tickDeps(livePicture(NOW));
  await tickMod.tick({ now: NOW, deps: good.deps });
  const calls = [];
  const conf = Object.assign({}, LIVE_CONFIG, { policy: { alertCommand: ['/usr/bin/true', '--desk'] } });
  const bad = tickDeps({ accounts: [] }, { spawnAlert: (argv, text) => calls.push(argv.concat([text])), config: conf });
  for (const m of [5, 10, 20, 34]) await tickMod.tick({ now: NOW + m * MIN, deps: bad.deps });
  assert.strictEqual(calls.length, 0, 'not before 30 minutes of failing');
  await tickMod.tick({ now: NOW + 36 * MIN, deps: bad.deps });
  assert.strictEqual(calls.length, 1, 'once');
  assert(/המדידה נכשלת מאז/.test(calls[0][2]) && !/אין חשבון/.test(calls[0][2]), calls[0][2]);
  await tickMod.tick({ now: NOW + 41 * MIN, deps: bad.deps });
  assert.strictEqual(calls.length, 1, 'one per episode');
  const ok2 = tickDeps(livePicture(NOW + 46 * MIN), { spawnAlert: (argv, text) => calls.push(argv.concat([text])), config: conf });
  await tickMod.tick({ now: NOW + 46 * MIN, deps: ok2.deps });
  const h = JSON.parse(fs.readFileSync(tickMod.healthFile(), 'utf8'));
  assert.deepStrictEqual([h.alert, h.consecutiveFailures, h.failingSince], [null, 0, null], 'cleared on the first success');
  assert.strictEqual(calls.length, 1);
  cleanState();
});

test('the alert command starts detached, after route and health are written, and the tick does not wait for it', async () => {
  cleanState();
  const seen = [];
  const { deps } = tickDeps({ accounts: [acct({ key: UU.zed, email: 'z@example.com', logins: [{ id: 'env:zed', kind: 'env' }], readings: [W('weekly_all', 99.5, NOW + D, NOW - MIN, 'cofounder:zed')] })] }, {
    spawnAlert: (argv, text) => {
      seen.push({ route: fs.existsSync(tickMod.routeFile()), health: fs.existsSync(tickMod.healthFile()), text });
      return { started: true };
    },
    config: { policy: { alertCommand: ['/usr/bin/true'] } },
  });
  const r = await tickMod.tick({ now: NOW, deps });
  assert.strictEqual(seen.length, 1);
  assert.deepStrictEqual([seen[0].route, seen[0].health], [true, true]);
  assert(JSON.parse(readRouteRaw()).alert.notifiedAt === NOW, 'the stamp is in the written route');
  assert.deepStrictEqual(r.alerted, { started: true });
  cleanState();
});

// --- the feed path: a failed read is never a finding ---------------------------------------------------

test('an old feed that says keychain:false without keychain_error is unknown, not no_login', async () => {
  const base = { env: true, dir: path.join(fakeHome, '.claude-envs', 'quds1'), measured_at: NOW - MIN, windows: [], users: [] };
  const run = async (fields) => {
    const feed = { available: () => true, call: async (cmd) => (cmd === 'accounts' ? { ok: true, logins: [Object.assign({ name: 'quds1' }, base, fields)] } : { ok: true, results: [] }) };
    const data = await accounts.collect({ now: NOW, deps: { home: fakeHome, vault: { load: () => ({ accounts: [] }), readActiveId: () => null }, cofounder: feed, keychainRead: async () => null } });
    return data.accounts.flatMap((a) => a.logins).find((l) => l.id === 'env:quds1').state;
  };
  assert.strictEqual(await run({ keychain: false, account: null, token_expires_at: null, state: 'no_keychain' }), 'unknown', 'old feed: cannot tell');
  assert.strictEqual(await run({ account: null, token_expires_at: null, state: 'no_keychain' }), 'unknown', 'no keychain field: cannot tell');
  assert.strictEqual(await run({ keychain: null, keychain_error: 'security: timed out', account: null, token_expires_at: null }), 'unknown', 'the read failed');
  assert.strictEqual(await run({ keychain: false, keychain_error: 'locked', account: null, token_expires_at: null }), 'unknown', 'false with an error is a failure');
  assert.strictEqual(await run({ keychain: false, keychain_error: null, account: null, token_expires_at: null }), 'no_login', 'the new feed: a clean not-found');
  assert.strictEqual(await run({ keychain: true, account: UU.quds1, token_expires_at: null, has_refresh: false }), 'no_login', 'read fine, no tokens');
  assert.strictEqual(await run({ keychain: true, account: UU.quds1, token_expires_at: NOW + 4 * H, has_refresh: true, state: 'no_keychain' }), 'ok', "the store's old state word is history");
  assert.strictEqual(await run({ keychain: true, account: UU.quds1, token_expires_at: NOW + 4 * H, has_refresh: true, state: 'invalid_login' }), 'invalid', 'a 401/403 measurement stays definite');
});

test('every Keychain read failing in one tick, native and feed alike, moves nothing', async () => {
  cleanState();
  const h = path.join(tmp, 'allfail');
  for (const d of ['.claude/sessions', '.claude-envs/zed/sessions', '.claude-envs/yon/sessions']) fs.mkdirSync(path.join(h, d), { recursive: true });
  const yonSvc = accounts.envService(path.join(h, '.claude-envs', 'yon'));
  let failing = false;
  const goodLogin = (name, uuid) => ({ name, env: name !== 'shared', dir: name === 'shared' ? path.join(h, '.claude') : path.join(h, '.claude-envs', name), keychain: true, account: uuid, label: `${name}@example.com`, state: 'ok', measured_at: NOW - 2 * MIN, windows_measured_at: NOW - 2 * MIN, token_expires_at: NOW + 4 * H, has_refresh: true, windows: [], users: [] });
  const badLogin = (name) => ({ name, env: name !== 'shared', dir: name === 'shared' ? path.join(h, '.claude') : path.join(h, '.claude-envs', name), keychain: null, keychain_error: 'security: timed out', account: null, label: null, state: 'no_keychain', measured_at: NOW - 2 * MIN, token_expires_at: null, has_refresh: false, windows: [], users: [] });
  const feed = { available: () => true, call: async (cmd) => (cmd === 'accounts' ? { ok: true, logins: failing ? [badLogin('shared'), badLogin('zed')] : [goodLogin('shared', UU.office), goodLogin('zed', UU.zed)] } : { ok: true, results: [] }) };
  const yonBlob = JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-oat01-YON', refreshToken: 'sk-ant-ort01-YON', expiresAt: NOW + 5 * H, accountUuid: UU.yon } });
  const adeps = {
    home: h,
    vault: { load: () => ({ accounts: [] }), readActiveId: () => null },
    cofounder: feed,
    keychainRead: async (svc) => {
      if (failing) throw new Error('security timed out');
      return svc === yonSvc ? yonBlob : null;
    },
    fetch: async () => ({ status: 500, json: async () => ({}) }),
    fetchProfile: async () => null,
  };
  const ud = path.join(stateDir, 'usage');
  fs.mkdirSync(ud, { recursive: true });
  const put = (key, list) => fs.writeFileSync(path.join(ud, `${key}.json`), JSON.stringify({ key, readings: list, lastMeasure: { at: NOW - 2 * MIN, state: 'ok', via: 'x' } }));
  put(UU.office, [W('weekly_all', 1.2, T(20, 12), NOW - 2 * MIN, 'cofounder:shared'), W('weekly_scoped:fable', 0.9, T(20, 12), NOW - 2 * MIN, 'cofounder:shared')]);
  put(UU.zed, [W('weekly_all', 0, T(21, 21), NOW - 2 * MIN, 'cofounder:zed')]);
  put(UU.yon, [W('weekly_all', 5, T(22, 9), NOW - 2 * MIN, 'env:yon (Keychain)')]);
  const calls = [];
  const logs = [];
  const tdeps = { accountsDeps: adeps, home: h, config: { policy: { alertCommand: ['/usr/bin/true'] } }, vaultSnapshot: { accounts: [], activeId: null }, liveHomes: new Set(), log: (l) => logs.push(l), policyLog: () => {}, spawnAlert: (...a) => calls.push(a) };
  const r1 = await tickMod.tick({ now: NOW, deps: tdeps });
  assert.strictEqual(r1.route.main.home, 'shared');
  assert.deepStrictEqual(r1.route.candidates.map((c) => [c.home, c.loginState]), [['shared', 'ok'], ['yon', 'ok'], ['zed', 'ok']]);
  const factsBefore = fs.readFileSync(tickMod.factsFile(), 'utf8');
  const linesBefore = logs.length;

  failing = true;
  const r2 = await tickMod.tick({ now: NOW + 5 * MIN, deps: tdeps });
  assert.strictEqual(r2.gathered, true, 'the logins came back, only their reads failed');
  const onDisk = JSON.parse(fs.readFileSync(tickMod.routeFile(), 'utf8'));
  assert.strictEqual(onDisk.main.home, 'shared', 'main unchanged');
  assert.strictEqual(onDisk.fable.home, 'shared');
  assert(onDisk.candidates.every((c) => c.main.eligible || c.main.reason === null), JSON.stringify(onDisk.candidates.map((c) => c.main)));
  assert.deepStrictEqual(onDisk.candidates.map((c) => [c.home, c.loginState]), [['shared', 'ok'], ['yon', 'ok'], ['zed', 'ok']], 'cached states, not invented ones');
  assert.strictEqual(onDisk.alert, null);
  assert.strictEqual(calls.length, 0, 'no alert');
  assert.strictEqual(fs.readFileSync(tickMod.factsFile(), 'utf8'), factsBefore, 'facts cache byte for byte unchanged');
  assert(!logs.slice(linesBefore).some((l) => /^policy: main/.test(l)), 'no switch line: ' + logs.slice(linesBefore).join(' / '));
  const hl = JSON.parse(fs.readFileSync(tickMod.healthFile(), 'utf8'));
  for (const n of ['shared', 'zed', 'yon']) assert(hl.perHome[n].lastReadError && hl.perHome[n].retryAt, `${n} failure recorded`);
  assert(/COFOUNDER לא הצליח לקרוא את ה-Keychain/.test(hl.perHome.zed.lastReadError.what));
  cleanState();
});

test('a definite negative needs two reads 30 s apart while the home has a fresh measurement', () => {
  const prev = { homes: { q: { loginId: 'env:q', accountKey: UU.quds1, email: 'q@example.com', loginState: 'ok', readAt: NOW - 5 * MIN } } };
  const neg = (at) => ({ facts: { q: { loginId: 'env:q', accountKey: null, email: null, loginState: 'no_login', readAt: at } }, failed: {} });
  const f1 = tickMod.mergeFacts(prev, neg(NOW), { now: NOW, hasFresh: () => true });
  assert.strictEqual(f1.homes.q.loginState, 'ok', 'one read is not enough');
  assert.deepStrictEqual(f1.homes.q.pendingNegative, { state: 'no_login', firstSeenAt: NOW });
  const f2 = tickMod.mergeFacts(f1, neg(NOW + 10 * 1000), { now: NOW + 10 * 1000, hasFresh: () => true });
  assert.strictEqual(f2.homes.q.loginState, 'ok', 'not 30 s apart yet');
  assert.strictEqual(f2.homes.q.pendingNegative.firstSeenAt, NOW);
  const f3 = tickMod.mergeFacts(f2, neg(NOW + 31 * 1000), { now: NOW + 31 * 1000, hasFresh: () => true });
  assert.strictEqual(f3.homes.q.loginState, 'no_login', 'confirmed');
  assert(!f3.homes.q.pendingNegative);
  const okAgain = tickMod.mergeFacts(f1, { facts: { q: Object.assign({}, prev.homes.q, { readAt: NOW + MIN }) }, failed: {} }, { now: NOW + MIN, hasFresh: () => true });
  assert(!okAgain.homes.q.pendingNegative && okAgain.homes.q.loginState === 'ok', 'a good read in between clears it');
  const nofresh = tickMod.mergeFacts(prev, neg(NOW), { now: NOW, hasFresh: () => false });
  assert.strictEqual(nofresh.homes.q.loginState, 'no_login', 'no fresh measurement: taken at once');
  const inv = tickMod.mergeFacts(prev, { facts: { q: Object.assign({}, prev.homes.q, { loginState: 'invalid' }) }, failed: {} }, { now: NOW, hasFresh: () => true });
  assert.strictEqual(inv.homes.q.loginState, 'invalid', 'a 401/403 is immediate');
});

test('a move of main for a failure waits one tick; the owner\'s reasons move at once', () => {
  const homes = (o) => [home('shared', Object.assign({ weekly: rd(1, T(20, 12)) }, o)), home('g', { weekly: rd(0, T(21, 21)) })];
  const r0 = Object.assign(policy.decide({ now: NOW, homes: homes({}) }), { tickAt: NOW });
  assert.strictEqual(r0.main.home, 'shared');
  const t1 = NOW + 5 * MIN;
  const r1 = tickMod.holdSwitch(r0, policy.decide({ now: t1, prev: r0, homes: homes({ loginState: 'no_login' }) }), t1);
  assert.strictEqual(r1.main.home, 'shared', 'kept for this tick');
  assert.deepStrictEqual(r1.pendingSwitch, { to: 'g', reason: 'no_login', firstSeenAt: t1 });
  assert.strictEqual(policy.logLine(r0, Object.assign(r1, { tickAt: t1 })), null, 'no switch line');
  const t2 = t1 + 5 * MIN;
  const r2 = tickMod.holdSwitch(r1, policy.decide({ now: t2, prev: r1, homes: homes({ loginState: 'no_login' }) }), t2);
  assert.strictEqual(r2.main.home, 'g', 'the same on the next tick: it moves');
  assert(!r2.pendingSwitch);
  // the condition went away: no move, no pending
  const r1b = tickMod.holdSwitch(r1, policy.decide({ now: t2, prev: r1, homes: homes({}) }), t2);
  assert.strictEqual(r1b.main.home, 'shared');
  assert(!r1b.pendingSwitch);
  // no fresh measurement of the previous main: at once
  const rn = tickMod.holdSwitch(r0, policy.decide({ now: t1, prev: r0, homes: [home('shared', { loginState: 'invalid' }), home('g', { weekly: rd(0, T(21, 21)) })] }), t1);
  assert.strictEqual(rn.main.home, 'g');
  // the owner's reasons: floor, five_hour, login_ending, a passed reset
  for (const o of [{ weekly: rd(99.5, T(20, 12)) }, { fiveHour: rd(100, NOW + H) }, { loginExpiresAt: t1 + 2 * H }]) {
    const r = tickMod.holdSwitch(r0, policy.decide({ now: t1, prev: r0, homes: homes(o) }), t1);
    assert.strictEqual(r.main.home, 'g', JSON.stringify(o));
    assert(!r.pendingSwitch);
  }
  const after = T(20, 12, 5);
  const rr = tickMod.holdSwitch(r0, policy.decide({ now: after, prev: r0, homes: [home('shared', { weekly: rd(0, T(27, 12), after - MIN) }), home('g', { weekly: rd(0, T(21, 21), after - MIN) })] }), after);
  assert.strictEqual(rr.main.home, 'g', 'reset passed: immediate');
});

// --- launchd plist ---------------------------------------------------------------------------------------

test('the policy plist: node, bin, policy tick; every 300 s and at load; no KeepAlive', () => {
  const x = service.plistXml({ nodePath: '/opt/homebrew/bin/node', binPath: '/repo/bin/claude-switch.js', home: '/Users/u', log: '/s/policy.log' });
  assert(x.includes('<string>com.claude-switch.policy</string>'));
  assert(/<array>\s*<string>\/opt\/homebrew\/bin\/node<\/string>\s*<string>\/repo\/bin\/claude-switch.js<\/string>\s*<string>policy<\/string>\s*<string>tick<\/string>\s*<\/array>/.test(x));
  assert(/<key>StartInterval<\/key>\s*<integer>300<\/integer>/.test(x));
  assert(/<key>RunAtLoad<\/key>\s*<true\/>/.test(x));
  assert(/<key>ProcessType<\/key>\s*<string>Interactive<\/string>/.test(x), 'Interactive: Standard and Background starve under load');
  assert(!x.includes('Background'));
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
              { name: 'quds1', env: true, dir: path.join(fakeHome, '.claude-envs', 'quds1'), account: UU.quds1, state: 'ok', keychain: true, token_expires_at: NOW + 4 * H, login_expires_at: NOW + 5 * H, has_refresh: true, measured_at: NOW - MIN, windows: [{ kind: 'weekly_all', percent: 1.2, resets_at: T(24, 23) }], users: [] },
              { name: 'quds2', env: true, dir: path.join(fakeHome, '.claude-envs', 'quds2'), account: UU.quds2, state: 'ok', keychain: true, token_expires_at: NOW + 4 * H, has_refresh: true, measured_at: NOW - MIN, windows: [{ kind: 'weekly_all', percent: 26, resets_at: T(25, 21) }], users: [] },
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

// --- accounts, not homes, are the candidates; the shared home is the account its credential holds ---

test('two homes holding one account are one candidate: the previous main home is kept, next.then is another account', () => {
  const homes = [
    home('shared', { accountKey: UU.gmail, email: 'gmail@example.com', loginExpiresAt: NOW + 10 * D, weekly: rd(5, T(21, 21)), fableWindow: rd(5, T(21, 21)) }),
    home('gmail-max', { accountKey: UU.gmail, email: 'gmail@example.com', loginExpiresAt: NOW + 20 * D, weekly: rd(5, T(21, 21)), fableWindow: rd(5, T(21, 21)) }),
    home('quds1', { accountKey: UU.quds1, email: 'quds1@example.com', weekly: rd(10, T(24, 23)), fableWindow: rd(3, T(24, 23)) }),
  ];
  const r0 = policy.decide({ now: NOW, homes });
  assert.strictEqual(r0.candidates.length, 2, 'one candidate per account: ' + r0.candidates.map((c) => c.home).join(','));
  assert.strictEqual(r0.main.home, 'gmail-max', 'no previous main: the home whose login ends latest');
  assert.deepStrictEqual(cand(r0, 'gmail-max').sameAccount, ['shared']);
  const prev = { v: 1, decidedAt: NOW - H, main: { home: 'shared', accountKey: UU.gmail, email: 'gmail@example.com', since: NOW - H }, fable: null };
  const r = policy.decide({ now: NOW, homes, prev });
  assert.strictEqual(r.main.home, 'shared', 'the previous main home is kept');
  assert.deepStrictEqual(cand(r, 'shared').sameAccount, ['gmail-max']);
  assert(!cand(r, 'gmail-max'), 'the other home of that account is not a candidate of its own');
  assert(r.next && r.next.then, 'a next account');
  assert.strictEqual(r.next.then.home, 'quds1');
  assert.notStrictEqual(r.next.then.email, r.main.email, 'next.then is never the account of main');
  // the latest-login rule yields to a home whose login is gone
  const dead = homes.map((h) => (h.home === 'gmail-max' ? Object.assign({}, h, { loginState: 'invalid' }) : h));
  assert.strictEqual(policy.decide({ now: NOW, homes: dead }).main.home, 'shared', 'a home with a dead login does not represent the account');
  // no previous main and no login end: the shared home
  const noEnds = homes.map((h) => Object.assign({}, h, { loginExpiresAt: null }));
  assert.strictEqual(policy.decide({ now: NOW, homes: noEnds }).main.home, 'shared');
});

test("the shared home's account in the route and in the log line is its credential's, never vault.activeId's", async () => {
  cleanState();
  const at = NOW - 3 * MIN;
  const data = {
    cofounder: { available: true, error: null },
    accounts: [
      // the shared read failed this tick: its account is the one shared-login.json read from the credential
      acct({ key: 'login:shared', email: null, logins: [{ id: 'shared', kind: 'shared', state: 'unknown' }] }),
      acct({ key: UU.gmail, email: 'gmail@example.com', logins: [{ id: 'env:gmail-max', kind: 'env' }], readings: [W('weekly_all', 5, T(21, 21), at, 'cofounder:gmail-max'), W('weekly_scoped:fable', 5, T(21, 21), at, 'cofounder:gmail-max')] }),
      acct({ key: UU.office, email: 'office@example.com', logins: [{ id: 'vault:office', kind: 'vault' }], readings: [W('weekly_all', 1, T(20, 12), at, 'vault:office'), W('weekly_scoped:fable', 1, T(20, 12), at, 'vault:office')] }),
      acct({ key: UU.quds1, email: 'quds1@example.com', logins: [{ id: 'env:quds1', kind: 'env' }], readings: [W('weekly_all', 10, T(24, 23), at, 'cofounder:quds1'), W('weekly_scoped:fable', 3, T(24, 23), at, 'cofounder:quds1')] }),
    ],
  };
  // vault.activeId still names office, whose stored identity is office's
  const vaultSnapshot = { activeId: 'office', accounts: [{ id: 'office', identity: { accountUuid: UU.office, emailAddress: 'office@example.com' } }] };
  const sharedLoginState = { current: { accountUuid: UU.gmail, email: 'gmail@example.com', slot: 'gmail-max', at: NOW - 10 * MIN } };
  const ins = await tickMod.inputs({ now: NOW, deps: { data, config: {}, home: fakeHome, vaultSnapshot, sharedLoginState } });
  const sh = ins.homes.find((h) => h.home === 'shared');
  assert.deepStrictEqual([sh.accountKey, sh.email], [UU.gmail, 'gmail@example.com']);
  const prev = { v: 1, tickAt: NOW - 5 * MIN, decidedAt: NOW - H, main: { home: 'quds1', accountKey: UU.quds1, email: 'quds1@example.com', since: NOW - H }, fable: null };
  const r = Object.assign(policy.decide({ now: NOW, homes: ins.homes, parked: ins.parked, prev }), { tickAt: NOW });
  assert.strictEqual(r.main.home, 'shared');
  assert.strictEqual(r.main.email, 'gmail@example.com', 'the route names the real account');
  assert.strictEqual(r.main.accountKey, UU.gmail);
  assert.deepStrictEqual(cand(r, 'shared').sameAccount, ['gmail-max']);
  const line = policy.logLine(prev, r);
  assert(/shared\(gmail@example\.com\)/.test(line) && !/office@example\.com/.test(line.split(' ; ')[0].split(' | ')[0]), line);
  assert(!r.parked.some((p) => p.vaultId === 'office' && p.accountKey === UU.gmail));
  assert.strictEqual(r.next.then.home, 'quds1', 'next.then is another account');
});

test('a vault-only account with no living login is parked with a reason the panel shows', async () => {
  const data = livePicture(NOW);
  const v = { activeId: 'office', accounts: LIVE_VAULT.accounts.map((a) => Object.assign({}, a, a.id === 'gmail-max' ? { credentials: JSON.stringify({ claudeAiOauth: { accessToken: 'a', refreshToken: 'r', expiresAt: NOW + H } }) } : { invalidSince: NOW - D })) };
  const ins = await tickMod.inputs({ now: NOW, deps: { data, config: LIVE_CONFIG, home: fakeHome, vaultSnapshot: v, sharedLoginState: null } });
  const ch = ins.parked.find((p) => p.vaultId === 'charediblog');
  assert.deepStrictEqual([ch.reason, ch.reasonText], ['no_live_login', 'אין כניסה חיה; נדרש login']);
  assert.strictEqual(ch.renewCommand, 'claude-switch login charediblog', 'the renewal command, as its own field');
  assert(!/claude-switch login/.test(ch.why), 'not inside the sentence');
  // once `claude-switch login charediblog` gave the account a home that holds it, it is a candidate, not parked
  const data2 = livePicture(NOW);
  data2.accounts.find((a) => a.key === UU.chared).logins.push({ id: 'env:charediblog', kind: 'env', source: 'native', state: 'ok', label: 'charediblog', loginExpiresAt: null, accessExpiresAt: null });
  data2.accounts.find((a) => a.key === UU.chared).homeLogins = [{ id: 'env:charediblog', source: 'native', feedName: 'charediblog', dir: path.join(fakeHome, '.claude-envs', 'charediblog'), hasRefresh: true }];
  const v2 = { activeId: 'office', accounts: v.accounts.map((a) => (a.id === 'charediblog' ? Object.assign({}, a, { livesInHome: { home: 'charediblog', at: NOW } }) : a)) };
  const ins2 = await tickMod.inputs({ now: NOW, deps: { data: data2, config: LIVE_CONFIG, home: fakeHome, vaultSnapshot: v2, sharedLoginState: null, facts: { v: 1, homes: {} } } });
  assert(!ins2.parked.some((p) => p.vaultId === 'charediblog'), 'no longer parked');
  const r2 = policy.decide({ now: NOW, homes: ins2.homes, parked: ins2.parked });
  assert(cand(r2, 'charediblog') && cand(r2, 'charediblog').accountKey === UU.chared, 'a candidate through its home');
  const gm = ins.parked.find((p) => p.vaultId === 'gmail-max');
  assert.deepStrictEqual([gm.reason, gm.reasonText], ['no_home', null]);
  assert(/home add gmail-max/.test(gm.why));
  assert.strictEqual(gm.renewCommand, null);
});

test('the tick reconciles the shared login first, bounded; its outcome is in the line and in policy-health.json; a failure never blocks the tick', async () => {
  cleanState();
  const order = [];
  const data = livePicture(NOW);
  const fake = { reconcile: async () => (order.push('shared'), { action: 'followed-outside-login' }) };
  const { deps } = tickDeps(() => (order.push('collect'), data), { sharedLogin: fake });
  delete deps.policyLog;
  const r = await tickMod.tick({ now: NOW, deps });
  assert.deepStrictEqual(order.slice(0, 2), ['shared', 'collect'], 'before gathering');
  assert(typeof r.stages.shared === 'number');
  assert(/ shared=\d+ /.test(r.line) && /\| sharedLogin=followed-outside-login \|/.test(r.line), r.line);
  assert.strictEqual(JSON.parse(fs.readFileSync(tickMod.healthFile(), 'utf8')).sharedLogin.action, 'followed-outside-login');
  // a throwing or hanging reconcile: the tick still decides and writes the route
  cleanState();
  const bad = tickDeps(data, { sharedLogin: { reconcile: async () => { throw new Error('boom'); } } });
  const r2 = await tickMod.tick({ now: NOW, deps: bad.deps });
  assert(r2.wrote && r2.route.main, 'route written');
  assert(/sharedLogin=failed/.test(r2.line));
  cleanState();
  const hang = tickDeps(data, { sharedLogin: { reconcile: () => new Promise(() => {}) }, config: Object.assign({}, LIVE_CONFIG, { policy: { tickDeadlineMs: 300 } }) });
  const r3 = await tickMod.tick({ now: NOW, deps: hang.deps });
  assert(r3.wrote, 'route written after the stage deadline');
  assert(r3.timedOut.includes('shared') && /sharedLogin=timed-out/.test(r3.line), r3.line);
  // a dry run never reconciles (it writes nothing)
  let called = 0;
  const dry = tickDeps(data, { sharedLogin: { reconcile: async () => (called++, { action: 'none' }) } });
  await tickMod.tick({ now: NOW, dryRun: true, deps: dry.deps });
  assert.strictEqual(called, 0);
  cleanState();
});

test('the tick hands the route it wrote to the rescue, last; a dry run and a code-called tick never rescue', async () => {
  cleanState();
  const seen = [];
  const { deps } = tickDeps(livePicture(NOW), { rescue: async (route) => (seen.push(route), { checked: 2, stuck: [{ pane: 'a' }], moved: [{ pane: 'a', newPane: 'b', to: 'gmail-max' }], skipped: [], errors: [] }) });
  const r = await tickMod.tick({ now: NOW, deps });
  assert.strictEqual(seen.length, 1);
  assert.strictEqual(seen[0].main.home, r.route.main.home);
  assert(/rescue=1 stuck, 1 moved \(a->b@gmail-max\)/.test(r.line), r.line);
  await tickMod.tick({ now: NOW, dryRun: true, deps });
  assert.strictEqual(seen.length, 1, 'a dry run does not rescue');
  const off = tickDeps(livePicture(NOW), { rescue: async () => { throw new Error('must not run'); }, config: Object.assign({}, LIVE_CONFIG, { policy: Object.assign({}, LIVE_CONFIG.policy || {}, { rescue: false }) }) });
  const r2 = await tickMod.tick({ now: NOW, deps: off.deps });
  assert(!r2.rescue, 'policy.rescue false turns it off');
  const plain = tickDeps(livePicture(NOW));
  const r3 = await tickMod.tick({ now: NOW, deps: plain.deps });
  assert.strictEqual(r3.stages.rescue, undefined, 'no deps.rescue, no rescue');
  cleanState();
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
