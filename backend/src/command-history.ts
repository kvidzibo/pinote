// When each slash command ran, on which task and tag. Runs from before Pi recorded them are estimated from task text.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getAgentDir } from '../../pi/config-path.js';
import { LocalStore } from '../../pi/extension/local-store.ts';
import { launchDescription } from '../../pi/extension/task-images.ts';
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
  const changes = LocalStore.tagChanges(database);
  /** What a run's tag is called now. One gone without a record gives way to the task's current tag. */
  const present = (tag: string | null, at: number, current: string | null) => {
    for (const change of changes) if (change.previous === tag && change.at >= at) tag = change.tag;
    return tag === null || tags.has(tag) ? tag : current;
  };
  const tagAt = (task: number, at: number) => store.row('SELECT tag FROM events WHERE note_id=? AND occurred_at<=? ORDER BY id DESC LIMIT 1',
    task, new Date(at).toISOString().replace('Z', '999+00:00'));
  const runs: CommandRun[] = [];
  const add = (task: number, tag: string | null | undefined, run: Omit<CommandRun, 'id' | 'title' | 'state' | 'tag'>) => {
    const note = notes.get(task);
    if (note) runs.push({ id: task, title: note.text.split('\n', 1)[0].slice(0, 1000), state: note.state, tag: present(tag === undefined ? note.tag : tag, run.started, note.tag), ...run, args: run.args.length > 4000 ? run.args.slice(0, 4000) + '…' : run.args });
  };
  for (const { task, command, args, started, queued, finished, usd } of recorded)
    add(task, tagAt(task, started)?.tag, { command, args, started, kind: queued ? 'queued' : 'run', ...(finished === undefined ? {} : { finished }), usd });

  const prefix = commandPrefix(), workers = LocalStore.provenance(database)?.workers;
  for (const event of store.query(`SELECT e.note_id,e.occurred_at,e.tag,t.value AS text FROM events e JOIN text_versions t ON t.id=e.text_id
    WHERE e.action='start'`)) {
    const task = Number(event.note_id), started = Date.parse(event.occurred_at), found = lastLineCommand(launchDescription(event.text), prefix);
    if (!found || Number.isNaN(started) || since !== null && started >= since || notes.get(task)?.agent_status || workers?.has(task)) continue;
    // The first recorded command starts a moment after its task does.
    if (recorded.some(run => run.task === task && run.command === found.command && run.started - started < 300_000)) continue;
    add(task, event.tag, { ...found, started, kind: 'estimated', usd: null });
  }
  return { since, runs: runs.sort((a, b) => b.started - a.started) };
}
