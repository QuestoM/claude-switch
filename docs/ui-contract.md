# claude-switch panel: module and data contract

The product specification is `/Users/home/Code/COFOUNDER/state/work/claude_switch_ui/SPEC.md`.
This file fixes the interfaces between the modules so they can be built
independently. If a module needs something that is not here, it adds an
optional field; it never renames or removes one.

Conventions: Node >= 18, CommonJS, zero dependencies, `'use strict'`. Times
are epoch **milliseconds** everywhere in Node and in HTTP JSON (the COFOUNDER
feed speaks seconds; `cofounder.js` converts). Sizes are bytes. Percent is
0-100, may be fractional. Code, comments and logs are English; every string
that can reach the screen is Hebrew and lives in the web layer or in a
`label`/`reason` field produced by the collectors (Hebrew there is allowed
and expected). No emojis anywhere.

Every collector takes an optional `deps` object so tests inject fakes for
`execFile`, `fs`, `fetch`, `now`, `cofounder`, `home`. Collectors never throw:
they return what they have plus `error`.

State directory: `cfg.switchHome` (`~/.claude-switch`, overridable through
`CLAUDE_SWITCH_DIR`; tests must set it to a temp dir before requiring any
module, as `test/smoke.js` does).

New files under the state directory:
- `ui.json` (0600) `{pid, port, token, startedAt}`
- `ui-demo.json` (0600) the same for a `--demo` server, so a real `claude-switch ui`
  never lands on the demo; the shell reads it in `--demo` mode
- `ui-cache/<section>.json` `{collectedAt, durationMs, error, data}`
- `usage/<accountKey>.json` last readings of one account (see 2)
- `ui-actions.jsonl` one line per action

## 1. `src/ui/cofounder.js` (owner: accounts agent)

```js
available()                       // boolean: configured dir exists and has ops/switch_panel.py
dir()                             // absolute path or null
call(cmd, args = [], {timeoutMs = 15000, deps} = {})
  // runs: python3 -m ops.switch_panel <cmd> ...args   (cwd = dir(), execFile, no shell)
  // resolves the parsed JSON object, or {ok:false, error:"..."}; never rejects
```
The dir comes from `cfg.config().cofounderDir`, else env `COFOUNDER_DIR`, else
`/Users/home/Code/COFOUNDER` when it exists. python is `/usr/bin/env python3`
resolved once to an absolute path.

### The COFOUNDER feed (producer: `ops/switch_panel.py`)

One JSON object on stdout, exit 0 unless the command itself is unknown. Never
a token, never a Keychain blob. Seconds.

`accounts`:
```json
{"ok": true, "generated_at": 1797708123,
 "logins": [{
   "name": "shared", "dir": "/Users/home/.claude", "env": false,
   "account": "uuid or null", "label": "email or null",
   "state": "ok|expired|no_login|invalid_login|unreachable|no_keychain|unknown_login|null",
   "measured_at": 1797708123,
   "token_expires_at": 1797720000,
   "has_refresh": true,
   "windows": [{"kind": "weekly_all", "percent": 93.5, "resets_at": 1798185600,
                "last_roll": {"from": 0, "to": 0, "slip_s": 0, "confirmed_at": 0}}],
   "scheduled": ["..."],
   "users": ["donna"],
   "switch_label": "charediblog"
 }]}
```
`account`, `token_expires_at`, `has_refresh` come from a local Keychain read
now (no network); `state`, `measured_at`, `windows` come from the store
(`state/reset_measure.json`) for that account. `windows` is `[]` when the
login's current account has never been read. `users` is `["donna"]` for the
login Donna's own turns run on. `switch_label` is claude-switch's active id,
on the shared login only.

`measure [login ...] [--probe]`:
```json
{"ok": true, "results": [{"login": "quds2", "account": "uuid", "label": "email",
  "state": "ok", "source": "usage_endpoint", "measured_at": 1797708123,
  "windows": [{"kind": "weekly_scoped:fable", "percent": 25.5, "resets_at": 1798225200}],
  "changes": []}]}
```
Same effect as `python3 -m ops.reset_watch measure`: reads, folds into the
store, applies what follows a change. Without `--probe` it never runs a model
turn.

`sessions`:
```json
{"ok": true, "generated_at": 1797708301,
 "panes": [{"pane": "wWD:p1", "sid": "uuid or null", "env": "quds2|shared|null",
   "served": "claude-fable-5-2 or null",
   "context": {"tokens": 395614, "window": 1000000, "percent": 40},
   "usd": 37.03,
   "limits": [{"kind": "seven_day", "percent": 15, "reset_at": 1798225200}],
   "measured_at": 1797708301, "last_ts": 1797708301, "ended": false,
   "opened_by": "donna|owner|null", "limit_hold": "text or null"}]}
```
One entry per live herdr pane that has sensor events in the last 7 days.

## 2. `src/ui/usage.js` and `src/ui/accounts.js` (owner: accounts agent)

```js
// usage.js
parseUsage(body)        // -> [{kind, percent, resetsAt}]  kind: "five_hour" | "weekly_all" | "weekly_scoped:<key>" | ...
fetchUsage(accessToken, {fetchImpl, timeoutMs = 10000, now})
  // -> {status, ok, windows, windowStartedAt, rateLimited}   never throws, never logs the token
// accounts.js
collect({now, deps})    // -> AccountsData, local reads only (no network)
measure(target, {allowRefresh = false, probe = false, now, deps})
  // target: an account key, or "all"; -> {results: [MeasureResult]}
autoMeasure({now, deps})   // measures every login with a valid token whose last reading is older than 10 min; no refresh, no probe
```

```ts
AccountsData = {
  accounts: [{
    key: string,                 // accountUuid, or "label:<vault id>" when no uuid is known
    email: string|null, org: string|null, plan: string|null,   // plan e.g. "Max 20x"
    logins: [{
      id: string,                // "shared" | "env:quds2" | "vault:gmail-max"
      kind: "shared"|"env"|"vault",
      label: string,             // "shared", "quds2", "gmail-max": a home by its dir, a vault entry by its slot
      activeShared: boolean,     // vault entry that is the live shared login right now (shown as "רשומה בכספת בשם X")
      state: "ok"|"expired"|"no_login"|"invalid"|"unreachable"|"unknown",
      stateReason: string|null,  // Hebrew
      accessExpiresAt: number|null, invalidSince: number|null,
      users: string[],           // e.g. ["דונה"]
      sessionCount: number,
      foreignSessions?: [{accountUuid: string, email: string|null, count: number}]
                                 // home logins only: sessions whose transcript session-owner is another
                                 // account than the one the home holds now
    }],
    windows: [{
      kind: string, label: string,          // label Hebrew: "5 שעות", "שבועי (הכל)", "שבועי Fable"
      percent: number|null,                 // null = unknown
      resetsAt: number|null,
      provenance: "measured"|"sample"|"estimate"|"unknown",
      origin: string,                       // Hebrew, e.g. "שרת השימוש, דרך quds2"
      at: number|null,                      // when the reading was taken
      expired: boolean                      // its reset instant has passed since the reading
    }],
    measure: {possible: boolean, how: "keychain"|"cofounder"|"vault"|"vault_refresh"|"probe"|"none", note: string|null},
    lastMeasure: {at: number|null, state: string|null, via: string|null}
  }],
  cofounder: {available: boolean, error: string|null}
}
MeasureResult = {
  key, email, via: string, state: string, stateReason: string|null,
  before: Window[], after: Window[],        // same Window shape as above
  identity: {email: string|null, accountUuid: string|null, matches: boolean|null},
  refreshedToken: boolean, probed: boolean, tookMs: number
}
```
Identity rules (tested): an account's email comes from its accountUuid only:
the profile answer recorded at measurement (`usage/<key>.json` `identity:
{accountUuid, email, at}`), else a home's identity file naming that uuid,
else `shared-login.json`, else a vault slot's identity with that uuid. Never
from a label, a marker file or `vault.activeId`. When the vault's active slot
is another account than the shared Keychain's, the shared row says only that
it is not filed yet, or (after an undecided reconcile) that the owner is not
known yet and when it is tried again.

Provenance rules (tested): per window kind the newest reading wins; a
`measured` reading older than 30 minutes and anything from `estimates/` is
`estimate`; a reading whose `resetsAt` is in the past has `percent: null`,
`expired: true`; status-line `seven_day` maps to `weekly_all`.

CLI entry: `src/ui/cli-usage.js` exports `async run(argv)` (prints the table,
Hebrew labels allowed, `--json` prints `AccountsData` plus `results`).

## 3. `src/ui/sessions.js`, `machine.js`, `disk.js`, `free.js` (owner: machine agent)

```js
// sessions.js
collect({now, deps})                 // -> SessionsData
closeCheck(session, ctx)             // pure -> {allowed, reasons: string[], needsLimitConfirm}
closePane(paneId, {confirmLimit = false, deps})   // re-collects, re-checks, then closes -> {ok, error, closed, workspaceClosed}
focusPane(paneId, {deps})            // -> {ok, error}
teamAndJobs(paneId, sessionIds, psText)   // pure -> {team: number[], jobs: number[]}
// machine.js
collect({now, deps})                 // -> MachineData
// (termProcess was removed: no process is ever signalled, see SPEC section 6)
// disk.js
collect({now, fresh = false, deps})  // -> DiskData   (sizes from cache unless fresh or older than 6 h)
// free.js
PROTECTED                            // default ["/Users/home/Code/questo/neocortex"], extended by cfg.config().protectedPaths
isProtected(absPath)                 // true when inside a protected path or an ancestor of one (realpath-aware)
catalog({disk, sessions, machine, now, deps})     // -> FreeItem[]
preview(ids, {deps})                 // -> {planId, items: FreeItem[], totalBytes, refused: [{id, reason}]}
apply(planId, {deps})                // -> {results: [{id, ok, error, bytes}], volumeFreedBytes, trashedBytes}
```

```ts
SessionsData = {
  herdr: {available: boolean, error: string|null},
  sessions: [{
    id: string,                 // pane id, or "pid:<n>" outside herdr
    kind: "herdr"|"headless"|"desktop"|"other",
    agent: string,              // "claude" | "grok" | "codex" | ...
    status: "working"|"idle"|"done"|"blocked"|"unknown",
    name: string|null, title: string|null, cwd: string|null, project: string|null,
    sessionId: string|null, pid: number|null,
    login: {id: string|null, label: string|null, provenance: "sensor"|"process_env"|"default"|"unknown"},
    model: string|null,
    context: {tokens: number, window: number|null, percent: number|null, provenance: "sensor"|"transcript", at: number}|null,
    usd: number|null,
    cpuPct: number, rssBytes: number, procCount: number,
    startedAt: number|null, lastActivityAt: number|null,
    holds: {team: number, jobs: number, limit: string|null, known: boolean},
    protected: boolean, focused: boolean, self: boolean,
    close: {allowed: boolean, reasons: string[], needsLimitConfirm: boolean}   // reasons Hebrew
  }],
  totals: {cpuPct: number, rssBytes: number, count: number}
}
MachineData = {
  host: {cores, load: [n, n, n], memTotalBytes, memUsedBytes, memPressure: "normal"|"warn"|"critical"|"unknown",
         disk: {path, totalBytes, freeBytes}},
  families: [{id, label, count, cpuPct, rssBytes, top: [{pid, cpuPct, rssBytes, elapsedMs, cmd, cwd}]}],
  // processes left by panes that were closed, one group per pane, sorted by memory; read-only
  orphanGroups: [{paneId, count, cpuPct, rssBytes, protected: boolean, cwds: string[],
                  top: [{pid, cmd, cpuPct, rssBytes, startedAt, cwd}]}],
  orphans: [...]   // optional, flat, capped at 50; the page ignores any `stop` field
}
DiskData = {
  scanning: boolean,
  locations: [{id, label, path, bytes: number|null, measuredAt: number|null, what: string,
               tier: "leftover"|"cache"|"review"|"work"|"protected", freeId: string|null}],
  projects: [{path, name, bytes, measuredAt, lastChangeAt,
              git: {branch, dirty, unpushed, hasRemote}|null,
              sessionIds: string[], reclaimable: [{freeId, path, bytes, kind}], protected: boolean}],
  worktrees: [{path, repo, branch, bytes, measuredAt, clean: boolean|null, freeId: string|null, protected: boolean}]
}
FreeItem = {
  id: string,                    // stable: sha1 of verb + real path
  verb: "delete"|"truncate"|"trash",       // disk items only; panes close from the sessions screen
  group: "leftover"|"cache"|"review",
  kind: "leftover_tmp"|"log"|"lock"|"package_cache"|"model_cache"|"ignored_dir"|"scratch"|"worktree",
  parent: string|null,           // project or repo path (ignored_dir, worktree), else null; the page folds by it
  label: string, detail: string,           // Hebrew
  path: string|null, bytes: number|null, count: number|null,   // bytes null = not sized yet ("טרם נמדד", counts 0)
  why: string, consequence: string,        // Hebrew: why it is safe, what happens after
  preselected: boolean                     // true only in group "leftover"
}
```

## 4. `src/ui/server.js`, `src/ui/web/*`, CLI (owner: server agent)

```
GET  /                      index.html      (token arrives as ?t=<token>; the page keeps it in memory)
GET  /app.js  /app.css      static, fixed map
GET  /api/ping              {ok, pid, version}
GET  /api/state             {generatedAt, sections: {accounts, sessions, machine, disk, free}}
                            each section: {collectedAt, durationMs, error, refreshing, data}
POST /api/refresh           {section}                 -> the fresh section (disk: starts the rescan and
                                                         answers at once with {started: true} and the section)
POST /api/measure           {target, allowRefresh, probe, retryDead}   -> {results}
                            (target "all": allowRefresh, probe and retryDead are never forwarded)
POST /api/pane/focus        {id}
POST /api/pane/close        {id, confirmLimit, expect: {cwd, sessionId}}   (the page shows the confirmation
                            dialog first and sends what it showed; strings or null; passed to closePane)
POST /api/free/preview      {ids}                     -> plan
POST /api/free/apply        {planId}                  -> results
POST /api/open              {path, with: "finder"|"disktree"}   path must be one the state lists
POST /api/quit
```
`data.free` is `{items: FreeItem[]}`. In `--demo` every POST answers from the
fixture and changes nothing.

Action log (`ui-actions.jsonl`): the server writes measure, pane close, pane focus
and open, plus one `free_apply_summary` line per apply (planId, okCount,
failedCount, volumeFreedBytes); free.js writes one line per applied item.
While `disk.data.scanning` is true and a page polls, the server re-reads the disk
section (cached read) every 15 s; a failed disk read is retried after 60 s.

`claude-switch ui [--serve|--url|--stop|--demo|--browser]`,
`claude-switch app install|uninstall|status`, `claude-switch usage ...`.

### The policy card's account lines

- First line, always: "עבודה חדשה מתחילה על: <email>", the account the routed
  home (route main when the route is fresh, else `shared`) holds now, read from
  the accounts section. When the route recorded another `accountKey` for that
  home, the real one is shown with a quiet note that the route is recomputed.
- For 24 h after `sharedLogin.lastEvent`: "ב-<d.m HH:MM> נעשה login מחוץ
  ל-claude-switch בתיקייה המשותפת: <to> במקום <from>. הכניסה נקלטה; בתוקף עד
  <d.m>." or, for a renewal, "הכניסה של <email> חודשה ב-login מהטרמינל; בתוקף עד
  <d.m> (היה <d.m>)."
- When the account left behind has no login that may live: "ל-<email> אין כרגע
  כניסה חיה; נדרש login." then "לחידוש, בטרמינל:" and the command
  `claude-switch login <name>` (<name> its home, else its vault slot). The
  command is its own field (`renewCommand`, also on `route.parked[]`) and is
  rendered as ONE `<code dir="ltr" class="mono cmd">` element, selected and
  copied whole, never passed through the mixed-text splitter.
- The "כניסות פגות בקרוב" banner lists living logins only: never a login in
  state `invalid` or `no_login`, never a slot with `invalidSince`.
- A dead vault slot with `livesInHome` says so in its stateReason ("החשבון חי
  עכשיו בבית <home>").
- On a home's row, from `foreignSessions`: "<n> סשנים התחילו על <email> ויבקשו
  לבחור חשבון בהודעה הבאה".

## 5. The app shell (owner: shell agent)

Source `app/ClaudeSwitch.swift`, built by `app/build.sh <node path> <repo path> [dest dir]`
into `Claude Switch.app` (bundle id `local.claude-switch.panel`). Info.plist
keys `CSNodePath`, `CSRepoPath`. Start-up: read `~/.claude-switch/ui.json`;
when `GET /api/ping` with its token answers, load `http://127.0.0.1:<port>/?t=<token>`;
otherwise spawn `<CSNodePath> <CSRepoPath>/bin/claude-switch.js ui --serve`
detached and poll `ui.json` every 30 ms for up to 8 s. Modes:
`--snapshot <png> [--screen accounts|sessions|machine|free] [--demo] [--width n --height n]`,
`--trash <path>` (prints `{"ok":true,"trashedTo":"..."}` or `{"ok":false,"error":"..."}`).
The page signals readiness by setting `window.__csReady = true` after its
first full render of the requested screen (`?screen=<name>` selects it).
