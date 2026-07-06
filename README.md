# claude-switch

Unattended multi-account switcher for the **Claude Code CLI**. It wraps `claude`, watches Claude Code's own **5-hour rate-limit data**, and instantly swaps to another of *your own* paid subscriptions - tracking **each account's reset window** so it always routes to one that's actually available. You log in through the browser **once per account**; after that it runs hands-free.

This is a continuity tool for people who legitimately hold multiple subscriptions. It does not bypass or exceed any single account's entitlements.

---

## How it detects the limit (the important part)

Claude Code has no external usage API you can poll. But it **feeds structured rate-limit data to the `statusLine` command** on every render. The stdin JSON contains (verified in the binary):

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

## Watch service (hands-free, no wrapper)

`run` wraps a single `claude`. If you would rather have swaps happen in the background for **every** session on the machine (including ones you started directly, not through `run`), install the watch service:

```bash
claude-switch service install     # installs a per-user launchd agent, starts it now
claude-switch service status      # is it loaded? shows pid + the last few log lines
claude-switch service uninstall   # stops it and removes the agent
```

The watcher is a headless monitor: it never launches its own `claude`. It reads the per-session rate samples the status line relay writes, and when any live session reports its window exhausted it marks the active account, picks an available one, and swaps the shared keychain login. It logs to `~/.claude-switch/service.log`. While a wrapped `run` is active, the watcher stands down so the two never fight over the login.

The service is a standard launchd **user agent** at `~/Library/LaunchAgents/com.claude-switch.watch.plist`, so it starts at login and is restarted if it exits.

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

Delivery is best-effort and covers three terminals, tried in order per session:

- **tmux** (types the message into the matching pane and presses Enter).
- **iTerm2** (writes the message to the session whose tty matches).
- **Terminal.app** (runs the message in the matching tab, best-effort).

Only live interactive sessions are targeted; background helpers and one-shot invocations are skipped, and no token or secret value is ever read or typed. Customize the wording with `notifyMessage` (background sessions) and `childResumeMessage` (a wrapped `run` child) in your config, or set `notifyOnSwap` to `false` to turn it off.

## Reconciler

Many sessions share **one** keychain login, so when several run at once their views of the active account can drift. A reconciler runs on a self-throttled interval (both inside `run` and inside the watch service) to keep the live keychain login converged with the vault's active account. If a fresh, valid login appears in the keychain (you logged in again), it is adopted into the vault automatically rather than fought (`autoAdoptNewLogins`).

## Other commands

```bash
claude-switch list                 # accounts, active one, per-account reset windows
claude-switch use work             # manually switch live creds (then start claude)
claude-switch capture              # re-save the live token into the active account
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
- **The resume notifier types into your terminals.** It only ever types the plain English resume message (never a token) into live interactive `claude` sessions, and support is best-effort per terminal (tmux, iTerm2, Terminal.app).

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
src/service.js         headless watch loop + launchd user-agent management
src/notify.js          best-effort resume message into live sessions (tmux/iTerm2/Terminal)
test/smoke.js          isolated tests (scheduler, detect, keychain, samples, plist, notify)
```

## Development

```bash
npm test               # runs test/smoke.js in an isolated CLAUDE_SWITCH_DIR
```

The smoke test uses a throwaway Keychain service, so it never touches your real credentials.
