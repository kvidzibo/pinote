// The local files an agent lists with the tasks it drafts.
import { basename, isAbsolute } from 'node:path';
import { NoteError } from './compat.ts';
import type { Preview } from './preview.ts';
import { expandHome } from './runtime.ts';

/** `problem`: why it cannot be attached. */
export type ListedFile = { path: string; preview?: Preview; problem?: string };

/** The target of a Markdown link or image, if it is on this computer. */
const LINKS = /\]\([ \t]*(?:<((?:file:\/\/|~\/|\/(?!\/))[^<>]*)>|((?:file:\/\/|~\/|\/(?!\/))(?:[^()]|\([^()]*\))*?))(?:[ \t]+(?:"[^"]*"|'[^']*'))?[ \t]*\)/gi;
/** A line that begins something new: a heading, "Draft 2", or a numbered point that is not just a file. */
const BEGINS = /^[\s>]*[*_]*(?:#+\s+(?![*_]*(?:attach|files?\b|images?\b|pictures?\b|screenshots?\b))|(?:\d+|[a-z])[.)][\s*_]+(?!!?\[)|(?:draft|task)\b(?!'))/i;
/** What stands above a draft without a heading of its own. */
const LABEL = /^[\s>]*[*_]*(?:tag|title|text)\b|\b(?:second|third|fourth|fifth|next)\s+(?:draft|task|one)\b/i;
const EXCLUDED = /(?:\b(?:no|not|never|without|cannot)|n['’]t)\s+(?:\w+\s+)?attach/i;

function localPath(target: string): string | undefined {
  let path = target.trim().replace(/^file:\/\/(?:localhost(?=\/))?/i, '').replace(/(\.\w+)#.*$/, '$1');
  try { path = decodeURIComponent(path); } catch { /* A percent sign of its name. */ }
  try { path = expandHome(path); } catch { /* No home folder is known. */ }
  return isAbsolute(path) && path.length <= 4096 ? path : undefined;
}
const paths = (lines: string[]) => [...new Set(lines.flatMap(line => [...line.matchAll(LINKS)].flatMap(([, quoted, plain]) => localPath(quoted ?? plain) ?? [])))];

/** Of a message with drafts, `gaps` are the texts before, between and after them. Files stand below a draft, up to what begins something new, or above it
 * where its introduction says that they are attached: taken for the draft before it, they would end up in the wrong task. */
export function listedFiles(gaps: string[]): string[][] {
  const split = gaps.map((gap, i) => {
    // A link in code is an example.
    const lines = gap.split('\n').map(line => EXCLUDED.test(line) ? '-' : line.replace(/(`+)(?:(?!\1).)*\1/g, code => code.includes('](') ? '' : code)), first = i === 0, last = i === gaps.length - 1;
    let end = lines.findIndex(line => BEGINS.test(line)), start = lines.findLastIndex(line => BEGINS.test(line));
    if (end < 0 && !first && !last) {
      // The last line can lead to the next draft, too: "For the second one, attach …:".
      const lead = lines.findLastIndex(line => line.trim());
      start = end = lines.findIndex((line, i) => LABEL.test(line) || i === lead && /:[\s*_]*$/.test(line));
    }
    let attached = false;
    const above = lines.slice(start < 0 ? first ? 0 : lines.length : start).filter(line => {
      const rest = line.replace(LINKS, ']');
      if (/attach/i.test(rest)) attached = true; else if (rest === line && line.trim()) attached = false;
      return attached;
    });
    return { above, below: lines.slice(0, end < 0 ? undefined : end) };
  });
  return split.slice(1).map(({ below }, i) => paths([...split[i].above, ...below]));
}

/** The line of a created task about a file it has to do without. Its judge has to, too, whatever is at that path by then. */
export const notAttached = (path: string, problem: string) => `Listed with this draft, but not attached: \`${shownPath(path)}\` (${problem})`;
export const NOT_ATTACHED = /^Listed with this draft, but not attached: `.*$/gm;
/** As a task or the judge's card can show it. */
export const shownPath = (path: string) => path.replace(/[`\p{C}\p{Zl}\p{Zp}]/gu, ' ');
export const fileName = (path: string) => shownPath(basename(path));
export const MISSING = 'Missing';
/** Why a file cannot be attached, without its name or path, so that it can be logged. */
export function fileProblem(error: unknown): string {
  if (error instanceof NoteError) return error.message.replace(/: .*$|\.$/s, '');
  const { code } = error as NodeJS.ErrnoException;
  return code === 'ENOENT' || code === 'ENOTDIR' ? MISSING : `Cannot be read${code ? ` (${code})` : ''}`;
}
