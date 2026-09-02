# Swap safety: never break a running turn, never swap to a dead login

Date: 2026-09-02. Triggered by the 11:50 incident (see "Incident" below).

## Incident (reconstructed from ~/.claude-switch, herdr's server log, and transcripts)

| Time (local) | Event | Source |
|---|---|---|
| 11:46:00 to 11:50:53 | netanel 5h window jumps 56% to 89% (parallel security reviews on Opus) | history/netanel.jsonl |
| 11:50:53.782 | watcher: `netanel 5h limit (used 89%, predicted to cap in ~1m)`; burn 241%/h, ETA 90 s | switch.log |
| 11:50:53.903 | `Switched active account -> "elishevap10"` (earliest-freed policy; its exhaustedUntil was null) | switch.log |
| 11:50:57.358 | `notified 11/11 live session(s)`: false. Terminal.app path reports ok without a tty match; herdr panes are unreachable by tty; herdr's log has no prompt API calls in that window | notify.js, herdr-server.log |
| 11:51:57 | Donna (`claude -p --resume`) fails: `Failed to authenticate: OAuth session expired and could not be refreshed` | shutaf transcript 97a8148d |
| 11:53:44 | same failure on the second Telegram turn | same |
| 11:54:31 | a COFOUNDER pane: `Unable to validate model: OAuth refresh token is no longer valid; run /login` | transcript 369b2040 |
| 11:56:16 | manual `/login` as gmail-max (profileFetchedAt in ~/.claude.json) | ~/.claude.json |
| 11:56:17 | `reconcile: followed a manual switch to account "gmail-max"` | switch.log |
| 11:56:18 | every RC-enabled pane: `Remote Control disconnected: signed-in account or organization changed`, footer `/rc failed` | transcripts |
| 11:57:05 to 11:57:25 | herdr logs workspace focus hopping wV, wW, wZ, w0, w15, wR, wP, wA; a bare `...` prompt lands in wV, wW, wZ, w0, w15 three to four seconds after each focus; no `agent.prompt` API call | herdr-server.log, transcripts |
| 11:58:25 | Donna's first successful turn on gmail-max | shutaf transcript |

The elishevap10 credentials expired on 2026-07-08 (access token expiry in the stored blob; last capture 2026-07-08; profile endpoint answers 401). The watcher had swapped into that dead login 13 times since July 16, each time until a manual `/login`.

## Root causes

1. No credential health check. `pickNext` only looks at `exhaustedUntil`; a dead refresh token is invisible until every session fails.
2. No idle gate. The swap fires the moment the predictor says so, while turns are running and while headless `claude -p` processes start fresh from the keychain.
3. The notifier cannot reach herdr panes and reports success anyway (Terminal.app branch returns ok on any osascript exit 0).
4. Remote Control is dropped by Claude Code itself whenever the signed-in account changes; nothing re-runs `/remote-control`.
5. The `...` prompts were keyboard input in focused panes, not the notifier. Kept as a guard anyway: the notifier now refuses to send anything shorter than 8 characters or made of punctuation.

## Design

### busy.js: session activity
Three independent signals, any of which marks the machine busy:
- herdr: `herdr agent list`; a claude pane with `agent_status: working`.
- headless: `ps`; any `claude` process whose argv contains `-p` or `--print`. These are never swapped under.
- transcripts: for every session with a fresh rate sample, the last record of `~/.claude/projects/*/<session>.jsonl` (walking past attachments): a user prompt, a tool_result, or an assistant tool_use means an open turn; `turn_duration`, `stop_hook_summary`, or an assistant `end_turn` means idle. Works without herdr.

### service.js: deferral
When the decision says switch: assess busy. If idle, swap. Otherwise defer, logging once a minute. Caps: `swapDeferMaxMs` (10 min, `swapDeferMaxHardMs` 90 s when the window is already hard-blocked); after the cap the swap proceeds and the log says so. A headless process extends the wait up to `headlessWaitMaxMs` (2 h). `CLAUDE_SWITCH_DRY_RUN=1` (or `watch --once --dry-run`) evaluates everything and logs `DRY RUN: would swap` without touching the keychain.

### health.js: credential health
`verifyAccount` parses the blob: `refreshTokenExpiresAt` in the past means invalid; an access token still valid is checked against the profile endpoint; an expired one is refreshed through Claude Code's own OAuth client (`platform.claude.com/v1/oauth/token`, client id `9d1c250a-...`) and the rotated blob stored. Invalid accounts get `invalidSince` + `invalidReason`, are excluded from rotation, and show in `list`. A later manual login (the reconciler's followed-manual-switch or auto-added path) clears the mark. The watcher re-verifies the chosen candidate before every swap and keeps dormant accounts alive (refresh when the access token is within 2 h of expiry, at most every 6 h).

### notify.js: herdr backend
When herdr is up: for each claude pane, read the visible screen. Working pane: skip. Draft in the input box: skip. Rate-limit banner or auth error and idle: send the resume message with `herdr agent prompt`. `Remote Control disconnected` or `/rc failed` and idle: send `/remote-control` (verified live: the footer flips from `/rc failed` to `/rc` and prints a new session link, no model turn). Clean idle pane: nothing. Terminal.app branch now reports ok only when a tab's tty matched.

The watcher also runs the RC pass every minute (with per-pane backoff 1, 5, 30 min) so a manual `/login` is repaired too.

### CLI
`check` (verify every account, refresh dormant tokens), `sessions` (busy assessment), `rc-reconnect [--dry-run]`, `use <id> [--wait] [--max-wait s] [--dry-run] [--force]` (refuses to swap under a headless process without `--force`; verifies the target first), `watch --once [--dry-run]`.

### What cannot be fixed here
- Claude Code drops Remote Control on any account change; the new RC session belongs to the new account, so the phone must be signed into that account to see it.
- A running interactive turn adopts the new keychain login on its next request (prompt cache is lost, usage moves to the new account). The idle gate avoids that in the normal case; the cap accepts it after 10 minutes rather than sit on a hard-blocked account.

## Proof (run 2026-09-02, 13:11 to 13:15 local, watcher pid 4794 on the new code)

| Step | Result |
|---|---|
| Baseline headless turn through Donna's wrapper on gmail-max | `stop_reason: end_turn`, session 853c293d |
| Controlled busy turn: headless `claude -p` running a 45 s sleep (pid 6276) | started 13:12:02 |
| `watch --once --dry-run` on an isolated copy of the state with a fake 99% sample | `hard limit` detected, candidate `netanel` verified `profile ok`, gate `deferred: headless claude running (6276)` plus 4 working panes; real keychain untouched |
| `use netanel --wait --max-wait 90` | waited 111 s: through pid 6276 and through Donna's real Telegram turn (pid 8094, 13:12:50 to 13:14:25); then `idle cap (90s) reached` for the four interactive working panes; switched at 13:14:32 |
| The controlled turn | exited on its own with `result: "finished"`, `is_error: false`, 55 s |
| Two idle panes (w4:pC clean, wP:p1 with RC) before/after | identical except the account label in the status line; wP:p1 kept `/rc` (repaired by the pass 6 s after the swap) |
| Bare `...` prompts typed anywhere after the marker | 0 across 10 transcripts touched in the window |
| Synthetic error replies after the swap | 0 |
| Headless turn through Donna's wrapper right after the swap, on netanel | `result: "ok"`, session 588840f8 |
| Remote Control | repaired in the idle panes that had it (wP:p1, wR:p1); the pane with a draft in its input box (wV:p1) and the four working panes are left for the periodic pass |
| Remaining 5h budget | netanel: new window, 1% used, resets 18:10; gmail-max: 69% used, resets 16:50. Stayed on netanel. |

Also verified on the way: the OAuth refresh path rotated netanel's dormant token for real (`check --refresh netanel`, new expiry 21:03 local, profile ok afterwards) and rejected elishevap10 with 400, which marked it invalid.

### Addendum: the first RC pass misfired, and the fix

Between 13:23 and 13:30 the periodic Remote Control pass sent `/remote-control` into two panes that were mid-turn (w16:p1 and w17:p1, three times each). herdr's `agent_status` is read off the screen and flips to `idle` for an instant between two tool calls of one turn; the pass sampled exactly those instants. The slash command ran as a local command (no model turn was started, no `...` was typed), but it is still text typed into a working session. Fix, in `notify.js`: (1) the screen's own activity line ("✻ Seasoning… (1m 23s · …)", "⏺ Running 2 shell commands…", "esc to interrupt") vetoes any typing whatever herdr says; (2) before typing, the pane must read idle twice 1.5 s apart with the same `state_change_seq`; (3) the pane's session (via `herdr pane process-info`, the foreground process group is the `claude` pid, matched to the status line's rate sample) must not have an open turn in its transcript. Verified on this pane while working: `confirmIdle` answers `not idle on re-check` / `open turn in transcript`.

### Addendum 2: verify the outcome, give up per pane

After the first fix the pass kept sending `/remote-control` to this pane (w16:p1) whenever it was genuinely idle: 13:17, 13:18, 13:23 local. The command ran but Remote Control never came back here (this session was opened from claude.ai under gmail-max; under netanel it cannot be re-established), so every attempt only appended a local-command echo to the transcript. Now the pass re-reads the footer 6 s after sending (`rcVerifyDelayMs`); a pane still on `/rc failed` is recorded as failed under the current login and left alone until the login changes or its footer clears. One attempt per pane per login, not one per minute.
