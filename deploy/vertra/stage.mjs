// Prepare an isolated production workspace from GitHub's web and SDK builds.
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const target = process.argv[2];
const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
const release = read('deploy/vertra/package.json');
for (const name of release.workspaces) {
  const source = 'packages/' + name;
  const output = join(target, name);
  const { devDependencies, scripts, ...manifest } = read(source + '/package.json');
  mkdirSync(output, { recursive: true });
  writeFileSync(join(output, 'package.json'), JSON.stringify({ ...manifest, version: release.version }, null, 2));
  if (process.argv[3] === '--manifests') continue;
  const assets = name === 'sdk' ? ['dist', 'scripts'] : ['dist', 'public', 'bin/cli.js', 'build/server', 'build/bin'];
  for (const asset of assets) cpSync(join(source, asset), join(output, asset), { recursive: true });
}
for (const file of ['package.json', 'bun.lock', 'backup.mjs', 'monitor.mjs', 'start.sh']) {
  cpSync('deploy/vertra/' + file, join(target, file));
}
