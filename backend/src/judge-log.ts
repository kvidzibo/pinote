// What the judge log shows: every try to judge a task, and on request what one of them read, thought and answered.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { judgeSessions, LocalStore, type Accepted, type JudgeStep, type JudgeTry, type LoggedTry } from '../../pi/extension/local-store.ts';
import type { Store } from './store.ts';

/** `outcome`: what became of the verdict. `merges`: its `prs` are still to be merged, by Pinote if it may, and `waits` only by the user. `steps`: how many there are, to tell a changed try. */
export type JudgeEntry = Pick<JudgeTry, 'run' | 'task' | 'stopped' | 'started' | 'ended' | 'model' | 'usd' | 'verdict' | 'reason' | 'failure'> & { id: number; title: string; state: string; tag: string | null; steps: number;
  outcome: 'done' | 'complete' | 'taken' | 'outdated' | 'sent' | 'merges' | 'waits' | null; prs: string[] };
/** `interrupted`: from a run that a crash cut off, so it can be progress. */
export type JudgeMessage = { from: string; text: string; interrupted?: true };
/** What the judge got, as in its session. */
export type JudgeInput = { task: string; specs: { name: string; text?: string }[]; fields: Record<string, string | string[]>; conversation: JudgeMessage[];
  /** What Pinote accepted for the user before. Missing when there was nothing. */ accepted?: Accepted[];
  prs: { url: string; state: string; checks?: string; draft?: true; title?: string; description?: string; diff?: string }[]; worktrees: { path: string; merged: boolean }[];
  /** What it must not suggest again, and what it suggested before. Missing when there was nothing of it. */ tasks?: { open: string[]; saved: string[]; previous: { title: string; text: string; ticked?: true; chosen_by: string; created?: true }[] } };
/** One try in full. `path` is its session, null when that is gone, and missing when it never had one. */
export type JudgeDetails = { id: number; steps: JudgeStep[]; model: string | null; thinking: string | null; usd: number | null; session?: string; path?: string | null;
  prompt?: string; input?: JudgeInput; thought?: string; answer?: string; tokens?: { input: number; output: number } };

const record = (value: unknown): value is Record<string, any> => typeof value === 'object' && value !== null && !Array.isArray(value);
function outcome({ verdict, outdated, commits, sent, taken, done, complete, touched, steps }: LoggedTry, open: boolean): Pick<JudgeEntry, 'outcome' | 'prs'> {
  const merged = new Set(steps.flatMap(({ step, url }) => step === 'merged' && url ? [url] : [])), prs = commits.filter(url => !merged.has(url));
  // A session that took the reason works again, so that comes before outdated.
  const found = done !== null ? 'done' : complete ? 'complete' : taken !== null ? 'taken' : outdated ? 'outdated' : !open ? null : sent !== null ? 'sent' : verdict === 'finished' && prs.length ? touched ? 'waits' : 'merges' : null;
  return { outcome: found, prs: found === 'merges' || found === 'waits' ? prs : [] };
}
export function judgeLog(store: Store, database: string): JudgeEntry[] {
  const notes = new Map(store.query('SELECT id,text,state,tag FROM notes').map(row => [Number(row.id), row]));
  return LocalStore.tries(database).map(found => {
    const { id, run, task, stopped, started, ended, model, usd, verdict, reason, failure, steps } = found, note = notes.get(task);
    return { id, run, task, stopped, started, ended, model, usd, verdict, reason, failure, steps: steps.length, title: (note?.text ?? 'Deleted task').split('\n', 1)[0].slice(0, 1000), state: note?.state ?? 'removed', tag: note?.tag ?? null, ...outcome(found, note?.state === 'in_progress') };
  });
}

/** The text of a message or of its parts of one kind. */
const content = (message: any, type: 'text' | 'thinking'): string => typeof message.content === 'string' ? type === 'text' ? message.content : '' :
  Array.isArray(message.content) ? message.content.filter((part: any) => part?.type === type && typeof part[type] === 'string').map((part: any) => part[type]).join('\n') : '';
const texts = (value: unknown, keys: string[]) => record(value) ? Object.fromEntries(keys.flatMap(key => typeof value[key] === 'string' ? [[key, value[key]]] : [])) as Record<string, string> : {};
const list = (value: unknown): any[] => Array.isArray(value) ? value : [];
function readInput(text: string): JudgeInput | undefined {
  let value: any;
  try { value = JSON.parse(text); } catch { return; }
  if (!record(value) || typeof value.task !== 'string') return;
  const { task, specs, fields, work, conversation, open_tasks: open, saved_follow_ups: saved, previous_follow_ups: previous, accepted_answers: accepted } = value;
  // Before 0.142.0, only titles.
  const names = (value: unknown) => list(value).map(item => record(item) ? `${item.title}${item.tag ? ` · ${item.tag}` : ''}` : String(item));
  return { task, specs: list(specs).map(spec => ({ name: '', ...texts(spec, ['name', 'text']) })), conversation: list(conversation).map(item => ({ from: '', text: '', ...texts(item, ['from', 'text']), ...(item?.interrupted === true && { interrupted: true as const }) })),
    fields: record(fields) ? Object.fromEntries(Object.entries(fields).map(([name, saved]) => [name, Array.isArray(saved) ? saved.map(String) : String(saved)])) : {},
    prs: list(work?.pull_requests).map(pr => ({ url: '', state: '', ...texts(pr, ['url', 'state', 'checks', 'title', 'description', 'diff']), ...(pr?.draft === true && { draft: true as const }) })), worktrees: list(work?.worktrees).map(({ path, merged }) => ({ path: String(path), merged: merged === true })),
    ...(accepted && { accepted: list(accepted).map(item => ({ question: '', answer: '', ...texts(item, ['question', 'answer']) })) }),
    ...((open || saved || previous) && { tasks: { open: names(open), saved: names(saved), previous: list(previous).map(item => ({ title: '', text: '', chosen_by: '', ...texts(item, ['title', 'text', 'chosen_by']), ...(item?.ticked === true && { ticked: true as const }), ...(item?.created === true && { created: true as const }) })) } }) };
}
function readSession(path: string): Partial<JudgeDetails> {
  const found: Partial<JudgeDetails> = {}, tokens = { input: 0, output: 0 }, count = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    let entry: any;
    try { entry = JSON.parse(line); } catch { continue; } // Pi may still be writing the last line.
    const message = entry?.type === 'message' ? entry.message : undefined;
    if (message?.role === 'system') found.prompt ??= [content(message, 'text'), ...Object.values(record(message.sections) ? message.sections : {}).filter(part => typeof part === 'string')].filter(Boolean).join('\n\n');
    else if (message?.role === 'user') found.input ??= readInput(content(message, 'text'));
    else if (message?.role === 'assistant') {
      // Pi may ask again after an error: every answer is paid, the last one counts.
      const { input, output, cacheRead, cacheWrite } = record(message.usage) ? message.usage : {} as any;
      tokens.input += count(input) + count(cacheRead) + count(cacheWrite); tokens.output += count(output);
      found.thought = content(message, 'thinking').trim(); found.answer = content(message, 'text').trim();
    }
  }
  return { ...found, ...((tokens.input || tokens.output) && { tokens }) };
}
/** Undefined when there is no such try. Without `tasks` or `accepted`, for an older Electron, nothing about these, which it would refuse. */
export function judgeDetails(database: string, id: number, tasks = false, accepted = false): JudgeDetails | undefined {
  const found = LocalStore.tries(database, id)[0];
  if (!found) return;
  const { steps, model, thinking, usd, session, taken, stopped, ended, verdict, reason, worthKnowing } = found;
  // The session that took the reason notes only that. A verdict from before tries were saved has nothing but itself.
  const all: JudgeStep[] = [...steps, ...id < 0 && verdict ? [{ at: ended ?? stopped, step: 'answered' as const, verdict, why: reason ?? '' }] : [], ...taken === null ? [] : [{ at: taken, step: 'taken' as const }]].map(step => tasks ? step : { ...step, tasks: undefined }).sort((a, b) => a.at - b.at);
  // Right after the answer, which is missing if a crash came between the verdict and its try.
  const answered = all.findLastIndex(({ step }) => step === 'answered');
  if (worthKnowing) all.splice(answered < 0 ? all.length : answered + 1, 0, { at: all[answered]?.at ?? ended ?? stopped, step: 'noted', why: worthKnowing.join('\n') });
  const result: JudgeDetails = { id, steps: all, model, thinking, usd };
  if (session === null) return result;
  const directory = judgeSessions(database), name = existsSync(directory) ? readdirSync(directory).find(name => name.endsWith(`_${session}.jsonl`)) : undefined, path = name === undefined ? null : join(directory, name);
  const read = path === null ? {} : readSession(path);
  if (!tasks) delete read.input?.tasks;
  if (!accepted) delete read.input?.accepted;
  return { ...result, session, path, ...read };
}
