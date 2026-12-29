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
/** Links the CLI adds after the text. Pi parses the Markdown for this; its parser is no backend dependency. */
const previews = /(?:\n\n!\[[^\[\]\\\n]+\]\(pinote:sha256-[0-9a-f]{64} "pinote:preview"\)|\n(?:`{3,}|~{3,})\n\n!\[[^\[\]\\\n]+\]\(pinote:sha256-[0-9a-f]{64} "pinote:preview:fence"\))+$/;
/** The command on a task's last line, as Pi's launchCommand reads it. */
function lastLineCommand(text: string, prefix: string) {
  const body = text.replace(previews, ''), line = body.slice(body.lastIndexOf('\n') + 1);
  if (!line.startsWith(prefix) || line.length > 4000 || /[\x00-\x08\x0a-\x1f\x7f-\x9f\p{Bidi_Control}\u2028\u2029]/u.test(line)) return;
  const [, command, args = ''] = /^((?:skill:)?[\p{L}\p{N}_-][\p{L}\p{N}\p{M}_.-]{0,127})(?: (.*))?$/u.exec(line.slice(prefix.length)) ?? [];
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

  const prefix = commandPrefix(), launches = LocalStore.launches(database), estimates = [];
  // Work an agent resumes after feedback starts from in_progress.
  const starts = store.query(`SELECT e.note_id,e.occurred_at,e.tag,t.value AS text FROM events e JOIN text_versions t ON t.id=e.text_id
    WHERE e.action='start' AND e.previous_state IS NOT 'in_progress' ORDER BY e.id`), latest = new Map(starts.map(event => [Number(event.note_id), event]));
  for (const event of starts) {
    const task = Number(event.note_id), started = Date.parse(event.occurred_at), found = lastLineCommand(event.text, prefix);
    if (!found || Number.isNaN(started) || since !== null && started >= since) continue;
    // An assigned agent gets no command. It starts its task within two minutes of its launch, or without one when run by hand.
    if (launches.some(launch => launch.task === task && started >= launch.started && started - launch.started < 120_000)) continue;
    if (latest.get(task) === event && ['working', 'needs_input', 'complete'].includes(notes.get(task)?.agent_status)) continue;
    estimates.push({ task, tag: event.tag as string | null, started, ...found });
  }
  // The first recorded command starts a moment after its task does: that start is not another run.
  const first = new Map([...recorded].sort((a, b) => b.started - a.started).map(run => [run.task, run]));
  for (const run of first.values()) {
    const own = estimates.map(start => start.task === run.task && start.started <= run.started).lastIndexOf(true);
    if (own >= 0 && run.started - estimates[own].started < 300_000 && estimates[own].command === run.command && estimates[own].args === run.args) estimates.splice(own, 1);
  }
  for (const { task, tag, ...start } of estimates) add(task, tag, { ...start, kind: 'estimated', usd: null });
  return { since, runs: runs.sort((a, b) => b.started - a.started) };
}
