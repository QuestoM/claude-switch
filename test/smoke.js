'use strict';

/**
 * Self-contained smoke test. Runs in an isolated CLAUDE_SWITCH_DIR and (on
 * macOS) exercises a keychain round-trip against a THROWAWAY service name, so
 * it never touches your real Claude Code credentials.
 *
 *   node test/smoke.js
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

// Isolate state before requiring any src module.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-switch-test-'));
process.env.CLAUDE_SWITCH_DIR = tmp;

const vault = require('../src/vault');
const detect = require('../src/detect');

let passed = 0;
function ok(name) {
  passed++;
  process.stdout.write(`  ✓ ${name}\n`);
}

// --- vault scheduler --------------------------------------------------------
(function schedulerTests() {
  const now = 1_000_000_000_000;
  const v = vault.emptyVault();
  vault.upsertAccount(v, 'A', { credentials: '{}', exhaustedUntil: null });
  vault.upsertAccount(v, 'B', { credentials: '{}', exhaustedUntil: null });
  vault.upsertAccount(v, 'C', { credentials: '{}', exhaustedUntil: null });
  vault.upsertAccount(v, 'D', { credentials: '{}', exhaustedUntil: null });
  v.activeId = 'A';

  // A exhausted (frees in 3h). Next should NOT be A; among B/C/D pick one available.
  const a = vault.getAccount(v, 'A');
  a.exhaustedUntil = now + 3 * 3600_000;
  const n1 = vault.pickNext(v, { excludeId: 'A', now });
  assert(n1 && n1.id !== 'A', 'picks a non-A available account');
  ok('exhausted A → routes away from A');

  // Now B active and exhausted an hour later; A still recovering → must pick C or D, not A.
  v.activeId = 'B';
  vault.getAccount(v, 'B').exhaustedUntil = now + 3600_000 + 3 * 3600_000;
  const n2 = vault.pickNext(v, { excludeId: 'B', now: now + 3600_000 });
  assert(n2 && n2.id !== 'A' && n2.id !== 'B', 'does not return to still-recovering A');
  ok('B exhausted while A recovering → picks C/D, never A');

  // All exhausted → pickNext null; soonestFree returns the earliest reset.
  for (const id of ['A', 'B', 'C', 'D']) vault.getAccount(v, id).exhaustedUntil = now + (id === 'C' ? 1000 : 9_000_000);
  const n3 = vault.pickNext(v, { excludeId: 'A', now });
  assert(n3 === null, 'no account available → null');
  const soon = vault.soonestFree(v, { excludeId: 'A', now });
  assert(soon === now + 1000, 'soonestFree returns earliest window (C)');
  ok('all exhausted → null + soonestFree = earliest');

  // soonest-freeing fallback: when all are exhausted, park on the one that
  // frees first (excluding the current account).
  const v3 = vault.emptyVault();
  vault.upsertAccount(v3, 'A', { credentials: '{}', exhaustedUntil: now + 6 * 3600_000 }); // frees late
  vault.upsertAccount(v3, 'B', { credentials: '{}', exhaustedUntil: now + 1 * 3600_000 }); // frees first
  vault.upsertAccount(v3, 'C', { credentials: '{}', exhaustedUntil: now + 3 * 3600_000 });
  v3.activeId = 'A';
  assert(vault.pickNext(v3, { excludeId: 'A', now }) === null, 'all exhausted → no available pick');
  const soonest = vault.soonestAccount(v3, { excludeId: 'A', now });
  assert(soonest && soonest.id === 'B', 'soonestAccount returns the earliest-freeing account');
  // From C (frees at +3h), the soonest OTHER is still B (+1h).
  assert(vault.soonestAccount(v3, { excludeId: 'C', now }).id === 'B', 'soonest excludes the given id');
  assert(vault.readActiveId() === null || typeof vault.readActiveId() === 'string', 'readActiveId returns a string or null');
  vault.save(v3);
  assert(vault.readActiveId() === 'A', 'vault.save writes the active-id pointer for O(1) reads');
  ok('soonestAccount parks on the earliest-freeing account when none are free');

  // earliest-freed preference: the one freed longest ago wins.
  const v2 = vault.emptyVault();
  vault.upsertAccount(v2, 'X', { credentials: '{}', exhaustedUntil: now - 10_000 }); // freed 10s ago
  vault.upsertAccount(v2, 'Y', { credentials: '{}', exhaustedUntil: now - 1000 }); // freed 1s ago
  v2.activeId = 'Z';
  const pick = vault.pickNext(v2, { excludeId: 'Z', now, policy: 'earliest-freed' });
  assert(pick.id === 'X', 'earliest-freed picks the longest-idle window');
  ok('earliest-freed policy prefers longest-idle');
})();

// --- detect: rate-state evaluation -----------------------------------------
(function detectTests() {
  const under = detect.evaluateRateState({ five_hour: { used_percentage: 40, resets_at: 2 } });
  assert(under.exhausted === false, '40% is under threshold');
  ok('rate state under threshold → not exhausted');

  const over = detect.evaluateRateState({
    five_hour: { used_percentage: 99, resets_at: 2_000_000 },
  });
  assert(over.exhausted === true, '99% is over threshold');
  assert(over.resetsAtMs === 2_000_000_000, 'resets_at seconds → ms');
  ok('rate state over threshold → exhausted + resets_at→ms');

  const none = detect.evaluateRateState({});
  assert(none.exhausted === false && none.resetsAtMs === null, 'absent data is safe');
  ok('absent rate data → safe no-op');

  // Weekly cap is binding even when the 5-hour window looks fine.
  const weekly = detect.evaluateRateState({
    five_hour: { used_percentage: 20, resets_at: 1000 }, // plenty of 5h left
    seven_day: { used_percentage: 99, resets_at: 500000 }, // but weekly maxed
  });
  assert(weekly.exhausted === true, 'weekly-maxed account is exhausted');
  assert(weekly.reason === 'seven_day', 'reason is the weekly window');
  assert(weekly.resetsAtMs === 500000 * 1000, 'frees at the weekly reset (days out)');
  ok('weekly maxed but 5h fine → exhausted until weekly resets');

  // Both windows blocking → usable only when the LATER one resets.
  const both = detect.evaluateRateState({
    five_hour: { used_percentage: 100, resets_at: 1000 },
    seven_day: { used_percentage: 100, resets_at: 900000 },
  });
  assert(both.resetsAtMs === 900000 * 1000, 'both blocking → wait for the later reset');
  ok('both windows blocking → resets at the later of the two');

  // text fallback clock parse
  const t = detect.parseClock('3:00pm');
  assert(typeof t === 'number' && t > Date.now() - 86400000, 'clock parses to a timestamp');
  ok('text fallback: parseClock works');
})();

// --- keychain round-trip (macOS only) --------------------------------------
(function keychainTest() {
  if (process.platform !== 'darwin') {
    ok('keychain round-trip (skipped: not macOS)');
    return;
  }
  const svc = `claude-switch-smoke-${process.pid}`;
  const acct = process.env.USER || os.userInfo().username;
  const blob = JSON.stringify({ claudeAiOauth: { refreshToken: 'x'.repeat(3000) } });
  try {
    execFileSync('security', ['add-generic-password', '-U', '-a', acct, '-s', svc, '-w', blob]);
    const got = execFileSync('security', ['find-generic-password', '-a', acct, '-w', '-s', svc], {
      encoding: 'utf8',
    }).replace(/\n$/, '');
    assert(got === blob, 'keychain read-back matches write (3KB blob)');
    ok('keychain 3KB round-trip byte-for-byte');
  } finally {
    try {
      execFileSync('security', ['delete-generic-password', '-a', acct, '-s', svc]);
    } catch (_) {}
  }
})();

// --- service: fresh-sample filtering ---------------------------------------
(function freshSamplesTest() {
  const service = require('../src/service');
  const rateDir = require('../src/config').rateDir || path.join(tmp, 'rate');
  fs.mkdirSync(rateDir, { recursive: true });
  const now = Date.now();
  fs.writeFileSync(
    path.join(rateDir, 'fresh.json'),
    JSON.stringify({ ts: now - 3000, session_id: 'fresh' })
  );
  fs.writeFileSync(
    path.join(rateDir, 'stale.json'),
    JSON.stringify({ ts: now - 120000, session_id: 'stale' })
  );
  const samples = fs
    .readdirSync(rateDir)
    .filter((n) => n.endsWith('.json'))
    .map((n) => JSON.parse(fs.readFileSync(path.join(rateDir, n), 'utf8')));
  const cfgLike = { sampleFreshMs: 30000, swapDebounceMs: 20000 };
  const fresh = service.freshSamples(samples, now, cfgLike, 0);
  assert(fresh.length === 1 && fresh[0].session_id === 'fresh', 'keeps only the fresh sample');
  ok('service.freshSamples keeps only the fresh sample');
})();

// --- notify: ps parsing -----------------------------------------------------
(function parseTargetsTest() {
  const notify = require('../src/notify');
  const psOutput = [
    '  4001 ttys004 /opt/homebrew/bin/claude',
    '  4002 ttys005 claude --bg-spare',
    '  4003 ttys006 claude daemon run',
    '  4004 ??      node /x/bin/claude-switch.js statusline',
    '  4005 ttys007 /usr/local/bin/claude --continue',
  ].join('\n');
  const targets = notify.parseTargets(psOutput, { excludePids: [4005] });
  assert(targets.length === 1, 'only the real interactive claude row survives');
  assert(targets[0].pid === 4001 && targets[0].tty === 'ttys004', 'correct target row kept');
  ok('notify.parseTargets filters bg/daemon/no-tty/excluded rows');
})();

// --- service: launchd plist rendering --------------------------------------
(function renderPlistTest() {
  const service = require('../src/service');
  const xml = service.renderPlist({
    execPath: '/usr/local/bin/node',
    binPath: '/x/bin/claude-switch.js',
    uid: 501,
    home: '/Users/x',
    logFile: '/Users/x/.claude-switch/service.log',
  });
  assert(xml.includes('com.claude-switch.watch'), 'contains the Label');
  assert(xml.includes('/usr/local/bin/node'), 'contains the node exec path');
  assert(xml.includes('/x/bin/claude-switch.js'), 'contains the bin path');
  assert(xml.includes('KeepAlive'), 'contains KeepAlive');
  assert(xml.includes('/Users/x/.claude-switch/service.log'), 'contains the log path');
  ok('service.renderPlist emits a valid-looking launchd agent plist');
})();

// --- notify: AppleScript escaping ------------------------------------------
(function escapeTest() {
  const notify = require('../src/notify');
  const out = notify.escapeAppleScript('say "hi" \\ ok');
  assert(out.includes('\\"'), 'double quotes are escaped');
  assert(out.includes('\\\\'), 'backslashes are escaped');
  ok('notify.escapeAppleScript escapes quotes and backslashes');
})();

// --- predict: burn rate + projection ----------------------------------------
(function predictTests() {
  const predict = require('../src/predict');
  const t0 = 1_700_000_000_000;
  const H = predict.HOUR_MS;
  // Linear 10%/hour burn: 20% at t0, 30% an hour later, 40% two hours later.
  const series = [
    { ts: t0, pct: 20 },
    { ts: t0 + H, pct: 30 },
    { ts: t0 + 2 * H, pct: 40 },
  ];
  const br = predict.burnRate(series, { windowMs: 6 * H, now: t0 + 2 * H });
  assert(Math.abs(br.burnPctPerHour - 10) < 1e-6, 'burn rate is 10%/hour');
  const capAt = predict.timeToPct(series, 100, { windowMs: 6 * H, now: t0 + 2 * H });
  // From 40% at +2h, at 10%/h → 100% is 6h after the latest sample.
  assert(Math.abs(capAt - (t0 + 8 * H)) < 1000, 'projects 100% six hours after last sample');

  const proj = predict.project(series, { now: t0 + 2 * H, windowMs: 6 * H, minSpanMs: H });
  assert(proj.confident, 'three points over two hours is confident');
  assert(Math.abs(proj.remainingPct - 60) < 1e-6, 'remaining is 60%');

  // A window reset (usage drops) must not yield a negative burn / bogus ETA.
  const reset = predict.burnRate([{ ts: t0, pct: 90 }, { ts: t0 + H, pct: 5 }], { now: t0 + H });
  assert(reset.burnPctPerHour === 0, 'declining usage clamps burn to 0');
  assert(predict.timeToPct([{ ts: t0, pct: 90 }, { ts: t0 + H, pct: 5 }], 100, { now: t0 + H }) === null, 'flat/declining never reaches cap');

  assert(predict.burnRate([{ ts: t0, pct: 50 }]) === null, 'one point is not enough');
  ok('predict: burn rate, projection, reset-safety, confidence gating');
})();

// --- detect.decideSwitch: hard / proactive / predicted ----------------------
(function decideTests() {
  const now = 1_700_000_000_000;
  const H = require('../src/predict').HOUR_MS;

  // Below every threshold, no history → no switch.
  const idle = detect.decideSwitch({ five_hour: { used_percentage: 40, resets_at: now / 1000 } }, null, now);
  assert(idle.switch === false, '40% with no trend does not switch');

  // Proactive floor at 90%.
  const pro = detect.decideSwitch({ five_hour: { used_percentage: 91, resets_at: (now + H) / 1000 } }, null, now);
  assert(pro.switch && pro.mode === 'proactive' && pro.reason === 'five_hour', '91% triggers proactive switch');
  assert(pro.resetsAtMs === now + H, 'carries the real reset time');

  // Hard threshold still wins its label at ≥95%.
  const hard = detect.decideSwitch({ five_hour: { used_percentage: 97, resets_at: now / 1000 } }, null, now);
  assert(hard.mode === 'hard', '97% is a hard trigger');

  // Predicted: 78% now, burning ~10%/h → reaches 95% in ~1.7h, NOT within the
  // 4-minute horizon, so no predicted switch. But a steep burn that reaches 95%
  // within 4 min should trigger below the 90% floor.
  const gentle = {
    five_hour: [
      { ts: now - 2 * H, pct: 58 },
      { ts: now - H, pct: 68 },
      { ts: now, pct: 78 },
    ],
  };
  const g = detect.decideSwitch({ five_hour: { used_percentage: 78, resets_at: (now + H) / 1000 } }, gentle, now);
  assert(g.switch === false, 'gentle burn far from cap does not pre-switch');

  const steepPct = 88;
  const steep = {
    five_hour: [
      { ts: now - 6 * 60000, pct: steepPct - 12 },
      { ts: now - 3 * 60000, pct: steepPct - 6 },
      { ts: now, pct: steepPct },
    ],
  }; // ~2%/min → hits 95% in ~3.5 min
  const s = detect.decideSwitch({ five_hour: { used_percentage: steepPct, resets_at: (now + H) / 1000 } }, steep, now);
  assert(s.switch && s.mode === 'predicted', 'steep burn near cap triggers a predicted switch below 90%');
  assert(s.etaMs != null && s.etaMs <= 4 * 60000, 'predicted ETA is within the horizon');
  ok('decideSwitch: proactive 90% floor, hard limit, and burn-predicted early switch');
})();

// --- history + estimate: cross-session persistence --------------------------
(function historyEstimateTests() {
  const history = require('../src/history');
  const estimate = require('../src/estimate');
  const now = 1_700_000_000_000;
  const H = require('../src/predict').HOUR_MS;

  const M = 60000;
  history.record('acctA', { fh: 20, sd: 10 }, { now: now - 60 * M });
  history.record('acctA', { fh: 40, sd: 12 }, { now: now - 30 * M });
  history.record('acctA', { fh: 60, sd: 14 }, { now });
  const ser = history.series('acctA', 'fh', { now });
  assert(ser.length === 3 && ser[2].pct === 60, 'history persists a 3-point 5h series');

  // Throttle: same value within the min interval is not appended.
  const wrote = history.record('acctA', { fh: 60, sd: 14 }, { now: now + 1000 });
  assert(wrote === false, 'throttled: unchanged value within interval is skipped');

  const est = estimate.record('acctA', { five_hour: { used_percentage: 60, resets_at: (now + H) / 1000 }, seven_day: { used_percentage: 14, resets_at: (now + 5 * H) / 1000 } }, now + 2000);
  assert(est.fhPct === 60 && est.remainingPct === 40, 'estimate carries usage + remaining');
  assert(est.fhResetsAt === now + H, 'estimate carries the 5h reset time');
  assert(est.burnFhPerHour != null && est.burnFhPerHour > 0, 'estimate carries a positive burn rate');
  // Persisted to its OWN file (not the vault) so the hot path never rewrites vault.json.
  const reloaded = estimate.load('acctA');
  assert(reloaded && reloaded.fhPct === 60 && reloaded.fhResetsAt === now + H, 'estimate persists to a per-account file');
  ok('history + estimate: cross-session series drives a durable, separately-stored estimate');

  history.drop('acctA');
  estimate.drop('acctA');
  assert(history.series('acctA', 'fh', { now }).length === 0, 'drop clears an account history');
  assert(estimate.load('acctA') === null, 'drop clears an account estimate');
  ok('history.drop / estimate.drop remove an account’s files');
})();

// --- shell wrapper install/uninstall ----------------------------------------
(function shellTests() {
  const shell = require('../src/shell');
  const rc = path.join(tmp, 'rc-test');
  fs.writeFileSync(rc, 'export FOO=1\nalias ll="ls -la"\n');
  const orig = fs.readFileSync(rc, 'utf8');

  // Simulate install/uninstall against this rc by using the pure helpers.
  const withBlock = (orig.endsWith('\n') ? orig : orig + '\n') + '\n' + shell.block();
  assert(shell.hasBlock(withBlock), 'block is detectable after insert');
  assert(withBlock.includes('command claude-switch run'), 'wrapper calls the runner');
  assert(withBlock.includes('CLAUDE_SWITCH_ACTIVE'), 'wrapper has the re-entry guard');
  const restored = shell.withoutBlock(withBlock);
  assert(restored === orig, 'uninstall restores the rc byte-for-byte');
  assert(!shell.hasBlock(restored), 'no block remains after removal');
  ok('shell wrapper: install adds a guarded block, uninstall restores exactly');
})();

// --- view mode cycling -------------------------------------------------------
(function viewTests() {
  const view = require('../src/view');
  assert(view.readMode() === 'detail', 'default mode is detail');
  assert(view.cycleMode() === 'full', 'detail cycles to full');
  assert(view.cycleMode() === 'compact', 'full cycles to compact');
  assert(view.cycleMode() === 'detail', 'compact cycles back to detail');
  assert(view.setMode('compact') === 'compact', 'setMode pins a mode');
  let threw = false;
  try {
    view.setMode('bogus');
  } catch (_) {
    threw = true;
  }
  assert(threw, 'setMode rejects unknown modes');
  view.setMode('detail');
  ok('view mode cycles compact→detail→full and persists');
})();

// --- statusline rendering ----------------------------------------------------
(function renderTests() {
  const statusline = require('../src/statusline');
  const now = Date.UTC(2026, 0, 1, 12, 0, 0);
  const parsed = {
    model: { display_name: 'Opus 4.8' },
    context_window: { used_percentage: 34.4 },
    rate_limits: {
      five_hour: { used_percentage: 8.2, resets_at: (now + 2 * 3600_000) / 1000 },
      seven_day: { used_percentage: 41.0, resets_at: (now + 3 * 86400_000) / 1000 },
    },
  };
  const baseCtx = {
    url: 'http://127.0.0.1:1/t/tok',
    activeId: 'work',
    accounts: [
      { id: 'work', active: true, available: true, exhaustedUntil: null },
      { id: 'personal', active: false, available: false, exhaustedUntil: now + 3600_000 },
    ],
    watcher: 'running',
    now,
  };

  const compact = statusline.render(parsed, { ...baseCtx, mode: 'compact' }, null);
  assert(!compact.includes('\n'), 'compact is a single line');
  assert(compact.includes('Opus 4.8') && compact.includes('work'), 'compact: model + account');
  assert(compact.includes('5h 8%') && compact.includes('7d 41%'), 'compact: both windows');
  assert(compact.includes(']8;;http://127.0.0.1:1/t/tok'), 'compact: OSC 8 link');
  ok('render compact: one linked line with both windows');

  const detail = statusline.render(parsed, { ...baseCtx, mode: 'detail' }, null);
  const dLines = detail.split('\n');
  assert(dLines.length === 3, 'detail is three lines');
  assert(/5h [▮▯]{8} 8% · resets \d\d:\d\d/.test(detail), 'detail: 5h bar + clock');
  assert(/7d [▮▯]{8} 41% · resets \w{3} \d\d:\d\d/.test(detail), 'detail: 7d bar + weekday');
  ok('render detail: bars, percentages, exact reset times');

  const estimate = { burnFhPerHour: 12.5, etaCapMs: 18 * 60000, remainingPct: 38 };
  const full = statusline.render(parsed, { ...baseCtx, mode: 'full', estimate }, null);
  assert(full.includes('ctx 34%'), 'full: context usage on header');
  assert(full.includes('➤work ✓'), 'full: active available account');
  assert(/personal ✗ frees \d\d:\d\d/.test(full), 'full: exhausted account with free time');
  assert(full.includes('watcher: running'), 'full: watcher state');
  assert(full.includes('burn 12.5%/h') && full.includes('~18m to cap') && full.includes('38% left'), 'full: prediction line');
  ok('render full: accounts, watcher, context, burn prediction');

  const chained = statusline.render(parsed, { ...baseCtx, mode: 'detail' }, 'MY OLD LINE');
  const cLines = chained.split('\n');
  assert(cLines[0].includes('MY OLD LINE'), 'chained: prior statusline stays first');
  assert(cLines[0].includes(']8;;'), 'chained: first line carries the link');
  assert(chained.includes('Opus 4.8'), 'chained: our header still renders');
  ok('render chained: prior statusline on top, ours beneath');

  const noRate = statusline.render({ model: { id: 'claude-opus-4-8' } }, { ...baseCtx, mode: 'detail', accounts: [], url: null }, null);
  assert(noRate.split('\n').length === 1 && noRate.includes('claude-opus-4-8'), 'missing rate data degrades to header only');
  ok('render degrades safely without rate data / server / accounts');

  // Capped account roster: with many accounts, show a slice + "+N more".
  const many = Array.from({ length: 20 }, (_, i) => ({ id: `a${i}`, active: i === 0, available: i % 2 === 0, exhaustedUntil: i % 2 ? now + i * 60000 : null }));
  const capped = statusline.render(parsed, { ...baseCtx, mode: 'full', accounts: many.slice(0, 6), moreAccounts: 14, estimate: null }, null);
  assert(capped.includes('+14 more'), 'full: caps the account list and notes the remainder');
  ok('render full: account list is capped for scale');

  const barfn = statusline.bar;
  assert(barfn(0) === '▯▯▯▯▯▯▯▯' && barfn(100) === '▮▮▮▮▮▮▮▮', 'bar bounds');
  assert(barfn(41).length === 8, 'bar is always 8 cells');
  ok('usage bar renders within bounds');
})();

// --- busy: herdr / headless / transcript signals ----------------------------
(function busyTests() {
  const busy = require('../src/busy');

  const herdrJson = JSON.stringify({
    result: {
      agents: [
        { agent: 'claude', agent_status: 'idle', pane_id: 'w1:p1', name: 'a' },
        { agent: 'claude', agent_status: 'working', pane_id: 'w2:p1', name: 'b' },
        { agent: 'claude', agent_status: 'blocked', pane_id: 'w3:p1', name: 'c' },
        { agent: 'codex', agent_status: 'working', pane_id: 'w4:p1', name: 'd' },
        { agent_status: 'unknown', pane_id: 'w5:p1' },
      ],
    },
  });
  const agents = busy.parseHerdrAgents(herdrJson);
  assert(agents.length === 5, 'every pane parsed');
  const b = busy.herdrBusy(agents);
  assert(b.length === 1 && b[0].id === 'w2:p1' && b[0].kind === 'herdr', 'only the working claude pane is busy');
  assert(busy.parseHerdrAgents('not json') === null, 'garbage → null (herdr unavailable)');
  ok('busy: herdr agent list → only working claude panes count');

  const ps = [
    '  100 01:23 claude -p say ok --output-format json',
    '  101 00:05 /opt/homebrew/bin/claude --strict-mcp-config --mcp-config /x/.mcp.json --settings /x/settings.json -p hello',
    '  102 1-02:03:04 claude',
    '  103 00:01 node /x/bin/claude-switch.js statusline',
    '  104 00:02 claude --print hi',
    '  105 00:03 claude --resume abc -p "continue"',
    '  106 00:03 /usr/bin/python3 -m ops.model_guard --hook',
  ].join('\n');
  const h = busy.parseHeadless(ps, { selfPid: -1 });
  assert(h.map((x) => x.id).join(',') === '100,101,104,105', 'exactly the -p/--print claude rows: ' + h.map((x) => x.id));
  assert(h[0].etimeMs === 83000, 'etime mm:ss parsed');
  assert(busy.etimeToMs('1-02:03:04') === ((24 + 2) * 3600 + 3 * 60 + 4) * 1000, 'etime dd-hh:mm:ss parsed');
  ok('busy: headless claude -p / --print processes found by argv, relays ignored');

  const rec = (type, extra) => Object.assign({ type }, extra || {});
  const turnEnd = rec('system', { subtype: 'turn_duration' });
  const endTurn = rec('assistant', { message: { stop_reason: 'end_turn' } });
  const toolUse = rec('assistant', { message: { stop_reason: 'tool_use' } });
  const prompt = rec('user', { message: { content: 'do the thing' } });
  const toolResult = rec('user', { message: { content: [{ type: 'tool_result' }] } });
  const attach = rec('attachment', { attachment: { type: 'total_tokens_reminder' } });
  const localEcho = rec('user', { message: { content: '<command-name>/login</command-name>' } });
  const localCmd = rec('system', { subtype: 'local_command' });
  const synthetic = rec('assistant', { message: { stop_reason: 'stop_sequence', model: '<synthetic>' } });

  assert(busy.classifyTranscript([endTurn, turnEnd]) === 'idle', 'turn_duration → idle');
  assert(busy.classifyTranscript([endTurn, turnEnd, attach]) === 'idle', 'trailing attachment ignored');
  assert(busy.classifyTranscript([turnEnd, prompt, attach]) === 'working', 'prompt just submitted → working');
  assert(busy.classifyTranscript([prompt, toolUse]) === 'working', 'assistant tool_use → working');
  assert(busy.classifyTranscript([prompt, toolUse, toolResult]) === 'working', 'tool_result awaiting model → working');
  assert(busy.classifyTranscript([prompt, endTurn]) === 'idle', 'assistant end_turn → idle even without turn_duration');
  assert(busy.classifyTranscript([prompt, synthetic]) === 'idle', 'synthetic error reply ends the turn');
  assert(busy.classifyTranscript([endTurn, turnEnd, localCmd, localEcho, localCmd]) === 'idle', '/login echo is not a turn');
  assert(busy.classifyTranscript([]) === 'unknown', 'empty → unknown');
  ok('busy: transcript tail classification (open turn vs idle vs local command echo)');
})();

// --- service: the swap gate ---------------------------------------------------
(function gateTests() {
  const service = require('../src/service');
  const c = { swapWaitForIdle: true, swapDeferMaxMs: 600000, swapDeferMaxHardMs: 90000, headlessWaitMaxMs: 7200000 };
  const g = (busyList, headless, deferredMs, mode, cfgOverride) =>
    service.gateSwap({ busy: busyList, headless, deferredMs, mode, config: Object.assign({}, c, cfgOverride || {}) });
  const pane = { kind: 'herdr', id: 'w1:p1' };
  const head = { kind: 'headless', id: 4242 };

  assert(g([], [], 0, 'predicted').proceed, 'idle → proceed');
  assert(!g([pane], [], 1000, 'predicted').proceed, 'interactive turn → wait');
  assert(g([pane], [], 600001, 'predicted').proceed, 'interactive cap reached → proceed');
  assert(!g([pane], [], 60000, 'hard').proceed && g([pane], [], 90000, 'hard').proceed, 'hard mode uses the short cap');
  assert(!g([pane, head], [head], 600001, 'hard').proceed, 'headless outranks every interactive cap');
  assert(g([head], [head], 7200000, 'hard').proceed, 'headless runaway cap → proceed (logged by caller)');
  assert(g([pane], [], 0, 'hard', { swapWaitForIdle: false }).proceed, 'gate off → proceed');
  ok('service.gateSwap: idle / interactive cap / hard cap / headless never / runaway cap');

  assert(service.isWatchCommand('node /x/bin/claude-switch.js watch'), 'our watcher matches');
  assert(!service.isWatchCommand('/usr/bin/python3 -m ops.watchdog'), 'a watchdog is not our watcher');
  assert(!service.isWatchCommand('node /x/bin/claude-switch.js statusline'), 'the relay is not the watcher');
  ok('service.isWatchCommand guards the lock against pid reuse');
})();

// --- service: representative sample + deferral grace --------------------------
async function flickerTests() {
  const service = require('../src/service');
  const mk = (ts, fh, sd) => ({ ts, session_id: 's' + ts, five_hour: { used_percentage: fh, resets_at: 1 }, seven_day: { used_percentage: sd, resets_at: 1 } });
  const best = service.representativeSample([mk(3, 60, 10), mk(2, 91, 10), mk(1, 91, 12)]);
  assert(best.ts === 1, 'highest 5h reading wins, then highest 7d: ' + JSON.stringify(best));
  assert(service.representativeSample([mk(5, 50, 1), mk(9, 50, 1)]).ts === 9, 'ties go to the newest');
  ok('service.representativeSample: the highest fresh reading describes the account');

  // Deferral survives a quieter tick within the grace period; the clock keeps running.
  const cfgMod = require('../src/config');
  const rateDir = cfgMod.rateDir;
  fs.mkdirSync(rateDir, { recursive: true });
  const now = Date.now();
  const v = vault.emptyVault();
  const blob = JSON.stringify({ claudeAiOauth: { accessToken: 'a', refreshToken: 'r', expiresAt: now + 3600000 } });
  vault.upsertAccount(v, 'P', { credentials: blob, lastActivatedAt: now - 3600000 });
  vault.upsertAccount(v, 'Q', { credentials: blob, lastActivatedAt: now - 7200000 });
  v.activeId = 'P';
  vault.save(v);
  const write = (fh) => fs.writeFileSync(path.join(rateDir, 'flick.json'), JSON.stringify({ ts: Date.now(), session_id: 'flick', five_hour: { used_percentage: fh, resets_at: Math.round(now / 1000) + 3600 }, seven_day: { used_percentage: 5, resets_at: Math.round(now / 1000) + 86400 } }));
  const c = Object.assign({}, cfgMod.config(), { dryRun: true, verifyBeforeSwap: false, remoteControlReconnect: false, dormantCheckIntervalMs: 1e12, swapDeferMaxMs: 1e9, swapDeferMaxHardMs: 1e9, deferGraceMs: 120000, deferLogIntervalMs: 0 });
  const busyAssess = () => ({ busy: [{ kind: 'herdr', id: 'wX:p1' }], headless: [], herdrAvailable: true, agents: [], sessions: [] });
  const st = service.freshState();
  st.lastDormantCheckAt = now;
  write(99);
  let r = await service.tickOnce(st, null, c, { assess: busyAssess });
  assert(r.action === 'deferred' && st.deferral && st.deferral.targetId === 'Q', 'hard limit + busy → deferred: ' + r.action);
  const since = st.deferral.since;
  write(40); // a quieter reading from another session
  r = await service.tickOnce(st, null, c, { assess: busyAssess });
  assert(st.deferral && st.deferral.since === since, 'a brief dip keeps the deferral and its clock');
  write(99);
  r = await service.tickOnce(st, null, c, { assess: busyAssess });
  assert(r.action === 'deferred' && st.deferral.since === since && st.deferral.quietSince == null, 'back over the limit: same deferral, clock not reset');
  st.deferral.quietSince = Date.now() - 130000; // simulate a dip longer than the grace
  write(40);
  r = await service.tickOnce(st, null, c, { assess: busyAssess });
  assert(st.deferral === null, 'a sustained recovery clears the deferral');
  fs.unlinkSync(path.join(rateDir, 'flick.json'));
  ok('service.tickOnce: deferral survives per-session jitter, clears only on sustained recovery');
}

// --- service: sample attribution after a swap ------------------------------
(function attributionTests() {
  const service = require('../src/service');
  const now = Date.now();
  const activatedAt = now - 60000; // the login changed a minute ago
  const mk = (sid, resetsInSec) => ({ ts: now, session_id: sid, ppid: process.pid, five_hour: { used_percentage: 5, resets_at: Math.round(now / 1000) + resetsInSec } });
  // Every reporting process was born an hour before the activation (old sessions).
  const activity = (sid) => ({ talked: activatedAt + 30000, silent: activatedAt - 3600000 })[sid] ?? null;
  const kept = service.samplesForActiveAccount([mk('talked', 3600), mk('silent', 3600), mk('stale', -60), mk('unknown', 3600)], activatedAt, now, { activityAt: activity, bornAt: () => activatedAt - 3600000 });
  const young = service.samplesForActiveAccount([mk('silent', 3600)], activatedAt, now, { activityAt: activity, bornAt: () => activatedAt + 1000 });
  assert(young.length === 1, 'a session born after the activation always counts');
  const ids = kept.map((s) => s.session_id).sort().join(',');
  assert(ids === 'talked', 'only the old session that talked to the API after the swap counts: ' + ids);
  ok('service.samplesForActiveAccount: adopted sessions count, silent and stale-window ones do not');
})();

// --- notify: message guard, screen classification, pane plan -----------------
(function notifyPlanTests() {
  const notify = require('../src/notify');
  assert(notify.sanitizeMessage('...') === null, 'bare "..." is refused');
  assert(notify.sanitizeMessage('') === null && notify.sanitizeMessage(null) === null, 'empty is refused');
  assert(notify.sanitizeMessage('ok') === null, 'too short is refused');
  assert(notify.sanitizeMessage('  Please   resume where you left off. ') === 'Please resume where you left off.', 'real sentence passes, whitespace collapsed');
  assert(notify.sanitizeMessage('המשך מאיפה שעצרת בבקשה') !== null, 'hebrew sentence passes');
  ok('notify.sanitizeMessage refuses "...", empty and too-short messages');

  const cfgLike = require('../src/config').config();
  const footer = (rc) => '  ⏻ Fable 5.1 · gmail-max' + ' '.repeat(40) + rc;
  const screenFailed = ['some output', '❯', footer('/rc failed'), '  5h ▮▮ 26%'].join('\n');
  const screenActive = ['⏺ Remote Control disconnected — run /remote-control', '❯ /remote-control', '  /remote-control is active', '❯', footer('/rc')].join('\n');
  const screenNoRc = ['done.', '❯', footer('')].join('\n');
  const screenDraft = ['❯ מה הלינק המלא לדשבורד?', footer('/rc failed')].join('\n');
  const screenLimit = ["You've reached your usage limit · resets 13:00", '❯', footer('/rc')].join('\n');
  const screenAuth = ['⎿  Unable to validate model: OAuth refresh token is no longer valid; run /login', '❯', footer('')].join('\n');

  assert(notify.readRcState(screenFailed) === 'failed', 'footer /rc failed');
  assert(notify.readRcState(screenActive) === 'active', 'repaired pane reads active despite old banner in scrollback');
  assert(notify.readRcState(screenNoRc) === 'none', 'no marker → none');
  const sFailed = notify.classifyScreen(screenFailed, cfgLike);
  assert(sFailed.rcDisconnected && !sFailed.draft && !sFailed.limitBanner, 'failed rc, no draft');
  assert(!notify.classifyScreen(screenActive, cfgLike).rcDisconnected, 'old banner text alone does not count');
  assert(notify.classifyScreen(screenDraft, cfgLike).draft, 'draft detected in the live input box');
  assert(notify.classifyScreen(screenLimit, cfgLike).limitBanner, 'limit banner detected');
  assert(notify.classifyScreen(screenAuth, cfgLike).authError, 'auth error detected');
  const screenStale = ['❯ /model', '⎿  Unable to validate model: OAuth refresh token is no longer valid; run /login', '❯ /login', '  Login successful', '❯ /model', '  Kept model', '❯', footer('/rc')].join('\n');
  assert(!notify.classifyScreen(screenStale, cfgLike).authError, 'an auth error above a later prompt echo is stale and ignored');
  ok('notify.classifyScreen: rc footer marker, draft, limit banner, auth error, stale scrollback ignored');

  const plan = (status, text) => notify.planPane({ status, screen: notify.classifyScreen(text, cfgLike) });
  assert(plan('idle', screenFailed).action === 'rc', 'idle + /rc failed → /remote-control');
  assert(plan('idle', screenActive).action === 'skip', 'idle + rc active → nothing');
  assert(plan('idle', screenNoRc).action === 'skip', 'clean idle pane → nothing (never a bare nudge)');
  assert(plan('idle', screenDraft).action === 'skip' && plan('idle', screenDraft).reason === 'draft in input box', 'draft → never clobbered');
  assert(plan('idle', screenLimit).action === 'resume', 'idle + limit banner → resume message');
  assert(plan('idle', screenAuth).action === 'resume', 'idle + auth error → resume message');
  assert(plan('working', screenLimit).action === 'skip' && plan('working', screenLimit).reason === 'working', 'working pane is never touched');
  assert(plan('blocked', screenFailed).action === 'skip', 'blocked (permission prompt) pane is never touched');
  ok('notify.planPane: resume only on banner/error, rc only on /rc failed, never idle-clean/working/draft');

  const spinning1 = ['⏺ Running 2 shell commands…', '     fi; done; curl -sS …', '✻ Seasoning… (1m 23s · ↓ 1.8k tokens)', '❯', footer('/rc failed')].join('\n');
  const spinning2 = ['✽ Discombobulating… (1m 51s · ↓ 4.4k tokens)', '❯', footer('/rc failed')].join('\n');
  const finished = ['✻ Baked for 55m 42s · done 1:23 PM', 'All done.', '❯', footer('/rc failed')].join('\n');
  assert(notify.hasSpinner(spinning1) && notify.hasSpinner(spinning2), 'activity line detected on a working screen');
  assert(!notify.hasSpinner(finished), 'a finished-turn summary is not a spinner');
  assert(plan('idle', spinning1).action === 'skip' && /activity line/.test(plan('idle', spinning1).reason), 'herdr says idle but the screen shows a running turn → nothing is typed');
  assert(plan('idle', finished).action === 'rc', 'finished turn + /rc failed → rc');
  assert(notify.planPane({ status: 'idle', screen: notify.classifyScreen(finished, cfgLike), turnOpen: true }).action === 'skip', 'an open turn in the transcript vetoes typing');
  ok('notify: a working screen or an open transcript turn always vetoes typing, whatever herdr reports');

  assert(!notify.terminalResultOk({ status: 0, stdout: 'none\n' }), 'Terminal.app: clean exit without a tty match is NOT ok');
  assert(notify.terminalResultOk({ status: 0, stdout: 'sent\n' }), 'Terminal.app: ok only when a tab matched');
  ok('notify: Terminal.app backend no longer reports success without a match');
})();

// --- rc pass: verify the outcome, give up per pane and login ------------------
(function rcPassTests() {
  const service = require('../src/service');
  const notify = require('../src/notify');
  const cfgLike = Object.assign({}, require('../src/config').config(), { remoteControlReconnect: true, rcReconcileIntervalMs: 0, rcVerifyDelayMs: 1 });
  const footer = (rc) => '  ⏻ Fable 5.1 · x' + ' '.repeat(40) + rc;
  const failedScreen = ['done.', '❯', footer('/rc failed')].join('\n');
  const okScreen = ['done.', '❯', footer('/rc')].join('\n');
  let screen = failedScreen;
  const sent = [];
  const deps = {
    agents: [{ pane: 'w9:p1', status: 'idle', name: 'nine', cwd: '/', agent: 'claude' }],
    read: () => screen,
    prompt: (pane, text) => { sent.push(pane + ' ' + text); return { ok: true, detail: 'sent' }; },
    confirmIdle: () => ({ ok: true, reason: 'stable idle' }),
    sleep: () => {},
  };
  const st = service.freshState();
  let now = 1_800_000_000_000;
  // 1st pass: idle + /rc failed → /remote-control sent; footer still failed → reported as not ok.
  let rep = service.rcPass(st, cfgLike, now, { deps });
  assert(sent.length === 1 && /remote-control/.test(sent[0]), 'first pass sends the command');
  assert(rep[0].action === 'rc' && rep[0].ok === false && rep[0].rcAfter === 'failed', 'outcome verified: still failed');
  // 2nd pass a minute later (backoff would allow it): pane is given up under this login.
  now += 61000;
  rep = service.rcPass(st, cfgLike, now, { deps });
  assert(sent.length === 1, 'no retry into a pane where the command did not help');
  assert(rep[0].action === 'skip' && rep[0].reason === 'rc backoff', 'gated out: ' + JSON.stringify(rep[0]));
  // Success case: footer flips to active → ok, and a clean pane clears the marks.
  const st2 = service.freshState();
  screen = failedScreen;
  const deps2 = Object.assign({}, deps, { read: () => (sent.length >= 2 ? okScreen : failedScreen) });
  rep = service.rcPass(st2, cfgLike, now, { deps: deps2 });
  assert(sent.length === 2 && rep[0].action === 'rc' && rep[0].ok === true && rep[0].rcAfter === 'active', 'restored RC is reported ok: ' + JSON.stringify(rep[0]));
  rep = service.rcPass(st2, cfgLike, now + 61000, { deps: deps2 });
  assert(rep[0].action === 'skip' && rep[0].reason === 'clean idle pane' && !st2.rcGiveUp.has('w9:p1'), 'clean footer afterwards → nothing more, marks cleared');
  // The give-up map is persisted when the watcher asks for it, and reloaded.
  const st3 = service.freshState();
  st3.persistRc = true;
  const sent3 = sent.length;
  service.rcPass(st3, cfgLike, now, { deps: Object.assign({}, deps, { read: () => failedScreen }) });
  const onDisk = JSON.parse(fs.readFileSync(require('../src/config').rcStateFile, 'utf8'));
  assert(sent.length === sent3 + 1 && onDisk['w9:p1'] && onDisk['w9:p1'].fails === 1, 'failed pane persisted to rc-state.json: ' + JSON.stringify(onDisk));
  // A second failure under a different login makes the give-up permanent.
  const stP = service.freshState();
  stP.rcGiveUp.set('w9:p1', { login: 'other', fails: 1 });
  const sentP = sent.length;
  service.rcPass(stP, cfgLike, now, { deps: Object.assign({}, deps, { read: () => failedScreen }) });
  assert(sent.length === sentP + 1 && stP.rcGiveUp.get('w9:p1').fails === 2, 'new login → one more try, counted: ' + JSON.stringify(stP.rcGiveUp.get('w9:p1')));
  stP.rcGiveUp.set('w9:p1', { login: 'third', fails: 2 });
  service.rcPass(stP, cfgLike, now + 61000, { deps: Object.assign({}, deps, { read: () => failedScreen }) });
  assert(sent.length === sentP + 1, 'after 2 failed logins the pane is never typed into again');
  ok('rc pass: verifies the footer after /remote-control, gives up per pane+login (persisted), clears on success');
})();

// --- creds: token metadata + refresh through the OAuth client ----------------
(async function refreshTests() {
  const creds = require('../src/creds');
  const now = 1_800_000_000_000;
  const blob = JSON.stringify({
    mcpOAuth: { keep: 'me' },
    claudeAiOauth: { accessToken: 'old-access', refreshToken: 'old-refresh', expiresAt: now - 1000, scopes: ['user:inference'], subscriptionType: 'max' },
  });
  const meta = creds.tokenMeta(blob);
  assert(meta.hasAccess && meta.hasRefresh && meta.expiresAt === now - 1000 && meta.refreshTokenExpiresAt === null, 'tokenMeta reads expiry facts only');

  const calls = [];
  const fetchOk = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return { status: 200, json: async () => ({ access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600, scope: 'user:inference user:profile' }) };
  };
  const r = await creds.refreshBlob(blob, { fetchImpl: fetchOk, now });
  assert(r && r.ok, 'refresh ok');
  const nb = JSON.parse(r.blob);
  assert(nb.mcpOAuth.keep === 'me', 'unrelated blob keys preserved');
  assert(nb.claudeAiOauth.accessToken === 'new-access' && nb.claudeAiOauth.refreshToken === 'new-refresh', 'tokens rotated');
  assert(nb.claudeAiOauth.expiresAt === now + 3600 * 1000, 'expiresAt computed from expires_in');
  assert(nb.claudeAiOauth.subscriptionType === 'max' && nb.claudeAiOauth.scopes.length === 2, 'other oauth fields kept, scopes updated');
  assert(calls[0].body.grant_type === 'refresh_token' && calls[0].body.refresh_token === 'old-refresh' && /oauth\/token/.test(calls[0].url), 'refresh grant sent to the token endpoint');

  const r400 = await creds.refreshBlob(blob, { fetchImpl: async () => ({ status: 400, json: async () => ({ error: 'invalid_grant' }) }), now });
  assert(r400 && r400.invalid && r400.status === 400, '400 → invalid (dead refresh token)');
  const rNet = await creds.refreshBlob(blob, { fetchImpl: async () => { throw new Error('offline'); }, now });
  assert(rNet === null, 'network failure → null (unknown)');
  const rNone = await creds.refreshBlob(JSON.stringify({ claudeAiOauth: { accessToken: 'x' } }), { fetchImpl: fetchOk, now });
  assert(rNone && rNone.invalid, 'no refresh token → invalid');
  ok('creds.refreshBlob: rotates tokens, preserves the rest, maps 400/offline correctly');
})().catch((e) => { process.stderr.write('FAIL refreshTests: ' + e.stack + '\n'); process.exit(1); });

// --- health: plan, verify, candidate selection, invalid accounts --------------
(async function healthTests() {
  const health = require('../src/health');
  const creds = require('../src/creds');
  const now = 1_800_000_000_000;
  const H = 3600 * 1000;
  const mk = (over) => Object.assign({ hasAccess: true, hasRefresh: true, expiresAt: now + 2 * H, refreshTokenExpiresAt: now + 30 * 24 * H }, over || {});
  assert(health.plan({ meta: mk(), now }) === 'check-profile', 'fresh access token → profile check');
  assert(health.plan({ meta: mk({ expiresAt: now + 60000 }), now }) === 'refresh', 'access token about to expire → refresh');
  assert(health.plan({ meta: mk({ expiresAt: now - 1 }), now, allowRefresh: false }) === 'cannot-refresh', 'expired + refresh not allowed → cannot-refresh');
  assert(health.plan({ meta: mk({ refreshTokenExpiresAt: now - 1 }), now }) === 'invalid-expired-refresh', 'refresh token past expiry → invalid without network');
  assert(health.plan({ meta: mk({ hasRefresh: false }), now }) === 'invalid-no-refresh', 'no refresh token → invalid');
  ok('health.plan: expiry facts → check / refresh / invalid');

  const blobWith = (o) => JSON.stringify({ claudeAiOauth: Object.assign({ accessToken: 'a', refreshToken: 'r' }, o) });
  const deps = (profile, refresh) => ({ fetchProfile: async () => profile, refreshBlob: async () => refresh });

  const okAcct = { id: 'ok', credentials: blobWith({ expiresAt: now + 2 * H }) };
  let r = await health.verifyAccount(okAcct, { now, ...deps({ ok: true }, null) });
  assert(r.state === 'ok' && !r.refreshed, 'valid token + profile ok → ok');

  const staleAcct = { id: 'stale', credentials: blobWith({ expiresAt: now - 1, other: 1 }) };
  r = await health.verifyAccount(staleAcct, { now, ...deps(null, { ok: true, blob: blobWith({ accessToken: 'n', refreshToken: 'n2', expiresAt: now + H }) }) });
  assert(r.state === 'ok' && r.refreshed && JSON.parse(staleAcct.credentials).claudeAiOauth.accessToken === 'n', 'expired token refreshed and stored on the account');
  assert(!vault.isInvalid(staleAcct) && staleAcct.lastCapturedAt === now, 'refreshed account is clean and captured');

  const deadAcct = { id: 'dead', credentials: blobWith({ expiresAt: now - 1 }) };
  r = await health.verifyAccount(deadAcct, { now, ...deps(null, { ok: false, invalid: true, status: 400 }) });
  assert(r.state === 'invalid' && vault.isInvalid(deadAcct) && /400/.test(deadAcct.invalidReason), 'rejected refresh → marked invalid with reason');

  const revokedAcct = { id: 'revoked', credentials: blobWith({ expiresAt: now + 2 * H }) };
  r = await health.verifyAccount(revokedAcct, { now, ...deps({ ok: false, invalid: true, status: 401 }, { ok: true, blob: blobWith({ accessToken: 'z', refreshToken: 'z2', expiresAt: now + H }) }) });
  assert(r.state === 'ok' && r.refreshed, 'access token revoked but refresh works → ok');

  const offAcct = { id: 'off', credentials: blobWith({ expiresAt: now + 2 * H }) };
  r = await health.verifyAccount(offAcct, { now, ...deps(null, null) });
  assert(r.state === 'unknown' && !vault.isInvalid(offAcct), 'offline → unknown, never marked');
  ok('health.verifyAccount: ok / refreshed / invalid / revoked-then-refreshed / offline');

  // Candidate selection skips a dead account and records why.
  const v = vault.emptyVault();
  vault.upsertAccount(v, 'A', { credentials: blobWith({ expiresAt: now + 2 * H }), exhaustedUntil: now + H, lastActivatedAt: now - 3 * H });
  vault.upsertAccount(v, 'B', { credentials: blobWith({ expiresAt: now - 1 }), exhaustedUntil: null, lastActivatedAt: now - 10 * H });
  vault.upsertAccount(v, 'C', { credentials: blobWith({ expiresAt: now + 2 * H }), exhaustedUntil: null, lastActivatedAt: now - 5 * H });
  v.activeId = 'A';
  assert(vault.pickNext(v, { excludeId: 'A', now }).id === 'B', 'without health, B (least recently used) would be chosen');
  const picked = await health.ensureCandidate(v, {
    excludeId: 'A',
    now,
    deps: {
      fetchProfile: async () => ({ ok: true }),
      refreshBlob: async () => ({ ok: false, invalid: true, status: 400 }),
    },
  });
  assert(picked.account && picked.account.id === 'C', 'dead B skipped, C chosen: ' + JSON.stringify(picked.checked));
  assert(vault.isInvalid(vault.getAccount(v, 'B')) && picked.checked[0].id === 'B' && picked.checked[0].state === 'invalid', 'B marked invalid and reported');
  assert(vault.pickNext(v, { excludeId: 'A', now }).id === 'C', 'pickNext now excludes the invalid B');
  assert(vault.pickNext(v, { excludeId: 'A', now, includeInvalid: true }).id === 'B', 'includeInvalid restores the old view');
  assert(vault.soonestAccount(v, { excludeId: 'A', now }).id === 'C', 'soonestAccount ignores invalid accounts');
  vault.clearInvalid(vault.getAccount(v, 'B'));
  assert(!vault.isInvalid(vault.getAccount(v, 'B')), 'a fresh login clears the mark');
  ok('health.ensureCandidate: dead candidate marked + skipped; scheduler excludes invalid accounts');

  // Dormant keep-alive touches only non-active, due, not-recently-tried accounts.
  const v2 = vault.emptyVault();
  vault.upsertAccount(v2, 'live', { credentials: blobWith({ expiresAt: now - 1 }) });
  vault.upsertAccount(v2, 'due', { credentials: blobWith({ expiresAt: now + 30 * 60000 }) });
  vault.upsertAccount(v2, 'fresh', { credentials: blobWith({ expiresAt: now + 10 * H }) });
  vault.upsertAccount(v2, 'tried', { credentials: blobWith({ expiresAt: now - 1 }), lastRefreshAttemptAt: now - 60000 });
  v2.activeId = 'live';
  const cfgLike = { dormantRefreshAheadMs: 2 * H, dormantRefreshMinIntervalMs: 6 * H };
  const acted = await health.keepDormantAlive(v2, { now, config: cfgLike, deps: { fetchProfile: async () => ({ ok: true }), refreshBlob: async () => ({ ok: true, blob: blobWith({ accessToken: 'k', refreshToken: 'k2', expiresAt: now + 8 * H }) }) } });
  assert(acted.length === 1 && acted[0].id === 'due' && acted[0].refreshed, 'only the due dormant account is refreshed: ' + JSON.stringify(acted));
  ok('health.keepDormantAlive: refreshes only due, dormant, not-recently-tried accounts');
})().catch((e) => { process.stderr.write('FAIL healthTests: ' + e.stack + '\n'); process.exit(1); });

// --- service.tickOnce: dry run never touches the keychain, records the gate ---
(async function tickDryRunTest() {
  const service = require('../src/service');
  const cfgMod = require('../src/config');
  const rateDir = cfgMod.rateDir;
  fs.mkdirSync(rateDir, { recursive: true });
  const now = Date.now();
  const v = vault.emptyVault();
  const blob = JSON.stringify({ claudeAiOauth: { accessToken: 'a', refreshToken: 'r', expiresAt: now + 3600000 } });
  vault.upsertAccount(v, 'X', { credentials: blob, lastActivatedAt: now - 3600000 });
  vault.upsertAccount(v, 'Y', { credentials: blob, lastActivatedAt: now - 7200000 });
  v.activeId = 'X';
  vault.save(v);
  fs.writeFileSync(
    path.join(rateDir, 's1.json'),
    JSON.stringify({ ts: now, session_id: 's1', five_hour: { used_percentage: 99, resets_at: Math.round(now / 1000) + 3600 }, seven_day: { used_percentage: 10, resets_at: Math.round(now / 1000) + 86400 } })
  );
  const c = Object.assign({}, cfgMod.config(), { dryRun: true, verifyBeforeSwap: false, remoteControlReconnect: false, dormantCheckIntervalMs: 1e12, swapDeferMaxHardMs: 0, headlessWaitMaxMs: 0 });
  const st = service.freshState();
  st.lastDormantCheckAt = now;
  const summary = await service.tickOnce(st, null, c);
  assert(summary.decision && summary.decision.mode === 'hard', 'hard limit detected from the sample: ' + JSON.stringify(summary.decision));
  assert(summary.next === 'Y', 'Y is the candidate');
  assert(summary.action === 'dry-run', 'with zero caps the dry run proceeds whatever is busy: ' + summary.action);
  assert(summary.gate && typeof summary.gate.reason === 'string', 'gate result recorded');
  const after = vault.load();
  assert(after.activeId === 'X', 'dry run left the active account alone');
  assert(vault.getAccount(after, 'X').exhaustedUntil > now, 'the exhausted window was still recorded');
  fs.unlinkSync(path.join(rateDir, 's1.json'));
  ok('service.tickOnce dry run: decides, gates, records, never swaps');
  await flickerTests();
})().catch((e) => { process.stderr.write('FAIL tickDryRunTest: ' + e.stack + '\n'); process.exit(1); });

// --- click server round-trip -------------------------------------------------
(async function clickServerTest() {
  const http = require('http');
  const clickserver = require('../src/clickserver');
  const view = require('../src/view');
  view.setMode('detail');

  const server = clickserver.createServer('sekret');
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const get = (p) =>
    new Promise((resolve, reject) => {
      http
        .get(`http://127.0.0.1:${port}${p}`, (res) => {
          let body = '';
          res.on('data', (d) => (body += d));
          res.on('end', () => resolve({ status: res.statusCode, body }));
        })
        .on('error', reject);
    });

  const hit = await get('/t/sekret');
  assert(hit.status === 200 && hit.body.includes('full'), 'valid token cycles the mode');
  assert(view.readMode() === 'full', 'mode advanced on disk');

  const miss = await get('/t/wrong');
  assert(miss.status === 404, 'wrong token is rejected');
  assert(view.readMode() === 'full', 'rejected request does not change the mode');

  server.close();
  view.setMode('detail');
  ok('click server: token-gated toggle round-trip over HTTP');

  // --- cleanup (after the only async test) -----------------------------------
  fs.rmSync(tmp, { recursive: true, force: true });
  process.stdout.write(`\nAll ${passed} checks passed.\n`);
})().catch((e) => {
  process.stderr.write(`FAIL: ${e && e.stack ? e.stack : e}\n`);
  process.exit(1);
});
