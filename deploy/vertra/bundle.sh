#!/bin/bash
# Build the complete deployment tree from an isolated runtime directory.
set -euo pipefail
runtime=$(realpath "$1")
out=$(realpath -m "$2")
mkdir -p "$out/deploy/production"
cp deploy/vertra/{install,launch}.sh "$out/deploy/production/"
test ! -e "$runtime/node_modules"
tar -czf "$out/deploy/production/openchamber.tar.gz" -C "$runtime" .
cd "$out"
node --input-type=module - "$runtime" <<'JS'
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
const runtime = process.argv[2];
const { version } = JSON.parse(readFileSync(runtime + '/package.json', 'utf8'));
const revision = readFileSync(runtime + '/source', 'utf8').trim();
if (!/^[0-9a-f]{40}$/.test(revision)) throw new Error('Missing source revision');
const archiveSha256 = createHash('sha256').update(readFileSync('deploy/production/openchamber.tar.gz')).digest('hex');
writeFileSync('package.json', JSON.stringify({ name: 'openchamber-release', private: true, version, revision, archiveSha256 }, null, 2) + '\n');
JS
