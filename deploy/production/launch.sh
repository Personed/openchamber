#!/bin/sh
set -eu
cd "$(dirname "$0")"
slot=$(cat active)
case "$slot" in runtime-a|runtime-b) ;; *) exit 1 ;; esac
cd "./$slot"
OPENCHAMBER_VERTRA_REVISION=$(cat source)
export OPENCHAMBER_VERTRA_REVISION
export PATH="${VERTRA_HOME:-/app/openchamber-home}/.opencode/bin:$PATH"
exec sh ./start.sh
