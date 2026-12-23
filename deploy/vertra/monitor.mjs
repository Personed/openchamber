import { homedir } from 'node:os';
import { snapshot } from './backup.mjs';
import { loadTerminalPtyProvider } from './web/build/server/lib/terminal/pty-provider.js';

async function terminalReady() {
  const { spawn } = await loadTerminalPtyProvider();
  const terminal = spawn('/bin/sh', ['-c', 'test -t 0 && printf ready'], {
    name: 'xterm', cols: 80, rows: 24, cwd: '/', env: { PATH: '/usr/bin:/bin' },
  });
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      resolve(false);
      try { terminal.kill(); } catch { /* Already closed. */ }
    }, 5000);
    let output = '';
    terminal.onData((chunk) => { output += chunk; });
    terminal.onExit(({ exitCode }) => {
      clearTimeout(timer);
      resolve(exitCode === 0 && output.includes('ready'));
    });
  });
}

async function openCodeReady() {
  const response = await fetch('http://localhost:' + process.env.PORT + '/health', {
    signal: AbortSignal.timeout(5000), redirect: 'error',
  });
  const health = await response.json();
  return response.ok && health.openCodeRunning === true && health.isOpenCodeReady === true;
}

async function report() {
  const opencode = await openCodeReady().catch(() => false);
  const terminal = await terminalReady().catch(() => false);
  const version = (await import('./package.json')).default.version;
  console.info('[vertra] version=' + version + ' opencode=' + (opencode ? 'ready' : 'unavailable') +
    ' terminal=' + (terminal ? 'ready' : 'unavailable'));
  setTimeout(report, opencode && terminal ? 300_000 : 30_000).unref();
}

async function backup() {
  try {
    const saved = await snapshot(homedir());
    console.info('[vertra] backup=' + (saved ? 'verified' : 'not-due-or-empty'));
  } catch {
    console.warn('[vertra] backup=failed. Check workspace changes, disk space and archive size.');
  }
  setTimeout(backup, 900_000).unref();
}

setTimeout(report, 12_000).unref();
setTimeout(backup, 20_000).unref();
