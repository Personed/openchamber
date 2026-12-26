import { z } from 'zod';

export const githubCiInput = z.strictObject({
  requiredChecks: z.array(z.string().min(1).max(256)).max(100).optional(),
});
