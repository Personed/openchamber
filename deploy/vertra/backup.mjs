import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, statfs, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, relative, resolve } from 'node:path';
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

async function projectRoots(home) {
  const settings = await readFile(join(home, '.config/openchamber/settings.json'), 'utf8')
    .catch((error) => { if (error.code !== 'ENOENT') throw error; return '{}'; });
  const { projects = [] } = JSON.parse(settings);
  const names = new Set(['workspaces']);
  for (const project of projects) {
    if (typeof project?.path !== 'string') continue;
    const path = resolve(home, project.path.replace(/^~\//, ''));
    const name = relative(home, path);
    if (!name || name.startsWith('.') || name.startsWith('workspaces/')) continue;
    try {
      if (await realpath(path) === path && (await lstat(path)).isDirectory()) names.add(name);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  const roots = [];
  for (const name of [...names].sort()) {
    if (!roots.some((parent) => name.startsWith(parent + '/'))) roots.push(name);
  }
  return roots;
}

export async function snapshot(home, now = Date.now()) {
  const root = join(home, 'workspaces');
  const dir = folder(home);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (!(await lstat(root)).isDirectory() || !(await lstat(dir)).isDirectory()) throw new Error('Invalid workspace');
  const previous = (await readdir(dir)).filter((file) => archive.test(file)).sort().reverse();
  if (previous.length && now - Number(previous[0].slice(0, 13)) < interval) return;
  const roots = await projectRoots(home);
  if (roots.length === 1 && !(await readdir(root)).length) return;
  const { bavail, bsize } = await statfs(dir);
  const budget = Math.min(512 * MiB, bavail * bsize - 256 * MiB);
  if (budget <= 0) throw new Error('Insufficient disk space');
  const temp = join(dir, '.incomplete');
  await rm(temp, { force: true });
  try {
    const hash = createHash('sha256');
    let bytes = 0;
    await tar(['--exclude=node_modules', '-cf', '-', '--', ...roots], home, (stream) =>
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

async function isDirectory(path) {
  try { return (await lstat(path)).isDirectory(); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return false;
  }
}

// Imported projects bind their authorization to a specific checkout. Keep
// recovered history outside that namespace so a fresh import can own it.
async function separateImports(destination) {
  let directory = destination;
  for (const part of ['OpenChamberProjects', 'github']) {
    directory = join(directory, part);
    if (!await isDirectory(directory)) return [];
  }
  const recovered = join(destination, '.recovered-github');
  const projects = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^repo-[1-9]\d*$/.test(entry.name)) continue;
    const source = join(directory, entry.name);
    if (!await isDirectory(join(source, 'checkout'))) continue;
    if (!projects.length) await mkdir(recovered, { mode: 0o700 });
    await rename(source, join(recovered, entry.name));
    projects.push(entry.name);
  }
  return projects.sort();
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
    return await separateImports(destination);
  } catch (error) {
    await rm(destination, { recursive: true, force: true });
    throw error;
  }
}

if (import.meta.main) {
  const [, , command, name, destination] = process.argv;
  if (command !== 'restore' || !destination) throw new Error('Usage: bun backup.mjs restore ARCHIVE NEW_DIRECTORY');
  const projects = await restore(homedir(), name, destination);
  if (projects.length) {
    console.log('GitHub projects recovered under .recovered-github. Import each project again, then review and reapply local changes.');
    for (const project of projects) console.log(join('.recovered-github', project, 'checkout'));
  }
}
