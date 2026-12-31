import fs from 'node:fs';
import path from 'node:path';
import type { CreateAgentSessionOptions } from '@earendil-works/pi-coding-agent';
import { isRecord, isString } from '../shared/object-guards.js';

type CustomToolEntry = NonNullable<CreateAgentSessionOptions['customTools']>[number];

interface PatchFileOutcome {
  file: string;
  patch: string;
  additions: number;
  deletions: number;
  status: 'added' | 'modified' | 'deleted';
}

const patchParameters = {
  type: 'object',
  properties: {
    patchText: { type: 'string', description: 'Patch text in *** Begin Patch ... *** End Patch format' },
  },
  required: ['patchText'],
};

const resolveWorkspacePath = (cwd: string, rel: string): string => {
  const root = path.resolve(cwd);
  const abs = path.resolve(root, rel);
  if (abs !== root && !abs.startsWith(`${root}${path.sep}`)) {
    throw new Error(`Patch path escapes workspace: ${rel}`);
  }
  return abs;
};

const applyHunkLines = (existing: string, hunkLines: string[]): string => {
  const sourceLines = existing.length > 0 ? existing.split('\n') : [];
  const nextLines = [...sourceLines];
  let cursor = 0;

  let i = 0;
  while (i < hunkLines.length) {
    const line = hunkLines[i] ?? '';
    if (line.startsWith('@@')) {
      i += 1;
      continue;
    }
    const op = line[0];
    const body = line.slice(1);
    if (op === ' ') {
      const idx = nextLines.indexOf(body, cursor);
      if (idx < 0) throw new Error(`Patch context line not found: ${body}`);
      cursor = idx + 1;
      i += 1;
    } else if (op === '-') {
      const idx = nextLines.indexOf(body, cursor);
      if (idx < 0) throw new Error(`Patch deletion line not found: ${body}`);
      nextLines.splice(idx, 1);
      cursor = idx;
      i += 1;
    } else if (op === '+') {
      nextLines.splice(cursor, 0, body);
      cursor += 1;
      i += 1;
    } else {
      i += 1;
    }
  }
  return nextLines.join('\n');
};

export const applyPatchText = (cwd: string, patchText: string): PatchFileOutcome[] => {
  const lines = patchText.split(/\r?\n/);
  const outcomes: PatchFileOutcome[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? '';
    if (line.startsWith('*** Add File: ')) {
      const rel = line.slice('*** Add File: '.length).trim();
      const abs = resolveWorkspacePath(cwd, rel);
      const added: string[] = [];
      i += 1;
      while (i < lines.length && !(lines[i] ?? '').startsWith('*** ')) {
        const l = lines[i] ?? '';
        added.push(l.startsWith('+') ? l.slice(1) : l);
        i += 1;
      }
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      const content = added.join('\n') + (added.length > 0 ? '\n' : '');
      fs.writeFileSync(abs, content, 'utf8');
      const diffLines = added.map((l) => `+${l}`);
      const unified = `--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1,${added.length} @@\n${diffLines.join('\n')}`;
      outcomes.push({ file: rel, patch: unified, additions: added.length, deletions: 0, status: 'added' });
      continue;
    }

    if (line.startsWith('*** Delete File: ')) {
      const rel = line.slice('*** Delete File: '.length).trim();
      const abs = resolveWorkspacePath(cwd, rel);
      const prev = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : '';
      const prevLines = prev ? prev.split('\n') : [];
      if (fs.existsSync(abs)) fs.unlinkSync(abs);
      const diffLines = prevLines.map((l) => `-${l}`);
      const unified = `--- a/${rel}\n+++ /dev/null\n@@ -1,${prevLines.length} +0,0 @@\n${diffLines.join('\n')}`;
      outcomes.push({ file: rel, patch: unified, additions: 0, deletions: prevLines.length, status: 'deleted' });
      i += 1;
      continue;
    }

    if (line.startsWith('*** Update File: ')) {
      const rel = line.slice('*** Update File: '.length).trim();
      const abs = resolveWorkspacePath(cwd, rel);
      const hunkLines: string[] = [];
      i += 1;
      while (i < lines.length && !(lines[i] ?? '').startsWith('*** ')) {
        hunkLines.push(lines[i] ?? '');
        i += 1;
      }
      const prev = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : '';
      const next = applyHunkLines(prev, hunkLines);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, next, 'utf8');
      let additions = 0;
      let deletions = 0;
      for (const h of hunkLines) {
        if (h.startsWith('+')) additions += 1;
        else if (h.startsWith('-')) deletions += 1;
      }
      const unified = `--- a/${rel}\n+++ b/${rel}\n${hunkLines.join('\n')}`;
      outcomes.push({ file: rel, patch: unified, additions, deletions, status: 'modified' });
      continue;
    }

    i += 1;
  }

  return outcomes;
};

export const createPatchToolDefinition = (cwd: string): CustomToolEntry => ({
  name: 'patch',
  label: 'Apply Patch',
  description: 'Apply a multi-file patch in *** Begin Patch format.',
  /* SAFETY: Type.Object produces a TypeBox schema compatible with CustomToolEntry parameters. */
  parameters: patchParameters as never,
  execute: async (_toolCallId, params) => {
    const patchText = isRecord(params) && isString(params.patchText) ? params.patchText : '';
    const files = applyPatchText(cwd, patchText);
    const summary = files.length > 0
      ? `Applied patch to ${files.map((f) => f.file).join(', ')}`
      : 'No files changed.';
    return {
      content: [{ type: 'text', text: summary }],
      details: { files },
    };
  },
});
