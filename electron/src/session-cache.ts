// Reads from the end of a Pi session file how large its context is and when its prompt cache was last used, for open and closed sessions alike.
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';

/** `tokens`: the context after the last complete reply; missing after a compaction. `usedAt`: when the cache was last used, by that reply or by Pi's cache
 * warming. `changed`: why the next request cannot use the cache, whatever its age. */
export type SessionUse = { tokens?: number; usedAt: number; changed?: string };

/** The lines of a file, last one first. */
function* linesFromEnd(path: string): Generator<string> {
  const file = openSync(path, 'r');
  try {
    let at = fstatSync(file).size, size = 1 << 17, rest = Buffer.alloc(0);
    while (at > 0) {
      const length = Math.min(at, size), chunk = Buffer.alloc(length); at -= length;
      readSync(file, chunk, 0, length, at);
      const block = Buffer.concat([chunk, rest]); let end = block.length, start: number;
      while (end > 0 && (start = block.lastIndexOf(10, end - 1)) >= 0) { yield block.toString('utf8', start + 1, end); end = start; }
      if (end === block.length) size *= 2; // One long line, such as an image.
      rest = block.subarray(0, end);
    }
    yield rest.toString();
  } finally { closeSync(file); }
}

type Entry = { type: string; id?: string; parentId?: string | null; timestamp?: string; kind?: string; provider?: string; model?: string; modelId?: string;
  message?: { role?: string; provider?: string; model?: string; responseModel?: string; timestamp?: number; stopReason?: string; usage?: Record<'totalTokens' | 'input' | 'output' | 'cacheRead' | 'cacheWrite', number | undefined> } };

/** Follows the branch Pi would continue. Nothing for a file without a complete reply on it, or one that cannot be read. */
export function sessionUse(path: string): SessionUse | undefined {
  let next: string | null | undefined, selected: string | undefined, changed: string | undefined, reply: Entry['message'];
  const warmed: { at: number; provider?: string; model?: string }[] = [];
  const found = (): SessionUse | undefined => {
    if (!reply) return;
    const { provider, model, responseModel, timestamp = 0, usage } = reply, tokens = usage && (usage.totalTokens || (usage.input ?? 0) + (usage.output ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0));
    if (!tokens) return;
    if (selected && selected !== `${provider}/${model}`) changed ??= 'another model was chosen';
    return { tokens, usedAt: Math.max(timestamp, ...warmed.filter(use => use.provider === provider && (use.model === model || use.model === responseModel)).map(({ at }) => at)), ...(changed && { changed }) };
  };
  try {
    for (const line of linesFromEnd(path)) {
      let entry: Entry;
      try { entry = JSON.parse(line) as Entry; } catch { continue; } // Empty, or still being written.
      if (entry.type === 'session') break;
      if (next !== undefined && entry.id !== next) continue;
      next = entry.parentId;
      const { type, message } = entry, at = Date.parse(entry.timestamp ?? '') || 0;
      if (type === 'usage' && entry.kind === 'cache_warm') warmed.push({ at, provider: entry.provider, model: entry.model });
      // Pi can warm the cache while a reply still streams, which puts that before the reply.
      else if (reply) { if (type === 'message') break; }
      else if (type === 'compaction') return { usedAt: at, changed: 'it was compacted' };
      else if (type === 'context_edit') changed ??= 'earlier context was edited';
      else if (type === 'model_change') selected ??= `${entry.provider}/${entry.modelId}`;
      // A failed request may never have reached the cache.
      else if (message?.role === 'assistant' && message.stopReason !== 'error' && message.stopReason !== 'aborted') reply = message;
      if (next === null) break;
    }
    return found();
  } catch { return; }
}
