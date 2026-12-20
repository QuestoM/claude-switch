# Automatic switching: module and data contract

Specification: `/Users/home/Code/COFOUNDER/state/work/claude_switch_ui/SPEC.md`,
section 12 (read 12.1 first: it is measured, and it is why nothing here ever
rewrites a login under a running session). This file fixes the interfaces so
the parts can be built independently. Conventions as in `docs/ui-contract.md`
(Node >= 18, CommonJS, zero dependencies, epoch milliseconds, English code,
Hebrew only in strings that reach the owner, no emojis, `deps` injection,
state dir `cfg.switchHome`).

## 1. Terms

- **home**: a Claude config dir with its own login. `shared` is `~/.claude`
  (never passed as `CLAUDE_CONFIG_DIR`; consumers unset the variable for it).
  Every directory under `~/.claude-envs/` is a home named by its basename.
  A home's Keychain service is `Claude Code-credentials` for `shared` and
  `"Claude Code-credentials-" + sha256(<literal absolute dir string>).hex.slice(0,8)`
  otherwise. The dir string is used exactly as written: never normalised
  differently in two places (the CLI keys on the literal string).
- **route**: the policy's current answer, in `<state dir>/route.json`.
- **need**: `any` or `fable`.

## 2. `route.json` (written by the tick, read by everyone)

```ts
Route = {
  v: 1,
  tickAt: number,                 // when the tick that wrote this ran
  decidedAt: number,              // when main or fable last changed
  main: Choice | null,
  fable: Choice | null,
  next: { at: number, reason: "main_resets", then: { home: string, email: string|null } | null } | null,
  candidates: Candidate[],        // every home, eligible or not
  parked: [{ vaultId: string, email: string|null, accountKey: string|null,
             reason: "no_live_login" | "no_home",
             reasonText: string|null,     // Hebrew; "אין כניסה חיה; נדרש login" for no_live_login
             renewCommand: string|null,   // no_live_login: "claude-switch login <vault id>", shown as one LTR element
             why: string }],              // vault accounts no home holds (nor the home named by the slot's livesInHome)
  alert: { since: number, text: string, notifiedAt: number|null } | null,
  stayed: boolean                 // true when no candidate existed and the previous choice was kept
}
Choice = {
  home: string, dir: string|null,            // dir null for "shared"
  accountKey: string|null, email: string|null,
  rule: "soonest_reset" | "main_has_fable" | "soonest_fable_reset" | "stay",
  weekly: Reading|null, fableWindow: Reading|null,
  since: number
}
Reading = { percent: number, resetsAt: number|null, at: number }
Candidate = {                     // one per ACCOUNT (homes without an accountKey stand alone)
  home: string, dir: string|null, accountKey: string|null, email: string|null,
  sameAccount: string[],          // the other homes holding this account (never candidates themselves)
  roles: { main: boolean, fable: boolean },
  loginState: "ok"|"expired"|"no_login"|"invalid"|"unknown", loginExpiresAt: number|null,
  weekly: Reading|null, fableWindow: Reading|null, fiveHour: Reading|null,
  main:  { eligible: boolean, reason: ReasonCode|null, reasonText: string|null },   // reasonText Hebrew
  fable: { eligible: boolean, reason: ReasonCode|null, reasonText: string|null }
}
ReasonCode = "role" | "login_dead" | "no_login" | "login_ending" | "not_measured"
           | "floor" | "five_hour" | "no_fable_reading" | "fable_floor"
```

## 3. `src/policy.js` (pure; owner: policy agent)

```js
decide({ homes, now, prev = null, config = {} })   // -> Route (without tickAt; the tick adds it)
// homes: [{ home, dir, accountKey, email, roles, loginState, loginExpiresAt,
//           weekly, fableWindow, fiveHour }]   Readings already filtered: measured, fresh, not past their reset
DEFAULTS = { floorPct: 1, freshMs: 30*60*1000, loginMarginMs: 8*3600*1000 }
explain(route)          // -> string[]  Hebrew lines for the CLI and the panel
logLine(prev, route)    // -> string|null  one English line when main or fable changed, else null
```
Rules: SPEC 12.3, to the letter. `decide` never reads a clock, a file or the
network.

Candidates are accounts. Homes with the same `accountKey` are one candidate;
the home used for it: among the homes whose login passes (and that may be
main, when any may), the one that is `main` in `prev`, else the one whose
login ends latest, else `shared`, else the first by name. The others are in
`sameAccount`. `next.then` is never the account of `main`. A vault slot no
home holds is `parked` (`no_live_login` when it is marked dead, has no refresh
token, or its refresh token is past its stored end; else `no_home`).

Identity: a home's `accountKey` and `email` are what its own credential says
(the blob's accountUuid; the email from the profile answer recorded at
measurement, else that dir's identity file when it names the same uuid, else
`shared-login.json`). Never `vault.activeId`, a vault slot's name or a marker
file. When the shared read fails, the shared home keeps the identity
`shared-login.json` last read from its credential (`factsSource: "shared-login"`).

## 4. The tick, the inputs and the CLI (owner: policy agent)

```js
// src/policy-tick.js
inputs({ now, deps })      // -> { homes, parked }   built from src/ui/accounts.js collect()
tick({ now, dryRun = false, deps })   // measure what is due, probe what is allowed, decide, write route.json, log, alert
readRoute({ now, deps })   // -> { route, fresh: boolean, ageMs }   fresh = tickAt within 20 minutes
resolve(need, { now, deps })   // -> { home, dir, email, source: "route"|"fallback", why }   never throws; fallback is shared
```
CLI: `claude-switch policy tick [--dry-run] [--json]`, `policy status [--json]`
(the route, in Hebrew lines), `policy explain`, `policy install|uninstall|service-status`
(launchd job `com.claude-switch.policy`, StartInterval 300, RunAtLoad, stable
node path from `util.stableNodePath()`), `claude-switch route [--need fable] [--json]`
(prints the resolved home; for scripts).

Config keys (user config.json): `homes: { "<name>": { "main": false, "fable": true } }`,
`policy: { floorPct, freshMs, loginMarginMs, probeMinIntervalMs (6 h), alertCommand: [argv...] }`.

### The shared-login stage and `shared-login.json`

Before gathering, a real tick (not `--dry-run`) runs
`require('./shared-login').reconcile({now})` under its own stage limit (12 s,
inside the tick deadline). Its failure or timeout never blocks the tick. The
tick line carries `shared=<ms>` among the stages and `sharedLogin=<action>`;
`policy-health.json` gets `sharedLogin: {at, action, error}`.

```js
// src/shared-login.js
reconcile({ now, deps })    // -> {action, slot?, from?, to?, loginEndBefore?, loginEndAfter?, error?}; never throws
//   action: unknown | no-login | shared-dead | none | older-generation | busy
//         | adopted-rotation | renewed | followed-outside-login | added-outside-login
identify(blob, { now, v, state, deps })   // whose blob: profile server (cached per refresh-token fingerprint),
                                          // else the identity file only when it names the active slot's account
place(v, blob, id, { now })               // the vault step, on a vault object (pure)
```
Writes only the vault (under `vault-refresh.lock`, after the same "no other
vault writer" check as the panel's refresh, re-loaded inside the lock) and
`shared-login.json`; never the Keychain or `~/.claude.json`. A blob of another
account goes into that account's slot (by accountUuid; by email only for slots
without one; a new slot named from the email when none), which becomes
active; the previously active slot is left byte-identical. renewed,
followed-outside-login and added-outside-login write one `shared-login:` line
to switch.log. `swap.captureActive`, `captureActiveWithIdentity`,
`applyAccount` and `addFromLive` (now async) use `identify`/`place` the same
way: the outgoing blob goes to its own account's slot, and `applyAccount` and
`capture` throw before writing anything when the owner cannot be told.

```ts
SharedLogin = {                       // <state dir>/shared-login.json, 0600, never a token
  v: 1,
  generations: { [fp: string]: { accountUuid, email, org, at } },   // fp = sha256(refreshToken).hex[0:16], newest 32
  current: { fp, accountUuid, email, slot, source: "profile"|"identity-file", at } | null,
  lastResult: { at, action, error: string|null, nextTryAt: number|null } | null,   // nextTryAt for unknown/busy
  lastProfileCallAt: number|null,     // the panel's cheap path asks at most once per 60 s
  lastEvent: { at, action: "renewed"|"followed-outside-login"|"added-outside-login",
               from: { slot, email, accountUuid } | null, to: { slot, email, accountUuid },
               loginEndBefore: number|null, loginEndAfter: number|null } | null
}
```

### 4a. Rescue of panes stopped by a limit (`src/rescue.js`, since 20.12.2026)

The route only places new work; a running session is bound to its account. So
the CLI tick ends with a rescue: every herdr claude pane that is not working and
whose latest output is a limit message ("You've hit your Fable limit", "You've
hit your limit", "... limit reached · resets") is moved by the rule, on any home
(quds2 and the other Fable envs included). Fable work goes to `route.fable`; with
`fable` null, to `route.main` on Opus 5.5; other work to `route.main` with its
model. Never to the same account with the same model.

The move: split a pane beside it (same tab, same cwd), close the stuck pane,
`claude --resume <session>` on the target home (session id from
`<home>/sessions/<pid>.json`), answer Claude Code's "belongs to another account"
chooser with "Copy to ... and continue" (the copy has a new session id), then one
short prompt so the work continues. At most 3 moves a tick; a session is not
moved again for 30 minutes (`~/.claude-switch/rescues.json`). Only the CLI tick
rescues (`tick()` called from code never touches a pane); `policy.rescue: false`
in config.json turns it off; `policy tick --no-rescue` skips it once.

## 5. Homes and the launcher (owner: homes agent)

```js
// src/homes.js
list({ deps })                       // -> [{ name, dir, service, exists, linked: boolean, hasItem: boolean|null,
                                     //       accountUuid, email, identityFileStale }]   account from the credential
dirOf(name)                          // -> absolute dir or null for "shared"
sync(name, { deps })                 // make the dir share the shared setup; idempotent; -> string[] report
add(vaultId, { name = vaultId, deps })      // vault account -> home (SPEC 12.2); -> { ok, home, error }
remove(name, { deps })               // home -> back to the vault under that name; -> { ok, error }
// src/exec.js
needOf(argv, { deps })               // "fable" | "any"
plan(argv, { now, deps })            // -> { bin, args, env, home, why }   pure given deps; adds --allow-account-switch when resuming
main(argv)                           // execs the real claude binary; never returns on success
```
```js
login(name, { email, force, deps })  // -> {ok, line (Hebrew), error, home, email, accountUuid, loginEndsAt, matches}
```
`claude-switch login <name> [--email <address>] [--force]`: the supported way to
renew or create a login without stopping anything. A missing
`~/.claude-envs/<name>` is prepared as `home add` prepares one (mode 700, the
`sync` links, the marker with `createdBy: "claude-switch login"`), with no
Keychain item. The email defaults to the home's current identity, else the
identity of the vault slot with that id; else `--email` is required. Then
`claude auth login --claudeai --email <address>` runs with
`CLAUDE_CONFIG_DIR=<dir>` (unset for `shared`), stdio inherited; afterwards the
home's account is read from its own credential and one Hebrew line says the
account and "בתוקף עד <date>", or which account the home holds instead.
claude-switch never writes the login itself. A dead vault slot of that account
keeps its stored credential and gets `livesInHome: {home, at}`; once the home
holds the account it is that home's candidate and not parked. `shared` without
`--force` only as a renewal of the account it already holds; otherwise refused
with the number of live sessions it would stop. Refused while another
claude-switch vault/home writer runs (`login` is itself a writer subcommand).

CLI: `claude-switch home list|add <vault id> [--name n]|sync [name]|remove <name>`,
`claude-switch exec [--need fable|any] -- <claude args>`.
The shell wrapper (`src/shell.js`) calls `claude-switch exec -- "$@"`.

## 6. The panel (owner: panel agent)

`GET /api/state` gains a section `policy`: `{ route: Route|null, fresh, ageMs,
service: { installed: boolean, lastTickAt: number|null }, mode: "route",
sharedLogin: { current, lastResult, lastEvent } | null }`,
refreshed every 30 s from `policy-tick.readRoute` (a file read, no network).
Each accounts refresh is preceded by `shared-login.reconcile` on its cheap
path (no network unless the refresh-token fingerprint is new, at most one
profile call per 60 s; 8 s limit; a failure never blocks the collect).

## 7. COFOUNDER (owner: cofounder agent)

Reads `~/.claude-switch/route.json` directly (fields `tickAt`, `fable.home`,
`fable.dir`, `main.home`, `main.dir`); fresh means `tickAt` within 20 minutes
(the file is in milliseconds).
