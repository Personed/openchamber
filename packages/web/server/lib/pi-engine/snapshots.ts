import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { JsonObject } from '../shared/json-values.js';
import { isRecord, isString } from '../shared/object-guards.js';
import { readConfigLayers } from '../opencode/config-files.js';

const execFileAsync = promisify(execFile);

export const snapshotsEnabled = (directory: string): boolean => {
  try {
    return readConfigLayers(directory).mergedConfig.snapshots !== false;
  } catch {
    return true;
  }
};

const isGitRepo = async (directory: string): Promise<boolean> => {
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: directory });
    return stdout.trim() === 'true';
  } catch {
    return false;
  }
};

const IGNORED_SNAPSHOT_EXCLUDES = [
  'node_modules', '.git', '.next', '.nuxt', '.cache', '.venv', '__pycache__',
  'target', 'coverage', '.turbo', '.parcel-cache',
];
const IGNORED_SNAPSHOT_MAX_FILES = 2_000;
const IGNORED_SNAPSHOT_MAX_FILE_BYTES = 5 * 1024 * 1024;
const IGNORED_SNAPSHOT_MAX_TOTAL_BYTES = 50 * 1024 * 1024;

export const listIgnoredSnapshotFiles = async (directory: string): Promise<string[]> => {
  try {
    const excludes = IGNORED_SNAPSHOT_EXCLUDES.map((dir) => `:(exclude)**/${dir}/**`);
    const { stdout } = await execFileAsync(
      'git',
      ['ls-files', '--others', '--ignored', '--exclude-standard', '-z', '--', '.', ...excludes],
      { cwd: directory, maxBuffer: 64 * 1024 * 1024 },
    );
    const files: string[] = [];
    let total = 0;
    for (const rel of stdout.split('\0')) {
      if (!rel || files.length >= IGNORED_SNAPSHOT_MAX_FILES) continue;
      if (rel.split('/').some((segment) => IGNORED_SNAPSHOT_EXCLUDES.includes(segment))) continue;
      try {
        const stat = fs.lstatSync(path.resolve(directory, rel));
        if (!stat.isFile() || stat.size > IGNORED_SNAPSHOT_MAX_FILE_BYTES) continue;
        total += stat.size;
        if (total > IGNORED_SNAPSHOT_MAX_TOTAL_BYTES) break;
        files.push(rel);
      } catch {
        continue;
      }
    }
    return files;
  } catch {
    return [];
  }
};

export const captureGitTree = async (directory: string): Promise<string | null> => {
  if (!(await isGitRepo(directory))) return null;
  const tmpIdx = path.join(os.tmpdir(), `oc-snap-${crypto.randomUUID()}`);
  const env = { ...process.env, GIT_INDEX_FILE: tmpIdx };
  try {
    await execFileAsync('git', ['read-tree', 'HEAD'], { cwd: directory, env }).catch(() => {});
    await execFileAsync('git', ['add', '-A'], { cwd: directory, env });
    const ignored = await listIgnoredSnapshotFiles(directory);
    for (let i = 0; i < ignored.length; i += 200) {
      await execFileAsync(
        'git',
        ['add', '-f', '--', ...ignored.slice(i, i + 200)],
        { cwd: directory, env },
      ).catch(() => {});
    }
    const { stdout } = await execFileAsync('git', ['write-tree'], { cwd: directory, env });
    const sha = stdout.trim();
    return sha.length >= 40 ? sha : null;
  } catch {
    return null;
  } finally {
    fs.rmSync(tmpIdx, { force: true });
  }
};

export const listChangedFilesBetweenTrees = async (
  directory: string,
  startTree: string,
  endTree: string,
): Promise<string[]> => {
  if (startTree === endTree) return [];
  try {
    const { stdout } = await execFileAsync('git', ['diff-tree', '-r', '-M', '--name-status', startTree, endTree], { cwd: directory });
    const files = new Set<string>();
    for (const line of stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      for (const file of line.split('\t').slice(1)) {
        if (file) files.add(file);
      }
    }
    return Array.from(files);
  } catch {
    return [];
  }
};

export const splitGitPatch = (patch: string): Map<string, string> => {
  const sections = new Map<string, string>();
  if (!patch) return sections;
  for (const section of patch.split(/(?=^diff --git )/m)) {
    if (!section.startsWith('diff --git ')) continue;
    const renameTo = section.match(/^rename to (.+)$/m)?.[1]?.trim();
    const plusPath = section.match(/^\+\+\+ b\/(.+)$/m)?.[1]?.trim();
    const header = section.match(/^diff --git a\/(.+?) b\/(.+)$/m);
    const file = renameTo ?? (plusPath && plusPath !== '/dev/null' ? plusPath : header?.[2]?.trim());
    if (file) sections.set(file, section.endsWith('\n') ? section : `${section}\n`);
  }
  return sections;
};

export const diffGitTrees = async (
  directory: string,
  startTree: string,
  endTree: string,
  context?: number,
): Promise<JsonObject[]> => {
  if (startTree === endTree) return [];
  try {
    const { stdout: statOut } = await execFileAsync(
      'git',
      ['diff-tree', '-r', '-M', '--numstat', startTree, endTree],
      { cwd: directory },
    );
    const { stdout: nameStatusOut } = await execFileAsync(
      'git',
      ['diff-tree', '-r', '-M', '--name-status', startTree, endTree],
      { cwd: directory },
    );
    const statusByFile = new Map<string, 'added' | 'deleted' | 'modified'>();
    for (const line of nameStatusOut.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const parts = line.split('\t');
      const code = parts[0];
      const file = parts.length > 2 ? parts[2] : parts[1];
      if (!file) continue;
      if (code?.startsWith('A')) statusByFile.set(file, 'added');
      else if (code?.startsWith('D')) statusByFile.set(file, 'deleted');
      else statusByFile.set(file, 'modified');
    }

    const contextArgs = context !== undefined && Number.isFinite(context) && context >= 0
      ? [`--unified=${Math.floor(context)}`]
      : [];
    const { stdout: fullPatch } = await execFileAsync(
      'git',
      ['diff', '-M', ...contextArgs, startTree, endTree],
      { cwd: directory, maxBuffer: 64 * 1024 * 1024 },
    ).catch(() => ({ stdout: '' }));
    const patchByFile = splitGitPatch(fullPatch);
    const diffs: JsonObject[] = [];
    for (const line of statOut.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const [addStr, delStr, rawFile] = line.split('\t');
      if (!rawFile) continue;
      const file = rawFile.includes(' => ')
        ? rawFile.replace(/\{[^{}]* => ([^{}]*)\}/, '$1').split(' => ').pop() ?? rawFile
        : rawFile;
      diffs.push({
        file,
        patch: patchByFile.get(file) ?? '',
        additions: Number.parseInt(addStr ?? '0', 10) || 0,
        deletions: Number.parseInt(delStr ?? '0', 10) || 0,
        status: statusByFile.get(file) ?? 'modified',
      });
    }
    return diffs;
  } catch {
    return [];
  }
};

export interface TurnSnapshotRange {
  start: string;
  end?: string;
}

export const resolveTurnSnapshotRange = (
  messages: ReadonlyArray<JsonObject>,
  from?: string,
  to?: string,
): TurnSnapshotRange | null => {
  let startIdx = 0;
  if (from) {
    startIdx = messages.findIndex((m) => m.id === from);
    if (startIdx === -1) return null;
  } else {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]?.type === 'user') {
        startIdx = i;
        break;
      }
    }
  }
  let endIdx = messages.length;
  if (to) {
    const toIdx = messages.findIndex((m) => m.id === to);
    if (toIdx === -1 || toIdx < startIdx) return null;
    endIdx = toIdx + 1;
  } else {
    for (let i = startIdx + 1; i < messages.length; i += 1) {
      if (messages[i]?.type === 'user') {
        endIdx = i;
        break;
      }
    }
  }
  let start: string | undefined;
  let end: string | undefined;
  for (let i = startIdx; i < endIdx; i += 1) {
    const snap = messages[i]?.snapshot;
    if (!isRecord(snap)) continue;
    if (!start && isString(snap.start)) start = snap.start;
    if (isString(snap.end)) end = snap.end;
  }
  if (!start) return null;
  return end ? { start, end } : { start };
};

export const restoreGitTree = async (directory: string, targetTree: string): Promise<string[]> => {
  const currentTree = await captureGitTree(directory);
  if (!currentTree || currentTree === targetTree) return [];
  const changed = await listChangedFilesBetweenTrees(directory, targetTree, currentTree);
  if (changed.length === 0) return [];

  const tmpIdx = path.join(os.tmpdir(), `oc-restore-${crypto.randomUUID()}`);
  const env = { ...process.env, GIT_INDEX_FILE: tmpIdx };
  try {
    await execFileAsync('git', ['read-tree', targetTree], { cwd: directory, env });
    await execFileAsync('git', ['checkout-index', '-a', '-f'], { cwd: directory, env });
    for (const rel of changed) {
      const existsInTarget = await execFileAsync('git', ['cat-file', '-e', `${targetTree}:${rel}`], { cwd: directory })
        .then(() => true)
        .catch(() => false);
      if (!existsInTarget) {
        fs.rmSync(path.resolve(directory, rel), { force: true });
      }
    }
    return changed;
  } catch {
    return [];
  } finally {
    fs.rmSync(tmpIdx, { force: true });
  }
};

export const finalizeStepSnapshot = async (options: {
  directory: string;
  startTree: string | undefined;
  touchedFiles?: ReadonlyArray<string> | undefined;
}): Promise<{ start: string; end: string; files: string[] } | null> => {
  if (!options.startTree) return null;
  const endTree = await captureGitTree(options.directory);
  if (!endTree) return null;
  let files = await listChangedFilesBetweenTrees(options.directory, options.startTree, endTree);
  if (files.length === 0 && options.touchedFiles && options.touchedFiles.length > 0) {
    files = Array.from(new Set(options.touchedFiles.map((f) => (
      path.isAbsolute(f) ? path.relative(options.directory, f) : f
    )).filter((f) => f && !f.startsWith('..'))));
  }
  return { start: options.startTree, end: endTree, files };
};

export interface RevertBranchTarget {
  targetIdx: number;
  startTree: string | undefined;
}

export const findRevertBranchTarget = (
  branch: ReadonlyArray<{ id: string; type: string; customType?: string; data?: unknown }>,
  revertTarget: string,
): RevertBranchTarget => {
  const targetIdx = branch.findIndex(
    (e) => e.id === revertTarget || (e.type === 'custom' && e.customType === 'openchamber-user-meta' && isRecord(e.data) && e.data.id === revertTarget),
  );
  let startTree: string | undefined;
  if (targetIdx >= 0) {
    for (let i = targetIdx; i < branch.length; i += 1) {
      const b = branch[i];
      if (b?.type === 'custom' && b.customType === 'openchamber-assistant-meta' && isRecord(b.data) && isRecord(b.data.snapshot) && isString(b.data.snapshot.start)) {
        startTree = b.data.snapshot.start;
        break;
      }
    }
  }
  return { targetIdx, startTree };
};

