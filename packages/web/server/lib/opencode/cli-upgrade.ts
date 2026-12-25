import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { upgradeVertraOpenCode } from './v2-install.js';

export const runOpenCodeCliUpgrade = (
  launch: { binary: string; args: readonly string[] },
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
) => {
  const env = options.env ?? process.env;
  const vertraBinary = path.join(env.HOME || os.homedir(), '.openchamber-vertra', 'bin', 'opencode');
  if (env.OPENCHAMBER_VERTRA === '1' && process.platform === 'linux' && process.arch === 'x64' && launch.binary === vertraBinary && launch.args.length === 0) {
    return upgradeVertraOpenCode(vertraBinary, { env });
  }
  return new Promise<void>((resolve, reject) => {
    const child = execFile(launch.binary, [...launch.args, 'upgrade'], {
      cwd: options.cwd,
      env: options.env,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    }, (error) => {
      if (error) reject(new Error('OpenCode CLI upgrade failed. Run opencode upgrade in a terminal for details.'));
      else resolve();
    });
    child.stdin?.end();
  });
};
