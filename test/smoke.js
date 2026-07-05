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

// --- cleanup ---------------------------------------------------------------
fs.rmSync(tmp, { recursive: true, force: true });
process.stdout.write(`\nAll ${passed} checks passed.\n`);
