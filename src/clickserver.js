'use strict';

/**
 * The statusline click endpoint.
 *
 * The statusline text is wrapped in an OSC 8 hyperlink pointing at
 * http://127.0.0.1:<port>/t/<token>. Claude Code's TUI handles the click and
 * opens the URL; this tiny loopback-only server answers it by cycling the view
 * mode (compact → detail → full) and replying with a page that tries to close
 * itself. The next statusline refresh then renders the new mode.
 *
 * Rendezvous is ~/.claude-switch/click.json holding { pid, port, token }. The
 * relay calls ensureAlive() on every render: if the recorded pid is live it
 * returns that endpoint, otherwise it respawns the server detached. The token
 * is random per server start so web pages cannot CSRF the loopback port.
 */

const crypto = require('crypto');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const cfg = require('./config');
const view = require('./view');
const { readJsonOrNull, writeJsonLocked, ensureSwitchHome, log } = require('./util');

const BIN = path.resolve(__dirname, '..', 'bin', 'claude-switch.js');
// Re-check every minute that we are still the registered server; exit if superseded.
const SUPERSEDE_CHECK_MS = 60 * 1000;

function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

/** Endpoint info if a live server is registered, else null. */
function liveEndpoint() {
  try {
    const c = readJsonOrNull(cfg.clickFile);
    if (c && c.port && c.token && isAlive(c.pid)) return c;
  } catch (_) {
    /* malformed rendezvous file → treat as no server */
  }
  return null;
}

/**
 * Make sure a click server exists. Returns { port, token } when one is live,
 * or null right after spawning (the next render, ~2s later, picks it up).
 * MUST NOT throw — called from the statusline relay.
 */
function ensureAlive() {
  try {
    const live = liveEndpoint();
    if (live) return live;
    const child = spawn(process.execPath, [BIN, 'click-server'], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
  } catch (e) {
    log(`clickserver: spawn failed: ${e.message}`);
  }
  return null;
}

/** The URL the statusline link points at, or null if no server is up yet. */
function toggleUrl() {
  const ep = ensureAlive();
  return ep ? `http://127.0.0.1:${ep.port}/t/${ep.token}` : null;
}

/**
 * Build the HTTP server (pure-ish, injectable for tests). GET /t/<token>
 * cycles the mode; anything else is 404. The response tries window.close()
 * so the browser tab the click opened disappears where allowed.
 */
function createServer(token) {
  return http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === `/t/${token}`) {
      let mode = view.DEFAULT_MODE;
      try {
        mode = view.cycleMode();
      } catch (_) {
        /* leave the previous mode; still answer the click */
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        `<!doctype html><title>claude-switch</title>` +
          `<body style="font:14px system-ui;padding:2em">statusline → <b>${mode}</b>` +
          `<script>setTimeout(()=>window.close(),150)</script></body>`
      );
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
  });
}

/** Entry point of the detached `claude-switch click-server` process. */
function serve() {
  // Single instance: a live registered server wins.
  const existing = liveEndpoint();
  if (existing && existing.pid !== process.pid) return;

  const token = crypto.randomBytes(16).toString('hex');
  const server = createServer(token);
  server.on('error', () => process.exit(0)); // silent exit; next render retries
  server.listen(0, '127.0.0.1', () => {
    ensureSwitchHome();
    writeJsonLocked(cfg.clickFile, {
      pid: process.pid,
      port: server.address().port,
      token,
      ts: Date.now(),
    });
    log(`clickserver: listening on 127.0.0.1:${server.address().port} (pid ${process.pid})`);
  });

  // If another server superseded us (rendezvous no longer points here), exit.
  const check = setInterval(() => {
    const c = readJsonOrNull(cfg.clickFile);
    if (!c || c.pid !== process.pid) process.exit(0);
  }, SUPERSEDE_CHECK_MS);
  check.unref();
}

module.exports = { ensureAlive, toggleUrl, liveEndpoint, createServer, serve };
