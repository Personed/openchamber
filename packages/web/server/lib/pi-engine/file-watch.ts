import fs from 'node:fs';
import path from 'node:path';
import type { Request, Response } from '../shared/http-contracts.js';
import { asNonEmptyString, isRecord } from '../shared/object-guards.js';
import type { PiEventHub } from './events.js';

export class PiFileWatchRuntime {
  private readonly watchers = new Map<string, fs.FSWatcher>();
  private readonly events: PiEventHub;

  constructor(events: PiEventHub) {
    this.events = events;
  }

  handleRequest(req: Request, res: Response, pathname: string, directory: string): boolean {
    if (
      req.method === 'POST'
      && (pathname === '/api/experimental/file/watch' || pathname === '/api/experimental/fs/watch' || pathname === '/api/file/watch')
    ) {
      const body = isRecord(req.body) ? req.body : {};
      const rawPath = asNonEmptyString(body.path) ?? asNonEmptyString(req.query?.path);
      if (!rawPath) {
        res.status(400).json({ error: 'path is required' });
        return true;
      }
      const target = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(directory, rawPath);
      const key = `${directory}\0${target}`;
      if (!this.watchers.has(key) && fs.existsSync(target)) {
        try {
          const dir = path.dirname(target);
          const base = path.basename(target);
          const watcher = fs.watch(dir, (_eventType, filename) => {
            if (!filename || filename.toString() === base) {
              this.events.emit('filesystem.changed', { file: target }, { directory });
            }
          });
          watcher.on('error', () => {
            this.watchers.delete(key);
          });
          this.watchers.set(key, watcher);
        } catch {
          void 0;
        }
      }
      res.status(204).end();
      return true;
    }

    if (
      (req.method === 'POST' || req.method === 'DELETE')
      && (pathname === '/api/experimental/file/unwatch' || pathname === '/api/experimental/fs/watch' || pathname === '/api/file/unwatch')
    ) {
      const body = isRecord(req.body) ? req.body : {};
      const rawPath = asNonEmptyString(body.path) ?? asNonEmptyString(req.query?.path);
      if (rawPath) {
        const target = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(directory, rawPath);
        const key = `${directory}\0${target}`;
        const watcher = this.watchers.get(key);
        if (watcher) {
          watcher.close();
          this.watchers.delete(key);
        }
      }
      res.status(204).end();
      return true;
    }

    return false;
  }

  dispose(): void {
    for (const watcher of this.watchers.values()) {
      watcher.close();
    }
    this.watchers.clear();
  }
}
