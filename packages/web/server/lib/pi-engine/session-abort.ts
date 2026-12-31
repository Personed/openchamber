import type { AgentSession } from '@earendil-works/pi-coding-agent';

export const SESSION_ABORT_TIMEOUT_MS = 5_000;

export const abortSessionWithin = async (
  session: Pick<AgentSession, 'abort'>,
  timeoutMs: number | undefined = SESSION_ABORT_TIMEOUT_MS,
): Promise<void> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      session.abort().catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs ?? SESSION_ABORT_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};
