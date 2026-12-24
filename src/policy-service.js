'use strict';

/**
 * The launchd user agent that runs `claude-switch policy tick` every 5 minutes
 * and at load (SPEC 12.4). Same shape as src/service.js; no KeepAlive: each
 * tick is a short process. ProcessType Interactive: a Standard job's processes
 * run at priority 20 against a terminal's 31 (measured 24.12.2026) and starve
 * on a loaded machine; this one is a few short spawns.
 */

const fs = require('fs');
const path = require('path');
const cfg = require('./config');
const util = require('./util');

const LABEL = 'com.claude-switch.policy';
const BIN = path.resolve(__dirname, '..', 'bin', 'claude-switch.js');
const PATH_ENV = '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin';

const logFile = () => path.join(cfg.switchHome, 'policy.log');

function plistPath(home = cfg.home) {
  return path.join(home, 'Library', 'LaunchAgents', `${LABEL}.plist`);
}

function xmlEscape(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** The plist text install() writes. Pure given its arguments. */
function plistXml({ nodePath = util.stableNodePath(), binPath = BIN, home = cfg.home, log = logFile() } = {}) {
  const args = [nodePath, binPath, 'policy', 'tick'].map((a) => `    <string>${xmlEscape(a)}</string>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>StartInterval</key>
  <integer>300</integer>
  <key>RunAtLoad</key>
  <true/>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>StandardOutPath</key>
  <string>${xmlEscape(log)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(log)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>${xmlEscape(home)}</string>
    <key>PATH</key>
    <string>${PATH_ENV}</string>
  </dict>
</dict>
</plist>
`;
}

const MODE_REFUSAL = 'קודם `mode: route` ב-config.json: בלי זה הפעולות הישנות עדיין מחליפות את הכניסה המשותפת';

function configMode(config) {
  try {
    const c = config || cfg.config();
    return c && typeof c.mode === 'string' ? c.mode : null;
  } catch (_) {
    return null;
  }
}

/** Every other claude-switch launchd job in ~/Library/LaunchAgents: [{label, file}]. Read only. */
function otherJobs(home = cfg.home) {
  const dir = path.join(home, 'Library', 'LaunchAgents');
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch (_) {
    return [];
  }
  return names
    .filter((n) => /^com\.claude-switch\..+\.plist$/.test(n) && n !== `${LABEL}.plist`)
    .sort()
    .map((n) => ({ label: n.replace(/\.plist$/, ''), file: path.join(dir, n) }));
}

/**
 * Write the plist and (re)load the agent. Refuses unless config mode is
 * "route": otherwise the old swapping jobs would still rewrite the shared
 * login under the sessions this policy routes around.
 */
function install({ run = util.run, out = process.stdout, config = null, home = cfg.home } = {}) {
  const mode = configMode(config);
  if (mode !== 'route') {
    out.write(`${MODE_REFUSAL} (mode עכשיו: ${mode == null ? 'לא מוגדר' : mode}). לא הותקן דבר.\n`);
    process.exitCode = 1;
    return { installed: false, refused: 'mode', mode };
  }
  const uid = process.getuid();
  const file = plistPath(home);
  util.ensureSwitchHome();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, plistXml(), { mode: 0o644 });
  try {
    fs.chmodSync(file, 0o644);
  } catch (_) {
    /* best-effort */
  }
  const domain = `gui/${uid}`;
  const target = `${domain}/${LABEL}`;
  run('launchctl', ['bootout', target]); // ignore failures (may not be loaded)
  const boot = run('launchctl', ['bootstrap', domain, file]);
  out.write(`Installed policy service.\n  label: ${LABEL}\n  plist: ${file}\n  log:   ${logFile()}\n  every 300 s and at load: policy tick\n`);
  if (boot.status !== 0 && (boot.stderr || '').trim()) out.write(`  bootstrap: ${boot.stderr.trim()}\n`);
  const others = otherJobs(home);
  if (others.length) {
    out.write('Other claude-switch launchd jobs are still installed; each still acts on its own (not removed here):\n');
    for (const j of others) out.write(`  ${j.label}  ${j.file}\n`);
  }
  return { installed: true, plistPath: file, label: LABEL, bootstrapStatus: boot.status, others };
}

/** Unload the agent and delete its plist. */
function uninstall({ run = util.run, out = process.stdout } = {}) {
  const uid = process.getuid();
  const file = plistPath();
  run('launchctl', ['bootout', `gui/${uid}/${LABEL}`]);
  let removed = false;
  try {
    fs.unlinkSync(file);
    removed = true;
  } catch (_) {
    /* already gone */
  }
  out.write(`Uninstalled policy service.\n  label: ${LABEL}\n  plist: ${file}${removed ? ' (removed)' : ' (not present)'}\n`);
  return { removed };
}

/**
 * -> {label, plistPath, installed, loaded, state, pid, lastTickAt}
 * With launchctl false nothing is run: `loaded` is null (only the plist is looked at).
 */
function status({ launchctl = true, run = util.run } = {}) {
  const file = plistPath();
  let installed = false;
  try {
    installed = fs.statSync(file).isFile();
  } catch (_) {
    installed = false;
  }
  let loaded = null;
  let state = null;
  let pid = null;
  if (launchctl) {
    const r = run('launchctl', ['print', `gui/${process.getuid()}/${LABEL}`]);
    loaded = r.status === 0;
    if (loaded) {
      const ms = r.stdout.match(/state\s*=\s*(\S+)/);
      if (ms) state = ms[1];
      const mp = r.stdout.match(/\bpid\s*=\s*(\d+)/);
      if (mp) pid = Number(mp[1]);
    }
  }
  let lastTickAt = null;
  try {
    const j = JSON.parse(fs.readFileSync(path.join(cfg.switchHome, 'route.json'), 'utf8'));
    lastTickAt = typeof j.tickAt === 'number' ? j.tickAt : null;
  } catch (_) {
    lastTickAt = null;
  }
  return { label: LABEL, plistPath: file, installed, loaded, state, pid, lastTickAt };
}

module.exports = { plistXml, install, uninstall, status, plistPath, otherJobs, configMode, MODE_REFUSAL, LABEL, BIN, PATH_ENV };
