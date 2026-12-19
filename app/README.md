# Claude Switch.app

A thin macOS shell around the claude-switch panel: one AppKit window with a
WKWebView that shows the page served by `claude-switch ui --serve` on
`127.0.0.1`. All logic lives in the Node server; the app only finds or starts
that server, shows its page, and offers two helpers (`--snapshot`, `--trash`).
One Swift file, `ClaudeSwitch.swift`, linking only AppKit and WebKit. No Xcode
project, no package manager, no third-party code, no updater.

## Build

    app/build.sh <node abs path> <repo abs path> [dest dir, default /Applications]

Compiles with `swiftc -O` (target macOS 13), writes `Info.plist` (bundle id
`local.claude-switch.panel`, version from the repo's `package.json`,
`NSAllowsLocalNetworking`, and the two custom keys `CSNodePath` and
`CSRepoPath`, because an app launched from Finder has no shell PATH), draws the
icon in code (the binary's `--build-iconset` step, then `iconutil`), and
ad-hoc signs the bundle (`codesign --force --sign -`). When the node path given resolves to the same file as `/opt/homebrew/bin/node`, `/usr/local/bin/node` or `/usr/bin/node`, that stable path is written instead (a Cellar path such as `process.execPath` vanishes at the next `brew upgrade`); build.sh prints the path it wrote. At launch, a `CSNodePath` that no longer exists falls back to the first executable of those three; with none, the window shows the missing path. It builds in a temp
dir, then moves the bundle into place with one rename, or swaps it with
`renamex_np(RENAME_SWAP)` when one exists (the binary's `--build-swap` step).
It refuses to replace a bundle whose bundle id is not
`local.claude-switch.panel`. Running it again is safe.

Measured on this Mac (M5 Pro): about 7-8 s per build, bundle about 320 KB
(binary about 200 KB, icon about 100 KB).

Test: `test/ui-app.sh` builds into a temp dir against a stub server and checks
every non-visual mode, the build's refusals and the code signature.

## Modes

- **Normal launch.** One instance: a second launch activates the first and
  exits. The window (1180x800, minimum 900x600, frame remembered) appears at
  once with "טוען...". The app reads `~/.claude-switch/ui.json` (or
  `$CLAUDE_SWITCH_DIR/ui.json`); if `GET /api/ping` with `x-cs-token` answers
  200 within 400 ms it loads `http://127.0.0.1:<port>/?t=<token>`. Otherwise it
  spawns `<CSNodePath> <CSRepoPath>/bin/claude-switch.js ui --serve` detached
  (own process group, stdio on /dev/null, PATH/HOME/USER and
  `CLAUDE_SWITCH_DIR` when set) and polls every 30 ms for up to 8 s. On failure
  the window shows the reason, the exact command and "נסה שוב"; the web view is
  shown only after the page finished loading. Navigation is limited to that
  origin; an `https:` link the user clicks opens in the default browser;
  anything else is cancelled. `alert`/`confirm`/`prompt` are native sheets.
  Menu: View has "רענן נתונים" (Cmd+R, `window.csRefresh()`) and Cmd+1..4
  (`window.csShow('accounts'|'sessions'|'machine'|'free')`). Closing the window
  quits; the server is left to its own 10-minute idle exit.
- **`--snapshot <png> [--screen s] [--demo] [--width n] [--height n] [--scale n] [--dark|--light] [--timeout ms]`.**
  No Dock icon, never activated. Finds or starts the server as above; with
  `--demo` it starts a private `ui --serve --demo --port 0` with
  `CLAUDE_SWITCH_DIR` set to a fresh temp dir and stops it afterwards. Loads
  the page with `&screen=<s>`, waits for `window.__csReady === true` (50 ms
  polls, default 15000 ms), waits 300 ms more, takes `WKWebView.takeSnapshot`
  and writes a PNG of `width*scale` x `height*scale` pixels (scale default 1).
  Prints `{"ok":true,"path":..,"width":..,"height":..,"waitedMs":..,"visibilityState":..,"visibilityRetries":..}`
  or `{"ok":false,"error":"..",...}` (exit 1). After didFinish it checks
  `document.visibilityState`; when "hidden" it orders the window front again, up
  to 3 times 300 ms apart. Every exit is `_exit()` right after the JSON line
  (a run at load above 100 printed its failure and then sat in `exit()` for
  about 30 minutes), and a background watchdog (`--timeout` + 10 s) prints
  `{"ok":false,"error":"watchdog: snapshot did not finish"}` and exits even when
  the main thread is stuck, killing a private demo server first. `--trash` has
  the same watchdog at 30 s.
- **`--trash <abs path>`.** No window. Protected trees: `/Users/home/Code/questo/neocortex`
  plus `protectedPaths` from `<CLAUDE_SWITCH_DIR or ~/.claude-switch>/config.json`;
  a config that exists but cannot be parsed refuses everything. Refuses, by
  string alone and before any filesystem call on the target: a relative path,
  `/`, the home directory, any path with a `.git` component anywhere, and
  anything inside or an ancestor of a protected tree (lexical `.`/`..` folding,
  case-insensitive). Then resolves symlinks in the parent one component at a
  time, refusing before it would look inside a protected tree, re-checks, and
  accepts only targets inside the home directory or `/private/tmp/claude-<uid>`.
  The last component is not followed. Then `FileManager.trashItem`. Prints
  `{"ok":true,"trashedTo":".."}` or `{"ok":false,"error":".."}`.
- **`--version`** prints the bundle version; **`--paths`** prints
  `{"node":..,"nodeResolved":..,"repo":..}`: the Info.plist values and the node
  actually used after the fallback (null when none is usable).

Environment variables (none changes anything when unset):

- `CS_TIMING_FILE=<abs path>`: in normal mode (a launch that finds a running instance exits without activating it), append one JSON line once the
  page reports ready (30 ms polls, 20 s limit, then `"readyMs": null`):
  `{"startedAtEpochMs", "windowShownMs", "serverFoundMs", "serverSpawned",
  "navStartMs", "didFinishMs", "readyMs"}`, milliseconds since the first
  statement of main. A launch that hands over to a running instance writes
  `{"startedAtEpochMs", "handedOverToPid", "readyMs": null}`.
  The line also carries `windowVisible` and `onActiveSpace`: WebKit pauses a
  page whose window is not visible, and a launch that is not activated can land
  off the active Space (measured on 2026-12-20: `onActiveSpace` false, `readyMs`
  null), which a Finder launch, being activated, does not.
- `CS_EXIT_AFTER_READY=1`: quit 500 ms after that line is written.
- `CS_TEST_BLOCK_MAIN=1`: snapshot mode wedges its main thread (watchdog test).
- `CS_TRACE=1`: timestamped trace lines on stderr.
- `CS_OFFSCREEN=alpha|back|frame|none`: snapshot window strategy (experiments
  only; default `alpha`).

## Off-screen rendering, measured

Stub page whose readiness is set inside a second `requestAnimationFrame`,
1180x800, three runs per strategy, 2026-12-19:

| Strategy | Window | `occlusionState.visible` | rAF / ready | Result |
|---|---|---|---|---|
| `none` | created, never ordered in | false | never | timeout |
| `frame` | borderless, ordered in at a frame outside every screen | false | never (fetch and DOM ran) | timeout |
| `back` | borderless, alpha 0, `orderBack` | true | 219-272 ms | PNG correct |
| `alpha` | borderless, alpha 0, ignores mouse, `orderFrontRegardless` on the main screen | true | 216-264 ms | PNG correct |

WebKit stops `requestAnimationFrame` for a window the window server reports
as occluded, and a window outside all screens or not ordered in counts as
occluded. An alpha-0 window counts as visible, paints, and `takeSnapshot`
returns the real pixels. `alpha` is the default because a window ordered to
the back can still be occluded by the owner's other windows; an alpha-0
window at the front cannot, and it shows nothing and takes no clicks. On
2026-12-20 at load ~115 a run went from visible to hidden within 2 s (another
app's window over it, or a Space change), so the snapshot window now sits at
`.statusBar` level on all Spaces (`canJoinAllSpaces`, `fullScreenAuxiliary`)
and is ordered front again whenever it reports occluded while waiting. The
same rule bit the normal mode: launched without activation (direct exec,
`open -g`) the window stayed behind others, was occluded, and the page never
became ready; the window is therefore ordered front with
`orderFrontRegardless` (no activation).

Normal launch, measured with `CS_TIMING_FILE` against the stub (server already
up, direct exec): window on screen 125-141 ms after main, server found 197-212
ms, page ready 404-449 ms. AppKit start (`NSApplication.shared`) costs about
60 ms and the menu bar about 40-60 ms; the menu is therefore built after the
window is shown, and the web view is created on the next run-loop turn.
