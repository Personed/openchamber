import type { JsonObject } from '../shared/json-values.js';

interface ShellResult {
  output?: string;
  exitCode?: number | undefined;
  cancelled?: boolean;
  truncated?: boolean;
}

export const buildShellEndedPayload = (
  sessionID: string,
  shellID: string,
  command: string,
  result: ShellResult,
): JsonObject => {
  const outputText = result.output ?? '';
  const shell: JsonObject = {
    id: shellID,
    command,
    status: result.cancelled ? 'killed' : 'exited',
  };
  if (result.exitCode !== undefined) shell.exit = result.exitCode;
  return {
    sessionID,
    shell,
    output: {
      output: outputText,
      cursor: outputText.length,
      size: outputText.length,
      truncated: Boolean(result.truncated),
    },
  };
};
