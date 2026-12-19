'use strict';

/**
 * Tests for src/ui/{sessions,machine,disk,free}.js. Zero dependencies.
 *
 *   node test/ui-machine.js
 *
 * Everything destructive runs only inside a temp tree created here; herdr, ps
 * and kill are fakes. Real git runs only inside the temp repositories.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const childProcess = require('child_process');

// Isolate state before requiring any src module.
const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-ui-machine-')));
const HOME = path.join(tmpRoot, 'home');
const SWITCH = path.join(HOME, '.claude-switch');
fs.mkdirSync(SWITCH, { recursive: true });
process.env.CLAUDE_SWITCH_DIR = SWITCH;

const machine = require('../src/ui/machine');
const sessions = require('../src/ui/sessions');
const free = require('../src/ui/free');
const disk = require('../src/ui/disk');

let passed = 0;
let failed = 0;
const queue = [];
function test(name, fn) {
  queue.push({ name, fn });
}
function ok(name) {
  passed++;
  process.stdout.write(`  ok   ${name}\n`);
}

// --- fixtures -----------------------------------------------------------------------------

const PROT = path.join(HOME, 'Code', 'questo', 'secret');
const SCRATCH = path.join(tmpRoot, 'scratch-root');
fs.mkdirSync(PROT, { recursive: true });
fs.writeFileSync(path.join(PROT, 'brain.txt'), 'do not touch');
fs.mkdirSync(path.join(HOME, '.Trash'), { recursive: true });
fs.mkdirSync(path.join(HOME, '.claude', 'sessions'), { recursive: true });
fs.mkdirSync(path.join(HOME, '.claude', 'projects'), { recursive: true });
fs.mkdirSync(SCRATCH, { recursive: true });

const GIT = machine.bin('git');
const GIT_ENV = Object.assign({}, process.env, {
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.invalid',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.invalid',
  GIT_CONFIG_NOSYSTEM: '1',
  HOME,
});
function g(cwd, ...args) {
  return childProcess.execFileSync(GIT, ['-c', 'core.hooksPath=/dev/null', '-c', 'init.defaultBranch=main', ...args], { cwd, env: GIT_ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/** Fake execFile: herdr/ps/etc. from `h`; real git, du and taskpolicy pass through; anything else fails. */
function makeExec(h = () => undefined) {
  const calls = [];
  const fn = (file, args, opts, cb) => {
    const base = path.basename(file);
    calls.push([base, ...args]);
    const r = h(base, args);
    if (r === undefined) {
      if (['git', 'du', 'taskpolicy'].includes(base)) {
        const o = Object.assign({}, opts, { env: Object.assign({}, opts.env || process.env, { HOME, GIT_CONFIG_NOSYSTEM: '1' }) });
        return childProcess.execFile(file, args, o, cb);
      }
      return setImmediate(() => {
        const e = new Error(`not faked: ${base}`);
        e.code = 127;
        cb(e, '', '');
      });
    }
    setImmediate(() => {
      if (r.code) {
        const e = new Error(`exit ${r.code}`);
        e.code = r.code;
        cb(e, r.stdout || '', r.stderr || '');
      } else cb(null, r.stdout || '', r.stderr || '');
    });
  };
  fn.calls = calls;
  return fn;
}

function baseDeps(extra = {}) {
  return Object.assign(
    {
      home: HOME,
      switchHome: SWITCH,
      protectedPaths: [PROT],
      scratchRoot: SCRATCH,
      trashApp: null,
      volumePath: tmpRoot,
      cacheDir: path.join(tmpRoot, 'ui-cache'),
      cofounder: null,
      selfPane: 'wSELF:p1',
      selfPid: 999999,
      // a quiet machine: no live session, no tool running (tests that need otherwise override)
      liveRefs: { sessionIds: new Set(), cwds: [], pwds: [], mentions: [], commands: [], claudeAlive: false },
      execFile: makeExec(),
    },
    extra
  );
}

const SID = 'dc73d961-cc51-47f4-8d7f-c483d953402a';

// Recorded ps -E text, shaped like the live listing (env appended to argv).
function psEnvToday(pane) {
  const tag = `HERDR_PANE_ID=${pane}`;
  return [
    '    1     0 /sbin/launchd',
    '  500     1 /opt/homebrew/bin/herdr server',
    `  900   500 /bin/zsh -l ${tag} PWD=/Users/x`,
    ` 1000   900 claude --model claude-fable-5-2[1m] ${tag} CLAUDE_CONFIG_DIR=${HOME}/.claude-envs/quds2`,
    ` 1001  1000 /opt/homebrew/bin/python3 -m ops.mcp_server ${tag}`,
    ` 1002  1001 /usr/bin/node child-of-mcp.js ${tag}`,
    ` 1003  1000 /usr/local/bin/uvx some-mcp ${tag}`,
    ` 1300     1 claude --model x HERDR_PANE_ID=wZZ:p1`,
  ];
}

// --- teamAndJobs -----------------------------------------------------------------------------

test('teamAndJobs: lead claude with MCP children -> no team, no jobs', () => {
  const r = sessions.teamAndJobs('wPV:p1', [SID], psEnvToday('wPV:p1').join('\n'));
  assert.deepStrictEqual(r, { team: [], jobs: [] });
});

test('teamAndJobs: a shell-snapshot child of the lead is a job (as pane_events.team_and_jobs)', () => {
  const tag = 'HERDR_PANE_ID=wPV:p1';
  const lines = psEnvToday('wPV:p1').concat([` 1004  1000 /bin/zsh -c source ${HOME}/.claude/shell-snapshots/snapshot-zsh-1.sh && sleep 600 ${tag}`]);
  const r = sessions.teamAndJobs('wPV:p1', [SID], lines.join('\n'));
  assert.deepStrictEqual(r, { team: [], jobs: [1004] });
});

test('teamAndJobs: teammates by --parent-session-id; detached build under the pane is a job', () => {
  const tag = 'HERDR_PANE_ID=wPV:p1';
  const lines = psEnvToday('wPV:p1').concat([
    ` 1100     1 claude --agent-id r1@session-dc73d961 --team-name session-dc73d961 --parent-session-id ${SID} ${tag}`,
    ` 1101     1 claude --agent-id r2@session-dc73d961 --parent-session-id ${SID}`,
    ` 1102  1100 node teammate-mcp.js ${tag}`,
    ` 1200     1 /bin/bash ./chain_gate1.sh ${tag}`,
    ` 1201  1200 /usr/bin/make -j8 ${tag}`,
    ` 1250     1 ps -E -axww ${tag}`,
  ]);
  const r = sessions.teamAndJobs('wPV:p1', [SID], lines.join('\n'));
  assert.deepStrictEqual(r.team, [1100, 1101]);
  assert.deepStrictEqual(r.jobs, [1200, 1201]);
  assert.deepStrictEqual(sessions.teamAndJobs('wPV:p1', [], ''), { team: [], jobs: [] });
});

// --- closeCheck matrix -------------------------------------------------------------------------

function sess(over = {}) {
  return Object.assign(
    { id: 'wA:p1', kind: 'herdr', status: 'idle', protected: false, self: false, holds: { team: 0, jobs: 0, limit: null, known: true } },
    over,
    over.holds ? { holds: Object.assign({ team: 0, jobs: 0, limit: null, known: true }, over.holds) } : {}
  );
}

test('closeCheck matrix', () => {
  const c = (s, ctx = {}) => sessions.closeCheck(s, ctx);
  assert.strictEqual(c(sess()).allowed, true, 'idle clean');
  assert.strictEqual(c(sess({ status: 'done' })).allowed, true, 'done clean');
  let r = c(sess({ status: 'working' }));
  assert.strictEqual(r.allowed, false);
  assert(r.reasons.some((x) => x.includes('עובד')));
  r = c(sess({ status: 'blocked' }));
  assert.strictEqual(r.allowed, false);
  assert(r.reasons.some((x) => x.includes('הרשאה')));
  assert.strictEqual(c(sess({ status: 'unknown' })).allowed, false, 'unknown status');
  r = c(sess({ holds: { team: 2 } }));
  assert.strictEqual(r.allowed, false);
  assert(r.reasons.some((x) => x.includes('צוות של 2')));
  r = c(sess({ holds: { jobs: 1 } }));
  assert.strictEqual(r.allowed, false);
  assert(r.reasons.some((x) => x.includes('עבודות רקע')));
  r = c(sess({ holds: { known: false } }));
  assert.strictEqual(r.allowed, false, 'holds unknown');
  assert.strictEqual(c(sess({ protected: true })).allowed, false, 'cwd in neocortex');
  assert.strictEqual(c(sess({ self: true })).allowed, false, 'self flag');
  assert.strictEqual(c(sess(), { selfPane: 'wA:p1' }).allowed, false, 'self pane by id');
  assert.strictEqual(c(sess({ kind: 'headless', id: 'pid:5' })).allowed, false, 'not a herdr pane');
  // limit hold: display -> enabled with a second confirmation; acting without it -> refused
  const lim = sess({ holds: { limit: 'Fable weekly at 100% until 25.12' } });
  r = c(lim);
  assert.strictEqual(r.allowed, true);
  assert.strictEqual(r.needsLimitConfirm, true);
  r = c(lim, { confirmLimit: false });
  assert.strictEqual(r.allowed, false);
  assert(r.reasons.some((x) => x.includes('אישור שני')));
  r = c(lim, { confirmLimit: true });
  assert.strictEqual(r.allowed, true);
  assert.strictEqual(r.needsLimitConfirm, true);
});

// --- sessions.collect / closePane with fake herdr and ps ---------------------------------------

function herdrWorld(state) {
  // state: {agents: [...], panesByWs: {wid: [pane ids]}, closed: []}
  return (base, args) => {
    if (base === 'herdr') {
      const a = args.join(' ');
      if (a === 'agent list') return { stdout: JSON.stringify({ result: { agents: state.agents } }) };
      if (a === 'pane list') return { stdout: JSON.stringify({ result: { panes: Object.values(state.panesByWs).flat().map((p) => ({ pane_id: p })) } }) };
      if (args[0] === 'pane' && args[1] === 'get') {
        const ws = Object.keys(state.panesByWs).find((w) => state.panesByWs[w].includes(args[2]));
        return ws ? { stdout: JSON.stringify({ result: { pane: { pane_id: args[2], workspace_id: ws } } }) } : { code: 1, stdout: '{"error":{"message":"not found"}}' };
      }
      if (args[0] === 'pane' && args[1] === 'list' && args[2] === '--workspace') {
        return { stdout: JSON.stringify({ result: { panes: (state.panesByWs[args[3]] || []).map((p) => ({ pane_id: p })) } }) };
      }
      if (args[0] === 'pane' && args[1] === 'close') {
        state.closed.push(['pane', args[2]]);
        return { stdout: '{"result":{}}' };
      }
      if (args[0] === 'workspace' && args[1] === 'close') {
        state.closed.push(['workspace', args[2]]);
        return { stdout: '{"result":{}}' };
      }
      if (args[0] === 'agent' && args[1] === 'focus') return { stdout: '{"result":{}}' };
      if (args[0] === 'workspace' && args[1] === 'get') {
        const n = (state.panesByWs[args[2]] || []).length;
        return n ? { stdout: JSON.stringify({ result: { workspace: { workspace_id: args[2], pane_count: n, tab_count: 1 } } }) } : { code: 1, stdout: '{"error":{"message":"not found"}}' };
      }
      return { code: 2, stderr: 'unknown herdr call' };
    }
    if (base === 'ps') {
      if (args[0] === '-E') return { stdout: state.psEnv.join('\n') + '\n' };
      return { stdout: state.psStats.join('\n') + '\n' };
    }
    return undefined;
  };
}

const PROJ = path.join(HOME, 'Code', 'proj');
fs.mkdirSync(PROJ, { recursive: true });
fs.writeFileSync(path.join(HOME, '.claude', 'sessions', '1000.json'), JSON.stringify({ pid: 1000, sessionId: SID, cwd: PROJ, startedAt: 1, kind: 'interactive', entrypoint: 'cli', name: 'my session', status: 'idle', statusUpdatedAt: 5 }));
fs.writeFileSync(path.join(HOME, '.claude', 'sessions', '2000.json'), JSON.stringify({ pid: 2000, sessionId: 'aaaaaaaa-0000-0000-0000-000000000002', cwd: PROJ, startedAt: 1, kind: 'interactive', entrypoint: 'claude-desktop', status: 'busy' }));
fs.writeFileSync(path.join(HOME, '.claude', 'sessions', '4242.json'), JSON.stringify({ pid: 4242, sessionId: 'dead', cwd: PROJ, startedAt: 1, status: 'idle' })); // dead pid: ignored
// a transcript for the context fallback
const tdir = path.join(HOME, '.claude', 'projects', sessions.projectKey(PROJ));
fs.mkdirSync(tdir, { recursive: true });
fs.writeFileSync(
  path.join(tdir, `${SID}.jsonl`),
  [
    JSON.stringify({ type: 'user', message: { content: 'hi' } }),
    JSON.stringify({ type: 'assistant', timestamp: '2026-12-19T10:00:00.000Z', message: { model: 'claude-fable-5-2', usage: { input_tokens: 10, cache_read_input_tokens: 250000, cache_creation_input_tokens: 90 } } }),
    JSON.stringify({ type: 'system', subtype: 'turn_duration' }),
  ].join('\n') + '\n'
);

function world(over = {}) {
  const tag = 'HERDR_PANE_ID=wA:p1';
  return Object.assign(
    {
      agents: [{ agent: 'claude', agent_status: 'idle', cwd: PROJ, focused: false, name: 'x', pane_id: 'wA:p1', terminal_title_stripped: 'עבודה על proj', workspace_id: 'wA' }],
      panesByWs: { wA: ['wA:p1'], wB: ['wB:p1', 'wB:p2'] },
      closed: [],
      psEnv: [
        '    1     0 /sbin/launchd',
        '  500     1 /opt/homebrew/bin/herdr server',
        `  900   500 /bin/zsh -l ${tag}`,
        ` 1000   900 claude --model claude-fable-5-2[1m] ${tag}`,
        ` 1001  1000 node mcp.js ${tag}`,
        ' 2000     1 /Users/home/Library/Application Support/Claude/claude-code/2.1.353/claude.app/Contents/MacOS/claude --x',
      ],
      psStats: [
        '    1     0   0.0  1000 10-00:00:00 /sbin/launchd',
        '  500     1   3.0  60000 06-00:00:00 /opt/homebrew/bin/herdr server',
        '  900   500   0.0  2000 01:00:00 /bin/zsh -l',
        ' 1000   900  12.5  204800 01:00:00 claude --model claude-fable-5-2[1m]',
        ' 1001  1000   1.5  10240 01:00:00 node mcp.js',
        ' 2000     1   4.0  40960 02:00:00 /Users/home/Library/Application Support/Claude/claude-code/2.1.353/claude.app/Contents/MacOS/claude --x',
      ],
    },
    over
  );
}

test('sessions.collect joins herdr, sessions files, ps tree and transcript context', async () => {
  const st = world();
  const d = await sessions.collect({ deps: baseDeps({ execFile: makeExec(herdrWorld(st)) }) });
  assert.strictEqual(d.herdr.available, true);
  const p = d.sessions.find((s) => s.id === 'wA:p1');
  assert(p, 'pane listed');
  assert.strictEqual(p.pid, 1000);
  assert.strictEqual(p.sessionId, SID);
  assert.strictEqual(p.status, 'idle');
  assert.strictEqual(p.cpuPct, 14); // zsh 0 + claude 12.5 + mcp 1.5
  assert.strictEqual(p.procCount, 3);
  assert.strictEqual(p.rssBytes, (2000 + 204800 + 10240) * 1024);
  assert.strictEqual(p.context.provenance, 'transcript');
  assert.strictEqual(p.context.tokens, 250100);
  assert.strictEqual(p.context.window, 1000000);
  assert.strictEqual(p.login.id, 'shared');
  assert.deepStrictEqual(p.holds, { team: 0, jobs: 0, limit: null, known: true });
  assert.strictEqual(p.close.allowed, true);
  const desk = d.sessions.find((s) => s.id === 'pid:2000');
  assert(desk && desk.kind === 'desktop' && desk.status === 'working');
  assert(!d.sessions.some((s) => s.id === 'pid:4242'), 'dead session file ignored');
});

test('sessions.collect: unreadable ps -E -> holds unknown -> not closable', async () => {
  const st = world();
  const h = herdrWorld(st);
  const ex = makeExec((b, a) => (b === 'ps' && a[0] === '-E' ? { code: 1, stderr: 'denied' } : h(b, a)));
  const d = await sessions.collect({ deps: baseDeps({ execFile: ex }) });
  const p = d.sessions.find((s) => s.id === 'wA:p1');
  assert.strictEqual(p.holds.known, false);
  assert.strictEqual(p.close.allowed, false);
});

test('sessions.collect: cwd inside neocortex -> protected, not closable (lexical, nothing stat\'ed)', async () => {
  const st = world();
  st.agents[0].cwd = '/Users/home/Code/questo/neocortex/sub';
  const d = await sessions.collect({ deps: baseDeps({ execFile: makeExec(herdrWorld(st)) }) });
  const p = d.sessions.find((s) => s.id === 'wA:p1');
  assert.strictEqual(p.protected, true);
  assert.strictEqual(p.close.allowed, false);
  assert.strictEqual(p.project, 'neocortex');
});

test('closePane: pane turned working between preview and click is not closed', async () => {
  const st = world();
  const deps = baseDeps({ execFile: makeExec(herdrWorld(st)) });
  const before = await sessions.collect({ deps });
  assert.strictEqual(before.sessions.find((s) => s.id === 'wA:p1').close.allowed, true);
  st.agents[0].agent_status = 'working';
  const r = await sessions.closePane('wA:p1', { deps });
  assert.strictEqual(r.ok, false);
  assert(r.error.includes('עובד'));
  assert.deepStrictEqual(st.closed, []);
});

test('closePane: an alone pane closes its workspace; a pane with neighbours closes only itself', async () => {
  const st = world();
  const deps = baseDeps({ execFile: makeExec(herdrWorld(st)) });
  const r = await sessions.closePane('wA:p1', { deps });
  assert.strictEqual(r.ok, true, r.error);
  assert.strictEqual(r.workspaceClosed, 'wA');
  assert.deepStrictEqual(st.closed, [['workspace', 'wA']]);
  const st2 = world();
  st2.agents[0].pane_id = 'wB:p1';
  st2.psEnv = st2.psEnv.map((x) => x.replace('wA:p1', 'wB:p1'));
  const r2 = await sessions.closePane('wB:p1', { deps: baseDeps({ execFile: makeExec(herdrWorld(st2)) }) });
  assert.strictEqual(r2.ok, true, r2.error);
  assert.strictEqual(r2.workspaceClosed, null);
  assert.deepStrictEqual(st2.closed, [['pane', 'wB:p1']]);
});

test('closePane: limit hold needs the second confirmation', async () => {
  const st = world();
  const cof = { available: () => true, call: async () => ({ ok: true, panes: [{ pane: 'wA:p1', sid: SID, env: 'quds2', served: 'claude-fable-5-2', context: { tokens: 1, window: 1000000, percent: 0 }, usd: 3.5, limit_hold: 'Fable weekly 100%', measured_at: 1, last_ts: 1 }] }) };
  const deps = baseDeps({ execFile: makeExec(herdrWorld(st)), cofounder: cof });
  const r = await sessions.closePane('wA:p1', { deps });
  assert.strictEqual(r.ok, false);
  assert.deepStrictEqual(st.closed, []);
  const r2 = await sessions.closePane('wA:p1', { deps, confirmLimit: true });
  assert.strictEqual(r2.ok, true, r2.error);
  const d = await sessions.collect({ deps });
  const p = d.sessions.find((s) => s.id === 'wA:p1');
  assert.strictEqual(p.context.provenance, 'sensor');
  assert.strictEqual(p.usd, 3.5);
  assert.deepStrictEqual(p.login, { id: 'env:quds2', label: 'quds2', provenance: 'sensor' });
});

// --- machine ---------------------------------------------------------------------------------

test('orphans are empty when herdr is unavailable (never "all of them")', async () => {
  const st = world();
  st.psEnv.push(' 3000     1 python train.py HERDR_PANE_ID=wGONE:p1');
  st.psStats.push(' 3000     1  99.0  512000 05:00:00 python train.py');
  const h = herdrWorld(st);
  const ex = makeExec((b, a) => (b === 'herdr' ? { code: 1, stderr: 'no server' } : b === 'vm_stat' || b === 'sysctl' ? { stdout: '' } : h(b, a)));
  const m = await machine.collect({ deps: baseDeps({ execFile: ex }) });
  assert.deepStrictEqual(m.orphans, []);
  assert.deepStrictEqual(m.orphanGroups, []);
  assert.deepStrictEqual(machine.findOrphans({ stats: [], envProcs: [], paneIds: null, now: 0 }).groups, []);
  // with herdr up, the process is an orphan
  const ex2 = makeExec((b, a) => (b === 'vm_stat' ? { stdout: 'Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages active: 10.\nPages wired down: 5.\nPages occupied by compressor: 1.\n' } : b === 'sysctl' ? { stdout: '2\n' } : h(b, a)));
  const m2 = await machine.collect({ deps: baseDeps({ execFile: ex2 }) });
  assert.deepStrictEqual(m2.orphans.map((o) => o.pid), [3000]);
  assert.strictEqual(m2.host.memUsedBytes, 16 * 16384);
  assert.strictEqual(m2.host.memPressure, 'warn');
  const cc = m2.families.find((f) => f.id === 'claude_code');
  assert.strictEqual(cc.count, 2); // pane claude + desktop-bundled claude
  assert.strictEqual(m2.families.find((f) => f.id === 'mcp').count, 1);
});

test('orphans: grouped per dead pane; one process in the protected tree protects the whole group', async () => {
  const st = world();
  const lines = [];
  const stats = [];
  // fifty processes of a closed pane elsewhere, one with PWD in the protected tree
  for (let i = 0; i < 50; i++) {
    lines.push(` ${4000 + i}     1 python run.py --step ${i} HERDR_PANE_ID=wDEAD:p1 PWD=${HOME}/elsewhere/run`);
    stats.push(` ${4000 + i}     1   1.0  ${1000 + i} 01:00:00 python run.py --step ${i}`);
  }
  lines.push(` 4100     1 python gate.py HERDR_PANE_ID=wDEAD:p1 PWD=${PROT}/train`);
  stats.push(' 4100     1   2.0  500 01:00:00 python gate.py');
  // another dead pane, unprotected; HOME is an ancestor of the protected tree and must not count
  lines.push(` 4200     1 node server.js HERDR_PANE_ID=wOLD:p2 PWD=${HOME}/srv HOME=${HOME}`);
  stats.push(' 4200     1   0.5  900000 02:00:00 node server.js');
  // a live pane's process is no orphan
  lines.push(' 4300     1 sleep 100 HERDR_PANE_ID=wA:p1');
  stats.push(' 4300     1   0.0  10 00:10 sleep 100');
  st.psEnv.push(...lines);
  st.psStats.push(...stats);
  const h = herdrWorld(st);
  const ex = makeExec((b, a) => (b === 'vm_stat' || b === 'sysctl' ? { stdout: '' } : h(b, a)));
  const m = await machine.collect({ deps: baseDeps({ execFile: ex }) });
  assert.strictEqual(m.orphanCount, 52);
  assert.strictEqual(m.orphans.length, 50, 'flat list capped at the 50 largest');
  assert.deepStrictEqual(m.orphanGroups.map((gr) => [gr.paneId, gr.count, gr.protected]), [
    ['wOLD:p2', 1, false],
    ['wDEAD:p1', 51, true],
  ]);
  const dead = m.orphanGroups[1];
  assert.strictEqual(dead.top.length, 5);
  assert(dead.cwds.length <= 3 && dead.cwds.includes(`${HOME}/elsewhere/run`));
  assert(m.orphans.filter((o) => o.paneId === 'wDEAD:p1').every((o) => o.protected === true));
  assert(!('stop' in m.orphans[0]), 'orphans carry no stop action');
  assert.strictEqual(typeof machine.termProcess, 'undefined', 'no process-signalling verb exists');
});

test('pruneSamples (status-line relay) also removes its own old .json.tmp-<pid> leftovers', () => {
  const statusline = require('../src/statusline');
  const cfgm = require('../src/config');
  assert.strictEqual(cfgm.rateDir, path.join(SWITCH, 'rate'));
  const rate = cfgm.rateDir;
  fs.mkdirSync(rate, { recursive: true });
  try {
    fs.unlinkSync(path.join(rate, '.last-prune'));
  } catch (_) {}
  const old = (Date.now() - 20 * 60 * 1000) / 1000;
  const mkf = (n, aged) => {
    const p = path.join(rate, n);
    fs.writeFileSync(p, '{}');
    if (aged) fs.utimesSync(p, old, old);
    return p;
  };
  const oldTmp = mkf('.aaaaaaaa-1111-2222-3333-444444444444.json.tmp-321', true);
  const freshTmp = mkf('.bbbbbbbb-1111-2222-3333-444444444444.json.tmp-654', false);
  const oldSample = mkf('cccccccc-1111-2222-3333-444444444444.json', true);
  const freshSample = mkf('dddddddd-1111-2222-3333-444444444444.json', false);
  const other = mkf('.notes.tmp-1', true);
  statusline.pruneSamples();
  assert(!fs.existsSync(oldTmp), 'old tmp leftover removed');
  assert(fs.existsSync(freshTmp), 'fresh tmp survives (may be mid-write)');
  assert(!fs.existsSync(oldSample), 'old sample follows the old rule');
  assert(fs.existsSync(freshSample));
  assert(fs.existsSync(other), 'only .json.tmp-<pid> names');
  for (const p of [freshTmp, freshSample, other]) fs.unlinkSync(p);
  fs.unlinkSync(path.join(rate, '.last-prune'));
});

test('sessions.collect: a process of the pane tree inside the protected tree protects the session', async () => {
  const st = world();
  st.psEnv.push(` 1005  1000 python job.py HERDR_PANE_ID=wA:p1 PWD=${PROT}/x`);
  st.psStats.push(' 1005  1000   0.0  100 00:10 python job.py');
  const d = await sessions.collect({ deps: baseDeps({ execFile: makeExec(herdrWorld(st)) }) });
  const p = d.sessions.find((s) => s.id === 'wA:p1');
  assert.strictEqual(p.protected, true);
  assert.strictEqual(p.close.allowed, false);
});

// --- free: never-rules on temp trees ------------------------------------------------------------

const REPO = path.join(HOME, 'Code', 'repo');
fs.mkdirSync(REPO, { recursive: true });
g(REPO, 'init', '-q');
fs.writeFileSync(path.join(REPO, '.gitignore'), 'node_modules/\n');
fs.writeFileSync(path.join(REPO, 'tracked.txt'), 'x');
fs.mkdirSync(path.join(REPO, 'node_modules', 'pkg'), { recursive: true });
fs.writeFileSync(path.join(REPO, 'node_modules', 'pkg', 'index.js'), 'x'.repeat(5000));
fs.mkdirSync(path.join(REPO, 'build'), { recursive: true });
fs.writeFileSync(path.join(REPO, 'build', 'out.txt'), 'not ignored');
fs.writeFileSync(path.join(REPO, 'untracked.txt'), 'u');
g(REPO, 'add', '.gitignore', 'tracked.txt');
g(REPO, 'commit', '-q', '-m', 'init');

test('isProtected: inside, ancestor, symlink into it; real neocortex lexically', () => {
  const deps = baseDeps();
  assert.strictEqual(free.isProtected(path.join(PROT, 'brain.txt'), { deps }), true);
  assert.strictEqual(free.isProtected(PROT, { deps }), true);
  assert.strictEqual(free.isProtected(path.dirname(PROT), { deps }), true, 'ancestor');
  assert.strictEqual(free.isProtected(HOME, { deps }), true, 'home contains it');
  const link = path.join(HOME, 'link-into');
  fs.symlinkSync(path.join(PROT, 'brain.txt'), link);
  assert.strictEqual(free.isProtected(link, { deps }), true, 'symlink into it');
  const dlink = path.join(HOME, 'Code', 'dirlink');
  fs.symlinkSync(path.dirname(PROT), dlink);
  assert.strictEqual(free.isProtected(path.join(dlink, 'secret', 'brain.txt'), { deps }), true, 'through a symlinked ancestor');
  assert.strictEqual(free.isProtected(path.join(dlink, 'other'), { deps }), false);
  assert.strictEqual(free.isProtected('/Users/home/Code/questo/neocortex/a/b'), true);
  assert.strictEqual(free.isProtected('/USERS/home/code/questo/NEOCORTEX'), process.platform === 'darwin');
  assert.strictEqual(free.isProtected('/Users/home/Code/questo'), true, 'real ancestor');
  assert.strictEqual(free.isProtected(PROJ, { deps }), false);
});

test('protectedPaths from <switchHome>/config.json are honoured (cfg.config passes unknown keys)', () => {
  const extra = path.join(HOME, 'ncx-like');
  fs.mkdirSync(path.join(extra, 'run'), { recursive: true });
  const cfgFile = path.join(SWITCH, 'config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ protectedPaths: [extra] }));
  free._resetProtectedCache();
  try {
    assert.strictEqual(free.isProtected(path.join(extra, 'run'), { deps: { home: HOME } }), true);
    assert.strictEqual(free.checkPath(path.join(extra, 'run'), baseDeps()).ok, false);
    assert.strictEqual(free.protectedRelation(path.join(extra, 'run')), 'inside');
  } finally {
    fs.unlinkSync(cfgFile);
    free._resetProtectedCache();
  }
  assert.strictEqual(free.isProtected(path.join(extra, 'run'), { deps: { home: HOME } }), false);
});

test('never-rules: protected, ancestor, symlink, .git, /, home, ~/Code, outside roots', () => {
  const deps = baseDeps();
  const refuse = (p) => {
    const r = free.checkPath(p, deps);
    assert.strictEqual(r.ok, false, `${p} must be refused`);
    return r.reason;
  };
  refuse(path.join(PROT, 'brain.txt'));
  refuse(path.dirname(PROT));
  refuse(path.join(HOME, 'link-into'));
  refuse(path.join(REPO, '.git'));
  refuse(path.join(REPO, '.git', 'HEAD'));
  refuse('/');
  refuse(HOME);
  refuse(path.join(HOME, 'Code'));
  refuse(REPO); // contains .git
  refuse('/usr/bin');
  refuse(os.tmpdir());
  refuse(path.join(HOME, '.claude', 'projects'));
  refuse(path.join(HOME, '.claude'));
  refuse(path.join(SWITCH, 'vault.json').replace('vault.json', ''));
  assert(fs.existsSync(path.join(PROT, 'brain.txt')));
});

test('git: a non-ignored file or folder of a real repo is refused; ignored node_modules is allowed', async () => {
  const deps = baseDeps();
  let r = await free.gitIgnored(path.join(REPO, 'untracked.txt'), deps);
  assert.strictEqual(r.ok, false);
  r = await free.gitIgnored(path.join(REPO, 'tracked.txt'), deps);
  assert.strictEqual(r.ok, false);
  r = await free.validateRegen(path.join(REPO, 'build'), deps);
  assert.strictEqual(r.ok, false, 'build/ exists but git does not ignore it');
  r = await free.validateRegen(path.join(REPO, 'node_modules'), deps);
  assert.strictEqual(r.ok, true, r.reason);
});

test('disk.collect finds the repo, its ignored node_modules (not build/), and the protected row', async () => {
  const deps = baseDeps();
  fs.mkdirSync(path.join(HOME, '.claude-envs', 'quds2'), { recursive: true });
  fs.symlinkSync(path.join(HOME, '.claude', 'projects'), path.join(HOME, '.claude-envs', 'quds2', 'projects'));
  const t0 = Date.now();
  await disk.collect({ fresh: true, deps });
  await disk.waitForScan();
  const tw = Date.now();
  const d = await disk.collect({ deps });
  const warmMs = Date.now() - tw;
  assert(warmMs < 200, `warm collect took ${warmMs} ms`);
  assert(fs.existsSync(disk.structFile(deps)), 'structure cached');
  void t0;
  const envLoc = d.locations.find((l) => l.id === 'env_transcripts_quds2');
  assert(envLoc && envLoc.linkTo && envLoc.bytes === null && envLoc.tier === 'work', 'symlinked env projects: not sized twice');
  assert.strictEqual(free.checkPath(path.join(HOME, '.claude-envs', 'quds2', 'projects'), deps).ok, false, 'a link to transcripts is never freed');
  const pr = d.projects.find((p) => p.path === REPO);
  assert(pr, 'repo listed');
  assert.deepStrictEqual(pr.reclaimable.map((x) => x.kind), ['node_modules']);
  assert(pr.reclaimable[0].bytes >= 5000);
  assert.strictEqual(pr.git.branch, 'main');
  assert.strictEqual(pr.git.dirty, 2); // build/ and untracked.txt
  const prot = d.projects.find((p) => p.protected);
  assert(prot && prot.path === PROT, 'protected row');
  assert.strictEqual(prot.bytes, null);
  const loc = d.locations.find((l) => l.tier === 'protected' && l.path === PROT);
  assert(loc && loc.bytes === null);
  const cache = JSON.parse(fs.readFileSync(disk.cacheFile(deps), 'utf8'));
  assert(!Object.keys(cache.entries).some((k) => free.within(k, PROT) || free.within(PROT, k)), 'nothing in or above the protected path was sized');
  assert.strictEqual(d.scanning, false);
});

test('catalog is pure assembly: no subprocess at all', async () => {
  const d = await disk.collect({ fresh: true, deps: baseDeps() });
  const calls = [];
  const deps = baseDeps({ execFile: (file, args, opts, cb) => { calls.push([path.basename(file), ...args]); setImmediate(() => cb(new Error('no subprocess allowed'), '', '')); } });
  const s = { sessions: [] };
  const m = { occupiedCwds: [] };
  const t0 = Date.now();
  const items = await free.catalog({ disk: d, sessions: s, machine: m, deps });
  const ms = Date.now() - t0;
  assert.deepStrictEqual(calls, []);
  assert(items.length > 0);
  assert(ms < 200, `catalog took ${ms} ms`);
});

test('catalog -> preview -> apply: ignored node_modules goes to the Trash', async () => {
  const deps = baseDeps();
  const d = await disk.collect({ deps });
  const items = await free.catalog({ disk: d, deps });
  const nm = items.find((i) => i.path === path.join(REPO, 'node_modules'));
  assert(nm && nm.verb === 'trash' && nm.group === 'review' && nm.preselected === false);
  assert.strictEqual(nm.id, d.projects.find((p) => p.path === REPO).reclaimable[0].freeId, 'disk freeId equals catalog id');
  const pv = await free.preview([nm.id], { deps });
  assert(pv.planId);
  assert.strictEqual(pv.items.length, 1);
  const res = await free.apply(pv.planId, { deps });
  assert.strictEqual(res.results[0].ok, true, res.results[0].error);
  assert(!fs.existsSync(path.join(REPO, 'node_modules')));
  assert(fs.existsSync(path.join(HOME, '.Trash', 'node_modules', 'pkg', 'index.js')));
  assert(fs.existsSync(path.join(REPO, 'tracked.txt')) && fs.existsSync(path.join(REPO, 'build', 'out.txt')));
  const log = fs.readFileSync(path.join(SWITCH, 'ui-actions.jsonl'), 'utf8').trim().split('\n').map((x) => JSON.parse(x));
  assert(log.some((e) => e.verb === 'trash' && e.outcome === 'ok'));
});

test('worktrees: a clean, quiet, unlocked, unoccupied one goes to the Trash and is pruned (branch kept); dirty, locked, recent or occupied ones are not offered and are refused', async () => {
  const W = path.join(HOME, 'Code', '.wt');
  const names = ['clean', 'dirty', 'locked', 'recent', 'occupied'];
  const wt = {};
  for (const n of names) {
    wt[n] = path.join(W, n);
    g(REPO, 'worktree', 'add', '-q', '-b', `b-${n}`, wt[n]);
  }
  g(REPO, 'worktree', 'lock', wt.locked);
  fs.writeFileSync(path.join(wt.dirty, 'tracked.txt'), 'changed');
  fs.writeFileSync(path.join(wt.clean, 'ignored-output.log'), 'x'); // untracked -> would not be clean...
  fs.unlinkSync(path.join(wt.clean, 'ignored-output.log')); // ...so remove it again
  const old = (Date.now() - 3 * 86400 * 1000) / 1000;
  const age = (p) => {
    const gitFile = path.join(p, '.git');
    const admin = path.resolve(p, fs.readFileSync(gitFile, 'utf8').match(/gitdir:\s*(.+)/)[1].trim());
    for (const x of [path.join(admin, 'HEAD'), gitFile, p]) fs.utimesSync(x, old, old);
  };
  for (const n of ['clean', 'dirty', 'locked', 'occupied']) age(wt[n]);
  const real = (p) => fs.realpathSync(p);
  const live = { sessionIds: new Set(), cwds: [path.join(real(wt.occupied), 'sub')], pwds: [], mentions: [] };
  const deps = baseDeps({ liveRefs: live });
  await disk.collect({ fresh: true, deps });
  const d = await disk.collect({ deps });
  const items = await free.catalog({ disk: d, deps });
  const wtItems = items.filter((i) => i.kind === 'worktree');
  assert.deepStrictEqual(wtItems.map((i) => path.basename(i.path)), ['clean']);
  const it = wtItems[0];
  assert.strictEqual(it.verb, 'trash');
  assert.strictEqual(it.parent, REPO);
  assert(it.consequence.includes('הענף') && it.consequence.includes('בפח'));
  // forced: each excluded one is refused by the validator itself
  for (const n of ['dirty', 'locked', 'recent', 'occupied']) {
    const v = await free.validateWorktree(real(wt[n]), REPO, deps, live);
    assert.strictEqual(v.ok, false, `${n} must be refused`);
  }
  assert.strictEqual((await free.validateWorktree(REPO, REPO, deps, live)).ok, false, 'main worktree refused');
  // an id the catalog did not issue for them is refused at preview
  const forced = free.idFor('trash', free.idTarget(real(wt.dirty), deps));
  const pv = await free.preview([it.id, forced], { deps });
  assert.deepStrictEqual(pv.refused.map((r) => r.id), [forced]);
  const res = await free.apply(pv.planId, { deps });
  assert.strictEqual(res.results[0].ok, true, res.results[0].error);
  assert(!fs.existsSync(wt.clean));
  assert(fs.existsSync(path.join(HOME, '.Trash', 'clean', 'tracked.txt')), 'folder is in the Trash');
  const listed = g(REPO, 'worktree', 'list', '--porcelain');
  assert(!listed.includes(real(W) + '/clean\n') && !listed.includes(wt.clean + '\n'), 'git no longer lists it');
  assert.strictEqual(g(REPO, 'rev-parse', '--verify', '-q', 'refs/heads/b-clean').trim().length, 40, 'branch still exists');
  for (const n of ['dirty', 'locked', 'recent', 'occupied']) assert(fs.existsSync(wt[n]), n);
  // the catalog holds disk verbs only
  assert(items.every((i) => ['delete', 'truncate', 'trash'].includes(i.verb)));
  assert(items.every((i) => typeof i.kind === 'string' && 'parent' in i));
});

test('du: a path that timed out once is retried with the long limit', async () => {
  const seen = [];
  let first = true;
  const ex = makeExec((b, a) => {
    if (b !== 'taskpolicy') return undefined;
    return { _timeout: true };
  });
  const cacheDir = path.join(tmpRoot, 'du-cache');
  const deps = baseDeps({
    cacheDir,
    execFile: (file, args, opts, cb) => {
      if (path.basename(file) === 'taskpolicy') {
        seen.push(opts.timeout);
        const e = new Error('killed');
        if (first) {
          first = false;
          e.killed = true;
          e.signal = 'SIGTERM';
          return setImmediate(() => cb(e, '', ''));
        }
        return setImmediate(() => cb(null, `42\t${args[args.length - 1]}\n`, ''));
      }
      return ex(file, args, opts, cb);
    },
  });
  void ex;
  await disk.waitForScan(); // no pass of an earlier test may still run
  const p = path.join(HOME, 'Code', 'proj');
  // first measurement times out at the default limit
  const r1 = await disk.du(p, deps, { timeoutMs: disk.DU_TIMEOUT_MS, timedOut: new Set() });
  assert.strictEqual(r1, null);
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(path.join(cacheDir, 'du.json'), JSON.stringify({ entries: { [p]: { bytes: null, measuredAt: null, timedOut: true, failedAt: 0 } } }));
  fs.writeFileSync(disk.structFile(deps), JSON.stringify({ readAt: Date.now(), projects: [{ path: p, protected: false, git: null, reclaimable: [] }], worktrees: [] }));
  await disk.collect({ deps });
  await disk.waitForScan();
  assert.deepStrictEqual(seen.slice(0, 1), [disk.DU_TIMEOUT_MS]);
  assert(seen.includes(disk.DU_LONG_TIMEOUT_MS), `retry used ${seen.join(',')}`);
  assert.strictEqual(disk.loadCache(deps).entries[p].bytes, 42 * 1024);
});

test('leftover tmp files: one item with count, exact pattern, age threshold; real .json never matched', async () => {
  const deps = baseDeps();
  const rate = path.join(SWITCH, 'rate');
  fs.mkdirSync(rate, { recursive: true });
  const old = (Date.now() - 20 * 60 * 1000) / 1000;
  const mk = (n, age) => {
    const p = path.join(rate, n);
    fs.writeFileSync(p, '{"x":1}');
    if (age) fs.utimesSync(p, age, age);
    return p;
  };
  const a = mk('.11111111-2222-3333-4444-555555555555.json.tmp-123', old);
  const b = mk('.22222222-2222-3333-4444-555555555555.json.tmp-456', old);
  const c = mk('.33333333-2222-3333-4444-555555555555.json.tmp-789', old);
  const fresh = mk('.44444444-2222-3333-4444-555555555555.json.tmp-1', null);
  const real1 = mk('55555555-2222-3333-4444-555555555555.json', old);
  const real2 = mk('.66666666-2222-3333-4444-555555555555.json', old);
  const real3 = mk('x.tmp-12.json', old);
  const real4 = mk('.y.json.tmp-12.bak', old);
  const items = await free.catalog({ deps });
  const lefts = items.filter((i) => i.group === 'leftover' && i.verb === 'delete' && i.count != null && i.path === rate);
  assert.strictEqual(lefts.length, 1);
  assert.strictEqual(lefts[0].count, 3);
  assert.strictEqual(lefts[0].preselected, true);
  const pv = await free.preview([lefts[0].id], { deps });
  const res = await free.apply(pv.planId, { deps });
  assert.strictEqual(res.results[0].ok, true);
  assert.strictEqual(res.results[0].count, 3);
  for (const p of [a, b, c]) assert(!fs.existsSync(p));
  for (const p of [fresh, real1, real2, real3, real4]) assert(fs.existsSync(p), p);
});

test('truncate keeps exactly the last 5 MB of an oversized log', async () => {
  const deps = baseDeps();
  const logp = path.join(SWITCH, 'service.log');
  const size = 21 * 1024 * 1024 + 123;
  const buf = Buffer.alloc(size);
  for (let i = 0; i < size; i++) buf[i] = (i * 7 + (i >> 11)) & 0xff;
  fs.writeFileSync(logp, buf);
  const items = await free.catalog({ deps });
  const t = items.find((i) => i.verb === 'truncate' && i.path === logp);
  assert(t && t.group === 'leftover');
  const pv = await free.preview([t.id], { deps });
  const res = await free.apply(pv.planId, { deps });
  assert.strictEqual(res.results[0].ok, true, res.results[0].error);
  const after = fs.readFileSync(logp);
  assert.strictEqual(after.length, 5 * 1024 * 1024);
  assert(after.equals(buf.subarray(size - 5 * 1024 * 1024)));
  assert.strictEqual(res.results[0].bytes, size - 5 * 1024 * 1024);
});

test('stale lock of a dead pid is a leftover; a live one is not', async () => {
  const kill = (pid, sig) => {
    if (pid === 777777) {
      const e = new Error('ESRCH');
      e.code = 'ESRCH';
      throw e;
    }
  };
  const deps = baseDeps({ kill });
  fs.writeFileSync(path.join(SWITCH, 'run.lock'), JSON.stringify({ pid: 777777, ts: 1 }));
  fs.writeFileSync(path.join(SWITCH, 'watch.lock'), JSON.stringify({ pid: process.pid, ts: 1 }));
  const items = await free.catalog({ deps });
  assert(items.some((i) => i.path === path.join(SWITCH, 'run.lock')));
  assert(!items.some((i) => i.path === path.join(SWITCH, 'watch.lock')));
});

test('package cache in the closed list is deletable; a symlinked cache root is only unlinked', async () => {
  const deps = baseDeps();
  const npm = path.join(HOME, '.npm', '_cacache');
  fs.mkdirSync(path.join(npm, 'x'), { recursive: true });
  fs.writeFileSync(path.join(npm, 'x', 'blob'), 'b'.repeat(100));
  const uvTarget = path.join(HOME, 'Code', 'keep-me');
  fs.mkdirSync(uvTarget, { recursive: true });
  fs.writeFileSync(path.join(uvTarget, 'precious'), 'p');
  fs.mkdirSync(path.join(HOME, '.cache'), { recursive: true });
  fs.symlinkSync(uvTarget, path.join(HOME, '.cache', 'uv'));
  const items = await free.catalog({ deps });
  const ids = items.filter((i) => i.group === 'cache').map((i) => i.id);
  assert.strictEqual(ids.length, 2);
  const pv = await free.preview(ids, { deps });
  const res = await free.apply(pv.planId, { deps });
  assert(res.results.every((r) => r.ok), JSON.stringify(res.results));
  assert(!fs.existsSync(npm));
  assert(!fs.existsSync(path.join(HOME, '.cache', 'uv')));
  assert(fs.existsSync(path.join(uvTarget, 'precious')), 'link target untouched');
  // a path that is not on the closed list is refused
  assert.strictEqual(free.validateCache(path.join(HOME, '.npm'), deps).ok, false);
});

test('plan ids are single use and expire; ids the catalog did not issue are refused', async () => {
  let clock = Date.now();
  const deps = baseDeps({ now: () => clock });
  const rate = path.join(SWITCH, 'rate');
  const p = path.join(rate, '.77777777-2222-3333-4444-555555555555.json.tmp-9');
  const mkOld = () => {
    fs.writeFileSync(p, 'x');
    const t = (Date.now() - 3600 * 1000) / 1000;
    fs.utimesSync(p, t, t);
  };
  mkOld();
  const items = await free.catalog({ deps });
  const id = items.find((i) => i.path === rate).id;
  const pv = await free.preview([id, 'deadbeefdeadbeefdead', '../../etc/passwd'], { deps });
  assert.strictEqual(pv.refused.length, 2);
  assert(pv.refused.every((r) => r.reason.includes('לא הונפק')));
  const r1 = await free.apply(pv.planId, { deps });
  assert.strictEqual(r1.results.length, 1);
  const r2 = await free.apply(pv.planId, { deps });
  assert(r2.error && r2.results.length === 0, 'second use refused');
  mkOld();
  const pv2 = await free.preview([id], { deps });
  clock += 6 * 60 * 1000;
  const r3 = await free.apply(pv2.planId, { deps });
  assert(r3.error && r3.error.includes('פגה'));
  assert(fs.existsSync(p), 'expired plan did nothing');
  const r4 = await free.apply('not-a-plan', { deps });
  assert(r4.error);
  fs.unlinkSync(p);
});

test('scratch: offered only when two levels are quiet for 7 days, no .git at depth 1-3, under 2,000 entries, and nothing live names it', async () => {
  const sdir = path.join(SCRATCH, 's');
  fs.mkdirSync(sdir, { recursive: true });
  const old = (Date.now() - 10 * 86400 * 1000) / 1000;
  const ageTree = (p) => {
    // deepest first, so a parent's mtime is not refreshed by the child's utimes
    const all = [];
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const q = path.join(d, e.name);
        if (e.isDirectory()) walk(q);
        all.push(q);
      }
    };
    walk(p);
    for (const q of all) fs.utimesSync(q, old, old);
    fs.utimesSync(p, old, old);
  };
  const mkd = (p) => {
    fs.mkdirSync(path.join(p, 'scratchpad'), { recursive: true });
    fs.writeFileSync(path.join(p, 'scratchpad', 'f'), 'x');
  };
  for (const k of ['111', '222', '444', '555', '666', '777']) mkd(path.join(sdir, k));
  fs.mkdirSync(path.join(sdir, '444', 'scratchpad', 'repo', '.git'), { recursive: true }); // a worktree/repo at depth 3
  fs.writeFileSync(path.join(sdir, '555', 'scratchpad', 'wt.git'), 'x');
  fs.writeFileSync(path.join(sdir, '555', 'scratchpad', '.git'), 'gitdir: /x'); // a .git file at depth 2
  for (let i = 0; i < 2001; i++) fs.writeFileSync(path.join(sdir, '777', 'scratchpad', `f${i}`), '');
  for (const k of ['111', '222', '444', '555', '666', '777']) ageTree(path.join(sdir, k));
  // 666: level 1 is old, but something at level 2 changed 3 days ago (inside the 7 days)
  const recent = (Date.now() - 3 * 86400 * 1000) / 1000;
  fs.utimesSync(path.join(sdir, '666', 'scratchpad', 'f'), recent, recent);
  fs.mkdirSync(path.join(sdir, '333', 'scratchpad'), { recursive: true }); // fresh
  const proj = path.join(SCRATCH, '-Users-x-proj');
  fs.mkdirSync(path.join(proj, 'live-sid'), { recursive: true });
  ageTree(proj);
  const live = { sessionIds: new Set(['live-sid']), cwds: [], pwds: [], commands: [], claudeAlive: false, mentions: [`123 claude HERDR_PANE_ID=w:p1 TMPDIR=${path.join(sdir, '222')}/scratchpad`] };
  const deps = baseDeps({ liveRefs: live });
  const got = (await free.scanScratch(deps)).map((v) => path.basename(v.real));
  assert.deepStrictEqual(got, ['111']);
  const reasonOf = (k) => free.validateScratch(path.join(sdir, k), live, deps).reason;
  assert(reasonOf('444').includes('.git'));
  assert(reasonOf('555').includes('.git'));
  assert(reasonOf('666').includes('7'));
  assert(reasonOf('777').includes('2,000'));
  // the catalog assembles from the cached structure and the handed occupancy (no process mentions there)
  const d = await disk.collect({ fresh: true, deps });
  const items = await free.catalog({ disk: d, deps: baseDeps({ liveRefs: Object.assign({}, live, { mentions: [] }) }) });
  const sc = items.find((i) => i.verb === 'trash' && i.path === SCRATCH);
  assert(sc && sc.count === 2, `catalog count ${sc && sc.count}`);
  // preview runs the full live rule: the folder a live process mentions drops out
  const pv = await free.preview([sc.id], { deps });
  assert.strictEqual(pv.items[0].count, 1);
  const res = await free.apply(pv.planId, { deps });
  assert.strictEqual(res.results[0].ok, true, res.results[0].error);
  assert(!fs.existsSync(path.join(sdir, '111')));
  for (const k of ['222', '333', '444', '555', '666', '777']) assert(fs.existsSync(path.join(sdir, k)), k);
  assert(fs.existsSync(path.join(proj, 'live-sid')));
  // unknown liveness -> nothing offered
  assert.deepStrictEqual(await free.scanScratch(baseDeps({ liveRefs: null, execFile: makeExec((b) => (b === 'ps' ? { code: 1 } : undefined)) })), []);
});

test('model cache has no button: no item, location row has no freeId', async () => {
  const deps = baseDeps();
  fs.mkdirSync(path.join(HOME, '.cache', 'huggingface', 'hub'), { recursive: true });
  const d = await disk.collect({ deps });
  const loc = d.locations.find((l) => l.id === 'huggingface');
  assert(loc && loc.tier === 'review' && loc.freeId === null && loc.what.includes('NeoCortex'));
  const items = await free.catalog({ disk: d, deps });
  assert(!items.some((i) => i.path && i.path.includes('huggingface')));
  assert(!items.some((i) => i.kind === 'model_cache'));
  const forced = free.idFor('trash', free.idTarget(path.join(HOME, '.cache', 'huggingface'), deps));
  const pv = await free.preview([forced], { deps });
  assert.strictEqual(pv.refused.length, 1);
});

test('package caches: refused while the tool that uses them runs; claude-cli cache only with no Claude Code alive; unreadable list refused', async () => {
  const deps = baseDeps();
  const npm = path.join(HOME, '.npm', '_cacache');
  const gradle = path.join(HOME, '.gradle', 'caches');
  const cli = path.join(HOME, 'Library', 'Caches', 'claude-cli-nodejs');
  const pw = path.join(HOME, 'Library', 'Caches', 'ms-playwright');
  const pip = path.join(HOME, 'Library', 'Caches', 'pip');
  const uv = path.join(HOME, '.cache', 'uv');
  for (const p of [npm, gradle, cli, pw, pip]) fs.mkdirSync(p, { recursive: true });
  const L = (cmds, claudeAlive = false) => ({ sessionIds: new Set(), cwds: [], pwds: [], mentions: [], claudeAlive, commands: cmds.map((c) => ({ argv0: path.basename(c.split(' ')[0]), cmd: c })) });
  const use = (p, live) => free.cacheInUse(p, live, deps);
  assert.strictEqual(use(gradle, L(['/usr/bin/java -cp x org.gradle.launcher.daemon.bootstrap.GradleDaemon 8.7'])), 'gradle רץ עכשיו ומשתמש במטמון הזה');
  assert.strictEqual(use(gradle, L(['/bin/zsh -l'])), null);
  assert(use(npm, L(['/opt/homebrew/bin/npx some-mcp'])));
  assert(use(npm, L(['node /opt/homebrew/lib/node_modules/npm/bin/npm-cli.js install'])));
  assert.strictEqual(use(npm, L(['node server.js'])), null);
  assert(use(uv, L(['/opt/homebrew/bin/uvx tool'])));
  assert(use(pip, L(['/usr/bin/python3 -m pip install x'])));
  assert.strictEqual(use(pip, L(['/usr/bin/python3 -m pipx'])), null);
  assert(use(pw, L(['node /x/node_modules/playwright/cli.js test'])));
  assert(use(cli, L([], true)).includes('Claude Code'));
  assert.strictEqual(use(cli, L([], false)), null);
  assert(use(gradle, { sessionIds: new Set(), cwds: [] }).includes('לא נקראה'), 'no command list -> refused');
  // catalog: offered only for idle tools; preview refuses once the tool starts
  const live = L(['/usr/bin/java org.gradle.launcher.daemon.bootstrap.GradleDaemon'], true);
  const items = await free.catalog({ deps: baseDeps({ liveRefs: live }) });
  const caches = items.filter((i) => i.kind === 'package_cache').map((i) => i.path);
  assert(!caches.includes(gradle) && !caches.includes(cli));
  assert(caches.includes(npm) && caches.includes(pw));
  const npmItem = items.find((i) => i.path === npm);
  const pv = await free.preview([npmItem.id], { deps: baseDeps({ liveRefs: L(['/opt/homebrew/bin/npm ci']) }) });
  assert.strictEqual(pv.refused.length, 1);
  assert(pv.refused[0].reason.includes('npm רץ'));
  assert(fs.existsSync(npm));
});

test('regen folder: refused while anything lives in its repository (session cwd, process PWD, or a command running out of the folder)', async () => {
  const R2 = path.join(HOME, 'Code', 'busyrepo');
  fs.mkdirSync(path.join(R2, '.venv', 'bin'), { recursive: true });
  g(R2, 'init', '-q');
  fs.writeFileSync(path.join(R2, '.gitignore'), '.venv/\n');
  g(R2, 'add', '.gitignore');
  g(R2, 'commit', '-q', '-m', 'i');
  const venv = path.join(R2, '.venv');
  const Q = { sessionIds: new Set(), cwds: [], pwds: [], mentions: [], commands: [], claudeAlive: false };
  const reason = 'משהו חי עובד בפרויקט הזה עכשיו';
  assert.strictEqual(free.regenBusy(venv, R2, Q), null);
  assert.strictEqual(free.regenBusy(venv, R2, Object.assign({}, Q, { cwds: [path.join(R2, 'src')] })), reason);
  assert.strictEqual(free.regenBusy(venv, R2, Object.assign({}, Q, { pwds: [R2] })), reason);
  assert.strictEqual(free.regenBusy(venv, R2, Object.assign({}, Q, { commands: [{ argv0: 'python', cmd: `${venv}/bin/python -m daemon` }] })), reason);
  assert.strictEqual(free.regenBusy(venv, R2, Object.assign({}, Q, { commands: [{ argv0: 'python', cmd: `${R2}/.venvx/bin/python` }] })), null);
  assert(free.regenBusy(venv, R2, { cwds: [] }).includes('לא נקראה'));
  // catalog: not offered while a daemon runs with PWD in the repo
  const d = await disk.collect({ fresh: true, deps: baseDeps() });
  const busy = Object.assign({}, Q, { pwds: [R2] });
  const items = await free.catalog({ disk: d, deps: baseDeps({ liveRefs: busy }) });
  assert(!items.some((i) => i.path === venv));
  const quiet = await free.catalog({ disk: d, deps: baseDeps() });
  const it = quiet.find((i) => i.path === venv);
  assert(it, 'offered when nothing lives there');
  // preview with the live rule: a session moved into the repo after the catalog
  const pv = await free.preview([it.id], { deps: baseDeps({ liveRefs: Object.assign({}, Q, { cwds: [R2] }) }) });
  assert.strictEqual(pv.refused[0].reason, reason);
  assert(fs.existsSync(venv));
});

test('apply re-validates at the moment of acting: a path swapped for a symlink into the protected tree is refused', async () => {
  const deps = baseDeps();
  const nm = path.join(REPO, 'node_modules');
  fs.mkdirSync(path.join(nm, 'p'), { recursive: true });
  const d = await disk.collect({ fresh: true, deps }); // structure is cached; the folder is new
  const items = await free.catalog({ disk: d, deps });
  const it = items.find((i) => i.path === nm);
  assert(it);
  const pv = await free.preview([it.id], { deps });
  fs.rmSync(nm, { recursive: true });
  fs.symlinkSync(PROT, nm);
  const res = await free.apply(pv.planId, { deps });
  assert.strictEqual(res.results[0].ok, false);
  assert(fs.existsSync(path.join(PROT, 'brain.txt')));
  assert(fs.lstatSync(nm).isSymbolicLink());
  fs.unlinkSync(nm);
});

// --- review fixes ----------------------------------------------------------------------------------

test('review 1: a git-ignored regen folder with a nested .git at any depth is not offered and refused; a capped walk is not offered', async () => {
  const R3 = path.join(HOME, 'Code', 'nestedrepo');
  fs.mkdirSync(path.join(R3, '.venv', 'src', 'pkg', '.git'), { recursive: true }); // pip -e git+ clone
  fs.writeFileSync(path.join(R3, '.venv', 'src', 'pkg', 'work.py'), 'uncommitted');
  fs.mkdirSync(path.join(R3, 'node_modules', 'a'), { recursive: true });
  g(R3, 'init', '-q');
  fs.writeFileSync(path.join(R3, '.gitignore'), '.venv/\nnode_modules/\n');
  g(R3, 'add', '.gitignore');
  g(R3, 'commit', '-q', '-m', 'i');
  const deps = baseDeps();
  const w = free.gitWalk(path.join(R3, '.venv'), deps);
  assert.strictEqual(w.hasGit, true);
  assert.strictEqual(free.gitWalk(path.join(R3, 'node_modules'), deps).hasGit, false);
  assert.strictEqual(free.gitWalk(path.join(R3, 'node_modules'), deps, 0).over, true, 'cap reached -> over');
  assert.strictEqual(free.gitWalkReason({ over: true }), 'גדולה מדי לבדיקה מלאה');
  const v = await free.validateRegen(path.join(R3, '.venv'), deps);
  assert.strictEqual(v.ok, false);
  assert(v.reason.includes('.git'));
  const d = await disk.collect({ fresh: true, deps });
  const pr = d.projects.find((p) => p.path === R3);
  const venv = pr.reclaimable.find((x) => x.kind === '.venv');
  assert.strictEqual(venv.nestedGit, true);
  assert(d.regenWalk && d.regenWalk.hasGit >= 1);
  const items = await free.catalog({ disk: d, deps });
  assert(!items.some((i) => i.path === path.join(R3, '.venv')), 'nested .git -> not offered');
  assert(items.some((i) => i.path === path.join(R3, 'node_modules')), 'clean one offered');
  // the .git appears after the catalog: preview refuses
  const nm = items.find((i) => i.path === path.join(R3, 'node_modules'));
  fs.mkdirSync(path.join(R3, 'node_modules', 'a', 'b', '.git'), { recursive: true });
  const pv = await free.preview([nm.id], { deps });
  assert.strictEqual(pv.refused.length, 1);
  assert(fs.existsSync(path.join(R3, '.venv', 'src', 'pkg', 'work.py')));
});

test('review 2: a glob plan acts only on the exact paths preview validated', async () => {
  const deps = baseDeps();
  const rate = path.join(SWITCH, 'rate');
  fs.mkdirSync(rate, { recursive: true });
  for (const n of fs.readdirSync(rate)) if (free.TMP_RE.test(n)) fs.unlinkSync(path.join(rate, n));
  const old = (Date.now() - 3600 * 1000) / 1000;
  const mkTmp = (n) => {
    const p = path.join(rate, n);
    fs.writeFileSync(p, 'x');
    fs.utimesSync(p, old, old);
    return p;
  };
  const a = mkTmp('.a1111111-0000-0000-0000-000000000000.json.tmp-1');
  const items = await free.catalog({ deps });
  const it = items.find((i) => i.kind === 'leftover_tmp');
  const pv = await free.preview([it.id], { deps });
  assert.strictEqual(pv.items[0].count, 1);
  const b = mkTmp('.b2222222-0000-0000-0000-000000000000.json.tmp-2'); // appears after review
  const res = await free.apply(pv.planId, { deps });
  assert.strictEqual(res.results[0].count, 1);
  assert(!fs.existsSync(a));
  assert(fs.existsSync(b), 'a file that was not in the reviewed list stays');
  fs.unlinkSync(b);
  // scratch: same binding, and the detail text states the 7-day rule
  const sdir = path.join(SCRATCH, 's');
  const old10 = (Date.now() - 10 * 86400 * 1000) / 1000;
  const mk = (k) => {
    const p = path.join(sdir, k);
    fs.mkdirSync(path.join(p, 'scratchpad'), { recursive: true });
    for (const q of [path.join(p, 'scratchpad'), p]) fs.utimesSync(q, old10, old10);
    return p;
  };
  const s1 = mk('9001');
  const live = { sessionIds: new Set(), cwds: [], pwds: [], mentions: [], commands: [], claudeAlive: false };
  const d2 = await disk.collect({ fresh: true, deps: baseDeps({ liveRefs: live }) });
  const it2 = (await free.catalog({ disk: d2, deps: baseDeps({ liveRefs: live }) })).find((i) => i.kind === 'scratch');
  assert(it2 && it2.detail.includes('7 ימים') && !it2.detail.includes('24'));
  const pv2 = await free.preview([it2.id], { deps: baseDeps({ liveRefs: live }) });
  const n0 = pv2.items[0].count;
  const s2 = mk('9002'); // qualifies too, but was not reviewed
  const res2 = await free.apply(pv2.planId, { deps: baseDeps({ liveRefs: live }) });
  assert.strictEqual(res2.results[0].count, n0);
  assert(!fs.existsSync(s1));
  assert(fs.existsSync(s2), 'not in the plan -> untouched');
});

test('review 3: a claude pane with no known session id is not closable; teammates found through any session file in its tree', async () => {
  const sid2 = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const st = world();
  // no session file for the lead: remove the mapping by giving the lead another pid
  st.psEnv = st.psEnv.map((x) => x.replace(' 1000   900 claude', ' 1010   900 claude').replace(' 1001  1000 node', ' 1001  1010 node'));
  st.psStats = st.psStats.map((x) => x.replace(' 1000   900  12.5', ' 1010   900  12.5').replace(' 1001  1000   1.5', ' 1001  1010   1.5'));
  let d = await sessions.collect({ deps: baseDeps({ execFile: makeExec(herdrWorld(st)) }) });
  let p = d.sessions.find((s) => s.id === 'wA:p1');
  assert.strictEqual(p.sessionId, null);
  assert.strictEqual(p.holds.known, false);
  assert(p.close.reasons.includes('מזהה הסשן לא ידוע, ולכן אי אפשר לדעת אם יש לו צוות'));
  // a session file of a process in the tree (pid 1001) gives an id; a teammate in another pane points at it
  const f = path.join(HOME, '.claude', 'sessions', '1001.json');
  fs.writeFileSync(f, JSON.stringify({ pid: 1001, sessionId: sid2, cwd: PROJ, status: 'idle' }));
  st.psEnv.push(`  1201  1 claude --parent-session-id ${sid2} --agent-name worker HERDR_PANE_ID=wB:p2`);
  st.psStats.push('  1201  1   0.0  100 00:10 claude --parent-session-id x');
  d = await sessions.collect({ deps: baseDeps({ execFile: makeExec(herdrWorld(st)) }) });
  p = d.sessions.find((s) => s.id === 'wA:p1');
  assert.strictEqual(p.holds.team, 1);
  assert.strictEqual(p.close.allowed, false);
  fs.unlinkSync(f);
});

test('review 4: truncate works in place; a writer holding an append descriptor keeps writing into the short file; a planted symlink is refused', async () => {
  const dir = path.join(tmpRoot, 'trunc');
  fs.mkdirSync(dir, { recursive: true });
  const log = path.join(dir, 'service.log');
  const size = 21 * 1024 * 1024;
  const buf = Buffer.alloc(size);
  for (let i = 0; i < size; i++) buf[i] = 65 + (i % 26);
  fs.writeFileSync(log, buf);
  const fd = fs.openSync(log, 'a');
  const child = childProcess.spawn(process.execPath, ['-e', 'process.stdin.on("data",()=>process.stdout.write("watch: next line\\n"))'], { stdio: ['pipe', fd, fd] });
  fs.closeSync(fd);
  await new Promise((r) => setTimeout(r, 200));
  const ino = fs.statSync(log).ino;
  const freed = free.truncateTail(log);
  assert.strictEqual(freed, size - 5 * 1024 * 1024);
  const after = fs.readFileSync(log);
  assert.strictEqual(after.length, 5 * 1024 * 1024);
  assert(after.equals(buf.subarray(size - 5 * 1024 * 1024)));
  assert.strictEqual(fs.statSync(log).ino, ino, 'same file, no rename');
  child.stdin.write('x');
  await new Promise((r) => setTimeout(r, 300));
  const later = fs.readFileSync(log);
  assert.strictEqual(later.length, 5 * 1024 * 1024 + 'watch: next line\n'.length, 'the writer appends to the short file');
  assert(later.toString('utf8', later.length - 17) === 'watch: next line\n');
  child.kill();
  // the volume sees the shrink (allocated blocks)
  assert(fs.statSync(log).blocks * 512 < 6 * 1024 * 1024);
  // a symlink in place of the log is refused (O_NOFOLLOW), and its target is untouched
  const victim = path.join(dir, 'victim.txt');
  fs.writeFileSync(victim, 'precious');
  const link = path.join(dir, 'switch.log');
  fs.symlinkSync(victim, link);
  assert.throws(() => free.truncateTail(link));
  assert.strictEqual(fs.readFileSync(victim, 'utf8'), 'precious');
  // a hard-linked log is refused
  const hl = path.join(dir, 'hl.log');
  fs.writeFileSync(hl, 'x'.repeat(100));
  fs.linkSync(hl, path.join(dir, 'hl2.log'));
  assert.throws(() => free.truncateTail(hl, 10), /link/);
  // consequence text is honest about a running watcher
  const lp = path.join(SWITCH, 'switch.log');
  fs.writeFileSync(lp, Buffer.alloc(21 * 1024 * 1024, 66));
  const item = (await free.catalog({ deps: baseDeps() })).find((i) => i.path === lp);
  assert(item.consequence.includes('אם ה-watcher רץ, הוא ימשיך לכתוב לסוף הקובץ המקוצר'));
  fs.unlinkSync(lp);
});

test('review 5: a protected entry that is itself a symlink protects its target too', () => {
  const target = path.join(HOME, 'real-brain');
  fs.mkdirSync(path.join(target, 'w'), { recursive: true });
  const linkProt = path.join(HOME, 'brain-link');
  fs.symlinkSync(target, linkProt);
  free._resetProtectedCache();
  const deps = { home: HOME, protectedPaths: [linkProt] };
  assert.strictEqual(free.isProtected(path.join(target, 'w'), { deps }), true, 'target protected');
  assert.strictEqual(free.isProtected(path.join(linkProt, 'w'), { deps }), true, 'link path protected');
  assert.strictEqual(free.checkPath(path.join(target, 'w'), baseDeps({ protectedPaths: [PROT, linkProt] })).ok, false);
  free._resetProtectedCache();
  assert.strictEqual(free.isProtected(path.join(target, 'w'), { deps: { home: HOME, protectedPaths: [] } }), false);
});

test('review 6: command lines are redacted before they leave the module', async () => {
  const r = machine.redactCmd;
  assert.strictEqual(r('tool --api-key abcdef123456 --x 1'), 'tool --api-key <הוסתר> --x 1');
  assert.strictEqual(r('tool --token=abc --other=1'), 'tool --token=<הוסתר> --other=1');
  assert.strictEqual(r('env GITHUB_TOKEN=ghp_xxxxxxxxxxxxxxxxxxxx run'), 'env GITHUB_TOKEN=<הוסתר> run');
  assert.strictEqual(r('curl sk-abcdefghijklmnop0123 x'), 'curl <הוסתר> x');
  assert.strictEqual(r('curl -H Authorization: Bearer abc.def.ghi https://x'), 'curl -H Authorization: <הוסתר>');
  assert.strictEqual(r('x --password hunter2'), 'x --password <הוסתר>');
  const long = 'claude -p ' + 'please summarise the following very long and private prompt text '.repeat(3);
  const out = r(long);
  assert(out.startsWith('claude -p please') && out.length <= 'claude -p '.length + 61 + 1);
  assert.strictEqual(r('node server.js --port 80'), 'node server.js --port 80');
  // reaches the families and the orphans redacted
  const st = world();
  st.psEnv.push(' 5000     1 python bot.py --api-key SECRETSECRET HERDR_PANE_ID=wGONE:p9');
  st.psStats.push(' 5000     1  50.0  1000 01:00 python bot.py --api-key SECRETSECRET');
  st.psStats.push(' 5001     1  50.0  1000 01:00 /Users/home/Code/COFOUNDER/x --token=SECRETSECRET');
  const h = herdrWorld(st);
  const m = await machine.collect({ deps: baseDeps({ execFile: makeExec((b, a) => (b === 'vm_stat' || b === 'sysctl' ? { stdout: '' } : h(b, a))) }) });
  const text = JSON.stringify(m);
  assert(!text.includes('SECRETSECRET'), 'no secret in MachineData');
  assert(m.commands.some((c) => c.cmd.includes('SECRETSECRET')), 'raw list for rules stays raw, in memory');
  assert(!Object.keys(m).includes('commands'), 'and is not enumerable');
});

test('review 7: git runs hardened; a repo whose own config defines filters is not checked from here', async () => {
  for (const f of ['core.attributesFile=/dev/null', 'protocol.file.allow=never', 'diff.external=', 'core.pager=cat', 'core.hooksPath=/dev/null']) assert(free.GIT_SAFE.includes(f), f);
  assert.deepStrictEqual(free.WT_STATUS, ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none']);
  const seen = [];
  const deps = baseDeps({ execFile: (file, args, opts, cb) => { seen.push(opts.env); cb(null, '', ''); } });
  await free.git(REPO, ['status'], deps);
  assert.strictEqual(seen[0].GIT_CONFIG_NOSYSTEM, '1');
  assert.strictEqual(seen[0].GIT_TERMINAL_PROMPT, '0');
  assert.strictEqual(seen[0].GIT_OPTIONAL_LOCKS, '0');
  // a filter in the repo's local config: worktree not offered, validator refuses, and status is never run
  const RF = path.join(HOME, 'Code', 'filtered');
  fs.mkdirSync(RF, { recursive: true });
  g(RF, 'init', '-q');
  fs.writeFileSync(path.join(RF, 'a.txt'), 'a');
  g(RF, 'add', 'a.txt');
  g(RF, 'commit', '-q', '-m', 'i');
  const marker = path.join(tmpRoot, 'filter-ran');
  g(RF, 'config', 'filter.x.clean', `touch ${marker}; cat`);
  fs.writeFileSync(path.join(RF, '.gitattributes'), '*.txt filter=x\n');
  const wtF = path.join(HOME, 'Code', '.wtf', 'one');
  g(RF, 'worktree', 'add', '-q', '-b', 'b-f', wtF);
  try { fs.unlinkSync(marker); } catch (_) {}
  assert.strictEqual(await free.repoHasFilters(RF, baseDeps()), true);
  const d = await disk.collect({ fresh: true, deps: baseDeps() });
  const w = d.worktrees.find((x) => x.path === wtF || x.path === fs.realpathSync(wtF));
  assert(w && w.clean === null && w.filters === true);
  assert.strictEqual(d.projects.find((p) => p.path === RF).git.dirty, null, 'no status in a repo with filters');
  const v = await free.validateWorktree(fs.realpathSync(wtF), RF, baseDeps(), { sessionIds: new Set(), cwds: [], pwds: [] });
  assert.strictEqual(v.ok, false);
  assert.strictEqual(v.reason, 'למאגר יש פילטרים משלו; לא נבדק מכאן');
  assert(!fs.existsSync(marker), 'the repo filter never ran');
});

test('review 8: closePane is bound to what the dialog showed, and closes a workspace only when it verifiably holds just that pane', async () => {
  const st = world();
  let d = await sessions.collect({ deps: baseDeps({ execFile: makeExec(herdrWorld(st)) }) });
  const p = d.sessions.find((s) => s.id === 'wA:p1');
  const r1 = await sessions.closePane('wA:p1', { deps: baseDeps({ execFile: makeExec(herdrWorld(st)) }), expect: { cwd: '/elsewhere', sessionId: p.sessionId } });
  assert.strictEqual(r1.ok, false);
  assert.strictEqual(r1.error, 'החלונית השתנתה מאז שהוצגה; רענן ונסה שוב');
  assert.deepStrictEqual(st.closed, []);
  // the workspace reports two panes (another tab): only the pane closes
  const h = herdrWorld(st);
  const ex = makeExec((b, a) => (b === 'herdr' && a[0] === 'workspace' && a[1] === 'get' ? { stdout: JSON.stringify({ result: { workspace: { workspace_id: 'wA', pane_count: 2, tab_count: 2 } } }) } : h(b, a)));
  const r2 = await sessions.closePane('wA:p1', { deps: baseDeps({ execFile: ex }), expect: { cwd: p.cwd, sessionId: p.sessionId } });
  assert.strictEqual(r2.ok, true, r2.error);
  assert.deepStrictEqual(st.closed, [['pane', 'wA:p1']]);
  // verified alone -> the workspace closes
  const st2 = world();
  const h2 = herdrWorld(st2);
  const ex2 = makeExec((b, a) => (b === 'herdr' && a[0] === 'workspace' && a[1] === 'get' ? { stdout: JSON.stringify({ result: { workspace: { workspace_id: 'wA', pane_count: 1, tab_count: 1 } } }) } : h2(b, a)));
  const r3 = await sessions.closePane('wA:p1', { deps: baseDeps({ execFile: ex2 }), expect: { cwd: p.cwd, sessionId: p.sessionId } });
  assert.strictEqual(r3.ok, true, r3.error);
  assert.deepStrictEqual(st2.closed, [['workspace', 'wA']]);
});

// --- run -------------------------------------------------------------------------------------------

(async () => {
  for (const t of queue) {
    try {
      await t.fn();
      ok(t.name);
    } catch (e) {
      failed++;
      process.stdout.write(`  FAIL ${t.name}\n       ${(e && e.stack) || e}\n`);
    }
  }
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch (_) {
    /* temp */
  }
  process.stdout.write(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})();
