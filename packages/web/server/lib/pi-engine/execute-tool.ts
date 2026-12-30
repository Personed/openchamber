import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { JsonObject, JsonValue } from '../shared/json-values.js';
import { isRecord, isString } from '../shared/object-guards.js';
import { nextEngineId, toJsonObject, toJsonValue } from './contracts.js';

const execFileAsync = promisify(execFile);

export interface ExecuteAgentToolCall {
  tool: string;
  input: JsonObject;
  sessionID: string;
  messageID?: string | undefined;
  callID?: string | undefined;
  contextDirectory?: string | undefined;
  onAccepted?: (() => void) | undefined;
}

export interface ExecuteToolContext {
  sessionID: string;
  messageID?: string | undefined;
  callID?: string | undefined;
  directory: string;
  onProgress?: ((metadata: JsonObject) => void) | undefined;
}

interface WorktreeListResult {
  worktrees: Array<{ directory: string; type: 'root' | 'worktree' }>;
}

interface ToolsApi {
  [key: string]: ((rawArgs?: JsonValue) => Promise<string>) | { worktree_list: () => Promise<WorktreeListResult> };
  opencode?: { worktree_list: () => Promise<WorktreeListResult> };
}

export const EXECUTE_OUTPUT_LIMIT = 50_000;

/* SAFETY: Object.getPrototypeOf(async function () {}).constructor is the built-in AsyncFunction constructor. */
const AsyncFunctionCtor = Object.getPrototypeOf(async function () {
  return undefined;
}).constructor as new (arg: string, body: string) => (tools: ToolsApi) => Promise<JsonValue>;

const listGitWorktrees = async (directory: string): Promise<WorktreeListResult> => {
  try {
    const { stdout } = await execFileAsync('git', ['worktree', 'list', '--porcelain'], { cwd: directory });
    const worktrees: WorktreeListResult['worktrees'] = [];
    for (const line of stdout.split('\n')) {
      if (line.startsWith('worktree ')) {
        worktrees.push({
          directory: line.slice('worktree '.length).trim(),
          type: worktrees.length === 0 ? 'root' : 'worktree',
        });
      }
    }
    return { worktrees };
  } catch {
    return { worktrees: [] };
  }
};

export const runExecuteScript = async (options: {
  code: string;
  toolNames: ReadonlyArray<string>;
  context: ExecuteToolContext;
  executeAgentTool: (payload: ExecuteAgentToolCall) => Promise<object>;
}): Promise<JsonObject> => {
  const toolCalls: JsonObject[] = [];
  const toolsApi: ToolsApi = {};
  const reportProgress = () => {
    options.context.onProgress?.({
      toolCalls: toolCalls.map((entry) => ({ ...entry })),
    });
  };

  for (const toolName of options.toolNames) {
    toolsApi[toolName] = async (rawArgs?: JsonValue) => {
      const rawObj = isRecord(rawArgs) ? toJsonObject(rawArgs) : {};
      const { parameters, ...rest } = rawObj;
      const input = isRecord(parameters) ? { ...rest, ...toJsonObject(parameters) } : rawObj;
      const subCallID = nextEngineId('call');
      const entry: JsonObject = {
        tool: toolName,
        status: 'running',
        input: rawObj,
        metadata: { openchamberCallID: subCallID },
      };
      toolCalls.push(entry);
      reportProgress();
      try {
        const payload: ExecuteAgentToolCall = {
          tool: toolName,
          input,
          sessionID: options.context.sessionID,
          contextDirectory: options.context.directory,
          onAccepted: () => {
            entry.metadata = {
              openchamberCallID: subCallID,
              [toolName]: { accepted: true },
            };
            reportProgress();
          },
        };
        if (isString(options.context.messageID)) payload.messageID = options.context.messageID;
        payload.callID = subCallID;
        const result = await options.executeAgentTool(payload);
        const wireResult = toJsonValue(result);
        const flattened = isRecord(wireResult)
          ? (isRecord(wireResult.data) ? { ...wireResult, ...wireResult.data } : wireResult)
          : wireResult;
        entry.status = 'completed';
        entry.metadata = { openchamberCallID: subCallID, openchamber: flattened };
        return JSON.stringify(wireResult);
      } catch (error) {
        entry.status = 'error';
        entry.metadata = {
          openchamberCallID: subCallID,
          error: error instanceof Error ? error.message : String(error),
        };
        throw error;
      }
    };
  }

  toolsApi.opencode = {
    worktree_list: async () => {
      const entry: JsonObject = { tool: 'opencode_worktree_list', status: 'running', input: {} };
      toolCalls.push(entry);
      const list = await listGitWorktrees(options.context.directory);
      entry.status = 'completed';
      entry.metadata = { count: list.worktrees.length };
      return list;
    },
  };

  const fn = new AsyncFunctionCtor('tools', options.code);
  const rawOutput = await fn(toolsApi);
  const fullOutput = rawOutput === undefined
    ? ''
    : (isString(rawOutput) ? rawOutput : JSON.stringify(rawOutput));
  if (fullOutput.length <= EXECUTE_OUTPUT_LIMIT) {
    return {
      output: fullOutput,
      metadata: { toolCalls },
    };
  }
  const outputDir = path.join(os.tmpdir(), 'openchamber', 'tool-output');
  fs.mkdirSync(outputDir, { recursive: true });
  const outputPath = path.join(outputDir, `${nextEngineId('execute')}.txt`);
  fs.writeFileSync(outputPath, fullOutput);
  return {
    output: fullOutput.slice(0, EXECUTE_OUTPUT_LIMIT),
    metadata: { toolCalls, truncated: true, outputPath },
  };
};
