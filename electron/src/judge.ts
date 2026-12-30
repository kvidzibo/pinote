// Judges every stop of an agent once, as soon as the checks of its linked pull requests have finished.
import type { JudgedPR, JudgeRequest, JudgeResult } from '../../backend/src/judge-task.ts';
import { LocalStore } from '../../pi/extension/local-store.ts';

export type JudgeTask = { id: number; created_at: string; updated_at: string; text: string; agent_notes: Record<string, string | string[]> };
export type LinkedPR = { url: string; state?: string; noChecks: boolean; head?: string; begunAt: number };
export type JudgeRunner = {
  database: string;
  /** The saved settings, or nothing while no task can be judged. */
  settings(): { model: string; launchThinking?: string; on(task: JudgeTask): boolean } | undefined;
  /** Started tasks that no Manager handles. */
  tasks(): JudgeTask[];
  prs(task: JudgeTask): LinkedPR[];
  judge(request: JudgeRequest): Promise<JudgeResult>;
  log(line: string): void;
  now?(): number;
};

/** Tasks that ask for an answer say so on a line of their own or in front of the title. */
export const readOnlyTask = (text: string) => /^[ \t>#*_-]*READ[ -]ONLY\b/m.test(text);

/** The pull requests to judge, or what is still missing. Results from before the stop may be about an older commit. */
export function finishedPRs(linked: LinkedPR[], stopped: number): JudgedPR[] | string {
  const result: JudgedPR[] = [], waiting: string[] = [];
  for (const { url, state, noChecks, head, begunAt } of linked) {
    const checks = noChecks ? 'none' : 'passed', known = head && { head };
    if (state === 'merged' || state === 'closed') result.push({ url, state, checks, ...known }); // Not checked again.
    else if (begunAt < stopped || !['passing', 'failed', 'conflict'].includes(state ?? '')) waiting.push(url);
    else result.push({ url, state: 'open', checks: state === 'failed' || state === 'conflict' ? state : checks, ...known });
  }
  // Nothing that is still running can make up for these.
  if (result.some(({ checks }) => checks === 'failed' || checks === 'conflict')) return result;
  return waiting.length ? `the checks of ${waiting.join(', ')}` : result;
}

const TRIES = 3, RETRY_MS = 60_000;
export function judgeRunner({ database, settings, tasks, prs, judge, log, now = Date.now }: JudgeRunner): () => Promise<void> {
  // By run. A restart tries again.
  const tries = new Map<string, { failed: number; next: number }>(), waits = new Map<string, string>();
  let busy = false, limit: { model: string; until: number } | undefined;
  /** A verdict no longer counts once an open pull request it judged has another commit. */
  const outdate = (open: Map<number, JudgeTask>) => {
    for (const { task, run, commits } of LocalStore.judgedCommits(database, [...open.keys()])) {
      const note = open.get(task), moved = note && prs(note).find(({ url, head }) => head && commits[url] && commits[url] !== head);
      if (!moved) continue;
      LocalStore.outdateVerdict(database, run);
      log(`Verdict on task ${task} outdated: ${moved.url} has commit ${moved.head!.slice(0, 12)}`);
    }
  };
  return async () => {
    if (busy) return;
    busy = true;
    try {
      outdate(new Map(tasks().map(task => [task.id, task])));
      for (const { task: id, run, at } of LocalStore.stops(database)) {
        // Read again: the task may have changed while an earlier one was judged.
        const own = settings(), note = tasks().find(task => task.id === id), tried = tries.get(run);
        if (!own || !note || !own.on(note) || readOnlyTask(note.text) || tried && (tried.failed >= TRIES || tried.next > now())) continue;
        const found = finishedPRs(prs(note), at);
        if (typeof found === 'string') {
          if (waits.get(run) !== found) log(`Judging task ${id} waits for ${found}`);
          waits.set(run, found); continue;
        }
        waits.delete(run);
        // Bad checks need no model.
        if (limit?.model === own.model && limit.until > now() && !found.some(({ checks }) => checks === 'failed' || checks === 'conflict')) continue;
        const started = now(), { model, launchThinking } = own;
        const result = await judge({ id, revision: note.updated_at, run, model, ...(launchThinking && { launchThinking }), prs: found });
        if (result.failure === undefined) {
          log(!result.changed ? `Task ${id} not judged: it changed or its agent went on` : `Judged task ${id}: ${result.verdict} by ` +
            (result.model ? `${model}, ${result.thinking} thinking, ${result.usd == null ? 'cost unknown' : '$' + result.usd.toFixed(4)}, ${now() - started} ms` : 'its pull request checks'));
          continue;
        }
        if (result.retryAt) { limit = { model, until: result.retryAt }; log(`Task ${id} not judged by ${model}: ${result.failure} Trying again at ${new Date(result.retryAt).toISOString()}`); continue; }
        const failed = (tried?.failed ?? 0) + 1;
        tries.set(run, { failed, next: now() + RETRY_MS * 5 ** (failed - 1) });
        log(`Task ${id} not judged by ${model}: ${result.failure} ${failed < TRIES ? `Try ${failed} of ${TRIES}` : 'Giving up until its agent stops again'}`);
      }
    } finally { busy = false; }
  };
}
