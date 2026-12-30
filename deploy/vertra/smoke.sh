#!/bin/bash
# Exercise a freshly unpacked release with an empty profile.
set -euo pipefail
dir=$(mktemp -d)
export VERTRA_HOME="$dir/home" PORT=18545
export OPENCHAMBER_UI_PASSWORD="$(openssl rand -hex 24)"
mkdir -p "$VERTRA_HOME/workspaces/fixture"
echo "local changes" > "$VERTRA_HOME/workspaces/fixture/notes"
root=$PWD
version=$(node -p "require('./package.json').version")
revision=$(node -p "require('./package.json').revision")
sh deploy/production/install.sh
cd "deploy/production/$(cat deploy/production/active)"
test -d web/node_modules/@earendil-works/pi-coding-agent
test -s web/dist/mobile.html
test -s sdk/dist/index.js
sh "$root/deploy/production/launch.sh" > "$dir/log" 2>&1 &
server=$!
cleanup() {
  grep -a '^\[vertra\]' "$dir/log" || true
  kill "$server" 2>/dev/null || true
  wait "$server" || true
  rm -rf "$dir"
}
trap cleanup EXIT
for attempt in {1..75}; do
  kill -0 "$server"
  if grep -aq 'opencode=ready terminal=ready' "$dir/log" && grep -aq 'backup=verified' "$dir/log"; then break; fi
  sleep 1
done
grep -aq 'opencode=ready terminal=ready' "$dir/log"
grep -aq 'backup=verified' "$dir/log"
base="http://localhost:$PORT"
curl -fsS "$base/health" | node -e '
const health = JSON.parse(require("node:fs").readFileSync(0));
if (health.engine !== "pi" || health.openchamberRevision !== process.argv[2] || health.openchamberVersion !== process.argv[1] || !health.isOpenCodeReady || !health.openCodeRunning) process.exit(1);
' "$version" "$revision"
curl -fsS "$base/" -o /dev/null
test "$(curl -sS -o /dev/null -w '%{http_code}' "$base/api/session")" = 401
cookie="$dir/cookie"
bun -e 'console.log(JSON.stringify({password: process.env.OPENCHAMBER_UI_PASSWORD}))' |
  curl -fsS -c "$cookie" -H 'Content-Type: application/json' --data-binary @- "$base/auth/session" -o /dev/null
curl -fsS -b "$cookie" "$base/api/opencode/compatibility" | node -e '
const compat = JSON.parse(require("node:fs").readFileSync(0));
if (compat.state !== "compatible" || compat.installation !== "bundled" || compat.canInstall !== false) process.exit(1);
'
curl -fsS -b "$cookie" "$base/api/opencode/upgrade-status" | node -e '
const status = JSON.parse(require("node:fs").readFileSync(0));
if (status.engine !== "pi" || status.upgrade?.supported !== false || status.upgrade?.reason !== "bundled" || !status.currentVersion) process.exit(1);
'
echo "Verified built-in Pi engine health, compatibility, and bundled upgrade status"
backup=$(basename "$VERTRA_HOME"/.project-backups/*.tar.gz)
HOME="$VERTRA_HOME" bun backup.mjs restore "$backup" "$dir/restore"
cmp "$dir/restore/workspaces/fixture/notes" "$VERTRA_HOME/workspaces/fixture/notes"
