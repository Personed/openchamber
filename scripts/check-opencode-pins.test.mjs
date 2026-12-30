import { describe, expect, test } from 'bun:test';
import { checkOpencodePins, readOpencodePins } from './check-opencode-pins.mjs';

const VALID_PINS = {
  workspaceClient: '2.6.7',
  webClient: '2.6.7',
  uiClient: '2.6.7',
  vscodeClient: '2.6.7',
  webPiCodingAgent: '1.12.0',
  vscodePiCodingAgent: '1.12.0',
};

describe('engine and wire-client pins', () => {
  test('workspace client and Pi engine packages pin consistent versions', () => {
    const pins = readOpencodePins();
    const result = checkOpencodePins(pins);
    if (!result.ok) {
      throw new Error(
        `Engine/client pins disagree: ${JSON.stringify(pins)}. Update package.json, packages/web/package.json, packages/ui/package.json, and packages/vscode/package.json together.`,
      );
    }
  });

  test('reports a client or engine version that drifted', () => {
    expect(checkOpencodePins({ ...VALID_PINS, webClient: '2.6.8' }))
      .toMatchObject({ ok: false, reason: 'mismatch' });
    expect(checkOpencodePins({ ...VALID_PINS, vscodePiCodingAgent: '1.12.1' }))
      .toMatchObject({ ok: false, reason: 'mismatch' });
  });

  test('reports a pin it could not read', () => {
    expect(checkOpencodePins({ ...VALID_PINS, webPiCodingAgent: null }))
      .toMatchObject({ ok: false, reason: 'missing', missing: ['webPiCodingAgent'] });
  });
});
