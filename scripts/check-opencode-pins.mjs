#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const readJson = (relativePath) => JSON.parse(readFileSync(path.join(ROOT, relativePath), 'utf8'));

export const readOpencodePins = (root = ROOT) => {
  const read = (relativePath) => JSON.parse(readFileSync(path.join(root, relativePath), 'utf8'));
  const rootPackage = read('package.json');
  const webPackage = read('packages/web/package.json');
  const uiPackage = read('packages/ui/package.json');
  const vscodePackage = read('packages/vscode/package.json');
  return {
    workspaceClient: rootPackage.dependencies?.['@opencode/client'] ?? null,
    webClient: webPackage.dependencies?.['@opencode/client'] ?? null,
    uiClient: uiPackage.dependencies?.['@opencode/client'] ?? null,
    vscodeClient: vscodePackage.dependencies?.['@opencode/client'] ?? null,
    webPiCodingAgent: webPackage.dependencies?.['@earendil-works/pi-coding-agent'] ?? null,
    vscodePiCodingAgent: vscodePackage.dependencies?.['@earendil-works/pi-coding-agent'] ?? null,
  };
};

const checkGroup = (pins, keys) => {
  const values = keys.map((key) => pins[key]);
  const missing = keys.filter((key) => !pins[key]);
  if (missing.length > 0) {
    return { ok: false, reason: 'missing', missing, pins };
  }
  const unique = new Set(values);
  if (unique.size !== 1) {
    return { ok: false, reason: 'mismatch', pins };
  }
  return { ok: true, version: values[0], pins };
};

export const checkOpencodePins = (pins) => {
  const clientCheck = checkGroup(pins, ['workspaceClient', 'webClient', 'uiClient', 'vscodeClient']);
  if (!clientCheck.ok) return clientCheck;
  const piCheck = checkGroup(pins, ['webPiCodingAgent', 'vscodePiCodingAgent']);
  if (!piCheck.ok) return piCheck;
  return {
    ok: true,
    version: clientCheck.version,
    piVersion: piCheck.version,
    pins,
  };
};

const isDirectExecution = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectExecution) {
  const rootPkg = readJson('package.json');
  const result = checkOpencodePins(readOpencodePins());
  if (!result.ok) {
    console.error(`Engine/client dependency pin check failed (${result.reason}): ${JSON.stringify(result.pins)}`);
    console.error('Update package.json, packages/web/package.json, packages/ui/package.json, and packages/vscode/package.json together.');
    process.exit(1);
  }
  if (!rootPkg.dependencies?.['@opencode/schema']) {
    console.error('Missing @opencode/schema in root package.json');
    process.exit(1);
  }
  console.log(`OpenCode wire client ${result.version} and Pi engine ${result.piVersion} pinned consistently.`);
}
