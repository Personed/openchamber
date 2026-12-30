import fs from 'node:fs';
import path from 'node:path';
import { isRecord, isString } from '../shared/object-guards.js';

export class CredentialLabels {
  private readonly labels = new Map<string, string>();
  private readonly agentDir: string;

  constructor(agentDir: string) {
    this.agentDir = agentDir;
    try {
      const raw = JSON.parse(fs.readFileSync(this.labelsPath(), 'utf8'));
      if (isRecord(raw)) {
        for (const [providerID, label] of Object.entries(raw)) {
          if (isString(label) && label.trim()) this.labels.set(providerID, label);
        }
      }
    } catch {
      void 0;
    }
  }

  private labelsPath(): string {
    return path.join(this.agentDir, 'openchamber-credential-labels.json');
  }

  label(providerID: string, fallback: string): string {
    return this.labels.get(providerID) ?? fallback;
  }

  set(providerID: string, label: string): void {
    const trimmed = label.trim();
    if (trimmed) this.labels.set(providerID, trimmed);
    else this.labels.delete(providerID);
    try {
      fs.mkdirSync(this.agentDir, { recursive: true });
      fs.writeFileSync(this.labelsPath(), JSON.stringify(Object.fromEntries(this.labels), null, 2));
    } catch {
      void 0;
    }
  }
}

export const pruneStaleConfigProviders = (options: {
  idsByDirectory: Map<string, Set<string>>;
  directory: string;
  currentIDs: ReadonlyArray<string>;
  unregister: (providerID: string) => void;
  forget: (providerID: string) => void;
}): void => {
  const previousIds = new Set<string>();
  for (const ids of options.idsByDirectory.values()) {
    for (const id of ids) previousIds.add(id);
  }
  options.idsByDirectory.set(
    options.directory,
    new Set(options.currentIDs.filter((id) => id !== 'opencode')),
  );
  const currentIds = new Set<string>();
  for (const ids of options.idsByDirectory.values()) {
    for (const id of ids) currentIds.add(id);
  }
  for (const staleId of previousIds) {
    if (currentIds.has(staleId)) continue;
    try {
      options.unregister(staleId);
    } catch {
      void 0;
    }
    options.forget(staleId);
  }
};
