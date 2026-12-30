import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VITEST_CLI = 'node_modules/vitest/vitest.mjs';

export const testCommands = (names) => [[VITEST_CLI, 'run', ...names]];

const listFiles = (root, relative = '') => {
  const results = [];
  const dir = relative ? path.join(root, relative) : root;
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist' || entry.name === 'build') continue;
      results.push(...listFiles(root, rel));
    } else if (entry.isFile()) {
      results.push(rel);
    }
  }
  return results;
};

export const unmatchedNames = (names, files = listFiles(webRoot).map((file) => path.join(webRoot, file))) => {
  const normalized = files.map((file) => file.split(path.sep).join('/'));
  const unmatched = [];
  let skipNext = false;
  for (const name of names) {
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (name === '-t' || name === '--testNamePattern') {
      skipNext = true;
      continue;
    }
    if (name.startsWith('-')) continue;
    const stripped = name.replace(/^packages\/web\//, '').replace(/\/+$/, '');
    const prefix = `packages/web/${stripped}`;
    const matched = normalized.some((file) => (
      file === prefix
      || file.endsWith(`/${stripped}`)
      || file.includes(`/${stripped}/`)
      || file.includes(`/${stripped}.`)
      || file.endsWith(stripped)
    ));
    if (!matched) unmatched.push(name);
  }
  return unmatched;
};

const run = () => {
  const names = process.argv.slice(2);
  for (const args of testCommands(names)) {
    const result = spawnSync(process.execPath, args, { cwd: webRoot, stdio: 'inherit' });
    if (result.status !== 0) {
      process.exitCode = result.status ?? 1;
      return;
    }
  }
  const missing = unmatchedNames(names);
  if (missing.length > 0) {
    console.warn(`No matching test files for: ${missing.join(', ')}`);
  }
};

if (path.resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  run();
}
