'use strict';

/**
 * stableNodePath(): installers must write a node path that survives
 * `brew upgrade` (a Cellar path does not). Zero-dep; writes nothing outside a
 * temp CLAUDE_SWITCH_DIR and never installs anything.
 *
 *   node test/ui-node-path.js
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Isolate state before requiring any src module.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-switch-nodepath-'));
process.env.CLAUDE_SWITCH_DIR = tmp;

const { stableNodePath, STABLE_NODE_CANDIDATES } = require('../src/util');
const service = require('../src/service');
const statusline = require('../src/statusline');

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok   ${name}`);
}

const CELLAR = '/opt/homebrew/Cellar/node/26.13.0_2/bin/node';
const fakeFs = (map) => (p) => {
  if (!(p in map)) throw Object.assign(new Error(`ENOENT ${p}`), { code: 'ENOENT' });
  return map[p];
};

try {
  test('candidates are the three stable locations, in order', () => {
    assert.deepStrictEqual(STABLE_NODE_CANDIDATES, ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node']);
  });

  test('a Cellar execPath maps to the brew symlink that resolves to it', () => {
    const realpath = fakeFs({ [CELLAR]: CELLAR, '/opt/homebrew/bin/node': CELLAR, '/usr/bin/node': '/usr/bin/node' });
    assert.strictEqual(stableNodePath(CELLAR, { realpath }), '/opt/homebrew/bin/node');
  });

  test('the first matching candidate wins; a non-matching one is skipped', () => {
    const realpath = fakeFs({ '/x/node': '/real/node', '/opt/homebrew/bin/node': '/other/node', '/usr/local/bin/node': '/real/node', '/usr/bin/node': '/real/node' });
    assert.strictEqual(stableNodePath('/x/node', { realpath }), '/usr/local/bin/node');
  });

  test('no candidate resolves to the same file: execPath unchanged', () => {
    const realpath = fakeFs({ '/nvm/node': '/nvm/node', '/opt/homebrew/bin/node': CELLAR });
    assert.strictEqual(stableNodePath('/nvm/node', { realpath }), '/nvm/node');
  });

  test('missing candidates and an unresolvable execPath never throw', () => {
    assert.strictEqual(stableNodePath('/gone/node', { realpath: fakeFs({}) }), '/gone/node');
    assert.strictEqual(stableNodePath(CELLAR, { realpath: fakeFs({ [CELLAR]: CELLAR }), candidates: [] }), CELLAR);
  });

  test('injected candidate list is honoured', () => {
    const realpath = fakeFs({ '/a': '/r', '/b': '/r' });
    assert.strictEqual(stableNodePath('/a', { realpath, candidates: ['/b'] }), '/b');
  });

  // Real machine: what the installers write.
  const stable = stableNodePath();
  const realMatch = STABLE_NODE_CANDIDATES.find((c) => {
    try {
      return fs.realpathSync(c) === fs.realpathSync(process.execPath);
    } catch (_) {
      return false;
    }
  });
  test(`on this machine stableNodePath() = ${stable}`, () => {
    assert.strictEqual(stable, realMatch || process.execPath);
  });

  test('the launchd plist text carries the stable node path', () => {
    const xml = service.servicePlistXml(501);
    assert.ok(xml.includes(`<string>${stable}</string>`), xml);
    if (realMatch && realMatch !== process.execPath) assert.ok(!xml.includes(process.execPath), 'plist still has the Cellar path');
  });

  test('the status-line relay command carries the stable node path', () => {
    const cmd = statusline.relayCommand();
    assert.ok(cmd.startsWith(`${JSON.stringify(stable)} `), cmd);
    if (realMatch && realMatch !== process.execPath) assert.ok(!cmd.includes(process.execPath), cmd);
  });

  console.log(`PASS: ${passed} tests`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
