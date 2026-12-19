#!/bin/bash
# Builds "Claude Switch.app" from app/ClaudeSwitch.swift.
# usage: app/build.sh <node abs path> <repo abs path> [dest dir, default /Applications]
# Idempotent. Builds in a temp dir, then replaces the bundle at the destination atomically
# (rename, or renamex_np RENAME_SWAP when one exists). Refuses to replace a bundle whose
# CFBundleIdentifier is not local.claude-switch.panel.
set -euo pipefail

BUNDLE_ID="local.claude-switch.panel"
APP_NAME="Claude Switch.app"
die() { echo "build.sh: $*" >&2; exit 1; }

[ $# -ge 2 ] && [ $# -le 3 ] || die "usage: $0 <node abs path> <repo abs path> [dest dir]"
NODE="$1"; REPO="${2%/}"; DEST="${3:-/Applications}"; DEST="${DEST%/}"
case "$NODE" in /*) ;; *) die "node path must be absolute: $NODE" ;; esac
case "$REPO" in /*) ;; *) die "repo path must be absolute: $REPO" ;; esac
case "$DEST" in /*) ;; *) die "dest dir must be absolute: $DEST" ;; esac
[ -x "$NODE" ] || die "node is not executable: $NODE"
[ -f "$REPO/package.json" ] || die "no package.json in $REPO"
[ -f "$REPO/bin/claude-switch.js" ] || die "no bin/claude-switch.js in $REPO"
[ -d "$DEST" ] || die "dest dir does not exist: $DEST"

# A Cellar path (process.execPath) disappears at the next `brew upgrade`: write the
# stable location instead when one resolves to the same file.
NODE_REAL="$(/bin/realpath "$NODE")"
for cand in /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node; do
  if [ -e "$cand" ] && [ "$(/bin/realpath "$cand" 2>/dev/null)" = "$NODE_REAL" ]; then
    NODE="$cand"; break
  fi
done
echo "build.sh: CSNodePath = $NODE"

SRC="$(cd "$(dirname "$0")" && pwd)/ClaudeSwitch.swift"
[ -f "$SRC" ] || die "source not found: $SRC"
VERSION="$("$NODE" -e 'process.stdout.write(String(require(process.argv[1]).version||""))' "$REPO/package.json")"
[[ "$VERSION" =~ ^[0-9A-Za-z.+-]+$ ]] || die "bad version in package.json: '$VERSION'"

FINAL="$DEST/$APP_NAME"
if [ -e "$FINAL" ] || [ -L "$FINAL" ]; then
  [ -L "$FINAL" ] && die "refusing: $FINAL is a symlink"
  OLD_ID="$(plutil -extract CFBundleIdentifier raw -o - "$FINAL/Contents/Info.plist" 2>/dev/null || true)"
  [ "$OLD_ID" = "$BUNDLE_ID" ] || die "refusing to replace $FINAL: its bundle id is '${OLD_ID:-none}', not $BUNDLE_ID"
fi

WORK="$(mktemp -d "${TMPDIR:-/tmp}/claude-switch-build.XXXXXX")"
STAGE=""
cleanup() { rm -rf "$WORK"; [ -n "$STAGE" ] && rm -rf "$STAGE"; return 0; }
trap cleanup EXIT

APP="$WORK/$APP_NAME"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"

cat > "$APP/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>local.claude-switch.panel</string>
  <key>CFBundleName</key><string>Claude Switch</string>
  <key>CFBundleDisplayName</key><string>Claude Switch</string>
  <key>CFBundleExecutable</key><string>ClaudeSwitch</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundleShortVersionString</key><string>0</string>
  <key>CFBundleVersion</key><string>0</string>
  <key>CFBundleDevelopmentRegion</key><string>he</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.utilities</string>
  <key>NSPrincipalClass</key><string>NSApplication</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSSupportsAutomaticTermination</key><false/>
  <key>NSAppTransportSecurity</key>
  <dict><key>NSAllowsLocalNetworking</key><true/></dict>
  <key>CSNodePath</key><string></string>
  <key>CSRepoPath</key><string></string>
</dict>
</plist>
PLIST
PL="$APP/Contents/Info.plist"
plutil -replace CFBundleShortVersionString -string "$VERSION" "$PL"
plutil -replace CFBundleVersion -string "$VERSION" "$PL"
plutil -replace CSNodePath -string "$NODE" "$PL"
plutil -replace CSRepoPath -string "$REPO" "$PL"
plutil -lint -s "$PL" || die "Info.plist does not lint"
printf 'APPL????' > "$APP/Contents/PkgInfo"

BIN="$APP/Contents/MacOS/ClaudeSwitch"
swiftc -O -swift-version 5 -target "$(uname -m)-apple-macos13.0" \
  -framework AppKit -framework WebKit -Xlinker -dead_strip \
  -module-cache-path "$WORK/modcache" -o "$BIN" "$SRC"
strip -x "$BIN" 2>/dev/null || true
rm -rf "$WORK/modcache"

"$BIN" --build-iconset "$WORK/AppIcon.iconset"
iconutil -c icns -o "$APP/Contents/Resources/AppIcon.icns" "$WORK/AppIcon.iconset"

xattr -cr "$APP"
codesign --force --sign - "$APP" >/dev/null 2>&1 || codesign --force --sign - "$APP"
codesign --verify --deep --strict "$APP"

# Stage on the destination volume, then rename into place.
STAGE="$(mktemp -d "$DEST/.claude-switch-stage.XXXXXX")"
ditto "$APP" "$STAGE/$APP_NAME"
if [ -e "$FINAL" ]; then
  # Re-check right before the swap.
  OLD_ID="$(plutil -extract CFBundleIdentifier raw -o - "$FINAL/Contents/Info.plist" 2>/dev/null || true)"
  [ "$OLD_ID" = "$BUNDLE_ID" ] || die "refusing to replace $FINAL: its bundle id is '${OLD_ID:-none}'"
  "$BIN" --build-swap "$STAGE/$APP_NAME" "$FINAL"   # the old bundle is now in $STAGE and is removed
else
  mv "$STAGE/$APP_NAME" "$FINAL"
fi
rm -rf "$STAGE"; STAGE=""

SIZE_KB="$(du -sk "$FINAL" | cut -f1)"
echo "built $FINAL (version $VERSION, ${SIZE_KB} KB)"
