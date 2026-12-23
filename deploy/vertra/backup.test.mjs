import { afterEach, expect, test } from 'bun:test';
import { appendFile, mkdir, mkdtemp, readFile, readdir, readlink, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { restore, snapshot } from './backup.mjs';

const home = await mkdtemp(join(tmpdir(), 'vertra-projects-'));
const root = join(home, 'workspaces');
const backups = join(home, '.project-backups');
const restored = join(home, 'recovered');
afterEach(() => rm(home, { recursive: true, force: true }));

test('recovers edits and git history to a fresh directory and preserves the last three complete copies', async () => {
  await mkdir(root);
  expect(await snapshot(home)).toBeUndefined();
  await mkdir(join(root, 'project one/.git'), { recursive: true });
  await mkdir(join(root, 'node_modules'));
  await writeFile(join(root, 'project one/.git/HEAD'), 'ref: refs/heads/main');
  await symlink('project one', join(root, 'link'));
  const now = Date.now();
  const saved = [];
  for (let i = 0; i < 4; i++) {
    await writeFile(join(root, 'project one/ação'), String(i));
    const at = now + i * 6 * 3600_000;
    saved.push(await snapshot(home, at));
    expect(await snapshot(home, at + 1000)).toBeUndefined();
  }
  expect((await readdir(backups)).sort()).toEqual(saved.slice(1));
  expect((await stat(join(backups, saved[1]))).mode & 0o077).toBe(0);
  await restore(home, saved[1], restored);
  expect(await readFile(join(restored, 'project one/ação'), 'utf8')).toBe('1');
  expect(await readFile(join(restored, 'project one/.git/HEAD'), 'utf8')).toBe('ref: refs/heads/main');
  expect(await readlink(join(restored, 'link'))).toBe('project one');
  expect(await readdir(restored)).not.toContain('node_modules');
  await expect(restore(home, saved[1], root)).rejects.toThrow();
  expect(await readFile(join(root, 'project one/ação'), 'utf8')).toBe('3');
  await appendFile(join(backups, saved[2]), 'corrupt');
  await expect(restore(home, saved[2], join(home, 'other'))).rejects.toThrow('Checksum');
  await expect(restore(home, '../' + saved[1], restored)).rejects.toThrow('Invalid');
});
