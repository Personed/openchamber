import type fs from 'node:fs/promises';
import type path from 'node:path';
import { constants as fsConstants, type Stats } from 'node:fs';
import crypto, { type BinaryLike } from 'node:crypto';
import { awaitMutation, awaitPhase, operationError } from './network-phase.js';
import { gitCredentialErrorFields as errorFields } from './input-guards.js';
import type { CopiedCheckoutEntry, ExecutionControls, LstatSnapshot } from './network-execution-contracts.js';

const fileIdentity = (stats: Stats) => `${stats.dev}:${stats.ino}`;
export const directoryIdentity = (stats: Stats, birthtimeHolds: boolean) => (birthtimeHolds
  ? `${fileIdentity(stats)}:${stats.birthtimeMs}` : fileIdentity(stats));
const lstatSnapshot = (stats: Stats) => ({
  identity: fileIdentity(stats),
  mode: stats.mode,
  size: stats.size,
  mtimeMs: stats.mtimeMs,
  ctimeMs: stats.ctimeMs,
});
const sameLstat = (stats: Stats, snapshot: LstatSnapshot) => stats
  && fileIdentity(stats) === snapshot.identity
  && stats.mode === snapshot.mode
  && stats.size === snapshot.size
  && stats.mtimeMs === snapshot.mtimeMs
  && stats.ctimeMs === snapshot.ctimeMs;
export const contentDigest = (value: BinaryLike) => crypto.createHash('sha256').update(value).digest('base64url');

export const createCheckoutPublication = (fsImpl: typeof fs, pathImpl: typeof path) => {
  const copyCheckout = async (source: string, destination: string, copiedEntries: CopiedCheckoutEntry[], controls: ExecutionControls, deadline: number, birthtimeHolds: boolean): Promise<void> => {
    const entries = await awaitPhase(() => fsImpl.readdir(source), controls, deadline);
    for (const entry of entries) {
      const sourcePath = pathImpl.join(source, entry);
      const destinationPath = pathImpl.join(destination, entry);
      const sourceStats = await awaitPhase(() => fsImpl.lstat(sourcePath), controls, deadline);
      if (sourceStats.isDirectory()) {
        await awaitMutation(() => fsImpl.mkdir(destinationPath), controls, deadline, async () => {
          copiedEntries.push({ path: destinationPath, kind: 'directory', identity: directoryIdentity(await fsImpl.lstat(destinationPath), birthtimeHolds) });
        });
        await copyCheckout(sourcePath, destinationPath, copiedEntries, controls, deadline, birthtimeHolds);
      } else if (sourceStats.isSymbolicLink()) {
        const link = await awaitPhase(() => fsImpl.readlink(sourcePath), controls, deadline);
        await awaitMutation(() => fsImpl.symlink(link, destinationPath), controls, deadline, async () => {
          copiedEntries.push({ path: destinationPath, kind: 'symlink', snapshot: lstatSnapshot(await fsImpl.lstat(destinationPath)), link });
        });
      } else if (sourceStats.isFile()) {
        await awaitMutation(() => fsImpl.copyFile(sourcePath, destinationPath, fsConstants.COPYFILE_EXCL), controls, deadline, async () => {
          copiedEntries.push({
            path: destinationPath,
            kind: 'file',
            snapshot: lstatSnapshot(await fsImpl.lstat(destinationPath)),
            contentDigest: contentDigest(await fsImpl.readFile(destinationPath)),
          });
        });
      } else {
        throw operationError('CONFLICT', 'Clone checkout contains an unsupported filesystem entry', 409);
      }
    }
  };

  const checkoutMatches = async (quarantined: string, destination: string, destinationIdentity: string | undefined, copiedEntries: CopiedCheckoutEntry[], birthtimeHolds: boolean) => {
    const rootStats = await fsImpl.lstat(quarantined);
    if (!rootStats.isDirectory() || directoryIdentity(rootStats, birthtimeHolds) !== destinationIdentity) return false;
    const expected = new Map(copiedEntries.map((entry) => [pathImpl.relative(destination, entry.path), entry]));
    const inspect = async (directory: string, relativeDirectory = ''): Promise<boolean> => {
      const names = await fsImpl.readdir(directory);
      for (const name of names) {
        const relative = relativeDirectory ? pathImpl.join(relativeDirectory, name) : name;
        const entry = expected.get(relative);
        if (!entry) return false;
        const entryPath = pathImpl.join(directory, name);
        const stats = await fsImpl.lstat(entryPath);
        if (entry.kind === 'directory') {
          if (!stats.isDirectory() || directoryIdentity(stats, birthtimeHolds) !== entry.identity || !await inspect(entryPath, relative)) return false;
        } else if (!sameLstat(stats, entry.snapshot)) {
          return false;
        } else if (entry.kind === 'symlink') {
          if (!stats.isSymbolicLink() || await fsImpl.readlink(entryPath) !== entry.link) return false;
        } else if (!stats.isFile() || contentDigest(await fsImpl.readFile(entryPath)) !== entry.contentDigest) {
          return false;
        }
        expected.delete(relative);
      }
      return true;
    };
    return await inspect(quarantined) && expected.size === 0;
  };

  const quarantineAndClean = async (target: string, operationId: string, matches: (moved: string) => Promise<boolean>) => {
    const quarantine = await fsImpl.mkdtemp(pathImpl.join(
      pathImpl.dirname(target), `.openchamber-quarantine-${operationId}-`,
    ));
    const moved = pathImpl.join(quarantine, 'object');
    try {
      await fsImpl.rename(target, moved);
    } catch (cause) {
      const error = errorFields(cause);
      try { await fsImpl.rm(quarantine, { recursive: true, force: true }); } catch { void 0; }
      if (error?.code === 'ENOENT') return { removed: true, changed: false, failed: false };
      return { removed: false, changed: false, failed: true };
    }
    let owned = false;
    try { owned = await matches(moved); } catch { void 0; }
    if (owned) {
      try {
        await fsImpl.rm(quarantine, { recursive: true, force: true });
        return { removed: true, changed: false, failed: false };
      } catch {
        return { removed: false, changed: false, failed: true };
      }
    }
    try {
      try {
        await fsImpl.lstat(target);
        return { removed: false, changed: true, failed: true };
      } catch (cause) {
        if (errorFields(cause)?.code !== 'ENOENT') return { removed: false, changed: true, failed: true };
      }
      await fsImpl.rename(moved, target);
      await fsImpl.rm(quarantine, { recursive: true, force: true });
      return { removed: false, changed: true, failed: false };
    } catch {
      return { removed: false, changed: true, failed: true };
    }
  };
  return { copyCheckout, checkoutMatches, quarantineAndClean };
};
