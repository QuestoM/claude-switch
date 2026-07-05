'use strict';

/**
 * Central configuration and platform-specific constants.
 *
 * The credential storage details below are INTERNAL/UNDOCUMENTED Claude Code
 * behavior, verified by disassembling the binary (v2.1.187 on macOS). If a
 * future Claude Code release changes them, update this file — everything else
 * reads from here. The tool fails loudly (never silently) if it can't find or
 * parse what it expects.
 */

const os = require('os');
const path = require('path');
const fs = require('fs');

const home = os.homedir();

// --- Claude Code's own locations -------------------------------------------

// Config dir can be relocated via CLAUDE_CONFIG_DIR; default ~/.claude
const claudeConfigDir =
  process.env.CLAUDE_CONFIG_DIR && process.env.CLAUDE_CONFIG_DIR.trim()
    ? path.resolve(process.env.CLAUDE_CONFIG_DIR.trim())
    : path.join(home, '.claude');

// macOS: credentials live in the login Keychain as a generic-password item.
//   service = 'Claude Code-credentials', account = $USER (fallback os user).
const KEYCHAIN_SERVICE = 'Claude Code-credentials';
const keychainAccount =
  (process.env.USER && process.env.USER.trim()) || os.userInfo().username;

// Windows/Linux/WSL: credentials live in a plaintext JSON file (owner-only).
const credentialsFile = path.join(claudeConfigDir, '.credentials.json');

// The signed-in account identity (email / UUID) drives what the UI displays.
// Lives at ~/.claude.json (top-level), regardless of CLAUDE_CONFIG_DIR.
const identityFile = path.join(home, '.claude.json');

// Claude Code settings (we install our statusLine relay here, reversibly).
const settingsFile = path.join(claudeConfigDir, 'settings.json');

// The top-level key inside the credential blob that actually authenticates.
// NOTE: we snapshot/restore the ENTIRE blob verbatim (it may also contain e.g.
// `mcpOAuth`), but this key is what we sanity-check for shape.
const OAUTH_KEY = 'claudeAiOauth';

// --- claude-switch's own locations -----------------------------------------

const switchHome =
  process.env.CLAUDE_SWITCH_DIR && process.env.CLAUDE_SWITCH_DIR.trim()
    ? path.resolve(process.env.CLAUDE_SWITCH_DIR.trim())
    : path.join(home, '.claude-switch');

const vaultFile = path.join(switchHome, 'vault.json');
const rateFile = path.join(switchHome, 'ratelimit.json'); // written by the statusLine relay
const userConfigFile = path.join(switchHome, 'config.json');
const logFile = path.join(switchHome, 'switch.log');

// --- Tunable defaults (override via ~/.claude-switch/config.json) -----------

const DEFAULTS = {
  // How to choose among available accounts on a swap.
  //   'earliest-freed' — the one whose window freed longest ago (default)
  //   'round-robin'    — next in registry order
  selectionPolicy: 'earliest-freed',

  // Swap when the active account's 5-hour window is at/above this % used.
  // (Slightly below 100 so we move before hard-blocking mid-request.)
  switchThresholdPct: 95,

  // Swap when the active account's 7-day (weekly) window is at/above this %.
  // The weekly cap is the binding constraint for heavy users: once maxed, the
  // account is blocked for days even after its 5-hour window resets, so the
  // scheduler keeps it out of rotation until the weekly window frees.
  weeklyThresholdPct: 98,

  // How often the runner re-reads the rate-limit state file.
  pollIntervalMs: 3000,

  // After a swap, ignore rate signals for this long (prevents thrash while the
  // new account's first status update arrives).
  swapDebounceMs: 20000,

  // If a reset time is ever missing, assume the window frees this long from now.
  fallbackWindowMs: 5 * 60 * 60 * 1000, // 5h

  // How the child Claude Code is launched.
  claudeCommand: 'claude',

  // Fallback text matchers (only used if the statusLine data path is absent).
  // Wording changes between versions — the tool logs near-miss lines to help
  // you tune these.
  limitPatterns: [
    "reached your[\\w\\s-]*?usage limit",
    'usage limit reached',
    "you've reached your .*? limit",
    'limit reached',
    "you're out of usage",
  ],
  resetAtPatterns: [
    'resets?(?: at)?\\s+(\\d{1,2}:\\d{2}\\s?(?:am|pm)?)',
    'resets?\\s+\\w+\\s+at\\s+(\\d{1,2}(?::\\d{2})?\\s?(?:am|pm)?)',
  ],
  resetInPatterns: ['resets?\\s+in\\s+(?:(\\d+)\\s*h)?\\s*(?:(\\d+)\\s*m)?'],
};

function loadUserConfig() {
  try {
    const raw = fs.readFileSync(userConfigFile, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw new Error(`Cannot parse ${userConfigFile}: ${e.message}`);
  }
}

function config() {
  return Object.assign({}, DEFAULTS, loadUserConfig());
}

module.exports = {
  platform: process.platform, // 'darwin' | 'win32' | 'linux'
  isMac: process.platform === 'darwin',
  home,
  claudeConfigDir,
  KEYCHAIN_SERVICE,
  keychainAccount,
  credentialsFile,
  identityFile,
  settingsFile,
  OAUTH_KEY,
  switchHome,
  vaultFile,
  rateFile,
  userConfigFile,
  logFile,
  DEFAULTS,
  config,
};
