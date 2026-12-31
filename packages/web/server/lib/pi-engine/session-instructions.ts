import { createHash } from 'node:crypto';

export type InstructionUpdate = (
  sessionID: string,
  delta: Record<string, string>,
  text?: string,
) => void;

export class SessionInstructions {
  private readonly bySession = new Map<string, Map<string, string>>();
  private readonly onUpdate: InstructionUpdate;

  constructor(onUpdate: InstructionUpdate) {
    this.onUpdate = onUpdate;
  }

  get(sessionID: string): Map<string, string> | undefined {
    return this.bySession.get(sessionID);
  }

  list(sessionID: string): Array<{ key: string; content: string }> {
    const map = this.bySession.get(sessionID);
    return map ? Array.from(map.entries()).map(([key, content]) => ({ key, content })) : [];
  }

  put(sessionID: string, key: string, content: string): void {
    const map = this.bySession.get(sessionID) ?? new Map();
    map.set(key, content);
    this.bySession.set(sessionID, map);
    this.onUpdate(sessionID, { [key]: createHash('sha256').update(content).digest('hex') }, content);
  }

  delete(sessionID: string, key: string): void {
    if (!this.bySession.get(sessionID)?.delete(key)) return;
    this.onUpdate(sessionID, { [key]: 'removed' });
  }
}
