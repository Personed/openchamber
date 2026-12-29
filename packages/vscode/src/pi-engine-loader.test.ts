import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolvePiEngineEntryPath, startManagedPiEngine } from './pi-engine-loader';
import { probeExternalOpenCode } from './opencode-ready';
import { getOpenCodeUpgradeStatus, type OpenCodeUpgradeManager } from './opencode-upgrade-runtime';

describe('VS Code Pi Engine integration', () => {
  test('starts bundled Pi Engine, passes compatibility probe, and reports bundled upgrade status', async () => {
    const extensionRoot = path.resolve(import.meta.dirname, '..');
    const entryPath = resolvePiEngineEntryPath(extensionRoot);
    assert.ok(
      entryPath.endsWith(path.join('dist', 'pi-engine.mjs'))
        || entryPath.endsWith(path.join('pi-engine', 'server.ts')),
      `Unexpected entryPath: ${entryPath}`,
    );

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-vscode-pi-'));
    const workDir = path.join(tempDir, 'workspace');
    const serverDir = path.join(tempDir, 'server');
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(serverDir, { recursive: true });

    const password = 'test-vscode-pi-password';
    const controller = new AbortController();
    const { instance, version } = await startManagedPiEngine({
      extensionPath: extensionRoot,
      workingDirectory: workDir,
      serverWorkingDirectory: serverDir,
      password,
      signal: controller.signal,
    });

    try {
      const authHeader = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
      const headers = { Authorization: authHeader };

      const infoResponse = await fetch(new URL('/api/info', instance.url), { headers });
      assert.equal(infoResponse.status, 200);
      const info = JSON.parse(await infoResponse.text());
      assert.equal(info.engine, 'pi');
      assert.ok(version.length > 0);

      const probedVersion = await probeExternalOpenCode(instance.url, headers, controller.signal);
      assert.equal(probedVersion, info.version);

      const manager: OpenCodeUpgradeManager = {
        getApiUrl: () => instance.url,
        getOpenCodeAuthHeaders: () => headers,
        getDebugInfo: () => ({ mode: 'managed', cliPath: null }),
        upgradeCli: async () => {
          assert.fail('Bundled Pi engine must not invoke CLI upgrade');
        },
      };

      const upgradeStatus = await getOpenCodeUpgradeStatus(manager);
      assert.deepEqual(upgradeStatus, {
        available: false,
        currentVersion: info.version,
        latestVersion: info.version,
        engine: 'pi',
        upgrade: { supported: false, manager: 'openchamber', reason: 'bundled' },
      });
    } finally {
      await instance.stop();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
