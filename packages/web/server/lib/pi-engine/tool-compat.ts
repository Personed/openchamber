import {
  createBashToolDefinition,
  createEditToolDefinition,
  createFindToolDefinition,
  type CreateAgentSessionOptions,
} from '@earendil-works/pi-coding-agent';
import { isRecord, isString } from '../shared/object-guards.js';

type CustomToolEntry = NonNullable<CreateAgentSessionOptions['customTools']>[number];

const buildCompatEditTool = (cwd: string): CustomToolEntry => {
  const baseEdit = createEditToolDefinition(cwd);
  const baseSchema = isRecord(baseEdit.parameters) ? baseEdit.parameters : {};
  const baseProps = isRecord(baseSchema.properties) ? baseSchema.properties : {};
  const compatParameters = {
    ...baseSchema,
    required: ['path'],
    properties: {
      ...baseProps,
      oldString: { type: 'string', description: 'Exact text to replace (single-edit alias).' },
      newString: { type: 'string', description: 'Replacement text (single-edit alias).' },
      oldText: { type: 'string', description: 'Exact text to replace (single-edit alias).' },
      newText: { type: 'string', description: 'Replacement text (single-edit alias).' },
    },
  };

  return {
    name: baseEdit.name,
    label: baseEdit.label,
    description: baseEdit.description,
    /* SAFETY: compatParameters extends baseEdit.parameters JSON schema with optional legacy string aliases. */
    parameters: compatParameters as typeof baseEdit.parameters,
    execute: (toolCallId, params, signal, onUpdate, ctx) => {
      if (isRecord(params) && !Array.isArray(params.edits) && isString(params.path)) {
        const oldVal = isString(params.oldString)
          ? params.oldString
          : (isString(params.oldText) ? params.oldText : undefined);
        const newVal = isString(params.newString)
          ? params.newString
          : (isString(params.newText) ? params.newText : undefined);
        if (oldVal !== undefined && newVal !== undefined) {
          return baseEdit.execute(
            toolCallId,
            { path: params.path, edits: [{ oldText: oldVal, newText: newVal }] },
            signal,
            onUpdate,
            ctx,
          );
        }
      }
      return baseEdit.execute(toolCallId, params, signal, onUpdate, ctx);
    },
  };
};

const aliasHeadlessTool = (
  name: string,
  base: ReturnType<typeof createBashToolDefinition> | ReturnType<typeof createFindToolDefinition>,
): CustomToolEntry => ({
  name,
  label: base.label,
  description: base.description,
  parameters: base.parameters,
  execute: (toolCallId, params, signal, onUpdate, ctx) =>
    /* SAFETY: params is validated by Pi's tool runner against base.parameters before execute is called. */
    base.execute(toolCallId, params as never, signal, onUpdate, ctx),
});

export const createPiCompatTools = (cwd: string): NonNullable<CreateAgentSessionOptions['customTools']> => [
  buildCompatEditTool(cwd),
  aliasHeadlessTool('shell', createBashToolDefinition(cwd)),
  aliasHeadlessTool('glob', createFindToolDefinition(cwd)),
];
