'use strict';

/**
 * Homes, the launcher, the wrapper form, route mode and the relay's home tag.
 * Everything runs against temp dirs and THROWAWAY Keychain services: every
 * service this file can touch starts with a per-run prefix and is checked
 * against the real ones before any `security` call.
 *
 *   node test/homes.js
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

// Isolate state before requiring any src module.
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'claude-switch-homes-')));
const stateDir = path.join(tmp, 'state');
const PREFIX = `claude-switch-homes-test-${process.pid}-`;
process.env.CLAUDE_SWITCH_DIR = stateDir;
process.env.CLAUDE_SWITCH_HOME_SERVICE_PREFIX = PREFIX;
process.env.CLAUDE_SWITCH_KEYCHAIN_SERVICE = `${PREFIX}shared-kc`;
delete process.env.CLAUDE_SWITCH_NEED;

const sha8 = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 8);
const REAL_HOME = os.homedir();
const FORBIDDEN = new Set(['Claude Code-credentials']);
try {
  for (const n of fs.readdirSync(path.join(REAL_HOME, '.claude-envs'))) {
    FORBIDDEN.add('Claude Code-credentials-' + sha8(path.join(REAL_HOME, '.claude-envs', n)));
  }
} catch (_) {}

const cfg = require('../src/config');
const util = require('../src/util');
const vault = require('../src/vault');
const homes = require('../src/homes');
const exec = require('../src/exec');
const shell = require('../src/shell');
const statusline = require('../src/statusline');
const service = require('../src/service');
const runner = require('../src/runner');

// The fake user home: ~/.claude with the shared setup, ~/.claude.json.
const H = path.join(tmp, 'home');
const SHARED = path.join(H, '.claude');
const HOME_NAMES = ['acct', 'other', 'busy', 'foreign', 'routed', 'haslogin', 'roll'];

const touched = new Set();
function guardService(svc) {
  assert(typeof svc === 'string' && svc.startsWith(PREFIX), `test refuses a non-throwaway service: ${svc}`);
  assert(!FORBIDDEN.has(svc), `test refuses a real service: ${svc}`);
  touched.add(svc);
}
// The guard runs before every `security` call; on other platforms an in-memory store.
const mem = new Map();
const baseKeychain =
  process.platform === 'darwin'
    ? homes.realKeychain
    : {
        exists: (s) => mem.has(s),
        read: (s) => (mem.has(s) ? { found: true, blob: mem.get(s) } : { found: false }),
        write: (s, b) => (mem.set(s, b), { ok: true }),
        remove: (s) => (mem.delete(s) ? { ok: true } : { ok: false, notFound: true }),
      };
const keychain = {
  exists: (s) => (guardService(s), baseKeychain.exists(s)),
  read: (s) => (guardService(s), baseKeychain.read(s)),
  write: (s, b) => (guardService(s), baseKeychain.write(s, b)),
  remove: (s) => (guardService(s), baseKeychain.remove(s)),
};

let passed = 0;
function ok(name) {
  passed++;
  process.stdout.write(`  ✓ ${name}\n`);
}

const logs = [];
function deps(extra = {}) {
  return Object.assign(
    {
      homeDir: H,
      keychain,
      writerCheck: () => null,
      psList: () => '1 /sbin/launchd\n',
      log: (l) => logs.push(l),
      displaceRoot: path.join(tmp, 'displaced'),
    },
    extra
  );
}
const dirOf = (n) => homes.dirOf(n, { deps: { homeDir: H } });
const svcOf = (n) => homes.defaultServiceOf(n === 'shared' ? null : dirOf(n));

const NOW = Date.now();
const rand = () => crypto.randomBytes(12).toString('hex');
const RT = `rt-SECRET-${rand()}`;
const AT = `at-SECRET-${rand()}`;
const blobOf = (o) => JSON.stringify({ claudeAiOauth: Object.assign({ scopes: ['user:inference'], subscriptionType: 'max' }, o) });

function setupFiles() {
  fs.mkdirSync(path.join(SHARED, 'hooks'), { recursive: true });
  fs.mkdirSync(path.join(SHARED, 'projects'), { recursive: true });
  fs.mkdirSync(path.join(SHARED, 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(SHARED, 'settings.json'), JSON.stringify({ model: 'opus' }));
  fs.writeFileSync(path.join(SHARED, 'CLAUDE.md'), '# shared\n');
  fs.writeFileSync(
    path.join(H, '.claude.json'),
    JSON.stringify({ mcpServers: { a: { command: 'x' } }, projects: { '/p': { hasTrustDialogAccepted: true } }, theme: 'dark', hasCompletedClaudeInChromeOnboarding: true, oauthAccount: { emailAddress: 'shared@x' }, userID: 'shared-only' })
  );
  fs.mkdirSync(path.join(H, '.claude-envs'), { recursive: true, mode: 0o700 });
}

function seedVault() {
  const v = vault.emptyVault();
  vault.upsertAccount(v, 'office', { credentials: blobOf({ accessToken: 'at-office', refreshToken: 'rt-office', expiresAt: NOW + 5 * 3600e3 }), identity: { emailAddress: 'office@x' } });
  vault.upsertAccount(v, 'gmail', { credentials: blobOf({ accessToken: AT, refreshToken: RT, expiresAt: NOW + 5 * 3600e3 }), identity: { emailAddress: 'gmail@x', accountUuid: 'u-gmail', source: 'token' } });
  v.activeId = 'office';
  vault.save(v);
}

/** Everything a refusal must leave alone. */
function snapshot(name) {
  const dir = dirOf(name);
  const walk = (p) => {
    let out = [];
    let st;
    try {
      st = fs.lstatSync(p);
    } catch (_) {
      return out;
    }
    out.push(p);
    if (st.isDirectory()) for (const n of fs.readdirSync(p).sort()) out = out.concat(walk(path.join(p, n)));
    return out;
  };
  return JSON.stringify({
    vault: fs.readFileSync(cfg.vaultFile, 'utf8'),
    active: fs.readFileSync(cfg.activeFile, 'utf8'),
    tree: walk(dir),
    own: util.readFileOrNull(path.join(dir, '.claude.json')),
    item: keychain.exists(svcOf(name)),
    retired: walk(path.join(stateDir, 'retired')),
  });
}

function grepFiles(root, needle) {
  const hits = [];
  const walk = (p) => {
    let st;
    try {
      st = fs.lstatSync(p);
    } catch (_) {
      return;
    }
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) return fs.readdirSync(p).forEach((n) => walk(path.join(p, n)));
    if (fs.readFileSync(p).includes(needle)) hits.push(p);
  };
  walk(root);
  return hits;
}

async function main() {
  // --- the guard itself, before anything touches the Keychain ---------------------------
  const willTouch = ['shared', ...HOME_NAMES].map(svcOf);
  for (const s of willTouch) {
    assert(s !== 'Claude Code-credentials' && !FORBIDDEN.has(s), `would touch a real service: ${s}`);
    assert(s.startsWith(PREFIX), `not a throwaway service: ${s}`);
  }
  assert.throws(() => guardService('Claude Code-credentials'), /refuses/);
  touched.delete('Claude Code-credentials');
  ok(`every service this test can touch is throwaway (${willTouch.length}, none of ${FORBIDDEN.size} real ones)`);

  setupFiles();
  seedVault();

  // --- security -i: a line over the limit is refused before any write -----------------
  if (process.platform === 'darwin') {
    const s = `${PREFIX}long`;
    guardService(s);
    const w = homes.realKeychain.write(s, JSON.stringify({ claudeAiOauth: { refreshToken: 'x'.repeat(3000) } }));
    assert(!w.ok && /too long/.test(w.error), 'long blob refused');
    assert(homes.realKeychain.exists(s) === false, 'no partial item left');
    const w2 = homes.realKeychain.write(s, blobOf({ refreshToken: 'short', accessToken: 'a' }));
    const r2 = homes.realKeychain.read(s);
    assert(w2.ok && r2.found === true && JSON.parse(r2.blob).claudeAiOauth.refreshToken === 'short', 'stdin hex write reads back');
    assert(homes.realKeychain.remove(s).ok && homes.realKeychain.exists(s) === false, 'removed');
    assert(homes.realKeychain.read(s).found === false, 'not found is found:false (exit 44)');
    ok('realKeychain: security -i hex write reads back; over-long line refused, no partial item');
  }

  // --- sync ----------------------------------------------------------------------------------
  {
    const dir = dirOf('acct');
    fs.mkdirSync(path.join(dir, 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'hooks', 'mine.sh'), 'keep me');
    fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify({ ownKey: 1, theme: 'light', oauthAccountX: 'stay' }));
    const r1 = homes.sync('acct', { deps: deps() });
    assert(r1.some((l) => /displaced hooks/.test(l)), 'real hooks dir displaced: ' + r1.join('|'));
    const moved = fs.readdirSync(path.join(tmp, 'displaced'));
    assert(moved.length === 1 && fs.readFileSync(path.join(tmp, 'displaced', moved[0], 'hooks', 'mine.sh'), 'utf8') === 'keep me', 'displaced content kept, not deleted');
    for (const n of ['settings.json', 'CLAUDE.md', 'hooks', 'projects']) assert(fs.readlinkSync(path.join(dir, n)) === path.join(SHARED, n), `${n} linked`);
    assert(!fs.existsSync(path.join(dir, 'agents')), 'no link where the shared dir has nothing');
    const own = JSON.parse(fs.readFileSync(path.join(dir, '.claude.json'), 'utf8'));
    assert(own.ownKey === 1 && own.oauthAccountX === 'stay', 'other keys left alone');
    assert(own.theme === 'dark' && own.mcpServers.a && own.projects['/p'] && own.hasCompletedClaudeInChromeOnboarding === true, 'HOME_KEYS merged');
    assert(own.userID === undefined && own.oauthAccount === undefined, 'non-setup keys of ~/.claude.json not copied');
    const before = fs.readFileSync(path.join(dir, '.claude.json'), 'utf8');
    const r2 = homes.sync('acct', { deps: deps() });
    assert(r2.length === 0, 'second sync does nothing: ' + r2.join('|'));
    assert(fs.readFileSync(path.join(dir, '.claude.json'), 'utf8') === before, 'idempotent');
    assert(fs.readdirSync(path.join(tmp, 'displaced')).length === 1, 'nothing more displaced');
    fs.mkdirSync(dirOf('foreign'), { recursive: true });
    fs.writeFileSync(path.join(dirOf('foreign'), '.claude.json'), '{broken');
    assert.throws(() => homes.sync('foreign', { deps: deps() }), /JSON|Unexpected|Expected/, 'a corrupt own .claude.json stops sync');
    assert(fs.readFileSync(path.join(dirOf('foreign'), '.claude.json'), 'utf8') === '{broken', 'and is not rewritten');
    fs.writeFileSync(path.join(dirOf('foreign'), '.claude.json'), '{}');
    assert.throws(() => homes.sync('shared', { deps: deps() }), /not a home name/);
    ok('sync: links, displaces instead of deleting, merges HOME_KEYS only, idempotent, refuses a corrupt file');
  }

  // --- list -----------------------------------------------------------------------------------
  {
    const rows = homes.list({ deps: deps() });
    assert(rows[0].name === 'shared' && rows[0].dir === null && rows[0].path === SHARED, 'shared first, dir null');
    const a = rows.find((r) => r.name === 'acct');
    assert(a && a.dir === dirOf('acct') && a.linked === true && a.hasItem === false && a.service === svcOf('acct'), 'env home listed');
    const f = rows.find((r) => r.name === 'foreign');
    assert(f && f.linked === false, 'unlinked home reported');
    assert(homes.dirOf('shared') === null, 'dirOf(shared) is null');
    assert(homes.dirOf('x', { deps: { homeDir: '/Users/q' } }) === '/Users/q/.claude-envs/x', 'dirOf is the literal join');
    assert.throws(() => homes.dirOf('../x'), /bad home name/);
    const errKc = Object.assign({}, keychain, { exists: () => null });
    assert(homes.list({ deps: deps({ keychain: errKc }) })[1].hasItem === null, 'a failed read is null, not false');
    ok('list / dirOf: shared plus every env dir; hasItem true/false/null');
  }

  // --- add: refusals change nothing ------------------------------------------------------------
  {
    const name = 'acct';
    const refusal = (label, fn, re) => {
      const before = snapshot(name);
      const r = fn();
      assert(r && r.ok === false && typeof r.error === 'string', `${label}: refused`);
      if (re) assert(re.test(r.error), `${label}: reason "${r.error}"`);
      assert(snapshot(name) === before, `${label}: nothing changed`);
    };
    // active shared login
    const v = vault.load();
    v.activeId = 'gmail';
    vault.save(v);
    refusal('active', () => homes.add('gmail', { name, deps: deps() }), /הכניסה הפעילה/);
    v.activeId = 'office';
    vault.save(v);
    // invalid
    const v2 = vault.load();
    vault.markInvalid(vault.getAccount(v2, 'gmail'), 'test');
    vault.save(v2);
    refusal('invalid', () => homes.add('gmail', { name, deps: deps() }), /כניסה מתה/);
    vault.clearInvalid(vault.getAccount(v2, 'gmail'));
    vault.save(v2);
    // missing entry
    refusal('missing', () => homes.add('nope', { name, deps: deps() }), /אין בכספת/);
    // same refresh token already in another home
    const other = dirOf('other');
    fs.mkdirSync(other, { recursive: true });
    assert(keychain.write(svcOf('other'), blobOf({ accessToken: 'zz', refreshToken: RT, expiresAt: NOW + 3600e3 })).ok);
    refusal('twin', () => homes.add('gmail', { name, deps: deps() }), /כבר מוחזק בבית other/);
    keychain.remove(svcOf('other'));
    // Keychain read error
    const errKc = Object.assign({}, keychain, { read: (s) => (s === svcOf('shared') ? { found: null, error: 'locked' } : keychain.read(s)) });
    refusal('kc error', () => homes.add('gmail', { name, deps: deps({ keychain: errKc }) }), /לא ניתן לקרוא/);
    // token under an hour
    const v3 = vault.load();
    const g = vault.getAccount(v3, 'gmail');
    const saved = g.credentials;
    g.credentials = blobOf({ accessToken: AT, refreshToken: RT, expiresAt: NOW + 30 * 60e3 });
    vault.save(v3);
    refusal('short token', () => homes.add('gmail', { name, deps: deps() }), /מדוד עם רענון קודם/);
    g.credentials = saved;
    vault.save(v3);
    // a live run/watch: injected, and the default check through run.lock
    refusal('writer', () => homes.add('gmail', { name, deps: deps({ writerCheck: () => ({ pid: 4242 }) }) }), /4242/);
    refusal('ps error', () => homes.add('gmail', { name, deps: deps({ writerCheck: () => ({ error: 'ps failed' }) }) }), /רשימת התהליכים/);
    util.writeJsonLocked(cfg.runLockFile, { pid: process.ppid, ts: NOW });
    const d0 = deps();
    delete d0.writerCheck;
    refusal('run.lock', () => homes.add('gmail', { name, deps: d0 }), new RegExp(String(process.ppid)));
    fs.unlinkSync(cfg.runLockFile);
    refusal('ps lists a watcher', () => homes.add('gmail', { name, deps: Object.assign(deps(), { writerCheck: undefined, psList: () => '777 1 node /x/bin/claude-switch.js watch\n' }) }), /777/);
    // the dir already holds a login: oauthAccount, or an item
    const hl = dirOf('haslogin');
    fs.mkdirSync(hl, { recursive: true });
    fs.writeFileSync(path.join(hl, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'q@x' } }));
    const r1 = homes.add('gmail', { name: 'haslogin', deps: deps() });
    assert(!r1.ok && /כבר רשומה כניסה/.test(r1.error), 'oauthAccount present: ' + r1.error);
    fs.writeFileSync(path.join(hl, '.claude.json'), '{}');
    assert(keychain.write(svcOf('haslogin'), blobOf({ accessToken: 'h', refreshToken: 'h-rt', expiresAt: NOW + 3600e3 })).ok);
    const before = snapshot('haslogin');
    const r2 = homes.add('gmail', { name: 'haslogin', deps: deps() });
    assert(!r2.ok && /כבר יש פריט Keychain/.test(r2.error), 'item present: ' + r2.error);
    assert(snapshot('haslogin') === before, 'item present: nothing changed');
    keychain.remove(svcOf('haslogin'));
    refusal('bad name', () => homes.add('gmail', { name: 'shared', deps: deps() }), /שם בית לא תקין/);
    assert(vault.getAccount(vault.load(), 'gmail'), 'entry still in the vault');
    ok('add refuses with nothing changed: active, invalid, missing, twin token, Keychain error, under 1 h, live run/watch (lock and ps), dir with a login');
  }

  // --- add: a failure after the Keychain write rolls back -----------------------------------
  for (const step of ['identity', 'marker', 'retired', 'vault']) {
    const vaultBefore = fs.readFileSync(cfg.vaultFile, 'utf8');
    const r = homes.add('gmail', { name: 'roll', deps: deps({ fault: (s) => { if (s === step) throw new Error(`injected at ${s}`); } }) });
    assert(!r.ok && /injected/.test(r.error), `${step}: failed: ${r.error}`);
    assert(keychain.exists(svcOf('roll')) === false, `${step}: the item was deleted`);
    assert(fs.readFileSync(cfg.vaultFile, 'utf8') === vaultBefore, `${step}: vault untouched`);
    assert(!fs.existsSync(path.join(dirOf('roll'), homes.MARKER)), `${step}: no marker`);
    const own = util.readJsonOrNull(path.join(dirOf('roll'), '.claude.json'));
    assert(!own || !own.oauthAccount, `${step}: no oauthAccount left`);
    assert(!fs.existsSync(path.join(stateDir, 'retired', 'gmail.vault-entry.json')), `${step}: no retired copy left`);
  }
  assert(logs.some((l) => /FAILED/.test(l)) && !logs.some((l) => l.includes(RT) || l.includes(AT)), 'failure logged without a token');
  ok('add: a failure at identity / marker / retired / vault deletes the item and leaves the vault as it was');

  // --- add: happy path ----------------------------------------------------------------------
  {
    const r = homes.add('gmail', { name: 'acct', deps: deps() });
    assert(r.ok, 'add ok: ' + r.error);
    const back = keychain.read(svcOf('acct'));
    const oauth = JSON.parse(back.blob).claudeAiOauth;
    assert(oauth.refreshToken === RT && oauth.accessToken === AT, 'item holds the login');
    assert(Object.keys(JSON.parse(back.blob)).join() === 'claudeAiOauth', 'claudeAiOauth only');
    const v = vault.load();
    assert(!vault.getAccount(v, 'gmail') && vault.getAccount(v, 'office') && v.activeId === 'office', 'entry removed; the rest intact');
    const retired = path.join(stateDir, 'retired', 'gmail.vault-entry.json');
    assert((fs.statSync(retired).mode & 0o777) === 0o600, 'retired copy 0600');
    assert(JSON.parse(fs.readFileSync(retired, 'utf8')).id === 'gmail', 'retired copy is the entry');
    const marker = util.readJsonOrNull(path.join(dirOf('acct'), homes.MARKER));
    assert(marker && marker.vaultId === 'gmail' && marker.service === svcOf('acct'), 'marker written');
    const own = JSON.parse(fs.readFileSync(path.join(dirOf('acct'), '.claude.json'), 'utf8'));
    assert(own.oauthAccount.emailAddress === 'gmail@x' && own.oauthAccount.source === undefined && own.ownKey === 1, 'oauthAccount written, source dropped, other keys kept');
    assert((fs.statSync(dirOf('acct')).mode & 0o777) === 0o700, 'dir 0700');
    const okLine = logs.find((l) => /^home add: vault "gmail"/.test(l));
    assert(okLine, 'one log line');
    assert(!logs.some((l) => l.includes(RT) || l.includes(AT)), 'no token in any log line');
    const hits = grepFiles(tmp, RT).concat(grepFiles(tmp, AT));
    assert(hits.length && hits.every((h) => h === retired), 'token only in the retired copy: ' + hits.join(', '));
    const again = homes.add('gmail', { name: 'acct', deps: deps() });
    assert(!again.ok, 'a second add refuses');
    ok('add: item written and read back, entry retired then removed, marker, token in no log and no other file');
  }

  // --- remove -----------------------------------------------------------------------------------
  {
    const dir = dirOf('acct');
    assert(/הבית המשותף/.test(homes.remove('shared', { deps: deps() }).error), 'shared refused');
    const r0 = homes.remove('foreign', { deps: deps() });
    assert(!r0.ok && /לא נוצר על ידי claude-switch/.test(r0.error), 'no marker refused');
    fs.mkdirSync(path.join(dir, 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: 's' }));
    const r1 = homes.remove('acct', { deps: deps() });
    assert(!r1.ok && /סשנים חיים/.test(r1.error), 'live session file refused: ' + r1.error);
    fs.unlinkSync(path.join(dir, 'sessions', `${process.pid}.json`));
    const before = snapshot('acct');
    const r2 = homes.remove('acct', { deps: deps({ psList: (env) => (env ? `999 claude FOO=1 CLAUDE_CONFIG_DIR=${dir} BAR=2\n` : '') }) });
    assert(!r2.ok && /999/.test(r2.error), 'a process with that CLAUDE_CONFIG_DIR refused: ' + r2.error);
    const other = homes.liveSessions('acct', { withEnv: true, deps: deps({ psList: () => `999 claude CLAUDE_CONFIG_DIR=${dir}-other\n998 x CLAUDE_CONFIG_DIR=${dir}\n` }) });
    assert(other.count === 1 && other.pids[0] === 998, 'another dir with this dir as prefix is not this dir');
    const r3 = homes.remove('acct', { deps: deps({ psList: () => { throw new Error('ps failed'); } }) });
    assert(!r3.ok && /לא ניתן לבדוק/.test(r3.error), 'ps failure refused');
    const r4 = homes.remove('acct', { deps: deps({ writerCheck: () => ({ pid: 31337 }) }) });
    assert(!r4.ok && /31337/.test(r4.error), 'live run/watch refused');
    assert(snapshot('acct') === before, 'refusals changed nothing');
    const r = homes.remove('acct', { deps: deps() });
    assert(r.ok, 'remove ok: ' + r.error);
    const v = vault.load();
    const back = vault.getAccount(v, 'acct');
    assert(back && JSON.parse(back.credentials).claudeAiOauth.refreshToken === RT, 'login back in the vault under the home name');
    assert(back.identity && back.identity.emailAddress === 'gmail@x', 'identity from the home');
    assert(keychain.exists(svcOf('acct')) === false, 'item deleted');
    const own = JSON.parse(fs.readFileSync(path.join(dir, '.claude.json'), 'utf8'));
    assert(!own.oauthAccount && own.ownKey === 1, 'oauthAccount dropped, rest kept');
    assert(util.readJsonOrNull(path.join(dir, homes.MARKER)).removedAt, 'marker records the removal');
    assert(!logs.some((l) => l.includes(RT) || l.includes(AT)), 'no token in a log line');
    ok('remove: back to the vault, item deleted; refuses shared, no marker, live session (file, env, ps error), live run/watch');
  }

  // --- fault injection: at every instant one durable holder is known --------------------
  {
    const FRT = `rt-SECRET-fault-${rand()}`;
    const fblob = JSON.stringify({ claudeAiOauth: { accessToken: `at-SECRET-${rand()}`, refreshToken: FRT, expiresAt: NOW + 5 * 3600e3 } });
    let wn = 0;
    // An in-memory Keychain and vault: no `security` call in this section.
    const world = () => {
      const W = path.join(tmp, `world${++wn}`);
      fs.mkdirSync(path.join(W, '.claude', 'projects'), { recursive: true });
      fs.writeFileSync(path.join(W, '.claude', 'settings.json'), '{}');
      fs.writeFileSync(path.join(W, '.claude.json'), '{}');
      fs.mkdirSync(path.join(W, '.claude-envs'), { recursive: true });
      const mem = new Map();
      const kc = {
        exists: (s) => mem.has(s),
        read: (s) => (mem.has(s) ? { found: true, blob: mem.get(s) } : { found: false }),
        write: (s, b) => (mem.set(s, b), { ok: true }),
        remove: (s) => (mem.delete(s) ? { ok: true } : { ok: false, notFound: true }),
      };
      let store = { version: 1, activeId: 'office', accounts: [{ id: 'acct', credentials: fblob, identity: { emailAddress: 'a@x' } }] };
      const clone = (o) => JSON.parse(JSON.stringify(o));
      const fv = {
        loads: 0,
        failLoadsFrom: null,
        failLoadAt: null,
        saveTakes: true,
        load() {
          this.loads++;
          if (this.failLoadAt === this.loads || (this.failLoadsFrom != null && this.loads >= this.failLoadsFrom)) throw new Error('EMFILE');
          return clone(store);
        },
        save(v) {
          if (this.saveTakes) store = clone(v);
          else throw new Error('ENOSPC');
        },
        getAccount: (v, id) => v.accounts.find((a) => a.id === id) || null,
        isInvalid: () => false,
        readActiveId: () => 'office',
        removeAccount(v, id) {
          const i = v.accounts.findIndex((a) => a.id === id);
          if (i >= 0) v.accounts.splice(i, 1);
        },
        upsertAccount(v, id, f) {
          let a = v.accounts.find((x) => x.id === id);
          if (!a) v.accounts.push((a = { id }));
          Object.assign(a, f);
        },
      };
      const flog = [];
      const dd = { homeDir: W, keychain: kc, vault: fv, writerCheck: () => null, psList: () => '1 x\n', log: (l) => flog.push(l), sleep: () => {}, retiredDir: path.join(W, 'retired'), displaceRoot: path.join(W, 'disp'), lockFile: path.join(W, 'vault-refresh.lock') };
      const service = homes.defaultServiceOf(path.join(W, '.claude-envs', 'acct'));
      const state = () => {
        let retired = 0;
        try {
          for (const f of fs.readdirSync(dd.retiredDir)) if (fs.readFileSync(path.join(dd.retiredDir, f), 'utf8').includes(FRT)) retired++;
        } catch (_) {}
        const marker = util.readJsonOrNull(path.join(W, '.claude-envs', 'acct', homes.MARKER));
        return { vault: store.accounts.some((a) => a.credentials && a.credentials.includes(FRT)), kc: [...mem.values()].some((b) => b.includes(FRT)), retired, marker };
      };
      return { W, mem, kc, fv, dd, service, state, flog, store: () => store };
    };
    const noTokenIn = (w) => assert(!w.flog.some((l) => l.includes(FRT)), 'no token in a log line');

    // 1. remove: the delete succeeds, the verifying exists() cannot tell.
    {
      const w = world();
      assert(homes.add('acct', { deps: w.dd }).ok);
      w.kc.exists = () => null;
      const r = homes.remove('acct', { deps: w.dd });
      const st = w.state();
      assert(r.ok && /לא אומת שהפריט נמחק/.test(r.warning), 'reported as not verified: ' + JSON.stringify(r));
      assert(st.vault && !st.kc && st.retired === 1 && st.marker.removedAt && !st.marker.removePending, 'vault holds it, item gone, retired kept: ' + JSON.stringify(st));
      noTokenIn(w);
    }
    // 1b. remove: the delete fails and the item is still there: two holders, named.
    {
      const w = world();
      assert(homes.add('acct', { deps: w.dd }).ok);
      const realRemove = w.kc.remove;
      w.kc.remove = () => ({ ok: false, error: 'locked' });
      const r = homes.remove('acct', { deps: w.dd });
      const st = w.state();
      assert(!r.ok && r.pending && /עדיין קיים/.test(r.error) && r.error.includes(`security delete-generic-password -s "${w.service}"`), 'two holders named with the command: ' + r.error);
      assert(st.vault && st.kc && st.marker.removePending === true && !st.marker.removedAt, 'vault entry kept, item kept, marker pending: ' + JSON.stringify(st));
      const row = homes.list({ deps: w.dd }).find((h) => h.name === 'acct');
      assert(row.removePending === true, 'home list shows the pending remove');
      // a second remove finishes the move
      w.kc.remove = realRemove;
      const r2 = homes.remove('acct', { deps: w.dd });
      const st2 = w.state();
      assert(r2.ok && st2.vault && !st2.kc && !st2.marker.removePending && st2.marker.removedAt, 'resumed remove finishes: ' + JSON.stringify(r2));
      assert(w.store().accounts.filter((a) => a.id === 'acct').length === 1, 'one vault entry');
      noTokenIn(w);
    }
    // 1c. remove: the delete fails and exists() cannot tell: pending, both kept.
    {
      const w = world();
      assert(homes.add('acct', { deps: w.dd }).ok);
      w.kc.remove = () => ({ ok: false, error: 'timeout' });
      w.kc.exists = () => null;
      const r = homes.remove('acct', { deps: w.dd });
      const st = w.state();
      assert(!r.ok && r.pending && /לא ידוע אם נמחק/.test(r.error), r.error);
      assert(st.vault && st.kc && st.marker.removePending === true, JSON.stringify(st));
    }
    // 1d. remove: the vault save succeeds, the verifying load fails every time: the item is kept.
    {
      const w = world();
      assert(homes.add('acct', { deps: w.dd }).ok);
      w.fv.failLoadsFrom = w.fv.loads + 3; // the pre-check load and v1 work; every verify fails
      const r = homes.remove('acct', { deps: w.dd });
      const st = w.state();
      assert(!r.ok && /לא אומת שהכניסה נכתבה לכספת/.test(r.error), r.error);
      assert(st.kc && st.vault, 'the item is not deleted while the vault write is unverified: ' + JSON.stringify(st));
    }
    // 4. remove stores the item's ENTIRE blob.
    {
      const w = world();
      assert(homes.add('acct', { deps: w.dd }).ok);
      const o = JSON.parse(w.mem.get(w.service));
      o.mcpOAuth = { srv: { accessToken: 'mcp-x' } };
      w.mem.set(w.service, JSON.stringify(o));
      assert(homes.remove('acct', { deps: w.dd }).ok);
      const cred = JSON.parse(w.store().accounts.find((a) => a.id === 'acct').credentials);
      assert(cred.mcpOAuth && cred.mcpOAuth.srv && cred.claudeAiOauth.refreshToken === FRT, 'mcpOAuth kept in the vault entry');
    }

    // 2. add: the save succeeds, the verifying load throws once: re-read, complete.
    {
      const w = world();
      w.fv.failLoadAt = 3; // v0, v1, then the first verify throws
      const r = homes.add('acct', { deps: w.dd });
      const st = w.state();
      assert(r.ok && !r.warning, 'complete after a retry: ' + JSON.stringify(r));
      assert(!st.vault && st.kc && st.retired === 1 && st.marker && !st.marker.addIncomplete, JSON.stringify(st));
    }
    // 2b. add: the save succeeds, the vault can never be read again: ok with a warning, everything kept.
    {
      const w = world();
      w.fv.failLoadsFrom = 3;
      const r = homes.add('acct', { deps: w.dd });
      const st = w.state();
      assert(r.ok && /לא אומת שהרשומה הוסרה מהכספת/.test(r.warning), JSON.stringify(r));
      assert(!st.vault && st.kc && st.retired === 1 && st.marker, 'item and retired copy kept: ' + JSON.stringify(st));
      noTokenIn(w);
    }
    // 2c. add: the save throws and did not take: the vault is seen to hold it, so rollback is safe.
    {
      const w = world();
      w.fv.saveTakes = false;
      const r = homes.add('acct', { deps: w.dd });
      const st = w.state();
      assert(!r.ok && /לא נקלטה/.test(r.error) && /הכספת מחזיקה את הכניסה/.test(r.error), r.error);
      assert(st.vault && !st.kc && st.retired === 0 && !st.marker, 'rolled back: vault holds it, item and retired copy gone: ' + JSON.stringify(st));
    }
    // 2d. add: the save throws, the vault cannot be read: nothing is undone.
    {
      const w = world();
      w.fv.saveTakes = false;
      w.fv.failLoadsFrom = 3;
      const r = homes.add('acct', { deps: w.dd });
      const st = w.state();
      assert(r.ok && r.warning, JSON.stringify(r));
      assert(st.vault && st.kc && st.retired === 1, 'two holders kept rather than zero: ' + JSON.stringify(st));
    }
    // 2e. add: a fault before the save rolls back, but the retired copy goes only when the vault is seen to hold it.
    {
      const w = world();
      w.dd.fault = (s) => {
        if (s === 'vault') {
          w.fv.failLoadsFrom = w.fv.loads + 1;
          throw new Error('injected');
        }
      };
      const r = homes.add('acct', { deps: w.dd });
      const st = w.state();
      assert(!r.ok && /לא ניתן לקרוא את הכספת/.test(r.error), r.error);
      assert(st.vault && !st.kc && st.retired === 1, 'vault unreadable: retired copy kept: ' + JSON.stringify(st));
    }
    // 3. add: the write succeeds, the read-back cannot tell: remove, then exists().
    {
      const w = world();
      const realRead = w.kc.read;
      w.kc.read = (s) => (s === w.service && w.mem.has(s) ? { found: null, error: 'timeout' } : realRead(s));
      const r = homes.add('acct', { deps: w.dd });
      const st = w.state();
      assert(!r.ok && /הפריט לא קיים/.test(r.error), r.error);
      assert(st.vault && !st.kc && st.retired === 0, 'item removed, vault untouched: ' + JSON.stringify(st));
    }
    // 3b. ... and the remove cannot be verified: refuse saying it may remain, logged.
    {
      const w = world();
      const realRead = w.kc.read;
      w.kc.read = (s) => (s === w.service && w.mem.has(s) ? { found: null, error: 'timeout' } : realRead(s));
      w.kc.remove = () => ({ ok: false, error: 'locked' });
      const r = homes.add('acct', { deps: w.dd });
      const st = w.state();
      assert(!r.ok && r.error.includes(`פריט ה-Keychain ${w.service} אולי נשאר: בדוק ידנית`), r.error);
      assert(w.flog.some((l) => l.includes(w.service) && /may remain/.test(l)), 'logged');
      assert(st.vault && st.kc, 'both still hold it, and that is said: ' + JSON.stringify(st));
      noTokenIn(w);
    }
    // 3c. a write that throws counts as unknown, not as "nothing written".
    {
      const w = world();
      w.kc.write = (s, b) => {
        w.mem.set(s, b);
        throw new Error('killed');
      };
      const r = homes.add('acct', { deps: w.dd });
      assert(!r.ok && !w.state().kc && w.state().vault, 'a throwing write is cleaned up: ' + r.error);
    }
    // 5. the vault lock and the broadened writer pattern.
    {
      const w = world();
      util.writeJsonLocked(w.dd.lockFile, { pid: process.ppid, at: Date.now() });
      const r = homes.add('acct', { deps: w.dd });
      assert(!r.ok && /נעולה/.test(r.error) && w.state().vault && !w.state().kc, 'a live lock refuses with nothing changed: ' + r.error);
      util.writeJsonLocked(w.dd.lockFile, { pid: 999999, at: Date.now() });
      const r2 = homes.add('acct', { deps: w.dd });
      assert(r2.ok && !fs.existsSync(w.dd.lockFile), 'a dead-pid lock is stale; ours is released: ' + r2.error);
      const re = homes.WRITER_RE;
      for (const c of ['node /x/bin/claude-switch.js check', 'claude-switch use gmail', 'claude-switch switch a', 'claude-switch add x', 'claude-switch remove x', 'claude-switch rm x', 'claude-switch capture', 'claude-switch usage --refresh', 'node bin/claude-switch.js home add x', 'claude-switch run --', 'claude-switch.js watch'])
        assert(re.test(c), 'writer: ' + c);
      for (const c of ['node /x/bin/claude-switch.js statusline', 'claude-switch exec -- -c', 'claude-switch ui --serve', 'claude-switch policy tick'])
        assert(!re.test(c), 'not a writer: ' + c);
      const w2 = world();
      const d2 = Object.assign({}, w2.dd, { psList: () => `${process.pid} 1 node claude-switch.js home add acct\n` });
      delete d2.writerCheck;
      assert(homes.add('acct', { deps: d2 }).ok, 'the own pid is not another writer');
    }
    // 5b. a recorded listing: own pid, its parent shell with the same text, an
    //     unrelated shell with the text, and a real second node `check`.
    {
      const me = process.pid;
      const shellPid = 40001;
      const listing = (withCheck) =>
        [
          `    1     0 /sbin/launchd`,
          `${shellPid} 39000 /bin/zsh -c cd /Users/home/Code/personal/claude-switch && node bin/claude-switch.js home add gmail-max --name gm`,
          `39000     1 /Applications/Terminal.app/Contents/MacOS/Terminal`,
          `${me} ${shellPid} /opt/homebrew/bin/node bin/claude-switch.js home add gmail-max --name gm`,
          `50001     1 zsh -c node /x/bin/claude-switch.js check`,
          `50002     1 /usr/bin/env node /x/bin/claude-switch.js use office`,
          `50003     1 sudo -u home node /x/bin/claude-switch.js remove x`,
          `50004     1 /bin/bash /x/bin/claude-switch.js run`,
          `50005     1 /opt/homebrew/bin/node /x/bin/claude-switch.js statusline`,
          `50006     1 /opt/homebrew/bin/node /x/bin/claude-switch.js exec -- -p check`,
          withCheck ? `50007     1 /opt/homebrew/bin/node --max-old-space-size=200 /Users/home/Code/personal/claude-switch/bin/claude-switch.js check` : null,
        ].filter(Boolean).join('\n') + '\n';
      const dl = { pidAlive: () => false, psList: () => listing(false) };
      assert(homes.defaultWriterCheck(dl) === null, 'own pid, its parent shell, unrelated shells/env/sudo, statusline and exec do not block');
      const blocked = homes.defaultWriterCheck({ pidAlive: () => false, psList: () => listing(true) });
      assert(blocked && blocked.pid === 50007, 'only the real second node check blocks: ' + JSON.stringify(blocked));
      assert(homes.isWriterCommand('/usr/local/bin/claude-switch.js capture') && homes.isWriterCommand('claude-switch usage --refresh'), 'the bin as argv0 counts');
      assert(!homes.isWriterCommand('node /x/other.js check') && !homes.isWriterCommand('timeout 5 node /x/bin/claude-switch.js check') && !homes.isWriterCommand('nohup node bin/claude-switch.js watch'), 'launchers and other scripts do not');
      assert(homes.defaultWriterCheck({ pidAlive: () => false, psList: () => 'garbage\n' }).error, 'an unparsable listing is an error, not "none"');
    }
    // 8. a non-ASCII login over the limit is reported in bytes.
    if (process.platform === 'darwin') {
      const s = `${PREFIX}utf8`;
      guardService(s);
      const b = JSON.stringify({ claudeAiOauth: { refreshToken: 'é'.repeat(1100) } });
      const w = homes.realKeychain.write(s, b);
      assert(b.length === 1137 && !w.ok && w.error.includes(`(${Buffer.byteLength(b)} bytes)`) && homes.realKeychain.exists(s) === false, w.error);
    }
    ok('faults: remove never undoes a written vault entry (exists null, delete fails, pending resume, unverified save); add has a point of no return at the save (retry, warning, safe rollback only when the vault is seen to hold it); unknown read-back removes and verifies; whole blob; lock and writer pattern; bytes');
  }

  // --- needOf -------------------------------------------------------------------------------------
  {
    const sf = path.join(tmp, 'settings-fable.json');
    fs.writeFileSync(sf, JSON.stringify({ model: 'claude-fable-5-2[1m]' }));
    const so = path.join(SHARED, 'settings.json');
    const n = (argv, env = {}, settingsFile = so) => exec.needOf(argv, { deps: { env, settingsFile } });
    assert(n(['--model', 'claude-fable-5-2']) === 'fable');
    assert(n(['--model=Fable']) === 'fable');
    assert(n(['--model', 'opus'], {}, sf) === 'any', 'an explicit non-Fable model wins over settings');
    assert(n([], { ANTHROPIC_MODEL: 'claude-fable-5-2' }) === 'fable');
    assert(n([], {}, sf) === 'fable', 'settings default Fable');
    assert(n([]) === 'any');
    assert(n(['--model', 'fable'], { CLAUDE_SWITCH_NEED: 'any' }) === 'any' && n([], { CLAUDE_SWITCH_NEED: 'fable' }) === 'fable', 'CLAUDE_SWITCH_NEED overrides');
    assert(n(['-p', 'tell me about --model fable']) === 'any', 'a prompt is not a model flag');
    ok('needOf: --model / --model=, ANTHROPIC_MODEL, settings default, CLAUDE_SWITCH_NEED override');
  }

  // --- plan ------------------------------------------------------------------------------------------
  {
    assert(homes.sync('routed', { deps: deps() }).length > 0, 'routed home synced');
    const env = { PATH: '/usr/bin', CLAUDE_CONFIG_DIR: '', HOME: H };
    const base = { env, homeDir: H, bin: '/fake/claude', settingsFile: path.join(SHARED, 'settings.json') };
    const p1 = await exec.plan(['hi'], { deps: Object.assign({}, base, { resolve: () => ({ home: 'shared', dir: null, email: 'o@x', source: 'route', why: 'main route: soonest_reset' }) }) });
    assert(!('CLAUDE_CONFIG_DIR' in p1.env), 'shared deletes an empty inherited CLAUDE_CONFIG_DIR');
    assert(p1.env.CLAUDE_SWITCH_ACTIVE === '1' && p1.env.CLAUDE_SWITCH_HOME === 'shared' && p1.home === 'shared', 'guard and home set');
    assert(p1.why === 'claude-switch: חשבון o@x (shared), כלל main route: soonest_reset', p1.why);
    assert(env.CLAUDE_CONFIG_DIR === '', 'the caller env is not mutated');
    const p2 = await exec.plan(['hi'], { deps: Object.assign({}, base, { resolve: () => ({ home: 'routed', dir: dirOf('routed'), email: 'r@x', source: 'route', why: 'x' }) }) });
    assert(p2.env.CLAUDE_CONFIG_DIR === homes.dirOf('routed', { deps: { homeDir: H } }) && p2.home === 'routed', 'env home: the literal dir string');
    const p3 = await exec.plan(['-p', 'go on', '--resume', 'abc'], { deps: Object.assign({}, base, { resolve: null }) });
    assert(p3.args.filter((a) => a === '--allow-account-switch').length === 1 && p3.args.includes('--resume'), 'headless resume gets the flag once');
    assert(p3.home === 'shared' && /policy-tick חסר/.test(p3.why), 'missing resolve falls back to shared');
    const flags = (argv) => exec.withSwitchFlag(argv).filter((a) => a === '--allow-account-switch').length;
    assert(flags(['-p', 'x', '-c']) === 1 && flags(['--print', '-r', 'x']) === 1 && flags(['-p', 'x', '--continue']) === 1 && flags(['-p', 'x', '--resume=abc']) === 1);
    assert(flags(['--resume', 'x']) === 0 && flags(['-c']) === 0 && flags(['-r', 'x']) === 0, 'an interactive resume gets no flag (the CLI shows its chooser)');
    assert(flags(['-p', 'x', '--resume', 'x', '--allow-account-switch']) === 1, 'never twice');
    assert(flags(['-p', 'x', '--resume', 'x', '--fork-session']) === 0, 'never beside --fork-session');
    assert(flags(['-p', 'hello']) === 0 && flags(['--', '-c']) === 0, 'not without a resume flag');
    const p4 = await exec.plan([], { deps: Object.assign({}, base, { resolve: () => { throw new Error('boom'); } }) });
    assert(p4.home === 'shared' && !('CLAUDE_CONFIG_DIR' in p4.env) && /boom/.test(p4.why), 'throwing resolve falls back to shared');
    const p5 = await exec.plan([], { deps: Object.assign({}, base, { resolve: async () => ({ home: 'routed', email: 'r@x' }) }) });
    assert(p5.home === 'routed', 'an async resolve is awaited');
    const p6 = await exec.plan([], { deps: Object.assign({}, base, { resolve: () => ({ home: 'ghost', dir: '/nowhere', source: 'route' }) }) });
    assert(p6.home === 'shared' && /ghost/.test(p6.log) && !('CLAUDE_CONFIG_DIR' in p6.env), 'a missing home dir falls back to shared and logs');
    let consulted = 0;
    const p7 = await exec.plan(['--resume', 'x'], { deps: Object.assign({}, base, { env: Object.assign({}, env, { CLAUDE_CONFIG_DIR: '/x/quds9' }), resolve: () => (consulted++, { home: 'routed' }) }) });
    assert(p7.env.CLAUDE_CONFIG_DIR === '/x/quds9' && p7.home === 'quds9' && p7.env.CLAUDE_SWITCH_HOME === 'quds9' && consulted === 0, 'an inherited CLAUDE_CONFIG_DIR wins, the route is not consulted');
    assert(/נקבע בסביבה/.test(p7.why) && /quds9/.test(p7.why), 'and why says so: ' + p7.why);
    const p7b = await exec.plan([], { deps: Object.assign({}, base, { env: Object.assign({}, env, { CLAUDE_CONFIG_DIR: SHARED }), resolve: () => ({ home: 'routed' }) }) });
    assert(p7b.home === 'shared' && p7b.env.CLAUDE_CONFIG_DIR === SHARED, 'an inherited ~/.claude is kept and named shared');
    const p7c = await exec.plan([], { deps: Object.assign({}, base, { resolve: () => ({ home: '../../etc', dir: '/etc' }) }) });
    assert(p7c.home === 'shared' && !('CLAUDE_CONFIG_DIR' in p7c.env) && /\.\.\/\.\.\/etc/.test(p7c.why) && /invalid home/.test(p7c.log), 'an invalid home name is refused, named in why, logged');
    const p7d = await exec.plan([], { deps: Object.assign({}, base, { resolve: () => ({ home: { x: 1 } }) }) });
    assert(p7d.home === 'shared' && /invalid home/.test(p7d.log), 'a non-string home is refused too');
    const p8 = await exec.plan([], { deps: Object.assign({}, base, { resolve: undefined }) });
    assert(typeof p8.home === 'string', 'the real policy-tick resolve (if present) is called through the guarded require');
    // the binary is never the wrapper
    const pa = path.join(tmp, 'pathA');
    const pb = path.join(tmp, 'pathB');
    fs.mkdirSync(pa);
    fs.mkdirSync(pb);
    fs.writeFileSync(path.join(pa, 'claude'), '#!/bin/sh\nexec claude-switch exec -- "$@"\n', { mode: 0o755 });
    fs.writeFileSync(path.join(pb, 'claude'), '#!/bin/sh\necho real\n', { mode: 0o755 });
    const repoBin = path.resolve(__dirname, '..', 'bin', 'claude-switch.js');
    assert(exec.findBinary({ candidates: [repoBin], pathEnv: `${pa}:${pb}` }) === path.join(pb, 'claude'), 'skips the repo bin and a wrapper script');
    assert(exec.findBinary({ candidates: [], pathEnv: pa }) === null, 'only a wrapper: none');
    const realBin = exec.findBinary();
    assert(realBin === null || !exec.isWrapper(realBin), 'the default binary is not the wrapper: ' + realBin);
    ok('plan: shared deletes CLAUDE_CONFIG_DIR, a home sets the literal dir, resume flag once and never with --fork-session, fallbacks, never the wrapper');
  }

  // --- main: the child's exit code comes back --------------------------------------------------
  {
    const script = path.join(tmp, 'pathB', 'exit7');
    fs.writeFileSync(script, '#!/bin/sh\n[ "$CLAUDE_SWITCH_ACTIVE" = 1 ] && [ -z "$CLAUDE_CONFIG_DIR" ] && exit 7\nexit 3\n', { mode: 0o755 });
    const code = `require(${JSON.stringify(path.resolve(__dirname, '..', 'src', 'exec.js'))}).main([], { deps: { bin: ${JSON.stringify(script)}, resolve: null } })`;
    const r = spawnSync(process.execPath, ['-e', code], { env: Object.assign({}, process.env, { CLAUDE_CONFIG_DIR: '', CLAUDE_SWITCH_QUIET: '1' }), encoding: 'utf8' });
    assert(r.status === 7, `exit code mirrored with the guard set and an empty dir removed: ${r.status} ${r.stderr}`);
    ok('main: spawns the binary with the planned env and exits with its code');
  }

  // --- the wrapper block --------------------------------------------------------------------------
  {
    const bExec = shell.block('exec');
    const bRun = shell.block('run');
    assert(bExec.includes('command claude-switch exec -- "$@"') && bExec.includes('CLAUDE_SWITCH_ACTIVE') && bExec.startsWith(shell.BEGIN), 'exec form');
    assert(shell.blockForm('x\n' + bExec) === 'exec' && shell.blockForm('x\n' + bRun) === 'run' && shell.blockForm('nothing') === null, 'old / new detected');
    assert(shell.blockForm(`${shell.BEGIN}\nclaude() { :; }\n${shell.END}\n`) === 'unknown', 'other content is unknown');
    assert(shell.defaultForm() === 'run', 'default mode installs the old form');
    ok('wrapper: exec form, and status tells the old run block from the new exec block');
  }

  // --- the relay's home tag (SPEC 12.1 item 8) -------------------------------------------------
  {
    assert(statusline.homeOf({}, H) === 'shared' && statusline.homeOf({ CLAUDE_CONFIG_DIR: SHARED }, H) === 'shared' && statusline.homeOf({ CLAUDE_CONFIG_DIR: SHARED + '/' }, H) === 'shared');
    assert(statusline.homeOf({ CLAUDE_CONFIG_DIR: dirOf('routed') }, H) === 'routed');
    const s = statusline.sampleOf({ session_id: 'q', rate_limits: { five_hour: { used_percentage: 3 } } }, { now: 5, ppid: 9, home: 'routed' });
    assert(s.home === 'routed' && s.session_id === 'q' && s.five_hour.used_percentage === 3 && s.ts === 5, 'sample carries home');
    const line = statusline.render({ model: { display_name: 'M' } }, { mode: 'compact', home: 'routed', activeId: 'office', accounts: [], now: NOW }, null);
    assert(line.includes('routed') && !line.includes('office'), 'a non-shared home renders its name: ' + line);
    assert(statusline.render({ model: { display_name: 'M' } }, { mode: 'compact', home: 'shared', activeId: 'office', accounts: [], now: NOW }, null).includes('office'), 'shared keeps the active id');

    // The real relay process, in a non-shared dir. A click.json naming this
    // (live) process keeps the relay from spawning a click server.
    util.writeJsonLocked(cfg.clickFile, { pid: process.pid, port: 9, token: 't' });
    const bin = path.resolve(__dirname, '..', 'bin', 'claude-switch.js');
    const r = spawnSync(process.execPath, [bin, 'statusline'], {
      input: JSON.stringify({ session_id: 'relay-sess', model: { display_name: 'M' }, rate_limits: { five_hour: { used_percentage: 99, resets_at: Math.round(NOW / 1000) + 3600 }, seven_day: { used_percentage: 10, resets_at: Math.round(NOW / 1000) + 86400 } } }),
      env: Object.assign({}, process.env, { CLAUDE_CONFIG_DIR: dirOf('routed') }),
      encoding: 'utf8',
    });
    assert(r.status === 0 && r.stdout.includes('routed'), 'relay renders the home name: ' + r.stdout);
    const sample = util.readJsonOrNull(path.join(cfg.rateDir, 'relay-sess.json'));
    assert(sample && sample.home === 'routed', 'relay wrote home');
    // The watcher acting for the active vault account skips it: no estimate, no swap.
    const estimate = require('../src/estimate');
    const swapSpy = { calls: 0, applyAccount() { this.calls++; } };
    const c = Object.assign({}, cfg.config(), { dryRun: true, verifyBeforeSwap: false, remoteControlReconnect: false, dormantCheckIntervalMs: 1e12 });
    const st = service.freshState();
    st.lastDormantCheckAt = Date.now();
    const v = vault.load();
    vault.getAccount(v, 'office').lastActivatedAt = NOW - 3600e3;
    vault.save(v);
    const sum = await service.tickOnce(st, null, c, { swap: swapSpy });
    assert(sum.action === 'none' && !sum.decision, 'a 99% sample from another home decides nothing: ' + JSON.stringify(sum));
    assert(estimate.load('office') === null, 'no estimate recorded for the active account');
    // control: the same numbers from the shared home do record (old mode)
    fs.writeFileSync(path.join(cfg.rateDir, 'relay-sess.json'), JSON.stringify(Object.assign({}, sample, { home: 'shared', ts: Date.now(), five_hour: { used_percentage: 10, resets_at: sample.five_hour.resets_at } })));
    await service.tickOnce(service.freshState(), null, Object.assign({}, c), { swap: swapSpy, assess: () => ({ busy: [], headless: [] }) });
    assert(estimate.load('office') && estimate.load('office').fhPct === 10, 'control: a shared sample records');
    estimate.drop('office');
    assert(swapSpy.calls === 0, 'no swap');
    ok('relay: a non-shared CLAUDE_CONFIG_DIR tags the sample, renders the home name, and records no estimate for the active account');
  }

  // --- route mode -----------------------------------------------------------------------------------
  {
    util.writeJsonLocked(cfg.userConfigFile, { mode: 'route' });
    assert(cfg.config().mode === 'route');
    assert(shell.defaultForm() === 'exec' && shell.block().includes('claude-switch exec --'), 'route mode installs the exec form');
    // run delegates
    const calls = [];
    await runner.run(['--resume', 'z'], { exec: { main: (a) => calls.push(a) } });
    assert(calls.length === 1 && calls[0].join(' ') === '--resume z', 'run delegates to exec.main');
    // the watcher tick never swaps and records nothing
    const estimate = require('../src/estimate');
    fs.writeFileSync(path.join(cfg.rateDir, 'shared-sess.json'), JSON.stringify({ ts: Date.now(), session_id: 'shared-sess', home: 'shared', five_hour: { used_percentage: 99, resets_at: Math.round(Date.now() / 1000) + 3600 }, seven_day: null }));
    const swapSpy = { calls: 0, applyAccount() { this.calls++; } };
    const st = service.freshState();
    const sum = await service.tickOnce(st, { tick: () => { throw new Error('reconciler must not run'); } }, cfg.config(), { swap: swapSpy, assess: () => ({ busy: [], headless: [] }) });
    assert(sum.action === 'route-mode' && swapSpy.calls === 0, 'tick performs no swap: ' + JSON.stringify(sum));
    assert(estimate.load('office') === null, 'route mode records no estimate');
    const w = await service.watch({ once: true });
    assert(w.action === 'route-mode', 'watch --once in route mode');
    const logText = fs.readFileSync(cfg.logFile, 'utf8');
    assert(/route mode: the policy decides; the watcher does not swap/.test(logText) && /service uninstall/.test(logText), 'logged once with the launchd advice');
    await service.watch({ once: true });
    assert(fs.readFileSync(cfg.logFile, 'utf8').split('route mode: the policy decides').length === 2, 'logged once, not on every start');
    // `use` refuses without --force when the shared home has live sessions
    const sess = path.join(SHARED, 'sessions', `${process.pid}.json`);
    fs.writeFileSync(sess, JSON.stringify({ pid: process.pid, sessionId: 'live' }));
    const bin = path.resolve(__dirname, '..', 'bin', 'claude-switch.js');
    const env = Object.assign({}, process.env, { HOME: H, CLAUDE_SWITCH_DIR: stateDir });
    delete env.CLAUDE_CONFIG_DIR;
    const r = spawnSync(process.execPath, [bin, 'use', 'office'], { env, encoding: 'utf8', timeout: 20000 });
    assert(r.status === 1 && /--force/.test(r.stderr) && /רצים עכשיו 1 סשנים חיים/.test(r.stdout), `use refused: ${r.status} ${r.stdout} ${r.stderr}`);
    assert(fs.readFileSync(cfg.vaultFile, 'utf8').includes('"activeId": "office"'), 'nothing switched');
    fs.unlinkSync(sess);
    fs.unlinkSync(cfg.userConfigFile);
    ok('route mode: run delegates, the watcher never swaps or records, use needs --force with live shared sessions');
  }

  // --- claude-switch login: an in-memory Keychain and an injected `claude auth login` ----------------------------
  {
    const memKc = new Map();
    const memKeychain = {
      exists: (sv) => memKc.has(sv),
      read: (sv) => (memKc.has(sv) ? { found: true, blob: memKc.get(sv) } : { found: false }),
      write: () => {
        throw new Error('claude-switch login never writes a Keychain item');
      },
      remove: () => {
        throw new Error('claude-switch login never removes a Keychain item');
      },
    };
    const U = { off: 'u-login-office', gm: 'u-login-gmail', sh: 'u-login-shared' };
    const spawned = [];
    // what the real CLI does on a successful login: its own Keychain item and oauthAccount in the dir
    const fakeLogin = (who) => (bin, args, opts) => {
      spawned.push({ bin, args, dir: opts.env.CLAUDE_CONFIG_DIR || null });
      const dir = opts.env.CLAUDE_CONFIG_DIR || SHARED;
      const sv = opts.env.CLAUDE_CONFIG_DIR ? homes.defaultServiceOf(dir) : homes.defaultServiceOf(null);
      memKc.set(sv, blobOf({ accessToken: `at-${rand()}`, refreshToken: `rt-${rand()}`, expiresAt: NOW + 8 * 3600e3, refreshTokenExpiresAt: NOW + 30 * 86400e3, accountUuid: who[0] }));
      const f = opts.env.CLAUDE_CONFIG_DIR ? path.join(dir, '.claude.json') : path.join(H, '.claude.json');
      const j = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : {};
      j.oauthAccount = { emailAddress: who[1], accountUuid: who[0] };
      fs.writeFileSync(f, JSON.stringify(j));
      return { status: 0 };
    };
    const ld = (who, extra = {}) => deps(Object.assign({ keychain: memKeychain, spawn: fakeLogin(who), claudeBin: '/fake/claude', env: { HOME: H, PATH: '/x' } }, extra));
    // a dead vault slot of office
    const v0 = vault.load();
    vault.upsertAccount(v0, 'office-dead', { credentials: blobOf({ accessToken: 'at-x', refreshToken: 'rt-x', expiresAt: NOW - 3600e3 }), identity: { emailAddress: 'office@login.x', accountUuid: U.off }, invalidSince: NOW - 86400e3, invalidReason: 'refresh rejected' });
    vault.save(v0);
    const deadBefore = vault.getAccount(vault.load(), 'office-dead').credentials;

    // 1. a new home: prepared like `home add` (700, linked, marker), then `claude auth login` in its dir
    const r1 = homes.login('office-dead', { deps: ld([U.off, 'office@login.x']) });
    assert(r1.ok && r1.matches, JSON.stringify(r1));
    const nd = dirOf('office-dead');
    assert.strictEqual(fs.statSync(nd).mode & 0o777, 0o700, 'mode 700');
    assert(fs.lstatSync(path.join(nd, 'settings.json')).isSymbolicLink(), 'linked to the shared setup');
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(nd, homes.MARKER), 'utf8')).createdBy, 'claude-switch login', 'marker');
    assert.deepStrictEqual(spawned[0].args, ['auth', 'login', '--claudeai', '--email', 'office@login.x'], 'the email defaults to the vault slot of that name');
    assert.strictEqual(spawned[0].dir, nd, 'CLAUDE_CONFIG_DIR is the home');
    assert(/office@login\.x/.test(r1.line) && /בתוקף עד/.test(r1.line), r1.line);
    const dead = vault.getAccount(vault.load(), 'office-dead');
    assert.strictEqual(dead.credentials, deadBefore, 'the dead slot keeps its stored credential');
    assert.strictEqual(dead.livesInHome.home, 'office-dead', 'and records where the account lives now');

    // 2. an existing home renewed: the email is the home's current identity; nothing re-created
    const markerBefore = fs.readFileSync(path.join(nd, homes.MARKER), 'utf8');
    const r2 = homes.login('office-dead', { deps: ld([U.off, 'office@login.x']) });
    assert(r2.ok && r2.matches);
    assert.strictEqual(spawned[1].args[4], 'office@login.x');
    assert.strictEqual(fs.readFileSync(path.join(nd, homes.MARKER), 'utf8'), markerBefore, 'existing home untouched');

    // 3. another account logged in than expected: said plainly
    const r3 = homes.login('wrongacct', { email: 'office@login.x', deps: ld([U.gm, 'gmail@login.x']) });
    assert(r3.ok && r3.matches === false);
    assert(/מחזיק עכשיו את gmail@login\.x, לא את office@login\.x/.test(r3.line), r3.line);

    // 4. no email known and none given: refused before anything
    const n4 = spawned.length;
    const r4 = homes.login('nobody', { deps: ld([U.gm, 'gmail@login.x']) });
    assert(!r4.ok && /--email/.test(r4.error) && spawned.length === n4 && !fs.existsSync(dirOf('nobody')));

    // 5. shared: another account is refused, saying how many live sessions it would stop; a renewal is allowed
    memKc.set(homes.defaultServiceOf(null), blobOf({ accessToken: 'at-s', refreshToken: 'rt-s', expiresAt: NOW + 3600e3, accountUuid: U.sh }));
    fs.writeFileSync(path.join(H, '.claude.json'), JSON.stringify(Object.assign(JSON.parse(fs.readFileSync(path.join(H, '.claude.json'), 'utf8')), { oauthAccount: { emailAddress: 'shared@login.x', accountUuid: U.sh } })));
    const sess = path.join(SHARED, 'sessions', `${process.pid}.json`);
    fs.writeFileSync(sess, JSON.stringify({ pid: process.pid, sessionId: 'live' }));
    const r5 = homes.login('shared', { email: 'gmail@login.x', deps: ld([U.gm, 'gmail@login.x']) });
    assert(!r5.ok && /1 סשנים חיים/.test(r5.error) && /--force/.test(r5.error), JSON.stringify(r5));
    assert.strictEqual(spawned.length, n4, 'nothing spawned');
    const r6 = homes.login('shared', { deps: ld([U.sh, 'shared@login.x']) });
    assert(r6.ok && r6.matches, 'a pure renewal of the shared account: ' + JSON.stringify(r6));
    assert.strictEqual(spawned[spawned.length - 1].dir, null, 'no CLAUDE_CONFIG_DIR for the shared home');
    fs.unlinkSync(sess);

    // 6. another vault/home writer runs: refused
    const r7 = homes.login('office-dead', { deps: ld([U.off, 'office@login.x'], { writerCheck: () => ({ pid: 4242 }) }) });
    assert(!r7.ok && /4242/.test(r7.error));
    ok('login: a new home is prepared and linked; an existing one renewed; a wrong account said plainly; shared only as a renewal; a writer blocks; a dead slot records its home');
  }
}

main()
  .then(() => {
    process.stdout.write(`\nAll ${passed} checks passed.\n`);
  })
  .catch((e) => {
    process.stderr.write(`FAIL: ${e && e.stack ? e.stack : e}\n`);
    process.exitCode = 1;
  })
  .finally(() => {
    // Every throwaway item, whatever happened above.
    for (const s of touched) {
      if (!s.startsWith(PREFIX) || FORBIDDEN.has(s)) continue;
      if (process.platform === 'darwin') spawnSync('security', ['delete-generic-password', '-s', s, '-a', cfg.keychainAccount]);
    }
    if (process.platform === 'darwin') {
      const left = [...touched].filter((s) => s.startsWith(PREFIX) && homes.realKeychain.exists(s) !== false);
      if (left.length) {
        process.stderr.write(`FAIL: throwaway Keychain items left: ${left.join(', ')}\n`);
        process.exitCode = 1;
      }
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });
