#!/bin/sh
# Run in the deployment branch, never in the persistent OpenChamber home.
set -eu
cd "$(dirname "$0")"
expected=$(bun -p 'require("../../package.json").archiveSha256')
actual=$(sha256sum openchamber.tar.gz)
test "${actual%% *}" = "$expected"

# Only replace the inactive slot. An interrupted install cannot select it.
slot=runtime-a
if [ -f active ]; then
  case "$(cat active)" in
    runtime-a) slot=runtime-b ;;
    runtime-b) ;;
    *) echo 'Invalid runtime slot' >&2; exit 1 ;;
  esac
fi
rm -rf "./$slot"
mkdir "./$slot"
tar -xzf openchamber.tar.gz -C "./$slot"
test "$(cat "$slot/source")" = "$(bun -p 'require("../../package.json").revision')"
test -s "$slot/start.sh"
(
  cd "./$slot"
  test "$(bun -p 'require("./package.json").version')" = "$(bun -p 'require("../../../package.json").version')"
  bun install --production --frozen-lockfile
  test -x node_modules/@opencode/cli-linux-x64-baseline/bin/opencode
)
printf '%s\n' "$slot" > active.next
mv -f active.next active
