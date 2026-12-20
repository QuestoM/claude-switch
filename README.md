# claude-switch

Unattended multi-account switcher for the **Claude Code CLI**. It wraps `claude`, watches Claude Code's own **5-hour rate-limit data**, and instantly swaps to another of *your own* paid subscriptions - tracking **each account's reset window** so it always routes to one that's actually available. You log in through the browser **once per account**; after that it runs hands-free.

This is a continuity tool for people who legitimately hold multiple subscriptions. It does not bypass or exceed any single account's entitlements.

---

## How it detects the limit (the important part)

Claude Code has no documented usage API you can poll (the panel below measures with the internal endpoint its `/usage` screen uses). For switching, it relies on the fact that Claude Code **feeds structured rate-limit data to the `statusLine` command** on every render. The stdin JSON contains (verified in the binary):

```jsonc
"rate_limits": {
  "five_hour": { "used_percentage": 0-100, "resets_at": <epoch seconds> },
  "seven_day": { "used_percentage": 0-100, "resets_at": <epoch seconds> }
}
```

`claude-switch run` installs a tiny **statusLine relay** that writes this data to `~/.claude-switch/ratelimit.json` and then chains to whatever status line you already had (or prints a minimal one). The runner watches that file. When the active account's 5-hour window crosses the threshold, it reads the **exact `resets_at`**, records it against that account, picks the next available account, stops `claude`, swaps the credentials, and relaunches.

Two consequences:
- We get the **precise reset time per account** - no fuzzy text parsing.
- **No `node-pty` / native module** - the child `claude` runs with the real TTY (full TUI) and the trigger comes from the state file. `npm install` has **zero** dependencies and just works on any Node ≥ 18.

There's also a text-scraping fallback (`src/detect.js`) if the rate-limit data is ever absent.

---

## Security model (read this)

- **The vault** (`~/.claude-switch/vault.json`) holds your accounts' long-lived refresh tokens. It is written **owner-only (`0600`)** inside a **`0700`** directory, and is **never logged**. Treat it as secret material and keep full-disk encryption on (**FileVault** / **BitLocker**).
- **Reads never expose secrets.** Capturing the live blob reads it from the Keychain (`security … -w`, secret returns on stdout) or the creds file - never via the command line.
- **macOS write caveat (honest):** writing the active credential to the Keychain uses `security add-generic-password -w <blob>`, which places the blob in the process arguments for the few milliseconds the command runs. `security` offers **no size-safe stdin path** for a multi-KB secret (its interactive `getpass` is capped by the terminal line length and silently truncates - verified). On a single-user machine this is a small, brief exposure; documented here rather than hidden. Windows/Linux writes go to a `0600` file (no argv exposure).
- **Every write is verified** by reading it back and comparing byte-for-byte; a mismatch **aborts loudly** instead of corrupting your login.
- **The active `~/.claude/.credentials.json`** (Windows/Linux) is written `0600`. On macOS the active credential lives in the login Keychain, exactly where Claude Code keeps it.

> The whole credential blob is snapshotted and restored **verbatim** (it may contain `claudeAiOauth`, `mcpOAuth`, …), so nothing about your login is lost across a swap.

---

## Requirements

- **Node.js 18+** (you already have it for Claude Code).
- **`claude` on your `PATH`.**
- macOS: the **login Keychain** (default). Linux/Windows: a writable `~/.claude/.credentials.json`.
- **Two or more Claude accounts**, each logged in once. One account works too, but there's nothing to switch to.

No compiler, no native modules.

## Install

```bash
git clone https://github.com/QuestoM/claude-switch.git
cd claude-switch
npm install            # no dependencies; just sets up the bin
npm link               # optional: gives you a global `claude-switch`
# or run directly:     node bin/claude-switch.js <command>
```

Then, so plain `claude` auto-switches without typing anything special:

```bash
claude-switch wrap install     # makes `claude` transparently self-switch
# and, for background switching across every session:
claude-switch service install  # always-on watcher (macOS launchd)
```

## Setup (one-time per account)

```bash
# Account 1
claude                       # log in via browser (once)
claude-switch add work       # captures the now-logged-in account as "work"

# Account 2
claude                       # log in as your second account (once)
claude-switch add personal

# …repeat for 3, 4, or more accounts…
claude-switch list           # confirm they're all captured
```

## Run

```bash
claude-switch run
# forward args to claude after --, e.g. resume the conversation on switch:
claude-switch run -- --continue
```

`run` launches `claude` inside the real terminal (the TUI works normally). When the active account's 5-hour window fills up, claude-switch records its reset time, picks the next **available** account, swaps the credentials, and relaunches `claude`. It restores your original `statusLine` on exit.

**Resume on relaunch.** After a swap, `run` relaunches `claude` with the same arguments you passed. Add `-- --continue` (see above) so the new account picks the conversation back up instead of starting cold.

## Transparent `claude` wrapper (never type `run`)

If you don't want to type `claude-switch run`, install the wrapper once:

```bash
claude-switch wrap install     # adds a guarded `claude` function to ~/.zshrc
claude-switch wrap status
claude-switch wrap uninstall   # removes it, restoring your rc byte-for-byte
```

Now typing plain **`claude`** transparently runs the unattended loop, so a live
session auto-switches accounts on limit (it relaunches with `--continue` to
resume your conversation on the new account). The wrapper is a small,
clearly-delimited block; a re-entry guard (`CLAUDE_SWITCH_ACTIVE`) makes nested
`claude` calls run the plain binary, so nothing recurses. Open a new terminal
(or `source ~/.zshrc`) after installing.

## Predictive switching (cross-session)

Every account accumulates a usage history at `~/.claude-switch/history/<id>.jsonl`
that **survives session ends**, so claude-switch models each account's **burn
rate** (%/hour) across conversations. From that it:

- switches **proactively at ~90%** (`proactiveThresholdPct`) instead of waiting
  to hard-block, and **earlier still** when the burn rate projects the cap
  within a few minutes (`predictHorizonMs`) - "90% is the floor, prediction is
  the better signal";
- shows the estimate in `claude-switch list` and the statusline `full` view
  (`⤳ burn 45%/h · ~13m to cap · 15% left`);
- **preserves each account's estimate across a manual switch** - switch away
  from an account and its last reset times and remaining % stay recorded, so you
  still know where it stood.

When **no** account is free (e.g. every account is weekly-capped at once), it
doesn't just give up: it parks on whichever account **frees soonest**, so you
resume the moment a window opens (guarded by `parkSwitchMinGainMs` so it won't
relaunch a session to save a few seconds).

Tune any of it in `~/.claude-switch/config.json` (see the config keys in
`src/config.js`).

## Scale (hundreds to thousands of accounts)

Nothing here assumes a handful of accounts. Usage estimates live in their own
small per-account files under `~/.claude-switch/estimates/` - **not** in the
credential vault - so the every-few-seconds estimate refresh never rewrites
`vault.json`. The status line reads the active account from a tiny pointer file
(O(1) per frame, no vault parse) and caps the `full`-view roster to a handful
with a `· +N more` marker. Measured with 1000 accounts (a 2.3 MB vault): an
estimate refresh is ~4 ms and touches only that account's file; a full status
render is well under a millisecond.

## License

`claude-switch` is licensed under the **PolyForm Internal Use License 1.0.0**
(see [`LICENSE.md`](LICENSE.md)). In short: you - or any company - may use and
modify it for personal use and for internal business operations, including as an
internal tool for a company's employees; you may **not** redistribute or sell it
or offer it to third parties.

## The panel (a window, or `claude-switch ui`)

A local panel that shows, with the origin and age of every number:

- **Accounts**: every account this machine holds (vault accounts, the shared
  login, and any separate `CLAUDE_CONFIG_DIR` environment under
  `~/.claude-envs`), grouped by account, with each usage window (5-hour,
  weekly, weekly per model such as Fable), its reset time, when each login
  itself ends, and a button that takes a real measurement.
- **Sessions**: every open Claude Code session: status, folder, login, model,
  context, cost, CPU and memory over its whole process tree, and what holds it
  (a team, background jobs, a usage limit). An idle pane can be closed from
  here, one at a time, after a confirmation.
- **Machine and disk**: AI-related processes by family, processes left behind
  by closed panes (read-only), the disk held by AI tooling, and the project
  folders with their git state.
- **Free**: what can be freed, in three groups: leftovers (deleted), package
  caches (deleted, re-downloaded on use), and regenerable folders and clean
  idle worktrees (moved to the Trash). Mark, review, then apply; the result is
  stated as space actually gained on the volume.

```bash
claude-switch app install      # builds /Applications/Claude Switch.app here with swiftc (ad-hoc signed, no updater)
claude-switch ui               # opens the app when installed, else the browser
claude-switch usage            # the accounts table in a terminal, measured
claude-switch usage gmail-max --refresh   # also refresh an expired vault token to measure it
```

### Where the numbers come from

The status line's `rate_limits` only describes the login a live session runs
on, only after that session's first API response, and has no per-model weekly
window; different sessions on one login show different values at the same
moment. So the panel measures with the endpoint Claude Code's own `/usage`
screen calls, `GET https://api.anthropic.com/api/oauth/usage`, using that
login's OAuth access token. It costs no quota, works for an account no session
is running on, and carries the model-scoped weekly windows. It is internal and
rate limited: the panel calls it at most once per login per 20 seconds, on
open (when the last reading is older than 10 minutes) and on a click.

Every window shown is one of: **measured** (that endpoint, at a stated
instant), **sample** (a live session's status line, under 10 minutes old), or
**estimate** (anything carried forward, drawn hatched and labelled as such). A
reading whose own reset time has passed is shown as unknown, never as a number.

Token rules: a Keychain login is never refreshed by this code (the CLI that
owns it does that); a vault account is refreshed only on an explicit request,
through the same path `claude-switch check` uses, and never when its refresh
token is also held by a live Keychain login. No token is logged, stored outside
the vault, or put on a command line.

### What freeing never does

It never signals a process; never touches a protected path (set
`protectedPaths` in `~/.claude-switch/config.json`); never removes transcripts,
`history.jsonl`, a `.git` directory, tracked or non-ignored files, a worktree
with changes, credentials or the vault; never follows a symlink; never acts on
a path the server did not itself list; and refuses a cache whose tool is
running and a folder in a project where something is alive. The full rules,
each with a test, are in `src/ui/free.js` and `test/ui-machine.js`.

The server binds to `127.0.0.1` on a random port, requires a per-start token
on every API call, checks `Host` and `Origin`, and exits by itself after ten
idle minutes. Optional integration: when `cofounderDir` in the config points
at a COFOUNDER checkout, logins it already measures are read through its
`ops.switch_panel` feed instead of being measured twice.

## Watch service (hands-free, no wrapper)

`run` wraps a single `claude`. If you would rather have swaps happen in the background for **every** session on the machine (including ones you started directly, not through `run`), install the watch service:

```bash
claude-switch service install     # installs a per-user launchd agent, starts it now
claude-switch service status      # is it loaded? shows pid + the last few log lines
claude-switch service uninstall   # stops it and removes the agent
```

The watcher is a headless monitor: it never launches its own `claude`. It reads the per-session rate samples the status line relay writes, and when any live session reports its window exhausted it marks the active account, picks an available one, and swaps the shared keychain login. It logs to `~/.claude-switch/service.log`. While a wrapped `run` is active, the watcher stands down so the two never fight over the login.

The service is a standard launchd **user agent** at `~/Library/LaunchAgents/com.claude-switch.watch.plist`, so it starts at login and is restarted if it exits.

`claude-switch watch --once [--dry-run]` evaluates a single tick and prints what it decided (the trigger, the candidate, the busy assessment, the gate) without taking the lock. With `--dry-run` (or `CLAUDE_SWITCH_DRY_RUN=1` for the service) the keychain is never touched.

## Swap safety: never break a running turn

A swap changes the one keychain login every session on the machine reads. A running interactive turn adopts the new login on its next request (Remote Control drops, the prompt cache is lost), and a headless `claude -p` that starts during the swap reads whatever is in the keychain at that instant. So before every swap the watcher asks `src/busy.js` whether anything is mid-turn, using three independent signals:

- **herdr** panes (`herdr agent list`) whose agent status is `working`.
- **Headless processes**: any `claude` invoked with `-p` / `--print` (found with `ps`).
- **Transcripts**: for every session with a fresh rate sample, the last record of its `~/.claude/projects/<project>/<session>.jsonl`. A submitted prompt, a tool result or an assistant tool call means an open turn; `turn_duration`, `stop_hook_summary` or an assistant `end_turn` means idle. This works in any terminal.

If anything is busy the swap is **deferred** and the reason logged once a minute. Caps keep a hard-blocked account from being sat on forever: `swapDeferMaxMs` (10 min) for the proactive/predicted triggers, `swapDeferMaxHardMs` (90 s) once the window is already hard-blocked; after the cap the swap proceeds and the log says so. A headless process is a hard stop: the watcher waits for it to exit (bounded only by `headlessWaitMaxMs`, 2 h, for a runaway). `claude-switch sessions` prints the same assessment on demand.

## Credential health

The scheduler used to look only at rate windows. A stored refresh token that had quietly died was therefore installed as the live login again and again, and every session lost authentication until a manual `/login`. Now:

- Before every swap the candidate's stored login is **verified**: a refresh token past its own expiry is invalid outright; a still-valid access token is checked against the profile endpoint; an expired one is **refreshed** through Claude Code's own OAuth client and the rotated blob stored. A dead login gets `invalidSince` + `invalidReason`, is excluded from rotation, and shows as `INVALID` in `list`. The next candidate is tried.
- The watcher keeps **dormant** accounts alive: an idle account whose access token is within `dormantRefreshAheadMs` (2 h) of expiry is refreshed (at most every `dormantRefreshMinIntervalMs`, 6 h), so a swap never lands on a stale token.
- A fresh manual login for a marked account (seen by the reconciler) clears the mark.
- `claude-switch check` verifies every account now (`--refresh <label>` forces one refresh; `--no-refresh` only reads).

## Remote Control

Claude Code drops Remote Control in every session the moment the signed-in account changes (its own detection: "signed-in claude.ai account or organization changed on this machine"), and the footer shows `/rc failed`. This is inherent to a swap and cannot be prevented from outside. What can be done: under herdr, the watcher sends `/remote-control` (a slash command, no model turn) into idle panes whose footer shows `/rc failed`, right after a swap and on a periodic pass (`rcReconcileIntervalMs`, 60 s, with per-pane backoff 1/5/30 min), which repairs a manual `/login` too. Verified live: the footer flips back to `/rc` and a new session link is printed. The pass re-reads the footer 6 s after sending (`rcVerifyDelayMs`): a pane where the command did not restore RC (a session opened from claude.ai under another account, for instance) is left alone until the login changes again, so it is typed into once per login, not once a minute. Panes that never had RC on are left alone. The new RC session belongs to the **new** account, so the phone or web app must be signed into that account to see it. `claude-switch rc-reconnect [--dry-run]` runs the pass by hand.

## Global status line relay

For the watch service (and for swaps to react to sessions you did not start through `run`), the status line relay needs to be installed globally so **every** session feeds its rate samples:

```bash
claude-switch statusline-install     # add the relay to ~/.claude/settings.json
claude-switch statusline-status      # confirm it is installed
claude-switch statusline-uninstall   # remove ours / restore your previous status line
```

By design this means all sessions report their rate-limit numbers into `~/.claude-switch/rate/` (one small file per session). The relay chains to whatever status line you already had, so your status bar looks the same. To remove it manually, run `statusline-uninstall` (it restores your prior setting) or delete the `statusLine` entry from `~/.claude/settings.json`.

### Clickable rich status line

The rendered status line has three view modes, cycled by **clicking it** in the
Claude Code TUI (the text is an OSC 8 hyperlink; Claude Code handles the click):

- `compact` - `⏻ Opus 4.8 · work · 5h 8% · 7d 41%`
- `detail` (default) - adds one line per rate window with a usage bar and the
  exact reset time: `5h ▮▯▯▯▯▯▯▯ 8% · resets 14:30`
- `full` - adds context-window usage, every vault account with its
  availability/free time, and the watcher state

The click is served by a tiny loopback-only HTTP endpoint (`127.0.0.1`, random
port, random token - spawned on demand, nothing listens externally). The mode
persists in `~/.claude-switch/view.json`. No mouse? `claude-switch sl` cycles
the mode, `claude-switch sl full` pins one. If you chained a prior status line,
it stays on top and the rich lines render beneath it.

## Resume message on swap

Right after a swap, live interactive `claude` sessions can be left sitting on a rate-limit error banner. When `notifyOnSwap` is on (the default), claude-switch types a short English resume message into each live session so it continues on the freshly-swapped account instead of waiting on the banner.

Delivery backends, tried per session:

- **herdr** (the terminal workspace manager): `herdr agent list` names every claude pane with its working/idle state, `herdr agent read` shows its screen and `herdr agent prompt` submits text. This is the only path that reaches herdr panes (they run on herdr's own ptys, so the tty-based backends below never match them). The message is sent **only** to idle panes whose last turn shows a rate-limit banner or an authentication error. A working pane, a pane holding a draft in its input box, and a clean idle pane are never touched, so no idle session ever burns a turn answering a stray nudge.
- **tmux** (types the message into the matching pane and presses Enter).
- **iTerm2** (writes the message to the session whose tty matches).
- **Terminal.app** (runs the message in the matching tab; reports success only when a tab's tty actually matched).

Only live interactive sessions are targeted; background helpers and one-shot invocations are skipped, and no token or secret value is ever read or typed. The message must be a real sentence: anything shorter than `notifyMinMessageLength` (8) characters or made only of punctuation (a bare `...`) is refused and logged. Customize the wording with `notifyMessage` (background sessions) and `childResumeMessage` (a wrapped `run` child) in your config, or set `notifyOnSwap` to `false` to turn it off.

## Reconciler

Many sessions share **one** keychain login, so when several run at once their views of the active account can drift. A reconciler runs on a self-throttled interval (both inside `run` and inside the watch service) to keep the live keychain login converged with the vault's active account. If a fresh, valid login appears in the keychain (you logged in again), it is adopted into the vault automatically rather than fought (`autoAdoptNewLogins`).

## Other commands

```bash
claude-switch list                 # accounts, active one, per-account reset windows, INVALID logins
claude-switch use work             # manually switch live creds (verifies the login first; warns if turns are running)
claude-switch use work --wait      # ... and wait for every turn to finish first (--max-wait 120 caps it)
claude-switch use work --dry-run   # show what would happen, touch nothing
claude-switch check                # verify every stored login; refresh dormant tokens
claude-switch sessions             # what is mid-turn right now (herdr panes, headless -p, transcripts)
claude-switch rc-reconnect         # re-run /remote-control in idle panes that lost it
claude-switch watch --once --dry-run   # one evaluated watcher tick, keychain untouched
claude-switch capture              # re-save the live token into the slot of the account it belongs to
claude-switch login office         # log in again (or first) in the home ~/.claude-envs/office; stops no running session
claude-switch login new --email a@b.c   # a new home, prepared like `home add`, then `claude auth login` in it
claude-switch remove personal
claude-switch statusline-status    # is the relay installed right now?
claude-switch help
```

---

## How switching decides (the scheduler)

Each account tracks `exhaustedUntil` (epoch ms when it becomes usable again). The tool watches **both** the 5-hour window and the **7-day (weekly)** window - the weekly cap is the binding constraint for heavy users, since a weekly-maxed account stays blocked for days even after its 5-hour window resets. An account is treated as exhausted if **either** window is over its threshold, and `exhaustedUntil` is set to the **later** of the blocking windows' resets. On a limit:

1. The outgoing account's freshest token is **captured** (in case a refresh rotated it), then it's marked exhausted until the blocking window's `resets_at`.
2. Among accounts whose window is **available now** (excluding the one just exhausted), it picks one by policy:
   - `earliest-freed` (default) - the one freed longest ago (most likely to have a full window), or
   - `round-robin`.
3. It **never** jumps back to a still-recovering account just because it's #1. With 4 accounts it always lands on a live window.
4. If *everything* is exhausted, it logs the soonest reset and stays put (Claude Code shows its own limit message) rather than dropping you.

## Keeping you logged in

Claude Code auto-refreshes the access token using the long-lived refresh token, so persistence is essentially free. Because a refresh can **rotate** the stored blob, claude-switch re-captures the live token into the vault **right before switching away** (and via `claude-switch capture` any time) - so a rotated refresh token is never lost.

---

## Configuration

Optional JSON at `~/.claude-switch/config.json` (merged over defaults):

```jsonc
{
  "selectionPolicy": "earliest-freed",   // or "round-robin"
  "switchThresholdPct": 95,              // swap when 5h usage ≥ this %
  "weeklyThresholdPct": 98,              // swap when 7-day usage ≥ this %
  "pollIntervalMs": 3000,                // how often the runner re-reads rate state
  "swapDebounceMs": 20000,               // ignore rate signals right after a swap
  "fallbackWindowMs": 18000000,          // 5h; used only if a reset time is missing
  "claudeCommand": "claude",

  // Swap safety (see "Swap safety" above)
  "swapWaitForIdle": true,
  "swapDeferMaxMs": 600000,              // interactive cap: swap anyway after 10 min (logged)
  "swapDeferMaxHardMs": 90000,           // shorter cap once the window is already hard-blocked
  "headlessWaitMaxMs": 7200000,          // a headless claude -p is never swapped under; runaway cap
  "herdrCommand": "herdr",
  "dryRun": false,                       // evaluate and log, never touch the keychain

  // Credential health
  "verifyBeforeSwap": true,
  "dormantCheckIntervalMs": 1800000,
  "dormantRefreshAheadMs": 7200000,
  "dormantRefreshMinIntervalMs": 21600000,

  // Remote Control repair (herdr only)
  "remoteControlReconnect": true,
  "rcReconcileIntervalMs": 60000,
  "rcRetryBackoffMs": [60000, 300000, 1800000],

  // Screen text that marks a session as errored on the old login
  "authErrorPatterns": ["OAuth session expired", "could not be refreshed", "run /login"],
  "notifyMinMessageLength": 8,

  // Text fallback matchers (only used if the statusLine data is unavailable):
  "limitPatterns":   ["reached your[\\w\\s-]*?usage limit", "usage limit reached"],
  "resetAtPatterns": ["resets?(?: at)?\\s+(\\d{1,2}:\\d{2}\\s?(?:am|pm)?)"],
  "resetInPatterns": ["resets?\\s+in\\s+(?:(\\d+)\\s*h)?\\s*(?:(\\d+)\\s*m)?"]
}
```

Set `CLAUDE_CONFIG_DIR` if your Claude Code config dir isn't `~/.claude` - the tool honors it. Set `CLAUDE_SWITCH_DIR` to relocate the vault.

---

## Caveats

- **The credential format is internal/undocumented.** A future Claude Code update could change the Keychain service name, the file path, or the blob shape. Those constants live in `src/config.js` and the tool **fails loudly** if it can't find/parse them.
- **The statusLine schema is likewise internal.** If Claude Code stops feeding `rate_limits`, the runner falls back to text scraping; keep `limitPatterns` current (near-misses are logged to `~/.claude-switch/switch.log`).
- **Swapping mid-session restarts `claude`.** Use `claude-switch run -- --continue` to resume the conversation on the new account.
- **Linux/Windows** store the active credential as a `0600` file (Claude Code's own format) - keep disk encryption on.
- **There is one shared keychain login slot.** Every `claude` session on the machine reads the same stored login, so a swap affects **all** live sessions at once, not just one. That is why the resume message is typed into every live session, and why the reconciler keeps them converged.
- **The vault holds long-lived refresh tokens.** Keep **FileVault** on; a rotated refresh token is re-captured before a swap so it is never lost.
- **The resume notifier types into your terminals.** It only ever types the plain English resume message (never a token) into live interactive `claude` sessions that show a limit banner or an auth error, and support is best-effort per terminal (herdr, tmux, iTerm2, Terminal.app).
- **A swap drops Remote Control in every session.** That is Claude Code's own account-change detection. Under herdr the watcher re-runs `/remote-control` in idle panes; the repaired session belongs to the new account.
- **A running turn is not restarted by the watcher.** It adopts the new login on its next request; the idle gate exists so that normally no turn is running when the swap happens. Prompt caching is per account, so a turn that does straddle a swap pays a cache miss.

## Files

```
bin/claude-switch.js   CLI
src/config.js          paths, verified constants, config defaults + merge
src/util.js            atomic 0600 writes, JSON-preserving edits, logging, exec
src/creds.js           read/write ACTIVE creds (Keychain / file) + identity, verified
src/vault.js           account registry + scheduler (pickNext / soonestFree)
src/swap.js            capture-active + apply-account (the atomic swap)
src/detect.js          rate-state evaluation (primary) + text fallback parsing
src/statusline.js      statusLine relay + renderer + reversible settings.json install
src/view.js            statusline view-mode state (compact | detail | full)
src/clickserver.js     loopback click endpoint that cycles the view mode
src/predict.js         burn-rate + time-to-cap projection (pure)
src/history.js         per-account cross-session usage history (JSONL)
src/estimate.js        ties history+predict into a durable per-account estimate
src/shell.js           transparent `claude` wrapper install/uninstall
src/runner.js          the unattended run loop
src/service.js         headless watch loop (idle gate, deferral caps, dry run, RC pass) + launchd agent
src/busy.js            what is mid-turn: herdr panes, headless -p processes, transcript tails
src/health.js          credential health: verify / refresh stored logins, invalid marks, keep-alive
src/notify.js          resume message + /remote-control into the right panes (herdr/tmux/iTerm2/Terminal)
test/smoke.js          isolated tests (scheduler, detect, keychain, samples, plist, notify, busy, gate, health)
```

## Development

```bash
npm test               # runs test/smoke.js in an isolated CLAUDE_SWITCH_DIR
```

The smoke test uses a throwaway Keychain service, so it never touches your real credentials.
