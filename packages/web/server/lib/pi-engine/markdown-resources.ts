import fs from 'node:fs';
import path from 'node:path';

export interface FrontmatterMeta {
  description?: string;
  model?: string;
  mode?: string;
  hidden?: boolean;
  disabled?: boolean;
  body: string;
}

export const stripFrontmatterBlock = (raw: string): FrontmatterMeta => {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) return { body: raw };
  const meta: FrontmatterMeta = { body: match[2] ?? '' };
  for (const line of (match[1] ?? '').split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim();
    const val = line.slice(colon + 1).trim().replace(/^["']|["']$/g, '');
    if (key === 'description') meta.description = val;
    if (key === 'model') meta.model = val;
    if (key === 'mode') meta.mode = val;
    if (key === 'hidden') meta.hidden = val === 'true';
    if (key === 'disabled' || key === 'disable') meta.disabled = val === 'true';
  }
  return meta;
};

export const collectMarkdownFiles = (dir: string): Array<{ name: string; filePath: string; content: string }> => {
  const items: Array<{ name: string; filePath: string; content: string }> = [];
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
      const filePath = path.join(dir, entry.name);
      items.push({
        name: entry.name.slice(0, -3),
        filePath,
        content: fs.readFileSync(filePath, 'utf8'),
      });
    }
  } catch {
    return [];
  }
  return items;
};
