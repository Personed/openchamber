import * as fs from 'fs';
import * as path from 'path';
import { pathToFileURL } from 'url';

export interface VsCodePiEngineInstance {
  readonly port: number;
  readonly url: string;
  stop: () => Promise<void>;
}

interface VsCodePiEngineStartOptions {
  defaultDirectory: string;
  agentDir?: string;
  host?: string;
  port?: number;
  password?: string;
}

interface VsCodePiEngineModule {
  PI_CODING_AGENT_VERSION?: string;
  startPiEngineServer: (options: VsCodePiEngineStartOptions) => Promise<VsCodePiEngineInstance>;
}

const dynamicEsmImport = (specifier: string): Promise<VsCodePiEngineModule> => {
  const importer = new Function('specifier', 'return import(specifier);');
  return importer(specifier);
};

export function resolvePiEngineEntryPath(extensionPath: string): string {
  const candidates = [
    path.join(extensionPath, 'dist', 'pi-engine.mjs'),
    path.resolve(__dirname, '..', 'dist', 'pi-engine.mjs'),
    path.resolve(__dirname, '..', '..', 'web', 'server', 'lib', 'pi-engine', 'server.js'),
    path.resolve(__dirname, '..', '..', 'web', 'server', 'lib', 'pi-engine', 'server.ts'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[0];
}

async function loadPiEngineModule(extensionPath: string): Promise<VsCodePiEngineModule> {
  const entry = resolvePiEngineEntryPath(extensionPath);
  if (!fs.existsSync(entry)) {
    throw new Error(`Bundled Pi engine not found at ${entry}`);
  }
  return dynamicEsmImport(pathToFileURL(entry).href);
}

export async function startManagedPiEngine(options: {
  extensionPath: string;
  workingDirectory: string;
  serverWorkingDirectory: string;
  password: string;
  signal: AbortSignal;
}): Promise<{ instance: VsCodePiEngineInstance; version: string }> {
  const piModule = await loadPiEngineModule(options.extensionPath);
  options.signal.throwIfAborted();
  const agentDir = path.join(options.serverWorkingDirectory, 'pi-agent');
  fs.mkdirSync(agentDir, { recursive: true });
  const instance = await piModule.startPiEngineServer({
    defaultDirectory: options.workingDirectory,
    agentDir,
    host: '127.0.0.1',
    port: 0,
    password: options.password,
  });
  if (options.signal.aborted) {
    await instance.stop().catch(() => {});
    throw new DOMException('Aborted', 'AbortError');
  }
  return { instance, version: piModule.PI_CODING_AGENT_VERSION ?? '1.12.0' };
}
