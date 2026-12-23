import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, readdir, rename, rm, statfs, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';

const archive = /^(\d{13})-([a-f0-9]{64})\.tar\.gz$/;
const MiB = 1024 ** 2;
const interval = 6 * 3600_000;
const folder = (home) => join(home, '.project-backups');

async function tar(args, cwd, consume) {
  const child = spawn('tar', args, {
    cwd, env: { PATH: process.env.PATH }, stdio: ['ignore', consume ? 'pipe' : 'ignore', 'ignore'],
  });
  const exit = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => code === 0 ? resolve() : reject(new Error('Project archive failed')));
  });
  try {
    await Promise.all([exit, consume?.(child.stdout)]);
  } catch (error) {
    child.kill();
    throw error;
  }
}

export async function snapshot(home, now = Date.now()) {
  const root = join(home, 'workspaces');
  const dir = folder(home);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (!(await lstat(root)).isDirectory() || !(await lstat(dir)).isDirectory()) throw new Error('Invalid workspace');
  const previous = (await readdir(dir)).filter((file) => archive.test(file)).sort().reverse();
  if (previous.length && now - Number(previous[0].slice(0, 13)) < interval) return;
  if (!(await readdir(root)).length) return;
  const { bavail, bsize } = await statfs(dir);
  const budget = Math.min(512 * MiB, bavail * bsize - 256 * MiB);
  if (budget <= 0) throw new Error('Insufficient disk space');
  const temp = join(dir, '.incomplete');
  await rm(temp, { force: true });
  try {
    const hash = createHash('sha256');
    let bytes = 0;
    await tar(['--exclude=node_modules', '-cf', '-', '.'], root, (stream) =>
      pipeline(stream, createGzip({ level: 3 }), async function* (chunks) {
        for await (const chunk of chunks) {
          bytes += chunk.length;
          if (bytes > budget) throw new Error('Backup size limit exceeded');
          hash.update(chunk);
          yield chunk;
        }
      }, createWriteStream(temp, { flags: 'wx', mode: 0o600 })));
    await tar(['-tzf', temp], home);
    const name = now + '-' + hash.digest('hex') + '.tar.gz';
    await rename(temp, join(dir, name));
    for (const old of previous.slice(2)) await unlink(join(dir, old));
    return name;
  } finally {
    await rm(temp, { force: true });
  }
}

export async function restore(home, name, destination) {
  const match = archive.exec(name);
  if (!match) throw new Error('Invalid backup name');
  const file = join(folder(home), name);
  if (!(await lstat(file)).isFile()) throw new Error('Invalid archive');
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  if (hash.digest('hex') !== match[2]) throw new Error('Checksum mismatch');
  await mkdir(destination, { mode: 0o700 });
  try {
    await tar(['-xzf', file, '--no-same-owner'], destination);
  } catch (error) {
    await rm(destination, { recursive: true, force: true });
    throw error;
  }
}

if (import.meta.main) {
  const [, , command, name, destination] = process.argv;
  if (command !== 'restore' || !destination) throw new Error('Usage: bun backup.mjs restore ARCHIVE NEW_DIRECTORY');
  await restore(homedir(), name, destination);
}
