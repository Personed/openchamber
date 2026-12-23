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
  await mkdir(join(home, '.config/openchamber'), { recursive: true });
  await mkdir(join(home, 'clone'));
  await writeFile(join(home, 'clone/source'), 'main');
  await symlink(join(home, '.config'), join(home, 'alias'));
  const projects = ['clone', 'workspaces/project one', '.config', 'alias', '../outside', '.', '.project-backups']
    .map((path) => ({ path: join(home, path) }));
  await writeFile(join(home, '.config/openchamber/settings.json'), JSON.stringify({ projects }));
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
  expect((await readdir(restored)).sort()).toEqual(['clone', 'workspaces']);
  expect(await readFile(join(restored, 'clone/source'), 'utf8')).toBe('main');
  const recovered = join(restored, 'workspaces');
  expect(await readFile(join(recovered, 'project one/ação'), 'utf8')).toBe('1');
  expect(await readFile(join(recovered, 'project one/.git/HEAD'), 'utf8')).toBe('ref: refs/heads/main');
  expect(await readlink(join(recovered, 'link'))).toBe('project one');
  expect(await readdir(recovered)).not.toContain('node_modules');
  await expect(restore(home, saved[1], root)).rejects.toThrow();
  expect(await readFile(join(root, 'project one/ação'), 'utf8')).toBe('3');
  await appendFile(join(backups, saved[2]), 'corrupt');
  await expect(restore(home, saved[2], join(home, 'other'))).rejects.toThrow('Checksum');
  await expect(restore(home, '../' + saved[1], restored)).rejects.toThrow('Invalid');
});
