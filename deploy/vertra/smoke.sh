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
test -x node_modules/@opencode/cli-linux-x64-baseline/bin/opencode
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
if (health.openchamberRevision !== process.argv[2] || health.openchamberVersion !== process.argv[1] || !health.isOpenCodeReady || !health.openCodeRunning) process.exit(1);
' "$version" "$revision"
curl -fsS "$base/" -o /dev/null
test "$(curl -sS -o /dev/null -w '%{http_code}' "$base/api/session")" = 401
# The About page must upgrade the CLI used by the real managed server.
cookie="$dir/cookie"
bun -e 'console.log(JSON.stringify({password: process.env.OPENCHAMBER_UI_PASSWORD}))' |
  curl -fsS -c "$cookie" -H 'Content-Type: application/json' --data-binary @- "$base/auth/session" -o /dev/null
before=$(curl -fsS -b "$cookie" "$base/api/opencode/upgrade-status")
target=$(printf '%s' "$before" | node -e '
const status=JSON.parse(require("node:fs").readFileSync(0));
if (!status.upgrade?.supported || !status.currentVersion || !status.latestVersion) process.exit(1);
console.log(status.latestVersion);
')
if printf '%s' "$before" | node -e 'process.exit(JSON.parse(require("node:fs").readFileSync(0)).available ? 0 : 1)'; then
  curl -fsS -b "$cookie" -H 'Content-Type: application/json' -d '{}' "$base/api/opencode/upgrade" |
    node -e 'if (!JSON.parse(require("node:fs").readFileSync(0)).success) process.exit(1)'
  curl -fsS -b "$cookie" -X POST "$base/api/config/reload" -o /dev/null
  for attempt in {1..75}; do
    current=$(curl -fsS -b "$cookie" "$base/api/opencode/version" 2>/dev/null |
      node -e 'try { console.log(JSON.parse(require("node:fs").readFileSync(0)).version || "") } catch {}' || true)
    if [ "$current" = "$target" ]; then break; fi
    sleep 1
  done
  test "$current" = "$target"
  echo "Verified OpenCode upgrade to $target through the web API"
else
  echo "No newer OpenCode version available; managed upgrade capability verified"
fi
backup=$(basename "$VERTRA_HOME"/.project-backups/*.tar.gz)
HOME="$VERTRA_HOME" bun backup.mjs restore "$backup" "$dir/restore"
cmp "$dir/restore/workspaces/fixture/notes" "$VERTRA_HOME/workspaces/fixture/notes"
