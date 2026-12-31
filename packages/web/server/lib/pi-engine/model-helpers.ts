import type { AnyModel, Api, Model, ModelThinkingLevel, TextContent } from '@earendil-works/pi-ai';
import type { JsonObject } from '../shared/json-values.js';
import { isRecord, isString } from '../shared/object-guards.js';
import { toJsonObject } from './contracts.js';

export const THINKING_VARIANTS = new Set<ModelThinkingLevel>([
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);

export const toModelThinkingLevel = (variant: string | undefined): ModelThinkingLevel | undefined => {
  if (!variant) return undefined;
  switch (variant) {
    case 'off':
    case 'minimal':
    case 'low':
    case 'medium':
    case 'high':
    case 'xhigh':
    case 'max':
      return variant;
    default:
      return undefined;
  }
};

export const sessionThinkingLevel = (
  variant: string | undefined,
): 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' => {
  switch (variant) {
    case 'off':
    case 'minimal':
    case 'low':
    case 'medium':
    case 'high':
    case 'xhigh':
      return variant;
    case 'max':
      return 'xhigh';
    default:
      return 'medium';
  }
};

export const isChatModel = (model: AnyModel): model is Model<Api> =>
  model.type !== 'image' && model.type !== 'classifier';

export const parseJsonObjectSafe = (value: string): JsonObject | null => {
  const trimmed = value.trim();
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(trimmed.slice(start, end + 1));
    return isRecord(parsed) ? toJsonObject(parsed) : null;
  } catch {
    return null;
  }
};

export const extractAssistantText = (content: ReadonlyArray<TextContent | { type: string; text?: string }>): string => {
  let out = '';
  for (const block of content) {
    if (block.type === 'text' && isString(block.text)) {
      out += block.text;
    }
  }
  return out;
};

export const normalizeCustomProviderApi = (npmPkg: string | undefined): Api => {
  if (npmPkg === '@ai-sdk/anthropic') return 'anthropic-messages';
  if (npmPkg === '@ai-sdk/google' || npmPkg === '@ai-sdk/google-vertex') return 'google-generative-ai';
  if (npmPkg === '@ai-sdk/mistral') return 'mistral-conversations';
  return 'openai-completions';
};
