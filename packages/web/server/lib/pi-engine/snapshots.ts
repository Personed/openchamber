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

export const captureGitTree = async (directory: string): Promise<string | null> => {
  if (!(await isGitRepo(directory))) return null;
  const tmpIdx = path.join(os.tmpdir(), `oc-snap-${crypto.randomUUID()}`);
  const env = { ...process.env, GIT_INDEX_FILE: tmpIdx };
  try {
    await execFileAsync('git', ['read-tree', 'HEAD'], { cwd: directory, env }).catch(() => {});
    await execFileAsync('git', ['add', '-A'], { cwd: directory, env });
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
    const { stdout } = await execFileAsync('git', ['diff-tree', '-r', '--name-only', startTree, endTree], { cwd: directory });
    return stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  } catch {
    return [];
  }
};

export const diffGitTrees = async (
  directory: string,
  startTree: string,
  endTree: string,
): Promise<JsonObject[]> => {
  if (startTree === endTree) return [];
  try {
    const { stdout: statOut } = await execFileAsync(
      'git',
      ['diff-tree', '-r', '--numstat', startTree, endTree],
      { cwd: directory },
    );
    const { stdout: nameStatusOut } = await execFileAsync(
      'git',
      ['diff-tree', '-r', '--name-status', startTree, endTree],
      { cwd: directory },
    );
    const statusByFile = new Map<string, 'added' | 'deleted' | 'modified'>();
    for (const line of nameStatusOut.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const [code, file] = line.split('\t');
      if (!file) continue;
      if (code?.startsWith('A')) statusByFile.set(file, 'added');
      else if (code?.startsWith('D')) statusByFile.set(file, 'deleted');
      else statusByFile.set(file, 'modified');
    }

    const diffs: JsonObject[] = [];
    for (const line of statOut.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const [addStr, delStr, file] = line.split('\t');
      if (!file) continue;
      let patch = '';
      try {
        const { stdout: patchOut } = await execFileAsync(
          'git',
          ['diff', startTree, endTree, '--', file],
          { cwd: directory },
        );
        patch = patchOut;
      } catch {
        patch = '';
      }
      diffs.push({
        file,
        patch,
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

