# Clickable rich statusline — design

Date: 2026-07-05. Approved by user.

## Goal

Clicking the claude-switch statusline inside the Claude Code TUI cycles it
between three progressively richer in-terminal views. Claude Code passes OSC 8
hyperlinks through in statusLine output and handles clicks in the TUI, so this
works regardless of terminal emulator.

## View modes

State persisted in `~/.claude-switch/view.json` as `{ "mode": "..." }`.
Cycle order: `compact → detail → full → compact`. Default: `detail`.

- **compact** — one line: `⏻ <model> · <account> · 5h N% · 7d M%`
- **detail** (default) — three lines: header (model + active account), then one
  line per rate window (5h, 7d) with a usage bar, percentage, and exact reset
  time from `resets_at`.
- **full** — detail plus: context-window % on the header line, one line listing
  every vault account (available / exhausted + frees-at), one line with watcher
  (launchd) state and last swap time.

## Click mechanism

- Line 1 is wrapped in an OSC 8 hyperlink to `http://127.0.0.1:<port>/t/<token>`.
- A tiny loopback-only HTTP server (`src/clickserver.js`) owns that endpoint.
  On GET it advances the mode one step and replies with a minimal HTML page
  that attempts `window.close()`.
- The statusline relay ensures the server is alive on every render (pidfile +
  state file `~/.claude-switch/click.json` holding `{port, token, pid}`); if
  dead it respawns it detached. No dependency on the watch service.
- The token is random per server start; requests without it are 404s. This
  stops malicious web pages from CSRF-ing the loopback port.
- No-mouse fallback: `claude-switch sl` cycles the mode; `claude-switch sl
  <compact|detail|full>` sets it directly.

## Refresh

`statusline-install` now also writes `refreshInterval: 2` (seconds) into the
`statusLine` settings object so clicks take effect within ~2s and reset clocks
tick while idle.

## Prior-statusline chaining

Preserved. If a backed-up statusLine command exists its output stays line 1
(wrapped in the OSC 8 link), and our rich lines render beneath it.

## Data sources

Everything local: the stdin JSON from Claude Code (`model`, `rate_limits`,
`context_window`), the vault (accounts, `exhaustedUntil`), fresh rate samples
in `~/.claude-switch/` for per-account windows, and launchd for watcher state.
No network calls.

## Shipping

- Version 0.2.0 → 0.3.0, commit, push to `QuestoM/claude-switch`.
- The user's install is an npm link (symlink to this repo) so code is live
  immediately; re-run `statusline-install` to add `refreshInterval`.

## Error handling

The relay keeps its MUST-NOT-THROW contract: every new code path (server
spawn, view file read, vault read, launchd query) is wrapped so a failure
degrades to the current minimal line, never a broken status bar. The click
server exits silently if its port is taken (another live instance wins via the
state file check).

## Testing

Extend `test/smoke.js`: mode cycling logic, renderers for the three modes with
canned stdin JSON, click-server toggle round-trip over HTTP on an ephemeral
port, token rejection.
