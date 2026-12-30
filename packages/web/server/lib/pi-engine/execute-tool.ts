import { execFile } from 'node:child_process';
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
}

export interface ExecuteToolContext {
  sessionID: string;
  messageID?: string | undefined;
  callID?: string | undefined;
  directory: string;
}

interface ToolsApi {
  [key: string]: ((rawArgs?: JsonValue) => Promise<JsonValue>) | { worktree_list: () => Promise<string[]> };
  opencode?: { worktree_list: () => Promise<string[]> };
}

/* SAFETY: Object.getPrototypeOf(async function () {}).constructor is the built-in AsyncFunction constructor. */
const AsyncFunctionCtor = Object.getPrototypeOf(async function () {
  return undefined;
}).constructor as new (arg: string, body: string) => (tools: ToolsApi) => Promise<JsonValue>;

const listGitWorktrees = async (directory: string): Promise<string[]> => {
  try {
    const { stdout } = await execFileAsync('git', ['worktree', 'list', '--porcelain'], { cwd: directory });
    const out: string[] = [];
    for (const line of stdout.split('\n')) {
      if (line.startsWith('worktree ')) {
        out.push(line.slice('worktree '.length).trim());
      }
    }
    return out;
  } catch {
    return [];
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
      try {
        const payload: ExecuteAgentToolCall = {
          tool: toolName,
          input,
          sessionID: options.context.sessionID,
          contextDirectory: options.context.directory,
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
        return wireResult;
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
      entry.metadata = { count: list.length };
      return list;
    },
  };

  const fn = new AsyncFunctionCtor('tools', options.code);
  const rawOutput = await fn(toolsApi);
  const output = rawOutput === undefined
    ? ''
    : (isString(rawOutput) ? rawOutput : JSON.stringify(rawOutput));
  return {
    output,
    metadata: { toolCalls },
  };
};
