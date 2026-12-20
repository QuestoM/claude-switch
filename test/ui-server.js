'use strict';

/**
 * Panel server tests: auth, Host/Origin, body limits, the static map, the
 * cache-first state, collector failure, ui.json and reuse, demo isolation,
 * /api/open validation and the idle exit. Every collector is a fake; nothing
 * here touches the machine.
 *
 *   node test/ui-server.js
 */

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');

// Isolate state before requiring any src module.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-switch-ui-test-'));
process.env.CLAUDE_SWITCH_DIR = tmp;

const server = require('../src/ui/server');

let passed = 0;
function ok(name) {
  passed++;
  process.stdout.write(`  ✓ ${name}\n`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Raw request: full control over Host, Origin, path and body. */
function req(port, method, p, { token, headers = {}, body, rawBody, host } = {}) {
  return new Promise((resolve, reject) => {
    const h = Object.assign({}, headers);
    h.host = host || `127.0.0.1:${port}`;
    if (token) h['x-cs-token'] = token;
    let data = null;
    if (rawBody != null) data = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody);
    else if (body !== undefined) data = Buffer.from(JSON.stringify(body));
    if (data && !h['content-type']) h['content-type'] = 'application/json';
    if (data && h['content-length'] == null && !h['transfer-encoding']) h['content-length'] = data.length;
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: h, setHost: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try {
          json = JSON.parse(text);
        } catch (_) {
          /* static file */
        }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    r.on('error', (e) => (e.code === 'ECONNRESET' || e.code === 'EPIPE' ? resolve({ status: 'reset' }) : reject(e)));
    if (data) r.write(data);
    r.end();
  });
}

function fakeCollectors(over = {}) {
  const calls = [];
  const rec = (name, ret) => (...args) => {
    calls.push({ name, args });
    return typeof ret === 'function' ? ret(...args) : ret;
  };
  const sessionsData = { herdr: { available: true, error: null }, sessions: [], totals: { cpuPct: 0, rssBytes: 0, count: 0 } };
  const machineData = { host: { cores: 8, load: [1, 1, 1], memTotalBytes: 1, memUsedBytes: 1, memPressure: 'normal', disk: { path: '/', totalBytes: 10, freeBytes: 5 } }, families: [], orphans: [] };
  const diskData = { scanning: false, locations: [], projects: [], worktrees: [] };
  const c = {
    sessions: { collect: rec('sessions.collect', sessionsData), closePane: rec('sessions.closePane', { ok: true }), focusPane: rec('sessions.focusPane', { ok: true }) },
    machine: { collect: rec('machine.collect', machineData) },
    disk: { collect: rec('disk.collect', diskData) },
    accounts: {
      collect: rec('accounts.collect', { accounts: [], cofounder: { available: false, error: null } }),
      measure: rec('accounts.measure', { results: [] }),
      autoMeasure: rec('accounts.autoMeasure', { results: [] }),
    },
    free: {
      catalog: rec('free.catalog', []),
      preview: rec('free.preview', { planId: 'p1', items: [], totalBytes: 0, refused: [] }),
      apply: rec('free.apply', { results: [], volumeFreedBytes: 0, trashedBytes: 0 }),
      isProtected: (p) => p === '/prot' || p.startsWith('/prot/'),
    },
  };
  for (const k of Object.keys(over)) c[k] = Object.assign({}, c[k], over[k]);
  return { calls, collectors: c };
}

async function withServer(opts, fn) {
  const s = server.createServer(Object.assign({ autoRefresh: false, idleMs: 0, home: tmp }, opts));
  await s.listen();
  try {
    await fn(s);
  } finally {
    await s.close();
  }
}

const POSTS = [
  ['/api/refresh', { section: 'sessions' }],
  ['/api/measure', { target: 'all', allowRefresh: false, probe: false }],
  ['/api/pane/focus', { id: 'w1:p1' }],
  ['/api/pane/close', { id: 'w1:p1', confirmLimit: false }],
  ['/api/free/preview', { ids: ['a'] }],
  ['/api/free/apply', { planId: 'p1' }],
  ['/api/open', { path: '/x', with: 'finder' }],
  ['/api/quit', {}],
];

async function main() {
  // --- auth -------------------------------------------------------------------
  await withServer({ collectors: fakeCollectors().collectors, onQuit: () => {} }, async (s) => {
    for (const p of ['/api/ping', '/api/state', '/api/nope']) {
      const r = await req(s.port, 'GET', p);
      assert.strictEqual(r.status, 401, `GET ${p} without token`);
    }
    for (const [p, b] of POSTS) {
      const r = await req(s.port, 'POST', p, { body: b });
      assert.strictEqual(r.status, 401, `POST ${p} without token`);
    }
    ok('no token -> 401 on every /api route');

    const wrongSameLen = s.token.replace(/./, (c) => (c === 'a' ? 'b' : 'a'));
    for (const t of [wrongSameLen, 'short', `${s.token}x`]) {
      assert.strictEqual((await req(s.port, 'GET', '/api/state', { token: t })).status, 401);
      assert.strictEqual((await req(s.port, 'POST', '/api/refresh', { token: t, body: { section: 'sessions' } })).status, 401);
    }
    // A header of 64 bytes >= 0x80 reaches the server as a 64-character string (latin1) whose
    // UTF-8 form is longer: the old compare threw inside timingSafeEqual and answered 500.
    const rawStatus = (method, headerBytes, body) => new Promise((resolve) => {
      const sock = net.connect(s.port, '127.0.0.1', () => {
        const head = Buffer.from(`${method} /api/${method === 'GET' ? 'state' : 'refresh'} HTTP/1.1\r\nHost: 127.0.0.1:${s.port}\r\nConnection: close\r\n` +
          (body ? `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n` : ''), 'latin1');
        sock.end(Buffer.concat([head, Buffer.from('x-cs-token: ', 'latin1'), headerBytes, Buffer.from('\r\n\r\n', 'latin1'), Buffer.from(body || '')]));
      });
      let out = '';
      sock.on('data', (d) => (out += d.toString('latin1')));
      sock.on('end', () => resolve(Number((out.match(/^HTTP\/1\.1 (\d+)/) || [])[1]) || out.slice(0, 40)));
      sock.on('error', () => resolve('error'));
    });
    for (const bytes of [Buffer.alloc(64, 0xff), Buffer.concat([Buffer.alloc(63, 0x61), Buffer.from([0xe9])]), Buffer.from('א'.repeat(32), 'utf8')]) {
      assert.strictEqual(bytes.length, 64);
      assert.strictEqual(await rawStatus('GET', bytes), 401, `GET with 64 non-ASCII bytes`);
      assert.strictEqual(await rawStatus('POST', bytes, '{"section":"sessions"}'), 401, 'POST with 64 non-ASCII bytes');
    }
    ok('wrong token (same length, shorter, longer, 64 non-ASCII characters) -> 401, never 500');

    const good = await req(s.port, 'GET', '/api/ping', { token: s.token });
    assert.strictEqual(good.status, 200);
    assert.strictEqual(good.json.ok, true);
    assert.strictEqual(good.json.pid, process.pid);
    ok('right token -> ping answers {ok, pid, version}');

    // --- Host / Origin ---
    const foreignHost = await req(s.port, 'POST', '/api/refresh', { token: s.token, body: { section: 'sessions' }, host: `evil.example:${s.port}` });
    assert.strictEqual(foreignHost.status, 403);
    const localhostName = await req(s.port, 'POST', '/api/refresh', { token: s.token, body: { section: 'sessions' }, host: `localhost:${s.port}` });
    assert.strictEqual(localhostName.status, 403);
    const foreignOrigin = await req(s.port, 'POST', '/api/refresh', { token: s.token, body: { section: 'sessions' }, headers: { origin: 'http://evil.example' } });
    assert.strictEqual(foreignOrigin.status, 403);
    const nullOrigin = await req(s.port, 'POST', '/api/refresh', { token: s.token, body: { section: 'sessions' }, headers: { origin: 'null' } });
    assert.strictEqual(nullOrigin.status, 403);
    const sameOrigin = await req(s.port, 'POST', '/api/refresh', { token: s.token, body: { section: 'sessions' }, headers: { origin: `http://127.0.0.1:${s.port}` } });
    assert.strictEqual(sameOrigin.status, 200);
    const noOrigin = await req(s.port, 'POST', '/api/refresh', { token: s.token, body: { section: 'sessions' } });
    assert.strictEqual(noOrigin.status, 200);
    ok('POST with a foreign Host or Origin -> 403; same origin or no Origin -> 200');

    // --- bodies ---
    const big = Buffer.alloc(server.MAX_BODY + 10, 'a');
    const r413 = await req(s.port, 'POST', '/api/free/preview', { token: s.token, rawBody: big });
    assert.ok(r413.status === 413 || r413.status === 'reset', `declared oversized body: ${r413.status}`);
    const chunked = await req(s.port, 'POST', '/api/free/preview', {
      token: s.token,
      rawBody: Buffer.concat([Buffer.from('{"ids":["'), Buffer.alloc(server.MAX_BODY, 'b'), Buffer.from('"]}')]),
      headers: { 'transfer-encoding': 'chunked', 'content-type': 'application/json' },
    });
    assert.ok(chunked.status === 413 || chunked.status === 'reset', `chunked oversized body: ${chunked.status}`);
    ok('body over 64 KB -> 413 (declared and chunked)');

    assert.strictEqual((await req(s.port, 'POST', '/api/refresh', { token: s.token, rawBody: 'section=sessions', headers: { 'content-type': 'application/x-www-form-urlencoded' } })).status, 415);
    assert.strictEqual((await req(s.port, 'POST', '/api/refresh', { token: s.token, rawBody: '{nope' })).status, 400);
    assert.strictEqual((await req(s.port, 'POST', '/api/refresh', { token: s.token, rawBody: '[1,2]' })).status, 400);
    assert.strictEqual((await req(s.port, 'POST', '/api/refresh', { token: s.token, body: { section: 'everything' } })).status, 400);
    assert.strictEqual((await req(s.port, 'POST', '/api/process/term', { token: s.token, body: { pid: 4242 } })).status, 404, 'process stopping is not a route');
    assert.strictEqual((await req(s.port, 'POST', '/api/nope', { token: s.token, body: {} })).status, 404);
    assert.strictEqual((await req(s.port, 'GET', '/api/nope', { token: s.token })).status, 404);
    assert.strictEqual((await req(s.port, 'DELETE', '/api/state', { token: s.token })).status, 405);
    ok('non-JSON -> 415, bad JSON or bad fields -> 400, unknown route -> 404');

    // --- static map ---
    const index = await req(s.port, 'GET', '/');
    assert.strictEqual(index.status, 200);
    assert.ok(/text\/html/.test(index.headers['content-type']));
    const csp = index.headers['content-security-policy'] || '';
    assert.ok(/script-src 'self'/.test(csp) && /style-src 'self'/.test(csp) && /connect-src 'self'/.test(csp) && /default-src 'none'/.test(csp), csp);
    assert.ok(!/unsafe-inline/.test(csp));
    assert.ok(!/<script>/.test(index.text) && !/ on[a-z]+="/.test(index.text), 'no inline script or handlers in index.html');
    const js = await req(s.port, 'GET', '/app.js');
    assert.strictEqual(js.status, 200);
    assert.ok(/javascript/.test(js.headers['content-type']));
    const css = await req(s.port, 'GET', '/app.css');
    assert.strictEqual(css.status, 200);
    assert.ok(/text\/css/.test(css.headers['content-type']));
    for (const r of [index, js, css]) {
      assert.strictEqual(r.headers['cache-control'], 'no-store');
      assert.strictEqual(r.headers['x-content-type-options'], 'nosniff');
    }
    const withQuery = await req(s.port, 'GET', '/?t=abc&screen=free');
    assert.strictEqual(withQuery.status, 200);
    for (const p of ['/index.html', '/server.js', '/demo-fixture.json', '/web/app.js', '/../package.json', '/..%2fpackage.json', '/%2e%2e/%2e%2e/package.json', '/app.js/../server.js', '//etc/passwd', '/app.js%00.css', '/APP.JS', '/favicon.ico']) {
      const r = await req(s.port, 'GET', p);
      assert.strictEqual(r.status, 404, `static ${p} -> ${r.status}`);
      assert.ok(!/use strict/.test(r.text) && !/"version"/.test(r.text), `nothing leaked for ${p}`);
    }
    assert.deepStrictEqual(Object.keys(server.STATIC).map((k) => server.STATIC[k].file).sort(), ['app.css', 'app.js', 'index.html']);
    ok('static map serves exactly index.html, app.js, app.css and nothing via .. or encodings');

    const st = await req(s.port, 'GET', '/api/state', { token: s.token });
    assert.strictEqual(st.headers['cache-control'], 'no-store');
    assert.strictEqual(st.headers['x-content-type-options'], 'nosniff');
    assert.deepStrictEqual(Object.keys(st.json.sections).sort(), ['accounts', 'disk', 'free', 'machine', 'policy', 'sessions']);
    for (const sec of Object.values(st.json.sections)) {
      for (const k of ['collectedAt', 'durationMs', 'error', 'refreshing', 'data']) assert.ok(k in sec, `section field ${k}`);
    }
    ok('/api/state has the six sections, each {collectedAt, durationMs, error, refreshing, data}');
  });

  // --- cache first --------------------------------------------------------------
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-ui-cache-'));
    fs.mkdirSync(path.join(home, 'ui-cache'), { recursive: true });
    const cachedAt = Date.now() - 3600 * 1000;
    const cached = { herdr: { available: true, error: null }, sessions: [{ id: 'w9:p9' }], totals: { cpuPct: 1, rssBytes: 2, count: 1 } };
    fs.writeFileSync(path.join(home, 'ui-cache', 'sessions.json'), JSON.stringify({ collectedAt: cachedAt, durationMs: 33, error: null, data: cached }));
    const never = () => new Promise(() => {});
    const { collectors, calls } = fakeCollectors({ sessions: { collect: never }, machine: { collect: never }, disk: { collect: never }, accounts: { collect: never, autoMeasure: never } });
    const s = server.createServer({ home, collectors, idleMs: 0, autoRefresh: true });
    await s.listen();
    const t0 = Date.now();
    const r = await req(s.port, 'GET', '/api/state', { token: s.token });
    assert.ok(Date.now() - t0 < 1000, 'answered at once');
    const sec = r.json.sections.sessions;
    assert.deepStrictEqual(sec.data, cached);
    assert.strictEqual(sec.collectedAt, cachedAt);
    assert.strictEqual(sec.refreshing, true);
    assert.strictEqual(sec.fromCache, true);
    assert.strictEqual(r.json.sections.machine.data, null);
    assert.strictEqual(r.json.sections.machine.refreshing, true);
    await s.close();
    void calls;
    ok('/api/state answers from the disk cache (with its age) before any collector has finished');
  }

  // --- collector failure keeps old data -------------------------------------------
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-ui-fail-'));
    let mode = 'ok';
    const machineV1 = { host: { cores: 4, load: [0, 0, 0], memTotalBytes: 1, memUsedBytes: 1, memPressure: 'normal', disk: null }, families: [{ id: 'a' }], orphans: [] };
    const { collectors } = fakeCollectors({
      machine: {
        collect: () => {
          if (mode === 'throw') throw new Error('ps exploded');
          if (mode === 'reject') return Promise.reject(new Error('async boom'));
          if (mode === 'hang') return new Promise(() => {});
          return machineV1;
        },
      },
    });
    await withServer({ home, collectors }, async (s) => {
      await s.refresh('machine');
      const firstAt = s.sections.machine.collectedAt;
      assert.deepStrictEqual(s.sections.machine.data, machineV1);
      assert.strictEqual(s.sections.machine.error, null);
      const onDisk = JSON.parse(fs.readFileSync(path.join(home, 'ui-cache', 'machine.json'), 'utf8'));
      assert.deepStrictEqual(onDisk.data, machineV1);
      assert.strictEqual(fs.statSync(path.join(home, 'ui-cache', 'machine.json')).mode & 0o777, 0o600);

      for (const m of ['throw', 'reject']) {
        mode = m;
        await s.refresh('machine');
        const e = s.sections.machine;
        assert.ok(e.error && e.error.length > 0, `error set for ${m}`);
        assert.deepStrictEqual(e.data, machineV1, `old data kept for ${m}`);
        assert.strictEqual(e.collectedAt, firstAt, `age kept for ${m}`);
        assert.strictEqual(e.refreshing, false);
      }
      const saved = server.TIMEOUTS.machine;
      server.TIMEOUTS.machine = 60;
      mode = 'hang';
      await s.refresh('machine');
      server.TIMEOUTS.machine = saved;
      assert.ok(/לא ענה בזמן/.test(s.sections.machine.error), s.sections.machine.error);
      assert.deepStrictEqual(s.sections.machine.data, machineV1);
      const st = await req(s.port, 'GET', '/api/state', { token: s.token });
      assert.ok(st.json.sections.machine.error);
      assert.deepStrictEqual(st.json.sections.machine.data, machineV1);
    });
    ok('a throwing, rejecting or hanging collector sets error and keeps the old data and its age');
  }

  // --- missing modules ---------------------------------------------------------------
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-ui-missing-'));
    const { collectors } = fakeCollectors();
    delete collectors.accounts;
    delete collectors.free;
    await withServer({ home, collectors }, async (s) => {
      await s.refresh('accounts');
      await s.refresh('free');
      assert.ok(/src\/ui\/accounts\.js/.test(s.sections.accounts.error), s.sections.accounts.error);
      assert.strictEqual(s.sections.accounts.data, null);
      assert.ok(/src\/ui\/free\.js/.test(s.sections.free.error));
      const st = await req(s.port, 'GET', '/api/state', { token: s.token });
      assert.strictEqual(st.status, 200);
      const m = await req(s.port, 'POST', '/api/measure', { token: s.token, body: { target: 'all' } });
      assert.strictEqual(m.status, 500);
      assert.ok(m.json.error);
    });
    ok('a missing collector module yields a section error; the server keeps answering');
  }

  // --- wiring: accounts gets sessions, free derives from the three ---------------------
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-ui-wire-'));
    const { collectors, calls } = fakeCollectors({ free: { catalog: (a) => (calls.push({ name: 'free.catalog', args: [a] }), [{ id: 'x', verb: 'delete', group: 'leftover' }]) } });
    await withServer({ home, collectors }, async (s) => {
      await s.refreshAll();
      const acc = calls.find((c) => c.name === 'accounts.collect');
      assert.ok(acc && acc.args[0].deps.sessions && Array.isArray(acc.args[0].deps.sessions.sessions), 'accounts.collect got deps.sessions');
      const cat = calls.filter((c) => c.name === 'free.catalog').pop();
      assert.ok(cat.args[0].disk && cat.args[0].sessions && cat.args[0].machine, 'catalog got disk, sessions, machine');
      assert.deepStrictEqual(s.sections.free.data, { items: [{ id: 'x', verb: 'delete', group: 'leftover' }] });
      assert.ok(calls.some((c) => c.name === 'accounts.autoMeasure'), 'one autoMeasure at start');
      const dk = calls.find((c) => c.name === 'disk.collect');
      assert.strictEqual(dk.args[0].fresh, false, 'start reads disk from its cache');
    });
    ok('accounts.collect gets deps.sessions; free = catalog({disk, sessions, machine}); autoMeasure once at start');
  }

  // --- the accounts collect is preceded by the cheap shared-login reconcile; the policy section carries shared-login.json ---
  {
    const order = [];
    const { collectors } = fakeCollectors({ accounts: { collect: () => (order.push('collect'), { accounts: [], cofounder: { available: false, error: null } }) } });
    collectors.sharedLogin = { reconcile: async (a) => (order.push(['reconcile', a.deps]), { action: 'none' }) };
    const slFile = path.join(tmp, 'shared-login.json');
    fs.writeFileSync(slFile, JSON.stringify({ v: 1, generations: { abc: { accountUuid: 'u' } }, current: { accountUuid: 'u', email: 'u@example.com' }, lastResult: { at: 1, action: 'none' }, lastEvent: { at: 2, action: 'renewed' } }));
    await withServer({ collectors }, async (s) => {
      await s.refresh('accounts');
      assert.deepStrictEqual(order, [['reconcile', { cheap: true }], 'collect'], 'cheap reconcile first, then the collect');
      await s.refresh('policy');
      const st = await req(s.port, 'GET', '/api/state', { token: s.token });
      const sl = st.json.sections.policy.data.sharedLogin;
      assert.deepStrictEqual(sl, { current: { accountUuid: 'u', email: 'u@example.com' }, lastResult: { at: 1, action: 'none' }, lastEvent: { at: 2, action: 'renewed' } }, 'no per-generation cache served');
    });
    // a hanging or throwing reconcile never blocks the collect
    const { collectors: c2, calls: k2 } = fakeCollectors();
    c2.sharedLogin = { reconcile: async () => { throw new Error('boom'); } };
    await withServer({ collectors: c2 }, async (s) => {
      await s.refresh('accounts');
      assert.ok(k2.some((x) => x.name === 'accounts.collect'));
    });
    fs.rmSync(slFile, { force: true });
    ok('accounts refresh: cheap shared-login reconcile first (failure never blocks); policy section serves shared-login.json without the generations');
  }

  // --- ui.json and reuse ----------------------------------------------------------------
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-ui-json-'));
    const { collectors } = fakeCollectors();
    const r1 = await server.serve({ home, collectors, autoRefresh: false, idleMs: 0, installExitHandlers: false });
    assert.strictEqual(r1.reused, false);
    const file = path.join(home, 'ui.json');
    assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600, 'ui.json is 0600');
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.strictEqual(j.pid, process.pid);
    assert.strictEqual(j.port, r1.port);
    assert.ok(/^[0-9a-f]{64}$/.test(j.token), '32 random bytes as hex');
    assert.ok(typeof j.startedAt === 'number');
    assert.strictEqual(r1.url, `http://127.0.0.1:${j.port}/?t=${j.token}`);
    const r2 = await server.serve({ home, collectors, autoRefresh: false, idleMs: 0, installExitHandlers: false });
    assert.strictEqual(r2.reused, true);
    assert.strictEqual(r2.port, r1.port);
    assert.strictEqual(r2.url, r1.url);
    assert.ok(!fs.existsSync(path.join(home, 'ui-demo.json')));
    await r1.instance.close();
    r1.cleanup();
    assert.ok(!fs.existsSync(file), 'cleanup removes our ui.json');
    // A stale ui.json (dead port) is not reused.
    fs.writeFileSync(file, JSON.stringify({ pid: process.pid, port: 1, token: 'x'.repeat(64), startedAt: 0 }), { mode: 0o600 });
    const r3 = await server.serve({ home, collectors, autoRefresh: false, idleMs: 0, installExitHandlers: false });
    assert.strictEqual(r3.reused, false);
    await r3.instance.close();
    r3.cleanup();
    ok('ui.json is 0600 with {pid, port, token, startedAt}; a second serve reuses the live one; a stale one is replaced');
  }

  // --- demo calls nothing ---------------------------------------------------------------
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-ui-demo-'));
    const { collectors, calls } = fakeCollectors();
    const execCalls = [];
    const execFile = (...a) => {
      execCalls.push(a);
      a[a.length - 1](null, '', '');
    };
    await withServer({ home, demo: true, collectors, execFile, measureDelayMs: 0, onQuit: () => {} }, async (s) => {
      const st = await req(s.port, 'GET', '/api/state', { token: s.token });
      assert.strictEqual(st.json.demo, true);
      const acc = st.json.sections.accounts;
      assert.ok(Math.abs(Date.now() - acc.collectedAt) < 60 * 1000, 'fixture times shifted to now');
      const fx = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'demo-fixture.json'), 'utf8'));
      const delta = st.json.generatedAt - fx.fixtureNow;
      assert.ok(Math.abs(acc.data.accounts[0].windows[1].at - (fx.sections.accounts.data.accounts[0].windows[1].at + delta)) < 5, 'window instants shifted by the same delta');
      const items = st.json.sections.free.data.items;
      const disk = st.json.sections.disk.data;
      const listed = disk.locations.find((l) => l.tier !== 'protected').path;
      const posts = [
        ['/api/refresh', { section: 'disk' }],
        ['/api/refresh', { section: 'sessions' }],
        ['/api/measure', { target: 'all' }],
        ['/api/measure', { target: acc.data.accounts[0].key, allowRefresh: true }],
        ['/api/measure', { target: acc.data.accounts[0].key, probe: true }],
        ['/api/measure', { target: acc.data.accounts[3].key, allowRefresh: true, retryDead: true }],
        ['/api/pane/focus', { id: 'wWD:p1' }],
        ['/api/pane/close', { id: 'wCD:p4', confirmLimit: true }],
        ['/api/open', { path: listed, with: 'finder' }],
        ['/api/open', { path: listed, with: 'disktree' }],
      ];
      for (const [p, b] of posts) {
        const r = await req(s.port, 'POST', p, { token: s.token, body: b });
        assert.strictEqual(r.status, 200, `${p} ${JSON.stringify(r.json)}`);
      }
      const prev = await req(s.port, 'POST', '/api/free/preview', { token: s.token, body: { ids: items.map((i) => i.id) } });
      assert.strictEqual(prev.status, 200);
      assert.ok(prev.json.planId && prev.json.items.length > 0 && Array.isArray(prev.json.refused));
      const ap = await req(s.port, 'POST', '/api/free/apply', { token: s.token, body: { planId: prev.json.planId } });
      assert.strictEqual(ap.status, 200);
      assert.strictEqual(ap.json.results.length, prev.json.items.length);
      assert.ok(typeof ap.json.volumeFreedBytes === 'number' && typeof ap.json.trashedBytes === 'number');
      const quit = await req(s.port, 'POST', '/api/quit', { token: s.token, body: {} });
      assert.strictEqual(quit.status, 200);
      await sleep(20);
      assert.deepStrictEqual(calls, [], `no collector called in demo: ${calls.map((c) => c.name).join(',')}`);
      assert.deepStrictEqual(execCalls, [], 'nothing executed in demo');
    });
    for (const v of ['alert', 'stale']) {
      const sv = server.createServer({ home, demo: true, demoVariant: v, autoRefresh: false, idleMs: 0 });
      await sv.listen();
      const st = await req(sv.port, 'GET', '/api/state', { token: sv.token });
      assert.ok(st.json.sections.policy.data.route, `variant ${v} has a route`);
      if (v === 'alert') assert.ok(st.json.sections.policy.data.route.alert);
      if (v === 'stale') assert.strictEqual(st.json.sections.policy.data.service.installed, false);
      assert.ok(!('variants' in st.json), 'variants are not served');
      await sv.close();
    }
    ok('--demo: state from the shifted fixture (variants alert and stale too), every POST answers, no collector and no exec is called');
  }

  // --- /api/open ------------------------------------------------------------------------
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-ui-open-'));
    const disk = {
      scanning: false,
      locations: [
        { id: 'a', label: 'a', path: '/ok/cache', bytes: 1, measuredAt: 1, what: '', tier: 'cache', freeId: null },
        { id: 'p', label: 'p', path: '/prot', bytes: null, measuredAt: null, what: '', tier: 'protected', freeId: null },
        { id: 'q', label: 'q', path: '/prot/inner', bytes: 1, measuredAt: 1, what: '', tier: 'work', freeId: null },
      ],
      projects: [{ path: '/ok/project', name: 'project', bytes: 1, measuredAt: 1, lastChangeAt: 1, git: null, sessionIds: [], reclaimable: [], protected: false }],
      worktrees: [{ path: '/ok/wt', repo: '/ok/project', branch: 'b', bytes: 1, measuredAt: 1, clean: true, freeId: null, protected: false }],
    };
    const { collectors } = fakeCollectors({ disk: { collect: () => disk } });
    const execCalls = [];
    const execFile = (cmd, args, opts, cb) => {
      execCalls.push([cmd, args]);
      cb(null, '', '');
    };
    await withServer({ home, collectors, execFile }, async (s) => {
      await s.refresh('disk');
      const post = (b) => req(s.port, 'POST', '/api/open', { token: s.token, body: b });
      assert.strictEqual((await post({ path: '/not/listed', with: 'finder' })).status, 403);
      assert.strictEqual((await post({ path: '/ok/cache/../../etc', with: 'finder' })).status, 403);
      assert.strictEqual((await post({ path: '/prot', with: 'finder' })).status, 403, 'protected tier row');
      assert.strictEqual((await post({ path: '/prot/inner', with: 'disktree' })).status, 403, 'isProtected path');
      assert.strictEqual((await post({ path: 'relative/path', with: 'finder' })).status, 400);
      assert.strictEqual((await post({ path: '/ok/cache', with: 'terminal' })).status, 400);
      assert.deepStrictEqual(execCalls, [], 'nothing opened for a refused path');
      assert.strictEqual((await post({ path: '/ok/cache', with: 'finder' })).status, 200);
      assert.strictEqual((await post({ path: '/ok/project', with: 'disktree' })).status, 200);
      assert.strictEqual((await post({ path: '/ok/wt', with: 'finder' })).status, 200);
      assert.deepStrictEqual(execCalls, [
        ['/usr/bin/open', ['-R', '/ok/cache']],
        ['/usr/bin/open', ['-a', 'disktree', '--args', '/ok/project']],
        ['/usr/bin/open', ['-R', '/ok/wt']],
      ]);
    });
    // Without free.js the built-in neocortex rule still refuses.
    const nc = '/Users/home/Code/questo/neocortex';
    const { collectors: c2 } = fakeCollectors({ disk: { collect: () => ({ scanning: false, locations: [{ id: 'n', label: 'n', path: nc, bytes: 1, measuredAt: 1, what: '', tier: 'work', freeId: null }, { id: 'n2', label: 'n2', path: `${nc}/x`, bytes: 1, measuredAt: 1, what: '', tier: 'work', freeId: null }, { id: 'c', label: 'c', path: '/Users/home/Code/questo', bytes: 1, measuredAt: 1, what: '', tier: 'work', freeId: null }], projects: [], worktrees: [] }) } });
    delete c2.free;
    await withServer({ home, collectors: c2, execFile }, async (s) => {
      await s.refresh('disk');
      for (const p of [nc, `${nc}/x`, '/Users/home/Code/questo']) {
        assert.strictEqual((await req(s.port, 'POST', '/api/open', { token: s.token, body: { path: p, with: 'finder' } })).status, 403, p);
      }
    });
    ok('/api/open: refuses a path not in the state and a protected one; argv-only open -R / open -a disktree');
  }

  // --- real actions go through the collectors with validated arguments --------------------
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-ui-act-'));
    const { collectors, calls } = fakeCollectors();
    await withServer({ home, collectors }, async (s) => {
      await req(s.port, 'POST', '/api/pane/close', { token: s.token, body: { id: 'w1:p2', confirmLimit: 'yes' } });
      const c = calls.find((x) => x.name === 'sessions.closePane');
      assert.deepStrictEqual(c.args[0], 'w1:p2');
      assert.strictEqual(c.args[1].confirmLimit, false, 'only boolean true confirms the limit');
      assert.strictEqual(c.args[1].expect, null, 'no expect sent -> null');
      await req(s.port, 'POST', '/api/pane/close', { token: s.token, body: { id: 'w1:p4', confirmLimit: true, expect: { cwd: '/Users/x/proj', sessionId: null } } });
      const c2 = calls.filter((x) => x.name === 'sessions.closePane')[1];
      assert.deepStrictEqual(c2.args[1], { confirmLimit: true, expect: { cwd: '/Users/x/proj', sessionId: null } }, 'what the dialog showed reaches closePane');
      for (const bad of [{ cwd: 5 }, { sessionId: ['x'] }, 'cwd', [1]]) {
        const r = await req(s.port, 'POST', '/api/pane/close', { token: s.token, body: { id: 'w1:p4', expect: bad } });
        assert.strictEqual(r.status, 400, `bad expect ${JSON.stringify(bad)}`);
      }
      assert.strictEqual(calls.filter((x) => x.name === 'sessions.closePane').length, 2, 'a bad expect never reaches closePane');
      await req(s.port, 'POST', '/api/measure', { token: s.token, body: { target: 'k1', allowRefresh: 1, probe: 0 } });
      const m = calls.find((x) => x.name === 'accounts.measure');
      assert.strictEqual(m.args[0], 'k1');
      assert.strictEqual(m.args[1].allowRefresh, true);
      assert.strictEqual(m.args[1].probe, false);
      await req(s.port, 'POST', '/api/measure', { token: s.token, body: { target: 'k2', allowRefresh: true, retryDead: true } });
      assert.strictEqual(calls.filter((x) => x.name === 'accounts.measure')[1].args[1].retryDead, true, 'retryDead forwarded');
      assert.strictEqual(m.args[1].retryDead, false, 'retryDead only when sent as true');
      await req(s.port, 'POST', '/api/measure', { token: s.token, body: { target: 'all', allowRefresh: true, probe: true, retryDead: true } });
      const all = calls.filter((x) => x.name === 'accounts.measure')[2];
      assert.strictEqual(all.args[0], 'all');
      assert.deepStrictEqual([all.args[1].allowRefresh, all.args[1].probe, all.args[1].retryDead], [false, false, false], '"all" never refreshes, probes or retries');
      await req(s.port, 'POST', '/api/pane/focus', { token: s.token, body: { id: 'w1:p3' } });
      await req(s.port, 'POST', '/api/free/preview', { token: s.token, body: { ids: ['i1', 'i2'] } });
      assert.deepStrictEqual(calls.find((x) => x.name === 'free.preview').args[0], ['i1', 'i2']);
      await req(s.port, 'POST', '/api/free/apply', { token: s.token, body: { planId: 'p1' } });
      const lines = fs.readFileSync(path.join(home, 'ui-actions.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      assert.ok(lines.some((l) => l.verb === 'close_pane_request' && l.target === 'w1:p2'));
      assert.ok(lines.some((l) => l.verb === 'measure' && l.target === 'k1'));
      assert.ok(lines.some((l) => l.verb === 'focus_pane' && l.target === 'w1:p3'));
      const applyLines = lines.filter((l) => /free/.test(l.verb));
      assert.strictEqual(applyLines.length, 1, 'one summary line per apply, no per-item lines from the server');
      assert.strictEqual(applyLines[0].verb, 'free_apply_summary');
      for (const k of ['okCount', 'failedCount', 'volumeFreedBytes']) assert.ok(k in applyLines[0], k);
    });
    ok('actions reach the collectors validated: close carries expect {cwd, sessionId}; measure "all" drops refresh/probe/retryDead; one apply summary');
  }

  // --- disk scanning: re-read every 15 s while disk.js sizes in the background ---
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-ui-scan-'));
    let t = 1_800_000_000_000;
    let scanning = true;
    let diskReads = 0;
    const { collectors } = fakeCollectors({ disk: { collect: (a) => { diskReads++; assert.strictEqual(a.fresh, false); return { scanning, locations: [], projects: [], worktrees: [] }; } } });
    await withServer({ home, collectors, now: () => t }, async (s) => {
      await s.refresh('disk');
      assert.strictEqual(diskReads, 1);
      await req(s.port, 'GET', '/api/state', { token: s.token }); // a page is polling
      t += 5000;
      s._tick();
      await sleep(10);
      assert.strictEqual(diskReads, 1, 'not before 15 s');
      t += 11000;
      s._tick();
      await sleep(10);
      assert.strictEqual(diskReads, 2, 're-read after 15 s while scanning');
      scanning = false;
      await req(s.port, 'GET', '/api/state', { token: s.token });
      t += 16000;
      s._tick();
      await sleep(10);
      assert.strictEqual(diskReads, 3, 'the read that sees the scan end');
      await req(s.port, 'GET', '/api/state', { token: s.token });
      t += 16000;
      s._tick();
      await sleep(10);
      assert.strictEqual(diskReads, 3, 'no more re-reads once the scan is done');
    });
    ok('while disk reports scanning, the cached disk read repeats every 15 s, then stops');
  }

  // --- the policy section (docs/policy-contract.md section 6) ---
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-ui-policy-'));
    const { collectors, calls } = fakeCollectors();
    const route = { v: 1, tickAt: 1_800_000_000_000 - 60000, decidedAt: 1, main: { home: 'shared' }, fable: null, next: null, candidates: [], parked: [], alert: null, stayed: false };
    let reads = 0;
    collectors.policyTick = { readRoute: (a) => { reads++; assert.ok(a && typeof a.now === 'number'); return { route, fresh: true, ageMs: 60000 }; } };
    collectors.policyService = { status: () => ({ installed: true, lastTickAt: route.tickAt }) };
    collectors.policyTick.preview = (a) => { assert.ok(a && typeof a.now === 'number'); return Object.assign({}, route, { main: { home: 'work2' } }); };
    fs.writeFileSync(path.join(home, 'policy-health.json'), JSON.stringify({ lastAttemptAt: 1, lastOkAt: 1, consecutiveFailures: 1, lastError: { at: 1, stage: 'keychain', text: 'x' }, nextTryAt: 2, perHome: {} }));
    const realFetch = globalThis.fetch;
    let fetched = 0;
    globalThis.fetch = (...a) => { fetched++; return realFetch(...a); };
    let t = 1_800_000_000_000;
    try {
      await withServer({ home, collectors, now: () => t, config: () => ({ mode: 'route' }) }, async (s) => {
        await s.refresh('policy');
        assert.deepStrictEqual(calls, [], 'the policy section calls no collector');
        assert.strictEqual(fetched, 0, 'and no network');
        const st = await req(s.port, 'GET', '/api/state', { token: s.token });
        const p = st.json.sections.policy;
        assert.strictEqual(p.error, null);
        assert.strictEqual(p.data.computed.main.home, 'work2', 'computed served');
        assert.ok(typeof p.data.computed.computedAt === 'number');
        assert.strictEqual(p.data.health.consecutiveFailures, 1, 'health served');
        const { computed, health, ...rest } = p.data;
        void computed;
        void health;
        assert.deepStrictEqual(rest, { route, fresh: true, ageMs: 60000, service: { installed: true, lastTickAt: route.tickAt }, mode: 'route', error: null, sharedLogin: null });
        // refreshed every 30 s while a page polls, not more often
        s._tick();
        await sleep(10);
        assert.strictEqual(reads, 1);
        t += 31000;
        await req(s.port, 'GET', '/api/state', { token: s.token });
        s._tick();
        await sleep(10);
        assert.strictEqual(reads, 2, 're-read after 30 s');
      });
    } finally {
      globalThis.fetch = realFetch;
    }
    // mode falls back to "swap"; missing modules -> route null with the reason; the rest still answers
    const { collectors: c2 } = fakeCollectors();
    await withServer({ home, collectors: c2, config: () => ({}) }, async (s) => {
      await s.refresh('policy');
      await s.refresh('sessions');
      const st = await req(s.port, 'GET', '/api/state', { token: s.token });
      const p = st.json.sections.policy;
      assert.strictEqual(p.data.route, null);
      assert.strictEqual(p.data.mode, 'swap');
      assert.ok(/src\/policy-tick\.js/.test(p.error) && /src\/policy-service\.js/.test(p.error), p.error);
      assert.ok(st.json.sections.sessions.data, 'other sections unaffected');
    });
    // module present, route file missing
    const { collectors: c3 } = fakeCollectors();
    c3.policyTick = { readRoute: () => ({ route: null, fresh: false, ageMs: null }) };
    c3.policyService = { status: () => ({ installed: false, lastTickAt: null }) };
    await withServer({ home, collectors: c3, config: () => ({ mode: 'route' }) }, async (s) => {
      await s.refresh('policy');
      assert.strictEqual(s.sections.policy.data.route, null);
      assert.ok(/route\.json/.test(s.sections.policy.error), s.sections.policy.error);
    });
    // a throwing readRoute never breaks the section
    const { collectors: c4 } = fakeCollectors();
    c4.policyTick = { readRoute: () => { throw new Error('EACCES'); } };
    c4.policyService = { status: () => { throw new Error('launchctl gone'); } };
    await withServer({ home, collectors: c4 }, async (s) => {
      await s.refresh('policy');
      assert.strictEqual(s.sections.policy.data.route, null);
      assert.ok(/EACCES/.test(s.sections.policy.error) && /launchctl gone/.test(s.sections.policy.error));
    });
    ok('policy section: {route, fresh, ageMs, service, mode, computed, health}; every 30 s; no collector, no network; missing module or file -> route null with the reason');
  }

  // --- the policy card's rules (the 01:16 lesson), the expiry banner, the folded vault line ---
  {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'web', 'app.js'), 'utf8');
    const m = src.match(/\/\/ policyLogic:start[^\n]*\n([\s\S]*?)\/\/ policyLogic:end/);
    assert.ok(m, 'policyLogic block found in app.js');
    const L = new Function(`${m[1]}; return { policyFlags, expiringLogins, foldLogins, hasCandidate };`)();
    const fx = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'demo-fixture.json'), 'utf8'));
    const P = fx.sections.policy.data;
    const V = fx.variants;
    // normal: nothing to warn about
    const f0 = L.policyFlags(P);
    assert.strictEqual(f0.red, false);
    assert.deepStrictEqual(f0.diffs, []);
    assert.strictEqual(f0.health, null);
    // 01:16: the file says nobody, the decision made now has a candidate -> no red band, one amber line
    const f1 = L.policyFlags(V['0116'].policy);
    assert.strictEqual(L.hasCandidate(V['0116'].policy.route), false, 'the file has no candidate');
    assert.strictEqual(f1.red, false, 'no red band while computed has a candidate');
    assert.ok(f1.diffs.some((x) => x.kind === 'main' && x.choice.home === 'shared'), 'amber line names the computed main');
    assert.ok(f1.health && f1.health.stage === 'keychain' && f1.health.count === 2, 'health line');
    // both have nobody -> red
    assert.strictEqual(L.policyFlags(V.alert.policy).red, true, 'red when the file and computed both have nobody');
    // no file -> never red; the computed choice is named
    const f3 = L.policyFlags(Object.assign({}, P, { route: null }));
    assert.strictEqual(f3.red, false);
    assert.strictEqual(f3.noFile, true);
    assert.strictEqual(f3.computedMain.home, 'shared');
    // without computed, the file alone decides (old behaviour)
    assert.strictEqual(L.policyFlags(Object.assign({}, V['0116'].policy, { computed: null })).red, true);
    // expiry banner: one entry per account and instant, named by the home
    const accs = fx.sections.accounts.data.accounts;
    const soon = L.expiringLogins(accs, fx.fixtureNow, 14 * 86400000);
    const keys = soon.map((x) => x.at + '|' + x.label);
    assert.strictEqual(new Set(keys).size, keys.length, 'no duplicate');
    const a1 = accs[0];
    assert.strictEqual(a1.logins.filter((l) => l.loginExpiresAt === a1.logins[0].loginExpiresAt).length, 2, 'fixture: shared and its vault entry end together');
    assert.strictEqual(soon.filter((x) => x.account === a1.key).length, 1, 'the shared account once');
    assert.strictEqual(soon.find((x) => x.account === a1.key).kind, 'shared', 'named by the home, not the vault entry');
    assert.strictEqual(soon.find((x) => x.account === a1.key).label, 'shared', 'the home is named by its dir, not by the vault slot');
    assert.ok(soon.some((x) => x.label === 'gmail-max'));
    // real shape: the shared end from the feed in whole seconds, the vault entry's from the blob in ms
    const realAcc = [{ key: 'u-office', logins: [
      { id: 'vault:office', kind: 'vault', label: 'office', activeShared: true, loginExpiresAt: 1798382878412 },
      { id: 'shared', kind: 'shared', label: 'office', activeShared: false, loginExpiresAt: 1798382878000 },
      { id: 'env:quds1', kind: 'env', label: 'quds1', loginExpiresAt: 1798382878000 + 2 * 3600000 },
    ] }, { key: 'u-other', logins: [{ id: 'env:netanel2', kind: 'env', label: 'netanel2', loginExpiresAt: 1798382878000 }] }];
    const rs = L.expiringLogins(realAcc, 1798382878000 - 7 * 86400000, 14 * 86400000);
    assert.strictEqual(rs.filter((x) => x.account === 'u-office' && Math.abs(x.at - 1798382878000) < 3600000).length, 1, 'seconds vs milliseconds: one entry');
    assert.strictEqual(rs.find((x) => x.account === 'u-office' && x.at <= 1798382878412).id, 'shared', 'named by the home login');
    assert.strictEqual(rs.length, 3, 'a later end of the same account, and another account at the same instant, stay separate');
    // the vault entry that is the live shared login folds into the shared line
    const folded = L.foldLogins(a1);
    assert.ok(!folded.some((l) => l.id === 'vault:charediblog'), 'no second line');
    assert.strictEqual(folded.find((l) => l.id === 'shared').vaultAlias, 'charediblog');
    assert.strictEqual(L.foldLogins(accs[1]).length, accs[1].logins.length, 'nothing folded without a shared login');
    ok('policy card: red only when the file and the current decision both have nobody; amber when they differ; expiry banner deduplicated; vault alias folded');
  }

  // --- the policy card names the real account; the outside-login lines; sessions on another account ---
  {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'web', 'app.js'), 'utf8');
    const m = src.match(/\/\/ policyLogic:start[^\n]*\n([\s\S]*?)\/\/ policyLogic:end/);
    const L = new Function(`${m[1]}; return { policyHeadline, outsideLoginLines, foreignSessionsText, homeIdentity, expiringLogins };`)();
    const H = 3600 * 1000;
    const D = 24 * H;
    const now = new Date(2026, 11, 20, 12, 0).getTime();
    // route.json still says office for the shared home; the shared login is gmail's now
    const p = { fresh: true, route: { main: { home: 'shared', accountKey: 'u-office', email: 'office@example.com', rule: 'soonest_reset' } } };
    const accs = [
      { key: 'u-gmail', email: 'gmail@example.com', logins: [{ id: 'shared', kind: 'shared', state: 'ok' }, { id: 'vault:gmail-max', kind: 'vault', state: 'ok', activeShared: true }] },
      { key: 'u-office', email: 'office@example.com', logins: [{ id: 'vault:office', kind: 'vault', state: 'invalid' }] },
    ];
    const hd = L.policyHeadline(p, accs);
    assert.deepStrictEqual(hd, { home: 'shared', email: 'gmail@example.com', key: 'u-gmail', recomputing: true }, 'the real identity, and a quiet note that the route is recomputed');
    assert.strictEqual(L.policyHeadline(Object.assign({}, p, { route: { main: { home: 'shared', accountKey: 'u-gmail', email: 'gmail@example.com' } } }), accs).recomputing, false);
    // a stale route: new work starts on the shared home, named by what it holds
    assert.strictEqual(L.policyHeadline({ fresh: false, route: { main: { home: 'quds1', accountKey: 'u-q', email: 'q@example.com' } } }, accs).email, 'gmail@example.com');
    // the outside-login line, from lastEvent, for 24 h
    const at = new Date(2026, 11, 20, 10, 42).getTime();
    const sl = { lastEvent: { at, action: 'followed-outside-login', from: { slot: 'office', email: 'office@example.com', accountUuid: 'u-office' }, to: { slot: 'gmail-max', email: 'gmail@example.com', accountUuid: 'u-gmail' }, loginEndBefore: now - D, loginEndAfter: new Date(2027, 0, 18, 10, 42).getTime() } };
    const lines = L.outsideLoginLines(sl, accs, now);
    assert.deepStrictEqual(lines.map((x) => x.text), [
      'ב-20.12 10:42 נעשה login מחוץ ל-claude-switch בתיקייה המשותפת: gmail@example.com במקום office@example.com. הכניסה נקלטה; בתוקף עד 18.1.',
      'ל-office@example.com אין כרגע כניסה חיה; נדרש login.',
    ]);
    // the renewal command is its own field: one LTR element on the page, never split inside the Hebrew sentence
    assert.strictEqual(lines[1].renewCommand, 'claude-switch login office');
    const withHome = accs.map((a) => (a.key === 'u-office' ? Object.assign({}, a, { logins: a.logins.concat([{ id: 'env:work', kind: 'env', state: 'invalid' }]) }) : a));
    assert.strictEqual(L.outsideLoginLines(sl, withHome, now)[1].renewCommand, 'claude-switch login work', 'an account with a home renews in that home');
    assert.ok(/x\.renewCommand \? \[' לחידוש, בטרמינל: ', cmdEl\(x\.renewCommand\)\]/.test(src), 'rendered as the sentence, then the command element');
    assert.ok(/const cmdEl = \(text\) => h\('code', \{ dir: 'ltr', class: 'mono cmd'/.test(src), 'one LTR monospace element');
    // the ending-soon banner lists only living logins
    const soonAccs = [{ key: 'u-office', logins: [
      { id: 'vault:office', kind: 'vault', label: 'office', state: 'invalid', invalidSince: now - D, loginExpiresAt: now + 7 * D },
      { id: 'env:nohome', kind: 'env', label: 'nohome', state: 'no_login', loginExpiresAt: now + 6 * D },
      { id: 'env:work', kind: 'env', label: 'work', state: 'ok', loginExpiresAt: now + 5 * D },
    ] }];
    assert.deepStrictEqual(L.expiringLogins(soonAccs, now, 14 * D).map((x) => x.label), ['work'], 'a dead slot and a home with no login are not "ending soon"');
    assert.deepStrictEqual(L.outsideLoginLines(sl, accs, at + 25 * H), [], 'gone after 24 h');
    const living = accs.map((a) => (a.key === 'u-office' ? Object.assign({}, a, { logins: [{ id: 'vault:office', kind: 'vault', state: 'expired' }] }) : a));
    assert.strictEqual(L.outsideLoginLines(sl, living, now).length, 1, 'no "no living login" line while one may live');
    const ren = { lastEvent: { at, action: 'renewed', from: sl.lastEvent.to, to: sl.lastEvent.to, loginEndBefore: new Date(2026, 11, 22, 9, 0).getTime(), loginEndAfter: new Date(2027, 0, 19, 9, 0).getTime() } };
    assert.deepStrictEqual(L.outsideLoginLines(ren, accs, now).map((x) => x.text), ['הכניסה של gmail@example.com חודשה ב-login מהטרמינל; בתוקף עד 19.1 (היה 22.12).']);
    // sessions that began on another account
    assert.deepStrictEqual(L.foreignSessionsText({ foreignSessions: [{ accountUuid: 'u-office', email: 'office@example.com', count: 3 }] }), ['3 סשנים התחילו על office@example.com ויבקשו לבחור חשבון בהודעה הבאה']);
    assert.deepStrictEqual(L.foreignSessionsText({ foreignSessions: [{ accountUuid: 'u-office', email: null, count: 1 }] }), ['סשן אחד התחיל על חשבון אחר ויבקש לבחור חשבון בהודעה הבאה']);
    // the page renders these, and never the stale-mismatch text
    assert.ok(src.includes('policyHeadline(p, accs)') && src.includes('outsideLoginLines(p.sharedLogin'), 'the card uses them');
    assert.ok(!/שייך לחשבון אחר ממה ש|שייך לחשבון אחר מזה ש/.test(src + fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'accounts.js'), 'utf8')), 'the stale-mismatch text exists nowhere');
    // the demo fixture carries an event
    const fx2 = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'demo-fixture.json'), 'utf8'));
    assert.strictEqual(L.outsideLoginLines(fx2.sections.policy.data.sharedLogin, fx2.sections.accounts.data.accounts, fx2.fixtureNow).length, 2);
    ok('policy card: the first line names the routed home\'s real account (route recomputed when stale about it); outside-login, renewal and no-living-login lines; sessions on another account');
  }

  // --- the page's Hebrew durations follow the CLI's ---
  {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'web', 'app.js'), 'utf8');
    const m = src.match(/\/\/ heDuration:start[^\n]*\n([\s\S]*?)\/\/ heDuration:end/);
    assert.ok(m, 'heDuration block found in app.js');
    const pageHe = new Function(`${m[1]}; return heDuration;`)();
    const cliHe = require('../src/ui/cli-usage').heDuration;
    const H = 3600 * 1000;
    const D = 24 * H;
    assert.strictEqual(pageHe(H), 'שעה');
    assert.strictEqual(pageHe(2 * H), 'שעתיים');
    assert.strictEqual(pageHe(D), 'יום');
    assert.strictEqual(pageHe(2 * D), 'יומיים');
    assert.strictEqual(pageHe(5 * D), '5 ימים');
    assert.strictEqual(pageHe(60 * 1000), 'דקה');
    assert.strictEqual(pageHe(D + H, { parts: 2 }), 'יום ושעה');
    assert.strictEqual(pageHe(3 * D + 4 * H, { parts: 2 }), '3 ימים ו-4 שעות');
    for (const ms of [500, 1000, 2000, 59000, 61000, 120000, 3599000, H, 1.5 * H, 2 * H, 23 * H, D, 1.6 * D, 2 * D, 9 * D, 40 * D, 2 * H + 10 * 60000, D + 2 * H]) {
      for (const parts of [1, 2]) assert.strictEqual(pageHe(ms, { parts }), cliHe(ms, { parts }), `${ms} parts ${parts}`);
    }
    ok('the page\'s heDuration matches cli-usage (singular and dual forms: שעה, שעתיים, יום, יומיים)');
  }

  // --- claude-switch list: the measured line ---
  {
    const { listMeasuredLine } = require('../bin/claude-switch.js');
    const now = Date.UTC(2026, 11, 19, 20, 0);
    const acc = { windows: [
      { kind: 'weekly_all', label: 'שבועי (הכל)', percent: 93.7, resetsAt: now + 5 * 86400000, provenance: 'measured', origin: '', at: now - 12 * 60000, expired: false },
      { kind: 'weekly_scoped:fable', label: 'שבועי Fable', percent: 100, resetsAt: now + 3 * 86400000, provenance: 'measured', origin: '', at: now - 12 * 60000, expired: false },
      { kind: 'five_hour', label: '5 שעות', percent: null, resetsAt: now - 1000, provenance: 'unknown', origin: '', at: now - 9e6, expired: true },
    ] };
    const line = listMeasuredLine(acc, now);
    assert.ok(/^נמדד לפני 12 דקות: שבועי 93.7%, Fable 100%, איפוס \d+\.12 \d\d:\d\d$/.test(line), line);
    assert.strictEqual(listMeasuredLine({ windows: [{ kind: 'weekly_all', label: 'x', percent: 40, resetsAt: null, provenance: 'estimate', at: now - 1e8, expired: false }] }, now), null, 'an estimate alone is not a measured line');
    assert.strictEqual(listMeasuredLine(null, now), null);
    ok('claude-switch list: one measured line per account ("נמדד לפני 12 דקות: שבועי 93.7%, Fable 100%, איפוס ...")');
  }

  // --- idle exit -------------------------------------------------------------------------
  {
    let fired = 0;
    const s = server.createServer({ home: tmp, collectors: fakeCollectors().collectors, autoRefresh: false, idleMs: 250, onIdle: () => fired++ });
    await s.listen();
    await sleep(150);
    await req(s.port, 'GET', '/api/ping', { token: s.token }); // resets the timer
    await sleep(170);
    assert.strictEqual(fired, 0, 'a request postpones the idle exit');
    await sleep(250);
    assert.strictEqual(fired, 1, 'idle exit after the timeout');
    await s.close();
    ok('idle exit fires after the (injected) timeout and every request postpones it');
  }

  // --- the fixture follows the contract shapes ------------------------------------------------
  {
    const fx = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'demo-fixture.json'), 'utf8'));
    const S = fx.sections;
    for (const a of S.accounts.data.accounts) {
      for (const k of ['key', 'email', 'org', 'plan', 'logins', 'windows', 'measure', 'lastMeasure']) assert.ok(k in a, `account.${k}`);
      for (const l of a.logins) for (const k of ['id', 'kind', 'label', 'activeShared', 'state', 'stateReason', 'accessExpiresAt', 'invalidSince', 'users', 'sessionCount']) assert.ok(k in l, `login.${k}`);
      for (const w of a.windows) {
        for (const k of ['kind', 'label', 'percent', 'resetsAt', 'provenance', 'origin', 'at', 'expired']) assert.ok(k in w, `window.${k}`);
        if (w.expired) assert.strictEqual(w.percent, null, 'expired reading has percent null');
      }
    }
    const provs = new Set(S.accounts.data.accounts.flatMap((a) => a.windows.map((w) => w.provenance)));
    for (const p of ['measured', 'sample', 'estimate']) assert.ok(provs.has(p), `fixture has a ${p} window`);
    const states = new Set(S.accounts.data.accounts.flatMap((a) => a.logins.map((l) => l.state)));
    for (const st of ['ok', 'expired', 'invalid', 'no_login']) assert.ok(states.has(st), `fixture has login state ${st}`);
    const statuses = new Set(S.sessions.data.sessions.map((s) => s.status));
    for (const st of ['working', 'idle', 'done', 'blocked', 'unknown']) assert.ok(statuses.has(st), `session status ${st}`);
    for (const s of S.sessions.data.sessions) for (const k of ['id', 'kind', 'agent', 'status', 'login', 'context', 'cpuPct', 'rssBytes', 'procCount', 'holds', 'protected', 'focused', 'self', 'close']) assert.ok(k in s, `session.${k}`);
    const tiers = new Set(S.disk.data.locations.map((l) => l.tier));
    for (const t of ['leftover', 'cache', 'review', 'work', 'protected']) assert.ok(tiers.has(t), `tier ${t}`);
    const groups = new Set(S.free.data.items.map((i) => i.group));
    for (const g of ['leftover', 'cache', 'review']) assert.ok(groups.has(g), `group ${g}`);
    for (const i of S.free.data.items) assert.strictEqual(i.preselected, i.group === 'leftover', 'only leftovers are preselected');
    const og = S.machine.data.orphanGroups;
    assert.ok(Array.isArray(og) && og.length >= 2, 'orphanGroups present');
    assert.ok(og.some((g) => g.protected), 'one protected orphan group');
    for (const g of og) for (const k of ['paneId', 'count', 'cpuPct', 'rssBytes', 'protected', 'cwds', 'top']) assert.ok(k in g, `orphanGroup.${k}`);
    for (let i = 1; i < og.length; i++) assert.ok(og[i - 1].rssBytes >= og[i].rssBytes, 'orphan groups sorted by memory');
    assert.ok(!JSON.stringify(S.machine.data).includes('"stop"'), 'no stop rules in the fixture');
    const items = S.free.data.items;
    for (const i of items) {
      assert.ok(['delete', 'truncate', 'trash'].includes(i.verb), `free verb ${i.verb}`);
      assert.ok(['leftover_tmp', 'log', 'lock', 'package_cache', 'model_cache', 'ignored_dir', 'scratch', 'worktree'].includes(i.kind), `free kind ${i.kind}`);
      assert.ok('parent' in i, 'free item has parent');
    }
    const wtParents = new Set(items.filter((i) => i.kind === 'worktree').map((i) => i.parent));
    const igParents = new Set(items.filter((i) => i.kind === 'ignored_dir').map((i) => i.parent));
    assert.ok(wtParents.size >= 2 && igParents.size >= 3, 'foldable worktrees under 2 repos, ignored folders under 3 projects');
    assert.ok(items.some((i) => i.bytes == null), 'an unsized item');
    const ss = S.sessions.data.sessions;
    assert.ok(ss.some((x) => x.title && /^[A-Za-z]/.test(x.title) && x.title.length > 60), 'a long English title');
    assert.ok(ss.some((x) => x.title && /^[\u0590-\u05ff]/.test(x.title) && x.title.length > 50), 'a long Hebrew title');
    assert.ok(ss.some((x) => x.context && fx.fixtureNow - x.context.at > 86400000 && fx.fixtureNow - x.context.at < 7 * 86400000), 'a context reading older than a day');
    assert.ok(ss.some((x) => x.context && fx.fixtureNow - x.context.at > 7 * 86400000), 'a context reading older than a week');
    assert.ok(og.some((g) => g.cpuPct > 200), 'an orphan group over 200% CPU');
    const pol = S.policy.data;
    const rt = pol.route;
    assert.strictEqual(rt.v, 1);
    assert.strictEqual(rt.main.home, 'shared', 'main on the shared home');
    assert.ok(rt.fable && rt.fable.home !== rt.main.home, 'a Fable route that differs');
    assert.ok(rt.next && rt.next.then, 'a next switch');
    const codes = new Set(rt.candidates.flatMap((c) => [c.main.reason, c.fable.reason]).filter(Boolean));
    for (const code of ['role', 'login_dead', 'no_login', 'login_ending', 'not_measured', 'floor', 'five_hour', 'no_fable_reading', 'fable_floor']) assert.ok(codes.has(code), `reason ${code}`);
    for (const c of rt.candidates) for (const k of ['home', 'dir', 'accountKey', 'email', 'roles', 'loginState', 'loginExpiresAt', 'weekly', 'fableWindow', 'fiveHour', 'main', 'fable']) assert.ok(k in c, `candidate.${k}`);
    assert.strictEqual(rt.parked.length, 2, 'two parked accounts');
    const al = fx.variants.alert.policy.route;
    assert.ok(al.alert && al.stayed === true && al.main.rule === 'stay', 'the alert variant');
    assert.ok(al.fable === null && typeof al.fableNote === 'string' && al.fableNote.length > 0, 'fable null carries fableNote');
    assert.ok(ss.some((x) => x.login && x.login.id === 'env:work1' && x.sessionId), 'a session on a home at its floor, with a session id');
    const logins = S.accounts.data.accounts.flatMap((a) => a.logins);
    const N = fx.fixtureNow;
    assert.ok(logins.some((l) => l.loginExpiresAt != null && l.loginExpiresAt > N && l.loginExpiresAt - N < 7 * 86400000), 'a login ending within days');
    assert.ok(logins.some((l) => l.loginExpiresAt != null && l.loginExpiresAt < N), 'a login already ended');
    assert.ok(S.accounts.data.accounts.some((a) => a.measure.retryDead === true), 'an account offering one retry of a dead login');
    assert.ok(!/@(gmail|questo)/.test(JSON.stringify(fx)), 'no real addresses in the fixture');
    ok('demo fixture follows the contract shapes and covers every visual state');
  }

  process.stdout.write(`\n${passed} passed\n`);
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(0);
}

main().catch((e) => {
  process.stderr.write(`FAIL: ${e && e.stack ? e.stack : e}\n`);
  process.exit(1);
});
