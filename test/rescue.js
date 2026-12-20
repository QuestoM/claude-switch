'use strict';

/**
 * Rescue of panes stopped by a limit (src/rescue.js).
 *
 *   node test/rescue.js
 *
 * herdr, the process environment and session files are injected. Nothing real
 * is read, typed or closed.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.CLAUDE_SWITCH_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-switch-rescue-'));
const r = require('../src/rescue');

const RULE = '─'.repeat(120);
const box = `\n${RULE}\n❯ \n${RULE}\n  env quds2 · quds · Fable 5.2 · 7d 72%\n`;
const stuck = `⏺ did a thing\n∷ Running scheduled task (Dec 20 7:51pm)\n  ⎿  You've hit your Fable limit · resets Dec 25 at 9pm (Asia/Jerusalem). /model to switch models.\n     /usage-credits to finish what you’re working on.\n                                    Update available · run brew upgrade claude-code@latest${box}`;
const usage = `  ⎿  You've hit your limit · resets 3pm (Asia/Jerusalem)${box}`;
const history = `  ⎿  You've hit your Fable limit · resets Dec 25\n⏺ Resumed and working again: read 4 files.${box}`;

// --- detection
assert.deepStrictEqual(r.limitHit(stuck).kind, 'fable');
assert(/Fable limit · resets Dec 25/.test(r.limitHit(stuck).line));
assert.strictEqual(r.limitHit(usage).kind, 'usage');
assert.strictEqual(r.limitHit(history), null, 'a limit followed by work is history');
assert.strictEqual(r.limitHit(`⏺ all good${box}`), null);
assert.strictEqual(r.limitHit(''), null);
assert.strictEqual(r.limitHit(`  ⎿  5-hour limit reached ∙ resets 3pm${box}`).kind, 'usage');

// --- the rule
const cand = (home, key, extra = {}) => Object.assign({ home, dir: `/h/.claude-envs/${home}`, accountKey: key, sameAccount: [] }, extra);
const gm = cand('gmail-max', 'K-gm', { sameAccount: ['shared'] });
const route = {
  main: { home: 'gmail-max', dir: gm.dir, accountKey: 'K-gm' },
  fable: { home: 'gmail-max', dir: gm.dir, accountKey: 'K-gm' },
  candidates: [gm, cand('quds2', 'K-q2'), cand('office', 'K-of'), cand('quds1', 'K-q1')],
};
const onQ2 = { dir: '/h/.claude-envs/quds2', model: 'claude-fable-5-2[1m]', hit: { kind: 'fable' } };
let p = r.planMove(onQ2, route);
assert.strictEqual(p.home, 'gmail-max');
assert.strictEqual(p.model, 'claude-fable-5-2[1m]', 'Fable work stays on Fable');
assert.strictEqual(p.from, 'quds2');

// no account has Fable: Opus 5.5 on the main account
p = r.planMove(onQ2, Object.assign({}, route, { fable: null }));
assert.strictEqual(p.home, 'gmail-max');
assert.strictEqual(p.model, r.OPUS);
assert.strictEqual(p.need, 'opus-fallback');

// Fable gone everywhere and the pane is on the main account: same account, Opus
p = r.planMove({ dir: gm.dir, model: 'claude-fable-5-2[1m]', hit: { kind: 'fable' } }, Object.assign({}, route, { fable: null }));
assert.strictEqual(p.model, r.OPUS);
assert.strictEqual(p.sameAccount, true);

// the shared home is the same account as gmail-max: moving there does not help
p = r.planMove({ dir: null, model: null, hit: { kind: 'usage' } }, route);
assert(p.skip, 'shared and gmail-max are one account');

// a general limit on office goes to main with its model kept
p = r.planMove({ dir: '/h/.claude-envs/office', model: 'claude-opus-5-5[1m]', hit: { kind: 'usage' } }, route);
assert.strictEqual(p.home, 'gmail-max');
assert.strictEqual(p.model, 'claude-opus-5-5[1m]');

// a usage-limit pane whose model is Fable is Fable work
p = r.planMove({ dir: '/h/.claude-envs/office', model: 'claude-fable-5-2[1m]', hit: { kind: 'usage' } }, Object.assign({}, route, { fable: { home: 'quds1', dir: '/h/.claude-envs/quds1', accountKey: 'K-q1' } }));
assert.strictEqual(p.home, 'quds1');
assert.strictEqual(p.need, 'fable');

assert(r.planMove(onQ2, null).skip);

// --- argv and the launch line
assert.deepStrictEqual(r.keptArgs(['--settings', '/x/overlay-settings.json', '--model', 'claude-fable-5-2[1m]', '--resume', 'e4b4', '--dangerously-skip-permissions']), ['--dangerously-skip-permissions']);
assert.deepStrictEqual(r.keptArgs(['-c', '--model=x', '--add-dir', '/a']), ['--add-dir', '/a']);
const line = r.launchLine({ cwd: '/Users/home/Code/x y', dir: '/h/.claude-envs/gmail-max', bin: '/opt/homebrew/bin/claude', args: [], model: 'claude-fable-5-2[1m]', sessionId: 'abc' });
assert.strictEqual(line, `cd '/Users/home/Code/x y' && exec env CLAUDE_CONFIG_DIR=/h/.claude-envs/gmail-max CLAUDE_SWITCH_ACTIVE=1 /opt/homebrew/bin/claude --model 'claude-fable-5-2[1m]' --resume abc`);
assert(/exec env -u CLAUDE_CONFIG_DIR /.test(r.launchLine({ cwd: '/a', dir: null, args: [], model: null, sessionId: 's' })), 'the shared home unsets the variable');

// --- the move, against a fake herdr
function fakeHerdr(screens) {
  const calls = [];
  let chooserStep = 0;
  const h = {
    calls,
    agents: () => [
      { agent: 'claude', pane_id: 'w1:p1', tab_id: 'w1:t1', agent_status: 'idle', cwd: '/w' },
      { agent: 'claude', pane_id: 'w2:p1', agent_status: 'working', cwd: '/w' },
      { agent: 'claude', pane_id: 'w3:p1', agent_status: 'idle', cwd: '/w' },
      { agent: 'shell', pane_id: 'w4:p1', agent_status: 'idle' },
    ],
    screen: (pane) => {
      if (pane === 'w9:p2') {
        const sel = calls.filter((c) => c[0] === 'keys' && c[1] === 'w9:p2').map((c) => c.slice(2).join(' '));
        const k = sel.join('|');
        if (k === '') return `x\n  This session belongs to another account\n  ❯ Exit Claude Code\n    Change login\n    Copy to me@x and continue\n`;
        if (k === 'down down') return `  This session belongs to another account\n    Exit Claude Code\n    Change login\n  ❯ Copy to me@x and continue\n`;
        if (k === 'down down|enter') return `  Copy this session to me@x?\n    Continue\n  ❯ Go Back\n`;
        if (k === 'down down|enter|up') return `  Copy this session to me@x?\n  ❯ Continue\n    Go Back\n`;
        return `∷ Copied to me@x. The original stays with the account that started it.${box}`;
      }
      return screens[pane] || '';
    },
    proc: (pane) => (pane === 'w1:p1' ? { pid: 101, argv0: 'claude', argv: ['/opt/homebrew/bin/claude', '--settings', '/h/.claude-envs/quds2/overlay-settings.json', '--model', 'claude-fable-5-2[1m]', '--resume', 'old'], cwd: '/w' } : { pid: 103, argv0: 'claude', argv: ['/opt/homebrew/bin/claude'], cwd: '/w' }),
    split: (pane, cwd) => (calls.push(['split', pane, cwd]), 'w9:p2'),
    close: (pane) => calls.push(['close', pane]),
    run: (pane, l) => calls.push(['run', pane, l]),
    keys: (pane, ...k) => calls.push(['keys', pane, ...k]),
    prompt: (pane, t) => calls.push(['prompt', pane, t]),
  };
  void chooserStep;
  return h;
}

(async () => {
  const h = fakeHerdr({ 'w1:p1': stuck, 'w3:p1': `⏺ fine${box}` });
  let st = { sessions: {}, log: [] };
  const logs = [];
  const deps = {
    herdr: h,
    envDir: (pid) => ({ ok: true, dir: pid === 101 ? '/h/.claude-envs/quds2' : null }),
    sessionId: (dir, pid) => (pid === 101 ? '11111111-2222-3333-4444-555555555555' : null),
    wait: async () => {},
    now: 1000,
    readState: () => st,
    writeState: (s) => (st = JSON.parse(JSON.stringify(s))),
    log: (l) => logs.push(l),
  };
  const out = await r.rescue(route, deps);
  assert.strictEqual(out.checked, 3, 'claude panes only');
  assert.strictEqual(out.stuck.length, 1);
  assert.strictEqual(out.moved.length, 1, JSON.stringify(out));
  const order = h.calls.map((c) => c[0]);
  assert.deepStrictEqual(order.slice(0, 3), ['split', 'close', 'run'], 'split, close the stuck pane, then resume');
  const run = h.calls.find((c) => c[0] === 'run');
  assert(/CLAUDE_CONFIG_DIR=\/h\/.claude-envs\/gmail-max /.test(run[2]), run[2]);
  assert(/--model 'claude-fable-5-2\[1m\]' --resume 11111111-2222-3333-4444-555555555555$/.test(run[2]), run[2]);
  assert(!/quds2/.test(run[2]), 'the quds2 overlay is dropped');
  const pr = h.calls.find((c) => c[0] === 'prompt');
  assert(pr && /now runs on gmail-max/.test(pr[2]), 'one nudge so the work continues');
  assert(st.sessions['11111111-2222-3333-4444-555555555555'].newPane === 'w9:p2');

  // cooldown: the same session is not moved again soon
  const again = await r.rescue(route, Object.assign({}, deps, { herdr: fakeHerdr({ 'w1:p1': stuck }), now: 2000 }));
  assert.strictEqual(again.moved.length, 0);
  assert(/moved 0 min ago/.test(again.skipped[0].why));

  // dry run types nothing
  st = { sessions: {}, log: [] };
  const h3 = fakeHerdr({ 'w1:p1': stuck });
  const dry = await r.rescue(route, Object.assign({}, deps, { herdr: h3, dryRun: true }));
  assert.strictEqual(dry.moved.length, 1);
  assert.strictEqual(h3.calls.length, 0);

  // no session id: skipped, nothing typed
  const h4 = fakeHerdr({ 'w1:p1': stuck });
  const ns = await r.rescue(route, Object.assign({}, deps, { herdr: h4, sessionId: () => null }));
  assert.strictEqual(ns.moved.length, 0);
  assert.strictEqual(h4.calls.length, 0);

  // herdr absent: an error, no throw
  const bad = await r.rescue(route, Object.assign({}, deps, { herdr: { agents: () => { throw new Error('no herdr'); } } }));
  assert.deepStrictEqual(bad.errors, ['no herdr']);

  console.log('rescue: all assertions passed');
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
