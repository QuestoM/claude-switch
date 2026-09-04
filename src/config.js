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
// The service name is overridable so tests can target a throwaway item and
// never touch the real login.
const KEYCHAIN_SERVICE =
  (process.env.CLAUDE_SWITCH_KEYCHAIN_SERVICE &&
    process.env.CLAUDE_SWITCH_KEYCHAIN_SERVICE.trim()) ||
  'Claude Code-credentials';
const keychainAccount =
  (process.env.USER && process.env.USER.trim()) || os.userInfo().username;

// Windows/Linux/WSL: credentials live in a plaintext JSON file (owner-only).
const credentialsFile = path.join(claudeConfigDir, '.credentials.json');

// The signed-in account identity (email / UUID) drives what the UI displays.
// Lives at ~/.claude.json (top-level), regardless of CLAUDE_CONFIG_DIR.
// Overridable so tests can point at a throwaway file.
const identityFile =
  (process.env.CLAUDE_SWITCH_IDENTITY_FILE &&
    process.env.CLAUDE_SWITCH_IDENTITY_FILE.trim()) ||
  path.join(home, '.claude.json');

// Claude Code settings (we install our statusLine relay here, reversibly).
const settingsFile = path.join(claudeConfigDir, 'settings.json');

// The top-level key inside the credential blob that actually authenticates.
// NOTE: we snapshot/restore the ENTIRE blob verbatim (it may also contain e.g.
// `mcpOAuth`), but this key is what we sanity-check for shape.
const OAUTH_KEY = 'claudeAiOauth';

// Claude Code's own OAuth client, used to refresh a stored (dormant) login the
// same way the CLI does. Both values are read from the binary (v2.1.258):
// the token endpoint string and the public client id.
const OAUTH_TOKEN_URL =
  (process.env.CLAUDE_SWITCH_OAUTH_TOKEN_URL && process.env.CLAUDE_SWITCH_OAUTH_TOKEN_URL.trim()) ||
  'https://platform.claude.com/v1/oauth/token';
const OAUTH_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';

// Where Claude Code keeps per-session transcripts (one JSONL per session, under
// a per-project directory). The busy detector reads their tails.
const projectsDir = path.join(claudeConfigDir, 'projects');

// --- claude-switch's own locations -----------------------------------------

const switchHome =
  process.env.CLAUDE_SWITCH_DIR && process.env.CLAUDE_SWITCH_DIR.trim()
    ? path.resolve(process.env.CLAUDE_SWITCH_DIR.trim())
    : path.join(home, '.claude-switch');

const vaultFile = path.join(switchHome, 'vault.json');
// Legacy single-file relay target. Nothing writes it anymore; kept for one
// release so the runner can clean it up on startup.
const rateFile = path.join(switchHome, 'ratelimit.json');
// Per-session rate samples now land here, one file per Claude Code session, so
// concurrent sessions never overwrite each other's numbers.
const rateDir = path.join(switchHome, 'rate');
const userConfigFile = path.join(switchHome, 'config.json');
const logFile = path.join(switchHome, 'switch.log');
// Statusline view mode (compact | detail | full), toggled by click or `sl`.
const viewFile = path.join(switchHome, 'view.json');
// Click-server rendezvous: { pid, port, token } of the live toggle endpoint.
const clickFile = path.join(switchHome, 'click.json');
// Per-account cross-session usage history (one JSONL file per account), the
// raw material for burn-rate prediction. Survives session ends.
const historyDir = path.join(switchHome, 'history');
// Per-account estimate snapshots (one small JSON file per account). Kept OUT of
// the credential vault so the hot path (an estimate refresh every few seconds)
// never rewrites the big vault.json — this is what lets the tool scale to
// hundreds/thousands of accounts.
const estimatesDir = path.join(switchHome, 'estimates');
// Tiny pointer to the active account id, so the status line can render its
// header without parsing the whole vault on every frame.
const activeFile = path.join(switchHome, 'active.json');
// Panes where /remote-control did not help, keyed by the login it failed under;
// persisted so a watcher restart does not type into them once more.
const rcStateFile = path.join(switchHome, 'rc-state.json');

// Single-runner lock so a second `run` cannot fight the first over the login.
const runLockFile = path.join(switchHome, 'run.lock');
// Reserved for a future background watcher.
const watchLockFile = path.join(switchHome, 'watch.lock');
// Where a detached/service run appends its own log.
const serviceLogFile = path.join(switchHome, 'service.log');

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

  // Proactive floor: switch once either window reaches this %, WITHOUT waiting
  // for the hard threshold above. Moving at 90% leaves headroom so the swap and
  // conversation-resume finish before the account hard-blocks mid-request.
  proactiveThresholdPct: 90,
  weeklyProactiveThresholdPct: 92,

  // Predictive switch: if the burn-rate model (predict.js) projects the window
  // will reach the hard threshold within this horizon, switch now even if still
  // below the proactive floor — but only once past `predictFloorPct` (so a
  // steep early spike doesn't cause a premature swap).
  predictHorizonMs: 4 * 60 * 1000, // 4 minutes of runway
  predictFloorPct: 70,

  // Burn-rate fit window and confidence gate (see predict.js).
  predictWindowMs: 90 * 60 * 1000, // regress over the last 90 minutes
  predictMinPoints: 3,
  predictMinSpanMs: 4 * 60 * 1000,

  // How long per-account usage history is kept, and its per-account cap.
  historyMaxAgeMs: 8 * 24 * 3600 * 1000, // a bit over the 7-day weekly window
  historyMaxPoints: 1200,
  // Don't append a history point unless usage moved or this much time passed —
  // keeps the JSONL from growing on every 2s render while idle.
  historyMinIntervalMs: 60 * 1000,

  // How often the runner re-reads the rate-limit state file.
  pollIntervalMs: 3000,

  // After a swap, ignore rate signals for this long (prevents thrash while the
  // new account's first status update arrives).
  swapDebounceMs: 20000,

  // When NO account is available, we "park" on whichever frees soonest — but
  // only if it frees at least this much earlier than the current account, so we
  // don't kill/relaunch a session to shave a few seconds.
  parkSwitchMinGainMs: 2 * 60 * 1000,

  // After a swap, tell the user (and the resumed child) that an interruption
  // happened so they can pick up where they left off.
  notifyOnSwap: true,
  notifyMessage:
    'You may have been interrupted by an account switch. Please resume and continue where you left off.',
  childResumeMessage:
    'You were interrupted by an account switch. Please resume and continue where you left off.',

  // How often the credential reconciler runs (it self-throttles to this).
  reconcileIntervalMs: 15000,

  // Never call the profile endpoint for the same token more often than this.
  profileCheckMinIntervalMs: 30000,

  // If a foreign but valid login appears in the keychain, adopt it into the
  // vault automatically instead of fighting it.
  autoAdoptNewLogins: true,

  // A rate sample older than this is treated as stale and ignored.
  sampleFreshMs: 30000,

  // If a reset time is ever missing, assume the window frees this long from now.
  fallbackWindowMs: 5 * 60 * 60 * 1000, // 5h

  // How the child Claude Code is launched.
  claudeCommand: 'claude',

  // --- Swap safety: never break a running turn --------------------------------
  // Before swapping, look for sessions that are mid-turn: herdr panes reported
  // "working", headless `claude -p` processes, and transcripts whose last record
  // is an open turn. Defer the swap until they are idle, up to a cap.
  swapWaitForIdle: true,
  swapDeferMaxMs: 10 * 60 * 1000, // interactive cap: swap anyway after this (logged)
  swapDeferMaxHardMs: 90 * 1000, // shorter cap once the window is already hard-blocked
  // A headless `claude -p` is never swapped under: it starts fresh from the
  // keychain, so a mid-run swap breaks it outright. This cap only bounds a
  // runaway process that never exits.
  headlessWaitMaxMs: 2 * 3600 * 1000,
  // herdr (terminal workspace manager) CLI; panes report working/idle per agent.
  herdrCommand: 'herdr',
  // Log the deferral reason at most this often while waiting.
  deferLogIntervalMs: 60 * 1000,
  // A pending deferral survives a quieter reading for this long before it is
  // called a recovery (keeps the cap clock honest across per-session jitter).
  deferGraceMs: 2 * 60 * 1000,
  // Evaluate and log every decision but never touch the keychain (also
  // CLAUDE_SWITCH_DRY_RUN=1 in the environment).
  dryRun: false,

  // --- Credential health ------------------------------------------------------
  // Verify (and if needed refresh) a candidate's stored login before swapping
  // to it, so a dead refresh token is never installed as the live login.
  verifyBeforeSwap: true,
  // Keep dormant accounts alive: refresh a stored access token that expires
  // within `dormantRefreshAheadMs`, checking every `dormantCheckIntervalMs` and
  // never refreshing the same account more often than `dormantRefreshMinIntervalMs`.
  dormantCheckIntervalMs: 30 * 60 * 1000,
  dormantRefreshAheadMs: 2 * 3600 * 1000,
  dormantRefreshMinIntervalMs: 6 * 3600 * 1000,

  // --- Remote Control ---------------------------------------------------------
  // Claude Code drops Remote Control in every session when the signed-in
  // account changes ("/rc failed"). Re-run /remote-control in idle panes that
  // show the banner (herdr only), right after a swap and on a periodic pass.
  remoteControlReconnect: true,
  rcReconcileIntervalMs: 60 * 1000,
  rcRetryBackoffMs: [60 * 1000, 5 * 60 * 1000, 30 * 60 * 1000],
  // After sending /remote-control, re-read the footer this much later; a pane
  // still on "/rc failed" is left alone until the login changes again.
  rcVerifyDelayMs: 6000,
  // A pane where /remote-control failed under this many different logins is
  // never typed into again (its RC session belongs elsewhere for good).
  rcMaxFailedLogins: 2,
  rcDisconnectedPatterns: ['Remote Control disconnected', '/rc failed'],

  // Text on a pane's screen that means the session errored on the old login.
  authErrorPatterns: [
    'OAuth session expired',
    'could not be refreshed',
    'refresh token is no longer valid',
    'Failed to authenticate',
    'Not logged in',
    'run /login',
    'authentication_error',
  ],
  // The resume message must be a real sentence: never a bare "..." or empty.
  notifyMinMessageLength: 8,

  // Fallback text matchers (only used if the statusLine data path is absent).
  // Wording changes between versions — the tool logs near-miss lines to help
  // you tune these.
  limitPatterns: [
    "reached your[\\w\\s-]*?usage limit",
    'usage limit reached',
    "you've reached your .*? limit",
    "you've hit your .*?limit",
    'limit reached',
    'limit will reset',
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
  OAUTH_TOKEN_URL,
  OAUTH_CLIENT_ID,
  projectsDir,
  switchHome,
  vaultFile,
  rateFile,
  rateDir,
  runLockFile,
  watchLockFile,
  serviceLogFile,
  userConfigFile,
  logFile,
  viewFile,
  clickFile,
  historyDir,
  estimatesDir,
  activeFile,
  rcStateFile,
  DEFAULTS,
  config,
};
