import { afterAll, expect, test } from 'bun:test';
import { directoryEnvironment } from './test-support/directoryEnvironment';

const home = '/home/user';
const chatsRoot = `${home}/.config/openchamber/chats`;
// The host root answers 503 until it is available, and runtimeFetch retries
// a 503 GET through a restart window (750ms + 1.5s + 3s) before the store
// sees the failure. Fake timers would never advance that window while the
// test awaits the resolution, so run on real timers and accelerate the
// retry delays instead.
const environment = directoryEnvironment({ home, vscode: true, fakeTimers: false });
const realSetTimeout = globalThis.setTimeout;
Object.defineProperty(globalThis, 'setTimeout', { value: (handler: () => void, delay?: number, ...args: unknown[]) =>
  realSetTimeout(handler, delay === 750 || delay === 1500 || delay === 3000 ? 0 : delay, ...args) });
afterAll(() => { globalThis.setTimeout = realSetTimeout; });
let rootAvailable = false;
let allowMkdir = false;
const allocations: string[] = [];
environment.respond(async (url, init) => {
  if (url.pathname === '/api/fs/home') return rootAvailable
    ? Response.json({ home, chatsRoot })
    : Response.json({}, { status: 503 });
  if (url.pathname === '/api/fs/mkdir') {
    const { path } = JSON.parse(String(init?.body));
    allocations.push(path);
    return allowMkdir ? Response.json({ success: true }) : Response.json({ error: 'Read-only filesystem' }, { status: 403 });
  }
  if (url.pathname === '/api/location' || url.pathname === '/api/session') return Response.json({}, { status: 503 });
  throw new Error(`Unexpected request: ${url}`);
});

test('an empty VS Code window waits for the host root and never bootstraps the home', async () => {
  const { useDirectoryStore, ensureHomeDirectoryResolved } = await import('./useDirectoryStore');
  const { opencodeClient } = await import('@/lib/opencode/client');
  await ensureHomeDirectoryResolved();
  expect(useDirectoryStore.getState()).toMatchObject({ currentDirectory: '', isHomeReady: false });
  expect(opencodeClient.getDirectory()).toBeUndefined();
  rootAvailable = true;
  await ensureHomeDirectoryResolved();
  expect(useDirectoryStore.getState()).toMatchObject({ currentDirectory: '', isHomeReady: false });
  expect(opencodeClient.getDirectory()).toBeUndefined();
  expect(allocations).toEqual([chatsRoot]);
  allowMkdir = true;
  await ensureHomeDirectoryResolved();
  expect(useDirectoryStore.getState()).toMatchObject({ currentDirectory: chatsRoot, isHomeReady: true });
  expect(opencodeClient.getDirectory()).toBe(chatsRoot);
  expect(allocations).toEqual([chatsRoot, chatsRoot]);
  await environment.settle();
});
