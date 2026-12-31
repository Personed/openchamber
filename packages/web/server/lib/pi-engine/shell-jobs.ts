import { spawn, type ChildProcess } from 'node:child_process';
import type { Request, Response } from '../shared/http-contracts.js';
import type { JsonObject } from '../shared/json-values.js';
import { asNonEmptyString, isRecord } from '../shared/object-guards.js';
import { nextEngineId } from './contracts.js';
import type { PiEventHub } from './events.js';

export interface ShellJob {
  id: string;
  status: 'running' | 'exited' | 'timeout' | 'killed';
  command: string;
  cwd: string;
  directory: string;
  shell: string;
  file: string;
  pid?: number | undefined;
  exit?: number | undefined;
  signal?: string | undefined;
  output: string;
  sessionID?: string | undefined;
  callID?: string | undefined;
  background?: boolean | undefined;
  time: {
    started: number;
    completed?: number | undefined;
  };
  child?: ChildProcess | undefined;
  onBackground?: (() => void) | undefined;
}

export interface ToolShellOutcome {
  shellID: string;
  output: string;
  exitCode: number | null;
  killed: boolean;
  backgrounded: boolean;
}

const jobToWireInfo = (job: ShellJob): JsonObject => {
  const metadata: JsonObject = {};
  if (job.sessionID) metadata.sessionID = job.sessionID;
  if (job.callID) metadata.callID = job.callID;
  const info: JsonObject = {
    id: job.id,
    status: job.status,
    command: job.command,
    cwd: job.cwd,
    shell: job.shell,
    file: job.file,
    metadata,
    time: job.time,
  };
  if (job.pid !== undefined) info.pid = job.pid;
  if (job.exit !== undefined) info.exit = job.exit;
  if (job.signal !== undefined) info.signal = job.signal;
  if (job.sessionID) info.sessionID = job.sessionID;
  if (job.callID) info.callID = job.callID;
  if (job.background) info.background = true;
  return info;
};

export class ShellJobsRuntime {
  private readonly jobs = new Map<string, ShellJob>();
  private readonly events: PiEventHub;

  constructor(events: PiEventHub) {
    this.events = events;
  }

  startDetachedJob(options: {
    command: string;
    cwd: string;
    directory: string;
    sessionID?: string | undefined;
    callID?: string | undefined;
    background?: boolean | undefined;
  }): ShellJob {
    const id = nextEngineId('sh');
    const shellBin = process.env.SHELL || '/bin/bash';
    const child = spawn(shellBin, ['-lc', options.command], {
      cwd: options.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    const job: ShellJob = {
      id,
      status: 'running',
      command: options.command,
      cwd: options.cwd,
      directory: options.directory,
      shell: shellBin,
      file: '',
      pid: child.pid,
      output: '',
      sessionID: options.sessionID,
      callID: options.callID,
      background: options.background,
      time: { started: Date.now() },
      child,
    };
    child.stdout?.on('data', (chunk: Buffer) => {
      job.output += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      job.output += chunk.toString('utf8');
    });
    child.on('exit', (code, sig) => {
      if (job.status === 'running') job.status = 'exited';
      if (code !== null) job.exit = code;
      if (sig) job.signal = sig;
      job.time.completed = Date.now();
      this.events.emit('shell.exited', { id, status: job.status, exit: job.exit }, { directory: job.directory });
    });
    this.jobs.set(id, job);
    this.events.emit('shell.created', { info: jobToWireInfo(job) }, { directory: job.directory });
    return job;
  }

  runToolShell(options: {
    command: string;
    cwd: string;
    directory: string;
    sessionID: string;
    callID: string;
    background?: boolean | undefined;
    signal?: AbortSignal | undefined;
    onStart?: ((shellID: string) => void) | undefined;
  }): Promise<ToolShellOutcome> {
    const job = this.startDetachedJob({
      command: options.command,
      cwd: options.cwd,
      directory: options.directory,
      sessionID: options.sessionID,
      callID: options.callID,
      background: options.background,
    });
    options.onStart?.(job.id);

    if (options.background) {
      return Promise.resolve({
        shellID: job.id,
        output: job.output,
        exitCode: null,
        killed: false,
        backgrounded: true,
      });
    }

    return new Promise<ToolShellOutcome>((resolve) => {
      let settled = false;
      const finish = (outcome: ToolShellOutcome) => {
        if (settled) return;
        settled = true;
        job.onBackground = undefined;
        options.signal?.removeEventListener('abort', onAbort);
        resolve(outcome);
      };
      const onAbort = () => {
        this.killJob(job.id);
        finish({
          shellID: job.id,
          output: job.output,
          exitCode: job.exit ?? null,
          killed: true,
          backgrounded: false,
        });
      };
      job.onBackground = () => {
        job.background = true;
        finish({
          shellID: job.id,
          output: job.output,
          exitCode: null,
          killed: false,
          backgrounded: true,
        });
      };
      if (options.signal?.aborted) {
        onAbort();
        return;
      }
      options.signal?.addEventListener('abort', onAbort, { once: true });
      job.child?.once('exit', (code) => {
        finish({
          shellID: job.id,
          output: job.output,
          exitCode: code,
          killed: job.status === 'killed',
          backgrounded: false,
        });
      });
    });
  }

  backgroundSession(sessionID: string): boolean {
    let moved = false;
    for (const job of this.jobs.values()) {
      if (job.sessionID === sessionID && job.status === 'running' && job.onBackground) {
        job.onBackground();
        moved = true;
      }
    }
    return moved;
  }

  killJob(id: string): boolean {
    const job = this.jobs.get(id);
    if (!job || job.status !== 'running') return false;
    job.status = 'killed';
    job.time.completed = Date.now();
    try {
      if (job.pid && process.platform !== 'win32') {
        process.kill(-job.pid, 'SIGTERM');
      } else {
        job.child?.kill('SIGTERM');
      }
    } catch {
      job.child?.kill('SIGTERM');
    }
    this.events.emit('shell.exited', { id: job.id, status: 'killed' }, { directory: job.directory });
    return true;
  }

  handleRequest(req: Request, res: Response, pathname: string, directory: string, location: JsonObject): boolean {
    if (pathname === '/api/shell') {
      if (req.method === 'GET') {
        res.json({ location, data: Array.from(this.jobs.values()).map((j) => jobToWireInfo(j)) });
        return true;
      }
      if (req.method === 'POST') {
        const body = isRecord(req.body) ? req.body : {};
        const command = asNonEmptyString(body.command);
        if (!command) {
          res.status(400).json({ error: 'command is required' });
          return true;
        }
        const job = this.startDetachedJob({ command, cwd: directory, directory });
        res.json({ location, data: jobToWireInfo(job) });
        return true;
      }
    }

    const shellOutputMatch = pathname.match(/^\/api\/shell\/([^/]+)\/output$/);
    if (req.method === 'GET' && shellOutputMatch) {
      const job = this.jobs.get(decodeURIComponent(shellOutputMatch[1] ?? ''));
      if (!job) {
        res.status(404).json({ error: 'Shell job not found' });
        return true;
      }
      const rawCursor = Number(req.query?.cursor ?? 0);
      const cursor = Number.isFinite(rawCursor) && rawCursor > 0 ? Math.min(rawCursor, job.output.length) : 0;
      const slice = job.output.slice(cursor);
      res.json({
        location,
        data: {
          output: slice,
          cursor: cursor + slice.length,
          size: job.output.length,
          truncated: false,
        },
      });
      return true;
    }

    const shellIdMatch = pathname.match(/^\/api\/shell\/([^/]+)$/);
    if (shellIdMatch) {
      const id = decodeURIComponent(shellIdMatch[1] ?? '');
      const job = this.jobs.get(id);
      if (!job) {
        res.status(404).json({ error: 'Shell job not found' });
        return true;
      }
      if (req.method === 'GET') {
        res.json({ location, data: jobToWireInfo(job) });
        return true;
      }
      if (req.method === 'DELETE') {
        this.killJob(id);
        this.jobs.delete(id);
        this.events.emit('shell.deleted', { id }, { directory });
        res.status(204).end();
        return true;
      }
    }

    if (req.method === 'GET' && pathname === '/api/experimental/job') {
      const statusFilter = asNonEmptyString(req.query?.status);
      const list = Array.from(this.jobs.values())
        .filter((j) => !statusFilter || j.status === statusFilter)
        .map((j) => ({ id: j.id, status: j.status, command: j.command, sessionID: j.sessionID }));
      res.json({ location, data: list });
      return true;
    }

    const jobCancelMatch = pathname.match(/^\/api\/experimental\/job\/([^/]+)\/cancel$/);
    if (req.method === 'POST' && jobCancelMatch) {
      const id = decodeURIComponent(jobCancelMatch[1] ?? '');
      this.killJob(id);
      res.status(204).end();
      return true;
    }

    return false;
  }

  dispose(): void {
    for (const id of Array.from(this.jobs.keys())) {
      this.killJob(id);
    }
    this.jobs.clear();
  }
}
