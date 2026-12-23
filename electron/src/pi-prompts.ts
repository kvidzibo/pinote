import { opendir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, matchesGlob, relative, resolve } from 'node:path';
import { getAgentDir } from '../../pi/config-path.js';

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

/** Personal slash-command suggestions only. Never load templates or expand discovery globs. */
export async function piPromptNames(): Promise<string[]> {
  let agent: string;
  try { agent = resolve(getAgentDir()); } catch { return []; }
  const paths = new Set([join(agent, 'prompts')]);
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

  const names = new Set<string>();
  function add(path: string) {
    const file = basename(path);
    if (!file.endsWith('.md') || excluded.has(path)) return;
    const name = file.slice(0, -3);
    if (!/^[\p{L}\p{N}_-][\p{L}\p{N}\p{M}_.-]{0,127}$/u.test(name)) return;
    // Pi applies ! patterns to the filename, agent-relative path and absolute path.
    const rel = relative(agent, path);
    if (!included.has(path) && patterns.some(p => matchesGlob(file, p) || matchesGlob(rel, p) || matchesGlob(path, p))) return;
    names.add(name);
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
  return [...names].sort();
}
