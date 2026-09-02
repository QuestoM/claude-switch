'use strict';

/**
 * Session activity: is anything on this machine mid-turn right now?
 *
 * A credential swap changes the shared keychain login. A running interactive
 * turn adopts the new login on its next request (Remote Control drops, the
 * prompt cache is lost), and a headless `claude -p` that starts during the
 * swap reads whatever is in the keychain at that instant. So the watcher asks
 * this module before every swap and defers while anything is busy.
 *
 * Three independent signals, each best-effort and each usable without the
 * others:
 *   1. herdr    — `herdr agent list`; a claude pane whose agent_status is
 *                 "working". Panes waiting on a permission prompt ("blocked")
 *                 have no request in flight and do not count.
 *   2. headless — `ps`; any `claude` process invoked with -p / --print. These
 *                 are never swapped under (see service.js).
 *   3. transcripts — for every session with a fresh rate sample, the last
 *                 record of its ~/.claude/projects/<proj>/<session>.jsonl: an
 *                 open turn (a prompt, a tool_result, an assistant tool_use)
 *                 means working; turn_duration / stop_hook_summary / an
 *                 assistant end_turn means idle. Works in any terminal.
 *
 * The pure parsers are exported so tests can feed them fixtures.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const cfg = require('./config');
const { nowMs } = require('./util');

const TAIL_BYTES = 96 * 1024;

function sh(cmd, args, timeout = 6000) {
  try {
    return spawnSync(cmd, args, { encoding: 'utf8', timeout, maxBuffer: 16 * 1024 * 1024 });
  } catch (e) {
    return { error: e, status: -1, stdout: '', stderr: '' };
  }
}

// --- 1. herdr -----------------------------------------------------------------

/** Parse `herdr agent list` JSON → [{ pane, status, name, cwd, agent }]. */
function parseHerdrAgents(jsonText) {
  let j;
  try {
    j = JSON.parse(jsonText);
  } catch (_) {
    return null;
  }
  const agents = j && j.result && Array.isArray(j.result.agents) ? j.result.agents : null;
  if (!agents) return null;
  return agents.map((a) => ({
    pane: a.pane_id,
    status: a.agent_status || 'unknown',
    name: a.name || a.terminal_title_stripped || '',
    cwd: a.cwd || '',
    agent: a.agent || null,
  }));
}

/** Live herdr agent list, or null when herdr is absent / not running. */
function herdrAgents(config = cfg.config()) {
  const r = sh(config.herdrCommand || 'herdr', ['agent', 'list']);
  if (!r || r.error || r.status !== 0) return null;
  return parseHerdrAgents(r.stdout || '');
}

function herdrBusy(agents) {
  return (agents || [])
    .filter((a) => a.agent === 'claude' && a.status === 'working')
    .map((a) => ({ kind: 'herdr', id: a.pane, detail: a.name || a.cwd }));
}

// --- 2. headless --------------------------------------------------------------

/** Parse "mm:ss" / "hh:mm:ss" / "dd-hh:mm:ss" (ps etime) into ms. */
function etimeToMs(s) {
  const m = String(s || '').trim().match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/);
  if (!m) return null;
  const [, dd, hh, mm, ss] = m;
  return ((Number(dd || 0) * 24 + Number(hh || 0)) * 3600 + Number(mm) * 60 + Number(ss)) * 1000;
}

/**
 * Parse `ps -axo pid=,etime=,command=` rows into headless claude processes:
 * argv0 basename is `claude` and the arguments contain -p or --print as a
 * whole token. Our own relay/statusline invocations are node, not claude.
 */
function parseHeadless(psOutput, { selfPid = process.pid } = {}) {
  const out = [];
  for (const raw of String(psOutput || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const m = line.match(/^(\d+)\s+(\S+)\s+(.*)$/);
    if (!m) continue;
    const pid = Number(m[1]);
    if (pid === selfPid) continue;
    const tokens = m[3].trim().split(/\s+/);
    const base = (tokens[0] || '').split('/').pop();
    if (base !== 'claude') continue;
    const args = tokens.slice(1);
    if (!args.includes('-p') && !args.includes('--print')) continue;
    out.push({ kind: 'headless', id: pid, etimeMs: etimeToMs(m[2]), detail: m[3].slice(0, 120) });
  }
  return out;
}

function headlessProcesses() {
  const r = sh('ps', ['-axo', 'pid=,etime=,command=']);
  if (!r || r.error || r.status !== 0) return [];
  return parseHeadless(r.stdout || '');
}

// --- 3. transcripts -----------------------------------------------------------

/**
 * Classify the tail of a transcript. `records` is the parsed list of JSONL
 * objects (oldest → newest; only the tail is needed). Returns
 * 'working' | 'idle' | 'unknown'.
 */
function classifyTranscript(records) {
  for (let i = (records || []).length - 1; i >= 0; i--) {
    const r = records[i];
    if (!r || typeof r !== 'object') continue;
    switch (r.type) {
      case 'system':
        if (r.subtype === 'turn_duration' || r.subtype === 'stop_hook_summary') return 'idle';
        continue; // informational / local_command lines do not change turn state
      case 'assistant': {
        const stop = r.message && r.message.stop_reason;
        if (stop === 'end_turn' || stop === 'stop_sequence') return 'idle';
        return 'working'; // tool_use, or still streaming (null stop_reason)
      }
      case 'user': {
        if (r.isMeta) continue;
        if (isLocalCommandEcho(r)) continue; // "/login", "/model" ... echoed into the log, not a turn
        return 'working'; // a prompt just submitted, or a tool_result awaiting the model
      }
      default:
        continue; // attachment, queue-operation, file-history-delta, summary, bridge-session, ...
    }
  }
  return 'unknown';
}

/** A user record that only echoes a local slash command (no model turn). */
function isLocalCommandEcho(r) {
  const c = r && r.message && r.message.content;
  const txt = typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => (x && x.text) || '').join('') : '';
  return /^\s*<(command-name|local-command-stdout|local-command-caveat)>/.test(txt);
}

/** Read the last `bytes` of a file as text (whole file if smaller). */
function readTail(file, bytes = TAIL_BYTES) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, bytes);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    let text = buf.toString('utf8');
    if (len < size) text = text.slice(text.indexOf('\n') + 1); // drop a torn first line
    return text;
  } finally {
    fs.closeSync(fd);
  }
}

// session id -> transcript path (transcripts never move; cache forever).
const transcriptCache = new Map();

function transcriptPathFor(sessionId, projectsDir = cfg.projectsDir) {
  const hit = transcriptCache.get(sessionId);
  if (hit && fs.existsSync(hit)) return hit;
  let dirs = [];
  try {
    dirs = fs.readdirSync(projectsDir);
  } catch (_) {
    return null;
  }
  for (const d of dirs) {
    const p = path.join(projectsDir, d, `${sessionId}.jsonl`);
    if (fs.existsSync(p)) {
      transcriptCache.set(sessionId, p);
      return p;
    }
  }
  return null;
}

function transcriptState(sessionId, { projectsDir } = {}) {
  const p = transcriptPathFor(sessionId, projectsDir);
  if (!p) return { state: 'unknown', path: null };
  let text;
  try {
    text = readTail(p);
  } catch (_) {
    return { state: 'unknown', path: p };
  }
  const records = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line));
    } catch (_) {
      /* torn line */
    }
  }
  return { state: classifyTranscript(records), path: p };
}

/** Sessions with a fresh rate sample: [{ sessionId, ppid, ts }]. */
function liveSessions(rateDir = cfg.rateDir, now = nowMs(), freshMs = 30000) {
  let names = [];
  try {
    names = fs.readdirSync(rateDir);
  } catch (_) {
    return [];
  }
  const out = [];
  for (const n of names) {
    if (!n.endsWith('.json')) continue;
    try {
      const s = JSON.parse(fs.readFileSync(path.join(rateDir, n), 'utf8'));
      if (s && typeof s.ts === 'number' && now - s.ts <= freshMs && s.session_id) {
        out.push({ sessionId: String(s.session_id), ppid: s.ppid || null, ts: s.ts });
      }
    } catch (_) {
      /* skip */
    }
  }
  return out;
}

function transcriptBusy(sessions, opts) {
  const out = [];
  for (const s of sessions || []) {
    const t = transcriptState(s.sessionId, opts);
    if (t.state === 'working') out.push({ kind: 'transcript', id: s.sessionId, detail: t.path });
  }
  return out;
}

// --- assessment ----------------------------------------------------------------

/**
 * Everything the swap gate needs, in one call:
 *   { busy: [...], headless: [...], herdrAvailable, agents, sessions }
 * `busy` merges the three signals (herdr working panes, headless processes,
 * open-turn transcripts). Never throws.
 */
function assess({ config = cfg.config(), now = nowMs(), skipTranscripts = false } = {}) {
  const out = { busy: [], headless: [], herdrAvailable: false, agents: null, sessions: [] };
  try {
    out.agents = herdrAgents(config);
    out.herdrAvailable = Array.isArray(out.agents);
    out.busy.push(...herdrBusy(out.agents));
  } catch (_) {}
  try {
    out.headless = headlessProcesses();
    out.busy.push(...out.headless);
  } catch (_) {}
  try {
    out.sessions = liveSessions(cfg.rateDir, now, config.sampleFreshMs);
    if (!skipTranscripts) out.busy.push(...transcriptBusy(out.sessions));
  } catch (_) {}
  return out;
}

function describe(busy, max = 4) {
  const parts = busy.slice(0, max).map((b) => `${b.kind}:${b.id}`);
  const more = busy.length > max ? ` +${busy.length - max}` : '';
  return parts.join(', ') + more;
}

module.exports = {
  assess,
  describe,
  herdrAgents,
  headlessProcesses,
  liveSessions,
  transcriptState,
  // pure, for tests
  parseHerdrAgents,
  herdrBusy,
  parseHeadless,
  etimeToMs,
  classifyTranscript,
  transcriptBusy,
};
