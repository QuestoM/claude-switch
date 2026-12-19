#!/bin/bash
# Standalone test of the macOS app shell (app/ClaudeSwitch.swift, app/build.sh).
# Builds into a temp dir against a stub server and exercises the non-visual modes,
# plus one short normal-mode launch with CS_TIMING_FILE + CS_EXIT_AFTER_READY.
# usage: test/ui-app.sh [node abs path]          exits non-zero on the first failure
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
NODE="${1:-$(command -v node)}"
[ -x "$NODE" ] || { echo "FAIL: node not found"; exit 1; }
T="$(mktemp -d "${TMPDIR:-/tmp}/cs-ui-app-test.XXXXXX")"
PASS=0
STUB_DIRS=()
cleanup() {
  # Stop any stub server this test started (each writes ui.json with its pid).
  for d in ${STUB_DIRS[@]+"${STUB_DIRS[@]}"}; do
    pid="$("$NODE" -e 'try{process.stdout.write(String(require(process.argv[1]).pid))}catch{}' "$d/ui.json" 2>/dev/null)"
    [ -n "$pid" ] && kill "$pid" 2>/dev/null
  done
  pkill -f "$T/repo/bin/claude-switch.js" 2>/dev/null
  rm -rf "$T"; [ -n "${TT:-}" ] && rm -rf "$TT"
}
trap cleanup EXIT
ok()   { PASS=$((PASS + 1)); echo "ok   $*"; }
fail() { echo "FAIL $*"; exit 1; }
jget() { "$NODE" -e 'const o=JSON.parse(process.argv[1]);const v=o[process.argv[2]];process.stdout.write(v===undefined?"undefined":String(v))' "$1" "$2"; }

# --- stub repo: bin/claude-switch.js serving a small RTL Hebrew page ----------
mkdir -p "$T/repo/bin" "$T/dest"
echo '{"name":"stub","version":"9.8.7"}' > "$T/repo/package.json"
cat > "$T/repo/bin/claude-switch.js" <<'STUB'
#!/usr/bin/env node
'use strict';
// Stub of `claude-switch ui --serve [--demo] [--port n]` for testing the app shell.
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const a = process.argv.slice(2);
if (a[0] !== 'ui' || !a.includes('--serve')) { process.stderr.write('stub: only "ui --serve"\n'); process.exit(2); }
const dir = process.env.CLAUDE_SWITCH_DIR;
if (!dir) { process.stderr.write('stub: refuses to run without CLAUDE_SWITCH_DIR\n'); process.exit(3); }
if (fs.existsSync(path.join(dir, 'stub-fail'))) process.exit(7);
const demo = a.includes('--demo');
const pi = a.indexOf('--port'); const wantPort = pi > 0 ? Number(a[pi + 1]) : 0;
const token = crypto.randomBytes(16).toString('hex');
const uiPath = path.join(dir, 'ui.json');
let idle = setTimeout(() => bye(), 60000);
const page = `<!doctype html><html lang="he" dir="rtl"><head><meta charset="utf-8"><title>stub</title>
<style>:root{color-scheme:light dark}body{font:14px -apple-system,sans-serif;margin:24px;background:Canvas;color:CanvasText}
table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #8884;padding:4px 8px;text-align:start}
.bar{height:8px;background:linear-gradient(90deg,#2a7,#e93);border-radius:4px}</style></head><body>
<h1 id="h">פאנל בדיקה</h1><p id="caps"></p><canvas id="c" width="600" height="120"></canvas><table id="t"></table>
<dialog id="d">דיאלוג</dialog><script>
const q=new URLSearchParams(location.search);const t=q.get('t');const screen=q.get('screen')||'accounts';
window.csShow=s=>{document.getElementById('h').textContent='מסך: '+s};window.csRefresh=()=>{document.title='refreshed '+Date.now()};
fetch('/api/ping',{headers:{'x-cs-token':t}}).then(r=>r.json()).then(p=>{
 window.csShow(screen);
 document.getElementById('caps').textContent='שרת '+p.pid+' גרסה '+p.version+(p.demo?' (הדגמה)':'')+' | secure='+isSecureContext+
  ' dialog='+(typeof HTMLDialogElement)+' clipboard='+(navigator.clipboard?typeof navigator.clipboard.writeText:'none')+' dark='+matchMedia('(prefers-color-scheme: dark)').matches;
 let h='<tr><th>חשבון</th><th>שימוש</th><th>מתאפס</th></tr>';
 for(let i=0;i<24;i++)h+='<tr><td>חשבון מספר '+(i+1)+' - netanel'+i+'@example.com</td><td><div class="bar" style="width:'+((i*37)%100)+'%"></div></td><td>בעוד '+(i+2)+' שעות</td></tr>';
 document.getElementById('t').innerHTML=h;
 requestAnimationFrame(()=>{const g=document.getElementById('c').getContext('2d');
  for(let x=0;x<600;x+=3)for(let y=0;y<120;y+=3){g.fillStyle='hsl('+((x*y)%360)+',60%,'+(30+Math.random()*40)+'%)';g.fillRect(x,y,3,3)}
  requestAnimationFrame(()=>{window.__csReady=true})});
});</script></body></html>`;
const srv = http.createServer((req, res) => {
  clearTimeout(idle); idle = setTimeout(() => bye(), 60000);
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/api/ping') {
    if (req.headers['x-cs-token'] !== token) { res.writeHead(401); return res.end('{"ok":false}'); }
    res.writeHead(200, {'content-type': 'application/json'});
    return res.end(JSON.stringify({ok: true, pid: process.pid, version: 'stub', demo}));
  }
  if (u.pathname === '/') {
    // A 'never-ready' marker in the state dir serves a page that never sets __csReady.
    const body = fs.existsSync(path.join(dir, 'never-ready')) ? page.replace('window.__csReady=true', 'void 0') : page;
    res.writeHead(200, {'content-type': 'text/html; charset=utf-8'}); return res.end(body);
  }
  res.writeHead(404); res.end();
});
srv.listen(wantPort || 0, '127.0.0.1', () => {
  const tmp = uiPath + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify({pid: process.pid, port: srv.address().port, token, startedAt: Date.now()}), {mode: 0o600});
  fs.renameSync(tmp, uiPath);
});
const bye = () => { try { if (JSON.parse(fs.readFileSync(uiPath, 'utf8')).pid === process.pid) fs.unlinkSync(uiPath); } catch {} process.exit(0); };
process.on('SIGTERM', bye); process.on('SIGINT', bye); process.on('exit', () => {});
STUB

# --- build -------------------------------------------------------------------
t0=$(date +%s)
out="$("$ROOT/app/build.sh" "$NODE" "$T/repo" "$T/dest" 2>&1)" || fail "build: $out"
echo "     build: $(( $(date +%s) - t0 )) s; $out"
APP="$T/dest/Claude Switch.app"
BIN="$APP/Contents/MacOS/ClaudeSwitch"
[ -x "$BIN" ] && ok "bundle built" || fail "no executable in bundle"
[ "$(plutil -extract CFBundleIdentifier raw -o - "$APP/Contents/Info.plist")" = "local.claude-switch.panel" ] && ok "bundle id" || fail "bundle id"
[ "$(plutil -extract NSAppTransportSecurity.NSAllowsLocalNetworking raw -o - "$APP/Contents/Info.plist")" = "true" ] && ok "ATS local networking" || fail "ATS"
[ -s "$APP/Contents/Resources/AppIcon.icns" ] && ok "icon present" || fail "icon"
codesign --verify --deep --strict "$APP" 2>&1 && ok "codesign --verify --deep --strict" || fail "codesign verify"

out="$("$ROOT/app/build.sh" "$NODE" "$T/repo" "$T/dest" 2>&1)" || fail "rebuild: $out"
codesign --verify --deep --strict "$APP" && [ -z "$(ls -A "$T/dest" | grep -v '^Claude Switch.app$')" ] \
  && ok "rebuild replaces the bundle, leaves no stage dir" || fail "rebuild left: $(ls -A "$T/dest")"

mkdir -p "$T/foreign/Claude Switch.app/Contents"
plutil -create xml1 "$T/foreign/Claude Switch.app/Contents/Info.plist"
plutil -insert CFBundleIdentifier -string com.example.other "$T/foreign/Claude Switch.app/Contents/Info.plist"
if "$ROOT/app/build.sh" "$NODE" "$T/repo" "$T/foreign" >/dev/null 2>&1; then fail "build overwrote a foreign bundle"; fi
[ "$(plutil -extract CFBundleIdentifier raw -o - "$T/foreign/Claude Switch.app/Contents/Info.plist")" = "com.example.other" ] \
  && ok "refuses to replace a bundle with another id" || fail "foreign bundle changed"

# --- node path: stable location in the plist, runtime fallback -----------------
STABLE_MATCH=""; FIRST_STABLE=""
REAL_NODE="$(/bin/realpath "$NODE")"
for c in /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node; do
  [ -z "$FIRST_STABLE" ] && [ -x "$c" ] && FIRST_STABLE="$c"
  [ -z "$STABLE_MATCH" ] && [ -e "$c" ] && [ "$(/bin/realpath "$c")" = "$REAL_NODE" ] && STABLE_MATCH="$c"
done
if [ -n "$STABLE_MATCH" ] && [ "$REAL_NODE" != "$STABLE_MATCH" ]; then
  mkdir -p "$T/cellar"
  out="$("$ROOT/app/build.sh" "$REAL_NODE" "$T/repo" "$T/cellar" 2>&1)" || fail "cellar build: $out"
  got="$(plutil -extract CSNodePath raw -o - "$T/cellar/Claude Switch.app/Contents/Info.plist")"
  [ "$got" = "$STABLE_MATCH" ] && ok "build with $REAL_NODE writes CSNodePath=$got" || fail "CSNodePath=$got for $REAL_NODE"
else
  echo "     (skipped Cellar-path build: $NODE resolves to no stable location other than itself)"
fi
if [ -n "$FIRST_STABLE" ]; then
  # The real failure: a node path valid at build time, gone after `brew upgrade`.
  mkdir -p "$T/bogus"; ditto "$APP" "$T/bogus/Claude Switch.app"
  BOGUS="/opt/homebrew/Cellar/node/0.0.0-removed/bin/node"
  plutil -replace CSNodePath -string "$BOGUS" "$T/bogus/Claude Switch.app/Contents/Info.plist"
  codesign --force --sign - "$T/bogus/Claude Switch.app" 2>/dev/null
  BB="$T/bogus/Claude Switch.app/Contents/MacOS/ClaudeSwitch"
  p="$("$BB" --paths)"
  [ "$(jget "$p" node)" = "$BOGUS" ] && [ "$(jget "$p" nodeResolved)" = "$FIRST_STABLE" ] \
    && ok "--paths reports the fallback for a vanished CSNodePath: $p" || fail "--paths with bogus node: $p"
  BCSD="$T/csdir-bogus"; mkdir -p "$BCSD"; STUB_DIRS+=("$BCSD")
  r="$(CLAUDE_SWITCH_DIR="$BCSD" "$BB" --snapshot "$T/bogus.png" --width 800 --height 600 2>>"$T/stderr.log")"; rc=$?
  [ $rc -eq 0 ] && [ "$(jget "$r" ok)" = "true" ] && ok "the server starts through the fallback node: $r" || fail "bogus-node snapshot: rc=$rc $r"
else
  echo "     (skipped fallback test: no node at any stable location)"
fi

# --- --version, --paths ------------------------------------------------------
[ "$("$BIN" --version)" = "9.8.7" ] && ok "--version = package.json version" || fail "--version: $("$BIN" --version)"
p="$("$BIN" --paths)"
[ "$(jget "$p" node)" = "$NODE" ] && [ "$(jget "$p" nodeResolved)" = "$NODE" ] && [ "$(jget "$p" repo)" = "$T/repo" ] && ok "--paths $p" || fail "--paths: $p"

# --- --trash -----------------------------------------------------------------
# Targets must be under $HOME or /private/tmp/claude-<uid>; the test's own files live in TT.
UROOT="/private/tmp/claude-$(id -u)"; mkdir -p "$UROOT"
TT="$(mktemp -d "$UROOT/cs-ui-app-trash.XXXXXX")"
TCS="$T/trash-cs"; mkdir -p "$TCS"   # state dir with no config.json
name="cs-ui-app-trash-$$-$RANDOM.txt"
echo x > "$TT/$name"
r="$(CLAUDE_SWITCH_DIR="$TCS" "$BIN" --trash "$TT/$name")"; rc=$?
to="$(jget "$r" trashedTo)"
if [ $rc -eq 0 ] && [ "$(jget "$r" ok)" = "true" ] && [ ! -e "$TT/$name" ] && [ -e "$to" ]; then ok "--trash moved it: $r"; else fail "--trash: rc=$rc $r"; fi
case "$(basename "$to")" in "$name"|"${name%.txt}"*.txt) rm -f "$to" ;; *) echo "     (left $to in the Trash: name differs)";; esac

refuse() {  # refuse <label> <path> <expected substring>   (state dir: $RCS, default $TCS)
  local r rc; r="$(CLAUDE_SWITCH_DIR="${RCS:-$TCS}" "$BIN" --trash "$2")"; rc=$?
  if [ $rc -ne 0 ] && [ "$(jget "$r" ok)" = "false" ] && [[ "$r" == *"$3"* ]]; then ok "--trash refuses $1: $r"; else fail "--trash $1: rc=$rc $r"; fi
}
refuse "a relative path" "some/relative/file" "not an absolute path"
refuse "/" "/" "root"
refuse "/./ (normalised to /)" "/./" "root"
refuse "a path under neocortex that does not exist" "/Users/home/Code/questo/neocortex/cs-test-does-not-exist-$RANDOM" "protected"
refuse "neocortex itself" "/Users/home/Code/questo/neocortex" "protected"
refuse "neocortex via .. and odd case" "/Users/home/Code/questo/x/../NEOCORTEX/y" "protected"
refuse "an ancestor of neocortex" "/Users/home/Code/questo" "ancestor"
refuse "the home directory" "$HOME" "home"
mkdir -p "$TT/repo2/.git/objects"; echo x > "$TT/repo2/.git/objects/obj"
refuse "a .git directory" "$TT/repo2/.git" ".git"
refuse "a .git component in the middle" "$TT/repo2/.git/objects" ".git"
refuse "a file deep inside .git" "$TT/repo2/.git/objects/obj" ".git"
[ -f "$TT/repo2/.git/objects/obj" ] && ok ".git tree still there" || fail ".git content removed"
refuse "a missing file" "$TT/nope-$RANDOM" "no such"
refuse "a path under /usr" "/usr/bin/true" "not inside"
echo x > "$T/outside.txt"
refuse "a file outside home and /private/tmp/claude-<uid>" "$T/outside.txt" "not inside"
[ -f "$T/outside.txt" ] && ok "outside file still there" || fail "outside file removed"

# protectedPaths from <state dir>/config.json
FREE="cs-ui-app-free-$$-$RANDOM.txt"
PCS="$T/prot-cs"; mkdir -p "$PCS" "$TT/prot/sub"; echo x > "$TT/prot/sub/keep"; echo x > "$TT/$FREE"
ln -s "$TT/prot" "$TT/link-to-prot"
printf '{"protectedPaths":["%s"]}\n' "$TT/prot" > "$PCS/config.json"
RCS="$PCS" refuse "inside a configured protected path" "$TT/prot/sub/keep" "protected"
RCS="$PCS" refuse "a configured protected path that does not exist below" "$TT/prot/none-$RANDOM" "protected"
RCS="$PCS" refuse "an ancestor of a configured protected path" "$TT" "ancestor"
RCS="$PCS" refuse "a symlinked parent leading into a protected path" "$TT/link-to-prot/sub/keep" "protected"
[ -f "$TT/prot/sub/keep" ] && ok "protected file still there" || fail "protected file removed"
BCS="$T/badcfg-cs"; mkdir -p "$BCS"; echo '{"protectedPaths": [' > "$BCS/config.json"
RCS="$BCS" refuse "everything when config.json cannot be parsed" "$TT/$FREE" "config.json לא נקרא"
[ -f "$TT/$FREE" ] && ok "file still there after the unparsable-config refusal" || fail "$FREE removed"
r="$(CLAUDE_SWITCH_DIR="$PCS" "$BIN" --trash "$TT/$FREE")"; to="$(jget "$r" trashedTo)"
[ "$(jget "$r" ok)" = "true" ] && ok "a file beside the protected dir is still trashed: $r" || fail "$FREE: $r"
case "$(basename "$to")" in "$FREE"|"${FREE%.txt}"*.txt) [ -e "$to" ] && rm -f "$to" ;; esac
rm -rf "$TT"

# --- --snapshot against the stub ---------------------------------------------
CSD="$T/csdir"; mkdir -p "$CSD"; STUB_DIRS+=("$CSD")
png="$T/shot.png"
r="$(CLAUDE_SWITCH_DIR="$CSD" "$BIN" --snapshot "$png" --width 1000 --height 700 --timeout 15000 2>>"$T/stderr.log")"; rc=$?
[ $rc -eq 0 ] && [ "$(jget "$r" ok)" = "true" ] || fail "--snapshot (spawning the stub): rc=$rc $r"
size=$(stat -f %z "$png"); w=$(sips -g pixelWidth "$png" | awk '/pixelWidth/{print $2}')
[ "$size" -gt 20480 ] && [ "$w" = "1000" ] && ok "--snapshot spawned the server: $r ($size bytes, pixelWidth $w)" \
  || fail "png: $size bytes, width $w"
pid1="$(jget "$(cat "$CSD/ui.json")" pid)"

png2="$T/shot2.png"
r="$(CLAUDE_SWITCH_DIR="$CSD" "$BIN" --snapshot "$png2" --screen sessions --light --width 900 --height 600 --scale 2 2>>"$T/stderr.log")"; rc=$?
w=$(sips -g pixelWidth "$png2" 2>/dev/null | awk '/pixelWidth/{print $2}')
[ $rc -eq 0 ] && [ "$w" = "1800" ] && [ "$(jget "$(cat "$CSD/ui.json")" pid)" = "$pid1" ] \
  && ok "--snapshot reused the live server (pid $pid1), --scale 2 gives $w px: $r" || fail "warm snapshot: rc=$rc w=$w $r"

r="$("$BIN" --snapshot "$T/demo.png" --demo --width 800 --height 600 2>>"$T/stderr.log")"; rc=$?
w=$(sips -g pixelWidth "$T/demo.png" 2>/dev/null | awk '/pixelWidth/{print $2}')
sleep 0.2
left="$(pgrep -f "$T/repo/bin/claude-switch.js ui --serve --demo" || true)"
[ $rc -eq 0 ] && [ "$w" = "800" ] && [ -z "$left" ] && ok "--snapshot --demo ran a private server and stopped it: $r" \
  || fail "demo snapshot: rc=$rc w=$w left=$left $r"

BAD="$T/csdir-bad"; mkdir -p "$BAD"; touch "$BAD/stub-fail"
r="$(CLAUDE_SWITCH_DIR="$BAD" "$BIN" --snapshot "$T/bad.png" --timeout 3000 2>>"$T/stderr.log")"; rc=$?
[ $rc -eq 1 ] && [ "$(jget "$r" ok)" = "false" ] && [ ! -e "$T/bad.png" ] && ok "--snapshot reports a server that cannot start: $r" \
  || fail "bad server: rc=$rc $r"
NR="$T/csdir-never"; mkdir -p "$NR"; touch "$NR/never-ready"; STUB_DIRS+=("$NR")
ms() { perl -MTime::HiRes=time -e 'printf "%d", time*1000'; }
t1=$(ms)
r="$(CLAUDE_SWITCH_DIR="$NR" "$BIN" --snapshot "$T/never.png" --timeout 2000 2>>"$T/stderr.log")"; rc=$?
el=$(( $(ms) - t1 ))
[ $rc -ne 0 ] && [ "$(jget "$r" ok)" = "false" ] && [ "$el" -lt 15000 ] && [ ! -e "$T/never.png" ] \
  && ok "--snapshot --timeout 2000 on a page that is never ready exits $rc after $el ms: $r" || fail "never-ready: rc=$rc ${el} ms $r"
t1=$(ms)
r="$(CS_TEST_BLOCK_MAIN=1 "$BIN" --snapshot "$T/wd.png" --demo --timeout 2000 2>>"$T/stderr.log")"; rc=$?
el=$(( $(ms) - t1 ))
sleep 0.3; left="$(pgrep -f "$T/repo/bin/claude-switch.js ui --serve --demo" || true)"
[ $rc -eq 1 ] && [[ "$r" == *"watchdog: snapshot did not finish"* ]] && [ "$el" -lt 15000 ] && [ -z "$left" ] \
  && ok "watchdog ends a run whose main thread is stuck after $el ms and kills its demo server: $r" || fail "watchdog: rc=$rc ${el} ms left=$left $r"
r="$("$BIN" --snapshot "$T/x.png" --screen nosuch 2>>"$T/stderr.log")"; rc=$?
[ $rc -eq 1 ] && [ "$(jget "$r" ok)" = "false" ] && ok "--snapshot rejects a bad --screen: $r" || fail "bad screen: $r"

# --- normal mode: one timing line, then exit ---------------------------------
TF="$T/timing.jsonl"
CLAUDE_SWITCH_DIR="$CSD" CS_TIMING_FILE="$TF" CS_EXIT_AFTER_READY=1 "$BIN" >/dev/null 2>&1 &
apid=$!
for _ in $(seq 1 200); do kill -0 $apid 2>/dev/null || break; sleep 0.1; done
if kill -0 $apid 2>/dev/null; then kill $apid; fail "normal mode did not exit within 20 s"; fi
line="$(tail -1 "$TF" 2>/dev/null)"
if [[ "$line" == *handedOverToPid* ]]; then
  echo "     (skipped: another regular Claude Switch instance is running: $line)"
elif [[ "$line" == *'"readyMs":null'* && "$line" == *'"windowVisible":false'* ]]; then
  # Not a shell defect: an unactivated window off the active Space (or covered) is paused by WebKit.
  [[ "$line" == *'"didFinishMs":'[0-9]* ]] && ok "normal mode loaded the page and exited; ready not measurable, window not visible on this desktop: $line" \
    || fail "timing line: $line"
else
  "$NODE" -e '
    const o = JSON.parse(process.argv[1]);
    for (const k of ["startedAtEpochMs","windowShownMs","serverFoundMs","navStartMs","didFinishMs","readyMs"])
      if (typeof o[k] !== "number") { console.error("not a number: " + k); process.exit(1); }
    if (o.serverSpawned !== false) { console.error("expected the live stub to be reused"); process.exit(1); }
    if (!(o.windowShownMs <= o.serverFoundMs && o.serverFoundMs <= o.navStartMs && o.navStartMs <= o.didFinishMs && o.didFinishMs <= o.readyMs)) { console.error("order"); process.exit(1); }
  ' "$line" && [ "$(wc -l < "$TF" | tr -d ' ')" = "1" ] && ok "normal mode wrote one timing line and exited: $line" || fail "timing line: $line"
fi

echo "PASS: $PASS checks"
