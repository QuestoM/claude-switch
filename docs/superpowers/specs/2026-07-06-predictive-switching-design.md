# Predictive, seamless account switching — design

Date: 2026-07-06. Approved by user (full-autonomy directive; proceed without gates).

## Problem

Two gaps surfaced in use:

1. **No auto-switch even at 100%.** Root cause from the logs: at the moment of
   exhaustion *both* accounts had hit the 7-day (weekly) cap simultaneously, so
   the watcher correctly found no available target ("no account available now").
   Not a detection bug. A secondary limitation: the user runs `claude` directly
   (not `claude-switch run`), and swapping the keychain under a *live* Claude
   Code process does not move that running session — only the next launch.
2. **No cross-session prediction.** The tool acted on the instantaneous
   `used_percentage` and discarded per-session samples after 10 minutes, so it
   could not anticipate exhaustion or show "how much is really left".

The user wants: seamless switching without typing `claude-switch run`; switching
proactively around 90% (earlier when a better signal exists); cross-session
prediction; and preservation of an account's estimate (reset time + remaining)
when the user manually switches away from it.

## A. Seamless live switching — transparent `claude` wrapper

`src/shell.js` installs a guarded shell function into the user's rc (`.zshrc` /
`.bashrc`):

```sh
# >>> claude-switch wrapper >>>
claude() {
  if [ -n "$CLAUDE_SWITCH_ACTIVE" ]; then command claude "$@"; return; fi
  command claude-switch run -- "$@"
}
# <<< claude-switch wrapper <<<
```

Typing `claude` transparently runs the existing unattended `run` loop, which on
limit kills `claude` and relaunches it with `--continue` to resume the same
conversation on the next account — the only reliable way to move a live
interactive session. The runner exports `CLAUDE_SWITCH_ACTIVE=1` to its child so
a nested `claude` runs the plain binary; Node's `spawn` resolves `claude` via
PATH to the real binary anyway (shell functions are not inherited), so the
runner never recurses. Install/uninstall are byte-for-byte reversible via the
markers; `claude-switch wrap install|uninstall|status`.

## B. Cross-session burn-rate prediction

- `src/predict.js` (pure): least-squares slope over a trailing window →
  `burnPctPerHour`; `timeToPct` projects when usage crosses a target; `project`
  adds confidence gating (min points, min span, positive burn). A window reset
  (usage drops) clamps burn to 0 — never predicts "unburning".
- `src/history.js`: append-only per-account JSONL under
  `~/.claude-switch/history/<id>.jsonl` (`{ts, fh, sd}`), throttled and
  compacted, kept ~8 days. Survives session ends — this is what makes the trend
  cross-session and cross-conversation.
- `src/estimate.js`: for the active account, `record()` appends history and
  refreshes `account.estimate` (latest %, per-window reset times, burn rate, ETA
  to cap, remaining %). `histories()` builds the series for the decision layer.

The **watch service** (always-on, already generation-attributes samples to the
active account) is the single writer of history/estimates, so prediction works
even for direct `claude` sessions. The `run` loop records too, for its own
child.

## C. Proactive + predictive switch decision

`detect.decideSwitch(state, histories, now)` folds three signals per window:

- **hard** — used% ≥ `switchThresholdPct` (95) / `weeklyThresholdPct` (98).
- **proactive** — used% ≥ `proactiveThresholdPct` (90) / `weeklyProactive` (92).
- **predicted** — the model projects the hard threshold within
  `predictHorizonMs` (4 min) and used% ≥ `predictFloorPct` (70). This is the
  "better than a flat 90%" path: a steep burn switches early.

The strongest trigger wins; the real `resets_at` is recorded as `exhaustedUntil`
so the account stays out of rotation until it truly frees. Wired into both the
watcher tick and the runner loop.

## D. Preserve estimate across manual switches

Only the *active* account's estimate is ever written and nothing clears another
account's estimate, so a manual `use`/external switch away from account A leaves
A's last `estimate` (reset times + remaining %) intact. Surfaced in
`claude-switch list` (a `└` line per account) and in the statusline `full` view
(`⤳ burn X%/h · ~Nm to cap · M% left`).

## Config (all overridable via ~/.claude-switch/config.json)

`proactiveThresholdPct=90`, `weeklyProactiveThresholdPct=92`,
`predictHorizonMs=4m`, `predictFloorPct=70`, `predictWindowMs=90m`,
`predictMinPoints=3`, `predictMinSpanMs=4m`, `historyMaxAgeMs=8d`,
`historyMaxPoints=1200`, `historyMinIntervalMs=60s`.

## Testing

`test/smoke.js` extended: burn-rate math + reset-safety + confidence; the three
decideSwitch modes; history persistence/throttle/drop; estimate snapshot; shell
wrapper install/uninstall byte-for-byte; statusline prediction line.

## Non-goals / known limits

- If all accounts are weekly-capped there is still nowhere to switch (by
  definition). A future "least-bad" fallback could pick the account with the
  most predicted remaining; out of scope here.
- Fish shell isn't auto-wrapped (different function syntax).
