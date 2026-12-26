import { z } from 'zod';
import type { JsonValue } from '../shared/json-values.js';

const receipt = z.object({
  type: z.literal('synthetic'), id: z.string(),
  metadata: z.object({ source: z.literal('openchamber-pr-watch'), url: z.string() }),
});

export function matchesWake(input: JsonValue | undefined, messageID: string, url: string) {
  const result = receipt.safeParse(input);
  return result.success && result.data.id === messageID && result.data.metadata.url === url;
}
