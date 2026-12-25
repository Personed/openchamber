#!/bin/sh
set -eu
cd "$(dirname "$0")"
: "${OPENCHAMBER_UI_PASSWORD:?Set the private UI password in Vertra}"
: "${PORT:?Missing service port}"
export HOME="${VERTRA_HOME:-/app/openchamber-home}"
export XDG_CONFIG_HOME="$HOME/.config" XDG_DATA_HOME="$HOME/.local/share"
export XDG_STATE_HOME="$HOME/.local/state" XDG_CACHE_HOME="$HOME/.cache"
export OPENCHAMBER_VERTRA=1
# Keep the native CLI in the persistent home, outside the replaceable release slots.
opencode_dir="$HOME/.openchamber-vertra/bin"
mkdir -p "$opencode_dir"
export OPENCODE_BINARY="$opencode_dir/opencode"
if [ ! -x "$OPENCODE_BINARY" ]; then
  seed=$(mktemp "$opencode_dir/.seed.XXXXXX")
  trap 'rm -f "$seed"' EXIT HUP INT TERM
  cp "$PWD/node_modules/@opencode/cli-linux-x64-baseline/bin/opencode" "$seed"
  chmod 755 "$seed"
  mv -f "$seed" "$OPENCODE_BINARY"
  trap - EXIT HUP INT TERM
fi
export PATH="$opencode_dir:$PATH"
mkdir -p "$HOME/workspaces"
exec bun --preload "$PWD/monitor.mjs" "$PWD/web/build/bin/cli.js" serve --foreground --lan --port "$PORT"
