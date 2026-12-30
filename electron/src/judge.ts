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
  /** Asks for another check of the task's pull requests. */
  recheck(task: number): void;
  judge(request: JudgeRequest): Promise<JudgeResult>;
  log(line: string): void;
  now?(): number;
};

/** Tasks that ask for an answer say so on a line of their own or in front of the title. */
export const readOnlyTask = (text: string) => /^[ \t>#*_-]*READ[ -]ONLY\b/m.test(text);

const bad = ({ checks }: JudgedPR) => checks === 'failed' || checks === 'conflict';
/** The pull requests to judge, or what is still missing. Results from before the stop may be about an older commit. */
export function finishedPRs(linked: LinkedPR[], stopped: number): JudgedPR[] | string {
  const result: JudgedPR[] = [], waiting: string[] = [], pending: string[] = [];
  for (const { url, state, noChecks, head, begunAt } of linked) {
    const checks = noChecks ? 'none' : 'passed', known = head && { head };
    if (state === 'merged') result.push({ url, state, ...known }); // Not checked again.
    // An older copy of a watcher names no commit, so its verdict could never become outdated.
    else if (begunAt < stopped || state !== 'closed' && (!head || !['passing', 'pending', 'failed', 'conflict'].includes(state ?? ''))) waiting.push(url);
    else if (state === 'closed') result.push({ url, state, ...known });
    else {
      if (state === 'pending') pending.push(url);
      result.push({ url, state: 'open', checks: state === 'pending' || state === 'failed' || state === 'conflict' ? state : checks, ...known });
    }
  }
  // Checks still running cannot make up for a problem.
  if (!result.some(bad)) waiting.push(...pending);
  return waiting.length ? `the checks of ${waiting.join(', ')}` : result;
}

const TRIES = 3, RETRY_MS = 60_000;
export function judgeRunner({ database, settings, tasks, prs, recheck, judge, log, now = Date.now }: JudgeRunner): () => Promise<void> {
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
      let open = new Map(tasks().map(task => [task.id, task]));
      outdate(open);
      const wanted = (task?: JudgeTask) => !!task && !!settings()?.on(task) && !readOnlyTask(task.text);
      const stops = LocalStore.stops(database, [...open.values()].filter(wanted).map(task => task.id));
      for (const known of [tries, waits]) for (const run of known.keys()) if (!stops.some(stop => stop.run === run)) known.delete(run);
      for (const { task: id, run, at } of stops) {
        const own = settings(), note = open.get(id), tried = tries.get(run);
        if (!own || !note || !wanted(note)) continue;
        const linked = prs(note), found = finishedPRs(linked, at);
        if (typeof found === 'string') {
          // No check of a closed one is planned, but it may be open again.
          if (linked.some(({ state, begunAt }) => state === 'closed' && begunAt < at)) recheck(id);
          if (waits.get(run) !== found) log(`Judging task ${id} waits for ${found}`);
          waits.set(run, found); continue;
        }
        waits.delete(run);
        // Bad checks need no model.
        if (!found.some(bad) && (tried && (tried.failed >= TRIES || tried.next > now()) || limit?.model === own.model && limit.until > now())) continue;
        const started = now(), { model, launchThinking } = own;
        const result = await judge({ id, revision: note.updated_at, run, model, ...(launchThinking && { launchThinking }), prs: found });
        open = new Map(tasks().map(task => [task.id, task])); // They may have changed meanwhile.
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
