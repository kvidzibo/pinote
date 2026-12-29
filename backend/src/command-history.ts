// When each slash command ran, on which task and tag. Runs from before Pi recorded them are estimated from task text.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getAgentDir } from '../../pi/config-path.js';
import { LocalStore } from '../../pi/extension/local-store.ts';
import { Store } from './store.ts';

export type CommandRun = { id: number; title: string; state: string; command: string; args: string; tag: string | null; started: number;
  /** `estimated`: from the task's text. `queued`: sent while Pi was working, and perhaps withdrawn. */
  kind: 'run' | 'queued' | 'estimated';
  /** Null while it goes on, undefined when unknown. */
  finished?: number | null; usd: number | null };
/** `since` is the first recorded command, if any. */
export type CommandHistory = { since: number | null; runs: CommandRun[] };

function commandPrefix() {
  try {
    const prefix = JSON.parse(readFileSync(join(getAgentDir(), 'pi-note.json'), 'utf8')).commandPrefix;
    if (typeof prefix === 'string' && prefix) return prefix;
  } catch { /* No settings yet, or unreadable ones. */ }
  return '/';
}
/** The command on a task's last line, as the start of a task in Pi reads it. */
function lastLineCommand(text: string, prefix: string) {
  const line = text.slice(text.lastIndexOf('\n') + 1);
  if (!line.startsWith(prefix) || line.length > 4000) return;
  const [, command, args = ''] = /^((?:skill:)?[\p{L}\p{N}_-][\p{L}\p{N}\p{M}_.-]{0,127})(?:\s+(.*))?$/u.exec(line.slice(prefix.length)) ?? [];
  return command === undefined ? undefined : { command, args: args.trim() };
}

export function commandHistory(store: Store, database: string): CommandHistory {
  const recorded = LocalStore.commandRuns(database);
  const since = recorded.length ? Math.min(...recorded.map(run => run.started)) : null;
  const notes = new Map(store.query("SELECT id,text,state,tag,agent_status FROM notes").map(row => [Number(row.id), row]));
  const tags = new Set(store.query('SELECT name FROM tags').map(row => row.name as string));
  const renamed = new Map<string, { tag: string | null } | undefined>();
  // A tag that is gone was renamed or deleted: the last task moved out of it tells which.
  const present = (tag: string | null, current: string | null): string | null => {
    for (const seen = new Set<string>(); tag !== null && !tags.has(tag);) {
      if (seen.has(tag)) return current;
      seen.add(tag);
      if (!renamed.has(tag)) renamed.set(tag, store.row("SELECT tag FROM events WHERE action='tag' AND previous_tag=? ORDER BY id DESC LIMIT 1", tag) as { tag: string | null } | undefined);
      const next = renamed.get(tag);
      if (!next) return current;
      tag = next.tag;
    }
    return tag;
  };
  const tagAt = (task: number, at: number) => store.row('SELECT tag FROM events WHERE note_id=? AND occurred_at<=? ORDER BY id DESC LIMIT 1',
    task, new Date(at).toISOString().replace('Z', '999+00:00'));
  const runs: CommandRun[] = [];
  const add = (task: number, tag: string | null | undefined, run: Omit<CommandRun, 'id' | 'title' | 'state' | 'tag'>) => {
    const note = notes.get(task);
    if (note) runs.push({ id: task, title: note.text.split('\n', 1)[0].slice(0, 1000), state: note.state, tag: present(tag === undefined ? note.tag : tag, note.tag), ...run, args: run.args.slice(0, 4000) });
  };
  for (const { task, command, args, started, queued, finished, usd } of recorded)
    add(task, tagAt(task, started)?.tag, { command, args, started, kind: queued ? 'queued' : 'run', ...(finished === undefined ? {} : { finished }), usd });

  const prefix = commandPrefix(), workers = LocalStore.provenance(database)?.workers;
  for (const event of store.query(`SELECT e.note_id,e.occurred_at,e.tag,t.value AS text FROM events e JOIN text_versions t ON t.id=e.text_id
    WHERE e.id IN (SELECT MIN(id) FROM events WHERE action='start' GROUP BY note_id)`)) {
    const task = Number(event.note_id), started = Date.parse(event.occurred_at), found = lastLineCommand(event.text, prefix);
    if (!found || Number.isNaN(started) || since !== null && started >= since || notes.get(task)?.agent_status || workers?.has(task)) continue;
    // The first recorded command starts a moment after its task does.
    if (recorded.some(run => run.task === task && run.command === found.command && run.started - started < 300_000)) continue;
    add(task, event.tag, { ...found, started, kind: 'estimated', usd: null });
  }
  return { since, runs: runs.sort((a, b) => b.started - a.started) };
}
