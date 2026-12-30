import { open, opendir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, matchesGlob, relative, resolve } from 'node:path';
import { getAgentDir, validPromptName } from '../../pi/config-path.js';
import type { PiPrompt } from './protocol.ts';

async function promptSettings(agent: string): Promise<string[]> {
  try {
    const path = join(agent, 'settings.json');
    const info = await stat(path);
    if (!info.isFile() || info.size > 1024 * 1024) return [];
    const entries: unknown = JSON.parse(await readFile(path, 'utf8'))?.prompts;
    if (!Array.isArray(entries)) return [];
    return entries.slice(0, 128).filter(entry => typeof entry === 'string' && entry.length <= 4096)
      .map(entry => entry.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

/** A template's `argument-hint`. Reads only its start: the hint is in the frontmatter. */
async function argumentHint(path: string): Promise<string> {
  try {
    const file = await open(path);
    try {
      const { buffer, bytesRead } = await file.read(Buffer.alloc(4096), 0, 4096, 0);
      const text = buffer.toString('utf8', 0, bytesRead).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
      const end = text.startsWith('---') ? text.indexOf('\n---', 3) : -1;
      const value = end < 0 ? '' : /^argument-hint:[ \t]+(.*)$/m.exec(text.slice(4, end))?.[1] ?? '';
      // One line, quoted or plain, without its YAML comment. Multi-line values show no hint.
      if (/^[>|]/.test(value)) return '';
      return (/^(["'])(.*?)\1[ \t]*(?:#.*)?$/.exec(value)?.[2] ?? value.replace(/(?:^|[ \t])#.*$/, '')).trim().slice(0, 200);
    } finally { await file.close(); }
  } catch {
    return '';
  }
}

/** Personal slash-command suggestions only, as names and files. Never expand discovery globs. */
async function promptFiles(): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  let agent: string;
  try { agent = resolve(getAgentDir()); } catch { return files; }
  const own = join(agent, 'prompts'), paths = new Set([own]);
  const included = new Set<string>(), excluded = new Set<string>();
  const patterns: string[] = [];
  for (const entry of await promptSettings(agent)) {
    const prefix = entry[0];
    const value = '!+-'.includes(prefix) ? entry.slice(1) : entry;
    if (!value) continue;
    const path = value === '~' || /^~[/\\]/.test(value) ? join(homedir(), value.slice(1)) : resolve(agent, value);
    if (prefix === '!') {
      // Keep matching bounded: no brace expansion or extended globs.
      if (value.length <= 512 && !/[{}()]/.test(value)) patterns.push(value.startsWith('~') ? path : value.replace(/^\.[/\\]/, ''));
    } else if (prefix === '-') excluded.add(path);
    else if (prefix === '+') included.add(path);
    else if (!/[*?]/.test(value)) paths.add(path);
  }

  function add(path: string) {
    const file = basename(path);
    if (!file.endsWith('.md') || excluded.has(path)) return;
    const name = file.slice(0, -3);
    if (!validPromptName(name)) return;
    // Pi applies ! patterns to the filename, agent-relative path and absolute path.
    const rel = relative(agent, path);
    if (!included.has(path) && patterns.some(p => matchesGlob(file, p) || matchesGlob(rel, p) || matchesGlob(path, p))) return;
    // As in Pi, a listed template wins over one in the agent's own folder.
    const found = files.get(name);
    if (!found || dirname(found) === own) files.set(name, path);
  }

  let remaining = 4096;
  for (const path of paths) {
    if (remaining <= 0) break;
    try {
      const info = await stat(path);
      if (info.isFile()) add(path);
      if (!info.isDirectory()) continue;
      for await (const entry of await opendir(path)) {
        if (--remaining < 0) break;
        if (!entry.name.endsWith('.md') || entry.name.startsWith('.')) continue;
        const file = join(path, entry.name);
        if (entry.isFile() || (entry.isSymbolicLink() && (await stat(file).catch(() => null))?.isFile())) add(file);
      }
    } catch {
      // A missing or unreadable source shouldn't hide suggestions from the others.
    }
  }
  return files;
}

export async function piPromptNames(): Promise<string[]> { return [...(await promptFiles()).keys()].sort(); }

export async function piPrompts(): Promise<PiPrompt[]> {
  const prompts: PiPrompt[] = [];
  for (const [name, path] of await promptFiles()) prompts.push({ name, hint: await argumentHint(path) });
  return prompts.sort((a, b) => a.name < b.name ? -1 : 1);
}
