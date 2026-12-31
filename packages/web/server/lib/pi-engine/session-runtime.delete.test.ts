import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, test } from 'vitest';

import { startPiEngineServer } from './index.js';

describe('deleting a Pi session', () => {
  test('does not wait forever for a wedged turn to abort', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'pi-delete-'));
    const engine = await startPiEngineServer({
      defaultDirectory: directory,
      agentDir: join(directory, 'agent'),
      inMemorySessions: true,
    });
    try {
      engine.sessions.deps.abortTimeoutMs = 20;
      const record = await engine.sessions.createSession({ directory, title: 'Terminal session' });
      const live = await engine.sessions.ensureLiveSession(record);
      let disposed = false;
      live.busy = true;
      live.session.abort = () => new Promise<void>(() => undefined);
      live.session.dispose = () => { disposed = true; };

      const started = Date.now();
      await engine.sessions.deleteSession(record);

      expect(Date.now() - started).toBeLessThan(2_000);
      expect(disposed).toBe(true);
      expect(engine.sessions.getRecord(record.id)).toBeUndefined();
      expect(engine.sessions.getInbox(record.id)).toEqual([]);
    } finally {
      await engine.stop();
    }
  });
});
