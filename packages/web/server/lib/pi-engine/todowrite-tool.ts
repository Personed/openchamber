import type { CreateAgentSessionOptions } from '@earendil-works/pi-coding-agent';
import type { JsonObject, JsonValue } from '../shared/json-values.js';
import { asNonEmptyString, isRecord } from '../shared/object-guards.js';
import { toJsonObject, toJsonValue } from './contracts.js';

type CustomToolEntry = NonNullable<CreateAgentSessionOptions['customTools']>[number];

export type TodoStatus = 'pending' | 'in_progress' | 'completed' | 'cancelled';
export type TodoPriority = 'high' | 'medium' | 'low';

export interface SessionTodoItem {
  content: string;
  status: TodoStatus;
  priority: TodoPriority;
}

const STATUSES: TodoStatus[] = ['pending', 'in_progress', 'completed', 'cancelled'];
const PRIORITIES: TodoPriority[] = ['high', 'medium', 'low'];
const MAX_TODOS = 200;

const todosBySession = new Map<string, SessionTodoItem[]>();

export const getSessionTodos = (sessionID: string): SessionTodoItem[] =>
  [...(todosBySession.get(sessionID) ?? [])];

export const parseTodos = (raw: JsonValue | undefined): SessionTodoItem[] => {
  if (!Array.isArray(raw)) throw new Error('todowrite requires a todos array');
  const todos: SessionTodoItem[] = [];
  for (const item of raw.slice(0, MAX_TODOS)) {
    if (!isRecord(item)) throw new Error('todowrite todos must be objects with content and status');
    const content = asNonEmptyString(item.content);
    if (!content) throw new Error('todowrite todo content must be a non-empty string');
    const status = STATUSES.find((candidate) => candidate === item.status) ?? null;
    if (!status) {
      throw new Error(`todowrite todo status must be pending, in_progress, completed, or cancelled: ${String(item.status)}`);
    }
    const priority = PRIORITIES.find((candidate) => candidate === item.priority) ?? 'medium';
    todos.push({ content: content.slice(0, 2000), status, priority });
  }
  return todos;
};

const todowriteParameters = {
  type: 'object',
  properties: {
    todos: {
      type: 'array',
      description: 'The complete updated todo list',
      items: {
        type: 'object',
        properties: {
          content: { type: 'string', description: 'Brief description of the task' },
          status: {
            type: 'string',
            enum: ['pending', 'in_progress', 'completed', 'cancelled'],
            description: 'Current status of the task',
          },
          priority: {
            type: 'string',
            enum: ['high', 'medium', 'low'],
            description: 'Priority level of the task',
          },
        },
        required: ['content', 'status'],
      },
    },
  },
  required: ['todos'],
};

export const createTodoWriteToolDefinition = (sessionID: string): CustomToolEntry => ({
  name: 'todowrite',
  label: 'Update Todos',
  description:
    'Create and maintain a structured task list for the current session. '
    + 'Send the complete list each time; mark exactly one task in_progress while working on it.',
  /* SAFETY: plain JSON schema, as Pi tool parameters require. */
  parameters: todowriteParameters as never,
  execute: async (_toolCallId, params) => {
    const input: JsonObject = isRecord(params) ? toJsonObject(params) : {};
    const todos = parseTodos(input.todos);
    todosBySession.set(sessionID, todos);
    const details: JsonObject = { todos: toJsonValue(todos) };
    return {
      content: [{ type: 'text', text: JSON.stringify(todos, null, 2) }],
      details,
    };
  },
});
