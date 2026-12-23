#!/bin/bash
set -euo pipefail
grep -qx 'MEMORY=2048' vertracloud.config
url=$(grep -oE 'https://raw[.]githubusercontent[.]com/Personed/openchamber/[0-9a-f]{40}/openchamber.tar.gz' vertracloud.config)
digest=$(grep -oE '[0-9a-f]{64}  openchamber.tar.gz' vertracloud.config)
temp=$(mktemp -d)
trap 'rm -rf "$temp"' EXIT
curl -fsSL --retry 3 "$url" -o "$temp/openchamber.tar.gz"
(cd "$temp" && echo "$digest" | sha256sum -c - && tar -xzf openchamber.tar.gz)
source=$(cat "$temp/source")
[[ $source =~ ^[0-9a-f]{40}$ ]]
git merge-base --is-ancestor "$source" HEAD
git diff --exit-code "$source" HEAD -- . ':!vertracloud.config' ':!deploy/vertra/README.md'
smoke="$PWD/deploy/vertra/smoke.sh"
cd "$temp"
bun install --production --frozen-lockfile
bash "$smoke"
