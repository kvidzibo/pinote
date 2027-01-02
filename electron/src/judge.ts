// Judges every stop of an agent once its linked pull requests are green, again after another commit, and acts on the verdict. Red ones are left to the watcher alerts.
import type { DoneRequest, DoneResult, JudgedPR, JudgeProgress, JudgeRequest, JudgeResult, MergeRequest } from '../../backend/src/judge-task.ts';
import type { MergeResult } from '../../backend/src/pull-request.ts';
import { ALERT_DEFAULTS, EXPIRED_TOKENS, JUDGE_SENDS, OLDER_PI, judgeable, type ExpiredCache, type JudgeNow, type TaskOutlook } from './protocol.ts';
import { cacheFacts, cacheGone, cacheWritePrice, minutes, sessionUse, thousands } from './session-cache.ts';
import { judgedContent, LocalStore, TAKE_MS, type JudgeStep, type JudgeTry, type MergedPR, type OpenVerdict } from '../../pi/extension/local-store.ts';

export type JudgeTask = { editing?: boolean; /** When it was started last. */ started: string; tag: string | null; id: number; created_at: string; updated_at: string; text: string; agent_notes: Record<string, string | string[]> };
export type LinkedPR = { url: string; state?: string; noChecks: boolean; head?: string; merge?: string; checks?: MergedPR['checks']; begunAt: number; /** A check of it comes. */ planned?: true; /** Pending only because it is a draft. */ draft?: true };
export type JudgeRunner = {
  database: string;
  /** The saved settings, or nothing while no task can be judged. Without a model, or with its switch off, Judge is off for every task. `mergesSince`: when the user let Pinote
   * merge what the judge approves. `marksDone`: whether finished tasks are Done, or else Agent complete until the user accepts them, as is always one with something to read.
   * The rest is off unless set: starting the next step of a chain, `startsEarly` also before the user accepts a task left as Agent complete, and since when agents are sent back. For those: resuming a closed session, and how often without a message from the user.
   * `expired`: what to do before that with a session of `expiredTokens` or more that was not used for `cacheMinutes`; it is compacted first without this. `length`: of the reasons. `links`: suggested follow-ups become a chain. `accepts`: agents that ask are sent back with what they recommend. */
  settings(): { model: string; launchThinking?: string; mergesSince?: number; marksDone?: boolean; startsNext?: boolean; startsEarly?: boolean; links?: boolean; accepts?: boolean; sendsSince?: number; /** Why nobody is sent back all the same. */ sendsBarred?: string; resumes?: boolean; length?: JudgeRequest['length']; sends?: number; expired?: ExpiredCache; expiredTokens?: number; cacheMinutes?: number; /** Whether the user can ask for a check of any task: there is a model, and Judge is not off for all of them. */ asks?: boolean; on(task: Pick<JudgeTask, 'id' | 'created_at'>): boolean } | undefined;
  /** Started tasks. */
  tasks(): JudgeTask[];
  prs(task: JudgeTask): LinkedPR[];
  /** Asks for another check of the task's pull requests. */
  recheck(task: number): void;
  /** `progress` hears how it goes, for the judge log only. */
  judge(request: JudgeRequest, progress: (part: JudgeProgress) => void): Promise<JudgeResult>;
  /** Merges a pull request at the commit the judge read, unless `signal` ends that first. After a `failure`, which is safe to log, it may be merged or not. */
  merge(request: MergeRequest, signal: AbortSignal): Promise<MergeResult | { failure: string }>;
  /** Marks a task Done or Agent complete, always the latter with something to read; `failure` is safe to log. This and the next two ask again whether Judge is on once it is their turn. */
  complete(request: DoneRequest, task: JudgeTask, toRead: boolean): Promise<DoneResult | { failure: string }>;
  /** Starts this task of a chain while `allowed`; false when it did not start. */
  start(task: Pick<JudgeTask, 'id' | 'created_at'>, allowed: () => boolean): Promise<boolean>;
  /** Opens the closed Pi session of a task. `failed`: why it is not open, for the user; `retry`: nothing was tried yet.
   * `wanted`: whether it is still closed, with the reason waiting. */
  resume(task: JudgeTask, session: string, wanted: () => boolean): Promise<{ failed?: string; retry?: boolean }>;
  /** Has the open Pi sessions look for a reason left for them. */
  notify(): void;
  /** Whether the alert session has an alert of this task. */
  alerted(task: number): boolean;
  /** Whether it reported a fix for this task that no check has confirmed yet. */
  fixed(task: number): boolean;
  log(line: string): void;
  /** There is something new for the judge log. `text`: only more of what the model thinks or answers. */
  changed?(text: boolean): void;
  now?(): number;
};

/** The pull requests to judge, or which are not green yet. Results from before `since`, such as the stop, may be about an older commit. */
export function finishedPRs(linked: LinkedPR[], since: number): JudgedPR[] | string {
  const result: JudgedPR[] = [], waiting: string[] = [];
  for (const { url, state, noChecks, head, begunAt } of linked) {
    const known = head && { head };
    if (state === 'merged') result.push({ url, state, ...known }); // Not checked again.
    // An older copy of a watcher names no commit, so its verdict could never become outdated.
    else if (begunAt < since || state !== 'closed' && (!head || state !== 'passing')) waiting.push(`${url} (${begunAt < since ? 'not checked since' : state ?? 'unknown'})`);
    else if (state === 'closed') result.push({ url, state, ...known });
    else result.push({ url, state: 'open', checks: noChecks ? 'none' : 'passed', ...known });
  }
  return waiting.length ? `the checks of ${waiting.join(', ')}` : result;
}

/** What these pull requests get by themselves: checks that run, or a check still to come, also after `since`, such as the stop. Nothing when somebody has to act first. */
export function checksAhead(linked: LinkedPR[], since: number): TaskOutlook['checks'] {
  if (linked.some(({ state }) => state === 'failed' || state === 'conflict')) return;
  if (linked.some(({ state, draft }) => state === 'pending' && !draft)) return 'running';
  return linked.some(({ state, draft, begunAt, planned }) => planned && !draft && state !== 'merged' && (begunAt < since || state !== 'passing' && state !== 'closed')) ? 'due' : undefined;
}

const TRIES = 3, RETRY_MS = 60_000, NOTIFY_MS = 30_000, CLOSED_MS = 10 * 60_000, MERGE_MS = 5 * 60_000;
const NOT_SENT = 'sending agents back is off in the settings', NOT_ACCEPTED = 'accepting suggestions is off in the settings';
export function judgeRunner({ database, settings, tasks, prs, recheck, judge, merge, complete, start, resume, notify, alerted, fixed, log, changed = () => {}, now = Date.now }: JudgeRunner): { tick(): Promise<void>; withdraw(): void; note(task: number, step: Omit<JudgeStep, 'at'>): void; upcoming(): JudgeNow[]; outlook(): TaskOutlook[]; live(): JudgeNow | undefined; request(task: number, on: boolean): boolean } {
  // By run. A restart tries again.
  const tries = new Map<string, { failed: number; next: number }>(), waits = new Map<string, string>();
  // The same for open verdicts: when to try again, what was logged last, since when its session cannot be reached, and since when a pull request cannot be merged.
  const pauses = new Map<string, number>(), holds = new Map<string, string>(), blocked = new Map<string, number>(), unmerged = new Map<string, { url: string; since: number; stale?: number }>();
  /** When Pinote merged into a repository last, or may have. Its other pull requests may have conflicts since. It is not known from before `launched`. */
  const mergedInto = new Map<string, number>(), launched = now();
  let merging: { note: JudgeTask; url: string; since: number; stop: AbortController } | undefined;
  /** Whether Pinote may act on the verdict about a task: it is judged at every stop then. */
  const mayAct = (task?: JudgeTask) => !!task && !task.editing && !!settings()?.on(task) && judgeable(task);
  /** When the user asked for a check of each task that still waits for it. */
  const requests = (): Map<number, number> => settings()?.asks ? LocalStore.judgeRequests(database) : new Map();
  const mayJudge = (task: JudgeTask, asked: Map<number, number>) => mayAct(task) || !task.editing && asked.has(task.id);
  // The judge log: what happened to each stop before it is judged, with what became of its task's alerts since the last judgement, and the judgement going on. Nothing here may change what is judged or done.
  const before = new Map<string, JudgeStep[]>(), noted = new Map<number, JudgeStep[]>(); let judging: JudgeNow | undefined;
  type Step = Omit<JudgeStep, 'at'>;
  const logged = (save: () => void) => { try { save(); } catch (error) { log(`Judge log not saved: ${(error as Error).message}`); } changed(false); };
  /** Notes what happened after a stop was judged. */
  const record = (run: string, step: Step) => logged(() => LocalStore.addStep(database, run, { at: now(), ...step }));
  /** The same before that, once for each reason. */
  const recordBefore = (run: string, step: Step) => { const steps = before.get(run) ?? []; before.set(run, [...steps, { at: now(), ...step }].slice(-50)); changed(false); };
  /** `asked`: when the user asked for this judgement. */
  const stepsBefore = (run: string, task: number, asked?: number): JudgeStep[] => [...asked === undefined ? [] : [{ at: asked, step: 'asked' as const }], ...noted.get(task) ?? [], ...before.get(run) ?? []].sort((a, b) => a.at - b.at);
  /** Notes what became of a task's alerts: with its last judgement, or with the next one, also if that is about a later stop. */
  const note = (task: number, step: Step) => logged(() => {
    const last = LocalStore.lastStop(database, task);
    if (last && !last.working && !LocalStore.stops(database, [task]).length) LocalStore.addStep(database, last.run, { at: now(), ...step });
    else noted.set(task, [...noted.get(task) ?? [], { at: now(), ...step }].slice(-50));
  });
  const hold = (run: string, task: number, why: string) => {
    if (holds.get(run) !== why) { log(`Verdict on task ${task} not acted on: ${why}`); record(run, { step: 'held', why }); }
    holds.set(run, why);
  };
  let busy = false, limit: { model: string; until: number } | undefined;
  /** A verdict no longer counts once an open pull request it judged has another commit. */
  const outdate = (open: Map<number, JudgeTask>): boolean => {
    let found = false;
    for (const { task, run, commits } of LocalStore.judgedCommits(database, [...open.keys()])) {
      const note = open.get(task), moved = note && prs(note).find(({ url, head }) => head && commits[url] && commits[url] !== head);
      if (!moved) continue;
      LocalStore.outdateVerdict(database, run, true); found = true;
      log(`Verdict on task ${task} outdated: ${moved.url} has commit ${moved.head!.slice(0, 12)}`);
      record(run, { step: 'outdated', why: `${moved.url} has another commit, ${moved.head!.slice(0, 7)}` });
    }
    return found;
  };
  const change = (item: OpenVerdict, verdict: OpenVerdict['verdict'], reason: string, why: string, sent?: number) => {
    if (!LocalStore.changeVerdict(database, item.run, verdict, reason, sent)) return;
    log(`Verdict on task ${item.task} is now ${verdict}: ${why}`); record(item.run, { step: 'changed', verdict, why: reason });
  };
  const mayMerge = (note: JudgeTask) => mayAct(note) && settings()?.mergesSince !== undefined;
  /** What speaks against merging an approved pull request now, also while that is under way. */
  const against = (note: JudgeTask, next: LinkedPR, since: number): string | undefined => {
    const green = finishedPRs([next], since);
    return !mayMerge(note) ? 'Pinote may not merge' : typeof green === 'string' ? `it waits for ${green}` : green[0].state === 'closed' ? `${next.url} is closed` : alerted(note.id) ? 'the alert session works on it' : undefined;
  };
  /** Merges an approved pull request once a check since the verdict, and since the last merge into its repository, finds it green. */
  const mergeNext = async (item: OpenVerdict, note: JudgeTask, next: LinkedPR) => {
    const { task, run } = item, { url } = next, repository = url.slice(0, url.lastIndexOf('/')).toLowerCase(), since = Math.max(item.at, mergedInto.get(repository) ?? launched);
    if (!item.diffs[url]) { LocalStore.outdateVerdict(database, run, true); record(run, { step: 'outdated', why: `${url} was not read for a merge` }); return log(`Verdict on task ${task} outdated: ${url} was not read for a merge`); }
    const why = against(note, next, since);
    if (why) { if (next.begunAt < since) recheck(task); else unmerged.delete(run); return hold(run, task, why); }
    const head = item.commits[url], stop = new AbortController(); merging = { note, url, since, stop };
    const answer = await merge({ id: task, revision: note.updated_at, run, url, head }, stop.signal).finally(() => { merging = undefined; });
    if ('merged' in answer || 'failure' in answer) mergedInto.set(repository, now());
    const result = 'failure' in answer ? { waits: answer.failure } : answer;
    if ('merged' in result) {
      recheck(task); record(run, { step: 'merged', url });
      return log(`Judge merged ${url} at commit ${head.slice(0, 12)}${result.commit ? ` as ${result.commit.slice(0, 12)}` : ''} for task ${task}`);
    }
    if (stop.signal.aborted) return hold(run, task, `the merge of ${url} was stopped`); // The next tick says why.
    // What its watcher does not know yet does not count, unless the host said so before and the watcher found it green since.
    const known = unmerged.get(run), stale = 'stale' in result, from = known?.url === url && (!stale || known.stale !== undefined && next.begunAt >= known.stale) ? known.since : now();
    unmerged.set(run, { url, since: from, ...(stale && { stale: now() }) });
    const refused = 'refused' in result, problem = refused ? result.refused : result.waits;
    if (refused || now() - from > MERGE_MS) return change(item, 'needs_user', `${url} was not merged: ${problem}`, `${url} was not merged: ${problem}`);
    hold(run, task, `${url} cannot be merged yet: ${problem}`); pauses.set(run, now() + NOTIFY_MS); recheck(task);
  };
  /** The next pull request to merge. One closed since it was approved is not left out: those after it may need it. */
  const nextPR = (item: OpenVerdict, linked: LinkedPR[]) => linked.find(({ url, state }) => state !== 'merged' && (state !== 'closed' || item.diffs[url]));
  /** What was approved before Pinote was allowed to merge is left to the user. */
  const mergeAllowed = ({ at }: OpenVerdict) => { const since = settings()?.mergesSince; return since !== undefined && at >= since; };
  const finish = async (item: OpenVerdict, note: JudgeTask, linked: LinkedPR[]) => {
    if (linked.some(({ state }) => state !== 'merged')) {
      const next = nextPR(item, linked);
      // No other check of a closed one is planned, but it may be opened and merged again.
      if (linked.some(({ state, begunAt }) => state === 'closed' && begunAt < now() - CLOSED_MS)) recheck(note.id);
      if (next && mergeAllowed(item)) await mergeNext(item, note, next);
      return;
    }
    const own = settings(), review = item.toRead || !own?.marksDone, early = own?.startsEarly && (review || own.startsNext);
    const { id, updated_at: revision } = note, result = await complete({ id, revision, run: item.run, merged: linked.map(({ url }) => url),
      prs: linked.map(({ url, merge, checks }) => ({ url, ...(merge && { merge }), ...(checks && { checks }) })), ...(review && { review }), ...(early && { early }) }, note, item.toRead);
    if ('failure' in result) { hold(item.run, id, result.failure); pauses.set(item.run, now() + RETRY_MS); return; }
    if (result.problem) return change(item, 'needs_user', result.problem, 'its worktrees could not be confirmed');
    if (!result.changed) return hold(item.run, id, 'the task or its agent went on');
    log(`Judge marked task ${id} ${review ? 'Agent complete' : 'Done'}${item.toRead ? ', as there is something to read' : ''}${result.created ? `; created its ticked follow-ups ${result.created.join(', ')}` : ''}${result.next?.length ? `; ready in its chain: ${result.next.map(task => task.id).join(', ')}` : ''}`);
    record(item.run, { step: review ? 'complete' : 'done' });
    for (const task of result.next ?? []) {
      // The settings may change while an earlier one opens, or this one waits for its turn.
      const barred = () => { const own = settings(); return !own?.on(task) ? 'Judge is off' : result.early && !own.startsEarly ? 'starting the next chain step before the review is off in the settings' : review ? LocalStore.openVerdicts(database, [id]).some(open => open.run === item.run && !open.touched) ? undefined : `its agent or the user went on with task ${id}` : !own.marksDone ? 'finished tasks are left as Agent complete' : !own.startsNext ? 'starting the next chain step is off in the settings' : undefined; };
      const started = !barred() && await start(task, () => !barred()), why = !started && barred();
      if (why) log(`Task ${task.id} not started: ${why}`);
      record(item.run, { step: started ? 'started' : 'not_started', task: task.id, ...(why && { why }) });
    }
  };
  /** A session that stays out of reach is the user's to sort out. */
  const unreachable = (item: OpenVerdict, why: string) => {
    const since = blocked.get(item.run) ?? now(); blocked.set(item.run, since);
    if (now() - since > TAKE_MS) change(item, 'needs_user', `Its Pi session cannot be reached (${why}): ${item.reason}`, why); else hold(item.run, item.task, why);
  };
  /** Why a reason may not wait for its session any longer. */
  const revoked = ({ task, at, sends, answers }: OpenVerdict, own: NonNullable<ReturnType<typeof settings>>, note: JudgeTask) => !own.on(note) ? 'Judge is off' : !(at >= own.sendsSince!) ? NOT_SENT : answers && !own.accepts ? NOT_ACCEPTED
    : sends > (own.sends ?? JUDGE_SENDS.default) ? 'it was sent back often enough' : alerted(task) ? 'the alert session works on it' : undefined;
  /** A large session whose prompt cache expired, and what the settings say about it. Nothing for one that goes on as it is. */
  const expiredCache = ({ task, file }: OpenVerdict, { expired, expiredTokens = EXPIRED_TOKENS.default, cacheMinutes = ALERT_DEFAULTS.cacheMinutes }: NonNullable<ReturnType<typeof settings>>, state: string): { ask?: string; compacts?: string } | undefined => {
    const use = sessionUse(file), at = now(), costly = !!use?.tokens && use.tokens >= expiredTokens && cacheGone(use, cacheMinutes, at), choice = !costly ? 'send' : expired ?? 'compact';
    log(`Cache of task ${task} before it is sent back: ${state} session, ${use ? cacheFacts(use, expiredTokens, cacheMinutes, at) : 'no complete reply'}; setting ${expired ?? 'compact'}; ${{ send: 'goes on as it is', ask: 'asks the user', compact: 'compacts first' }[choice]}`);
    if (!costly || choice === 'send') return;
    const { tokens, usedAt, changed } = use!, size = `${thousands(tokens!)} tokens, idle for ${minutes(at - usedAt)} min`;
    if (choice === 'compact') return { compacts: size };
    // The price of another model says nothing about the next request.
    const price = use!.otherModel ? undefined : cacheWritePrice(file);
    return { ask: `Its prompt cache ${changed ? `no longer counts, as ${changed}` : 'expired'} (${size}${price ? `, about $${(tokens! * price).toFixed(2)} for the first request` : ''})` };
  };
  /** Why the user's settings keep Pinote from sending an agent back. */
  const notSent = ({ at, answers }: OpenVerdict): string | undefined => {
    const own = settings();
    return own?.sendsSince === undefined || own.sendsBarred ? own?.sendsBarred ?? NOT_SENT : at < own.sendsSince ? 'it is from before sending agents back was turned on' : answers && !own.accepts ? NOT_ACCEPTED : undefined; // Left to the user.
  };
  const sendBack = async (item: OpenVerdict, note: JudgeTask) => {
    const { task, run, reason, sent, answers } = item, own = settings(), barred = notSent(item);
    if (barred || !own) return hold(run, task, barred ?? NOT_SENT);
    if (sent !== null) {
      // An agent that took the reason works again, and its verdict no longer counts.
      // One that began to compact since this was read has more time.
      if (now() - sent > TAKE_MS) change(item, 'needs_user', `Its Pi session did not take this: ${reason}`, 'its session did not go on', sent);
      else { pauses.set(run, now() + NOTIFY_MS); notify(); }
      return;
    }
    // Not much later than the user expects it, even if the session can be reached again by now.
    if (now() - (blocked.get(run) ?? now()) > TAKE_MS) return unreachable(item, 'it was out of reach for too long');
    const most = own.sends ?? JUDGE_SENDS.default, times = `${item.sends} time${item.sends === 1 ? '' : 's'}`;
    if (item.sends >= most) return change(item, 'needs_user', `Sent back ${times} already: ${reason}`, `sent back ${times} without a message from the user`);
    if (alerted(task)) return hold(run, task, 'the alert session works on it');
    const { state, session } = LocalStore.sessionState(database, task, item.file);
    if (state === 'elsewhere') return unreachable(item, 'its session is open without the task, or the task in another session');
    if (state === 'gone' || !session) return change(item, 'needs_user', `Its Pi session is gone: ${reason}`, 'its session is gone');
    const closed = () => change(item, 'needs_user', `Its Pi session is closed: ${reason}`, 'its session is closed, and resuming it is off in the settings');
    if (state === 'closed' && !own.resumes) return closed();
    const { ask, compacts } = expiredCache(item, own, state) ?? {};
    if (ask) return change(item, 'needs_user', `${ask}: ${reason}`, 'its prompt cache expired, and the settings say to ask');
    if (!LocalStore.sendBack(database, run, !!compacts)) return;
    log(`Task ${task} sent back to its ${state} Pi session, ${item.sends + 1} of ${most}${answers ? `, with its recommendation accepted for ${answers.length} question${answers.length === 1 ? '' : 's'}` : ''}`);
    record(run, { step: 'sent_back', count: item.sends + 1, of: most, why: state, asks: true, ...(compacts && { compacts }), ...(answers && { answers }) });
    if (state === 'open') { pauses.set(run, now() + NOTIFY_MS); notify(); return; }
    // The user may open it, or type something, while this waits for its turn. After too long the session would not take the reason.
    const begun = now();
    const { failed, retry } = await resume(note, session, () => {
      const own = settings(); // The database may have been too busy to withdraw it.
      return !!own?.resumes && LocalStore.sessionState(database, task, item.file).state === 'closed' &&
        LocalStore.openVerdicts(database, [task]).some(open => open.run === run && open.sent !== null && now() - open.sent <= TAKE_MS && !open.touched && !revoked(open, own, note));
    });
    if (!failed) return;
    if (LocalStore.takeBack(database, run, true)) record(run, { step: 'withdrawn', why: `its Pi session was not resumed: ${failed}` });
    // The user opened it meanwhile, and it compacts already.
    else if (LocalStore.openVerdicts(database, [task]).some(open => open.run === run && open.compacting)) { pauses.set(run, now() + NOTIFY_MS); return; }
    const then = settings();
    if (then?.sendsSince !== undefined && !then.resumes && then.on(note)) return closed();
    blocked.set(run, blocked.get(run) ?? begun);
    if (retry) { pauses.set(run, now() + RETRY_MS); unreachable(item, 'its session could not be resumed yet'); }
    else change(item, 'needs_user', `Its Pi session was not resumed (${failed}): ${reason}`, 'its session could not be resumed');
  };
  /** Acts on verdicts, each in the task's current state. */
  const act = async () => {
    const read = () => new Map(tasks().map(task => [task.id, task])), items = LocalStore.openVerdicts(database, [...read().keys()]);
    for (const known of [pauses, holds, blocked, unmerged]) for (const run of known.keys()) if (!items.some(item => item.run === run)) known.delete(run);
    for (const item of items) {
      const { task, run, verdict } = item, note = read().get(task);
      if (!note || note.editing || outdate(new Map([[task, note]]))) continue;
      if (judgedContent(note) !== item.content) { LocalStore.outdateVerdict(database, run); log(`Verdict on task ${task} outdated: the task was edited or started again`); record(run, { step: 'outdated', why: 'the task was edited or started again' }); continue; }
      // Nothing may follow from it. Judge is on now, so it reads this stop itself, unless its agent was interrupted.
      if (item.advice && !item.interrupted && mayAct(note)) { LocalStore.outdateVerdict(database, run, true); log(`Verdict on task ${task} outdated: it was only asked for, and Judge is on now`); record(run, { step: 'outdated', why: 'it was only asked for, and Judge is on now' }); continue; }
      if (item.complete || item.advice || item.untold || verdict === 'needs_user' || !mayAct(note)) continue;
      if ((pauses.get(run) ?? 0) > now()) continue;
      if (item.touched) { hold(run, task, 'the user typed or sent something'); continue; }
      if (verdict === 'send_back') await sendBack(item, note);
      else await finish(item, note, prs(note));
    }
  };
  /** Takes back a reason no session has taken yet, after Judge or what it needs was switched off, the alert session got the task or a pull request got another commit. Also while a model is asked.
   * Stops a merge that may no longer happen. */
  const withdraw = () => {
    if (merging && !mayMerge(merging.note)) merging.stop.abort(); // Known without a database, which could be busy.
    try {
      const open = new Map(tasks().map(task => [task.id, task])), own = settings(), note = merging && open.get(merging.note.id), next = note && prs(note).find(({ url }) => url === merging!.url);
      if (merging && (!next || against(note, next, merging.since))) merging.stop.abort();
      if (!own) return; // Not known while Pinote starts or closes.
      outdate(open);
      for (const item of LocalStore.openVerdicts(database, [...open.keys()])) {
        const { task, run, sent } = item, why = sent === null ? undefined : revoked(item, own, open.get(task)!);
        if (why && LocalStore.takeBack(database, run)) { log(`Task ${task} no longer sent back: ${why}`); record(run, { step: 'withdrawn', why }); }
      }
    } catch { merging?.stop.abort(); /* Busy: the next tick does the rest. */ }
  };
  /** What a stop still waits for, or the pull requests to judge it with. */
  const ready = (id: number, linked: LinkedPR[], at: number) => { const found = finishedPRs(linked, at); return typeof found !== 'string' && alerted(id) ? 'the alert session, which works on it' : LocalStore.textSent(database, id, at) ? 'its agent to go on with what you sent' : found; };
  /** Asks the model about a stop, and saves that as one try. A stop that turns out not to be ready was none. */
  const ask = async (request: JudgeRequest, stopped: number, failed: number, asked?: number): Promise<JudgeResult> => {
    const { run, id: task, model } = request, steps: JudgeStep[] = stepsBefore(run, task, failed ? undefined : asked), started = now(), add = (step: Step) => { steps.push({ at: now(), ...step }); };
    if (failed) add({ step: 'try', count: failed + 1, of: TRIES });
    const entry: JudgeTry = { run, task, stopped, started, ended: null, model: null, thinking: null, usd: null, session: null, verdict: null, reason: null, failure: null, steps }, row: JudgeNow = { task, run, state: 'judging', stopped, since: started, steps };
    judging = row;
    const save = () => logged(() => { row.id = LocalStore.saveTry(database, entry, row.id); });
    changed(false);
    const result = await judge(request, ({ checked, sent, session, again, thinking, text }) => {
      if (judging !== row) return;
      if (checked) { add({ step: 'checked', ...checked }); changed(false); }
      if (sent) { entry.model = row.model = model; entry.thinking = row.thinking = sent; add({ step: 'sent' }); save(); }
      if (session) { entry.session = row.session = session; save(); }
      if (again) delete row.thought, delete row.answer;
      if (thinking !== undefined) { if (row.thought === undefined && !steps.some(({ step }) => step === 'thought')) add({ step: 'thought' }); row.thought = (row.thought ?? '') + thinking; changed(true); }
      if (text !== undefined) { row.answer = (row.answer ?? '') + text; changed(true); }
    }).finally(() => { judging = undefined; });
    const { failure, retryAt, verdict, reason } = result;
    if (failure !== undefined) {
      Object.assign(entry, { ended: now(), failure }); add({ step: 'failed', why: failure });
      add(retryAt ? { step: 'limit', until: retryAt } : failed + 1 < TRIES ? { step: 'retry', count: failed + 2, of: TRIES, until: now() + RETRY_MS * 5 ** failed } : { step: 'gave_up', count: TRIES });
    } else if (verdict) {
      Object.assign(entry, { ended: now(), verdict, reason: reason ?? '', model: result.model ?? null, thinking: result.thinking ?? null, usd: result.usd ?? null });
      add({ step: 'answered', verdict, why: reason ?? '' }); if (result.followUps) add({ step: 'suggested', tasks: result.followUps.map(({ title, ticked }) => ({ title, ...(ticked && { ticked: true }) })) }); if (!result.changed) add({ step: 'dropped' });
    } else if (row.id === undefined) { if (result.moved) recordBefore(run, { step: 'waited', why: 'another check, as a pull request changed since the last one' }); return result; }
    else entry.ended = now();
    save(); before.delete(run); noted.set(task, (noted.get(task) ?? []).filter(({ at }) => at > started)); return result;
  };
  const upcoming = (): JudgeNow[] => {
    const own = settings(), asked = requests(), open = own && new Map(tasks().filter(task => mayJudge(task, asked)).map(task => [task.id, task])), rows: JudgeNow[] = judging ? [judging] : [];
    if (own) for (const { task: id, run, at } of LocalStore.stops(database, [...open!.keys()], [...asked.keys()])) {
      const note = open!.get(id)!, tried = tries.get(run);
      if (run === judging?.run || Date.parse(note.started) > at || tried && tried.failed >= TRIES) continue;
      const why = ready(id, prs(note), at), row = { task: id, run, stopped: at, since: at, steps: stepsBefore(run, id, tried?.failed ? undefined : asked.get(id)) };
      rows.push(typeof why === 'string' ? { ...row, state: 'waiting', why } : limit?.model === own.model && limit.until > now() ? { ...row, state: 'limit', until: limit.until }
        : tried && tried.next > now() ? tried.failed ? { ...row, state: 'retry', until: tried.next, count: tried.failed + 1, of: TRIES } : { ...row, state: 'waiting', why: 'another check of its pull requests' } : { ...row, state: 'next' });
    }
    return rows;
  };
  /** What Pinote does next about an open verdict, or why it leaves that to the user. Neither when a check or an alert decides. */
  const plan = (item: OpenVerdict, note: JudgeTask, linked: LinkedPR[]): Pick<TaskOutlook, 'next' | 'left'> => {
    const { run, verdict, commits, touched } = item, own = settings(), next = (why: string, short?: string, now = false) => ({ next: { why, ...(short && { short }), ...(now && { now: true as const }) } });
    // The next tick finds these out of date. After an edit, nobody judges the stop again.
    if (mayAct(note) && linked.some(({ url, head }) => head && commits[url] && commits[url] !== head)) return { next: { why: 'the judge reads it again, as a PR has another commit', judge: 'waits' } };
    if (item.complete || judgedContent(note) !== item.content) return {};
    if (item.advice && mayAct(note)) return item.interrupted ? { left: 'you only asked for its verdict' } : { next: { why: 'the judge reads it again, as Judge is on now', judge: 'waits' } };
    if (verdict === 'needs_user') return { left: 'you have to decide, answer or read something' };
    if (touched) return { left: 'you typed or sent something since' };
    if (!mayAct(note)) return { left: !own ? 'the judge cannot run now' : note.editing ? 'its text is being edited' : judgeable(note) ? 'Judge is off' : 'it is READ ONLY' };
    if (item.untold) return { left: OLDER_PI };
    const held = (blocked.has(run) || unmerged.has(run)) && holds.get(run);
    if (verdict === 'send_back') {
      const left = notSent(item);
      if (left) return { left };
      if (item.compacting || item.sent !== null) return next(item.compacting ? 'its Pi session is compacted, then its agent goes on' : 'its agent is sent back to it', 'Sending agent back', true);
      return held ? next(`Pinote sends its agent back: ${held}`, 'Send-back on hold') : next('Pinote sends its agent back', 'Sends agent back next');
    }
    if (linked.every(({ state }) => state === 'merged')) return next(own!.marksDone && !item.toRead ? 'Pinote marks it Done' : 'Pinote marks it Agent complete');
    const pr = nextPR(item, linked);
    if (!pr || pr.state === 'closed') return { left: 'a PR was closed without a merge' };
    if (!mergeAllowed(item)) return { left: own!.mergesSince === undefined ? 'merging approved PRs is off' : 'it is from before merging approved PRs was turned on' };
    const number = `PR #${pr.url.slice(pr.url.lastIndexOf('/') + 1)}`, since = Math.max(item.at, mergedInto.get(pr.url.slice(0, pr.url.lastIndexOf('/')).toLowerCase()) ?? launched);
    if (merging?.url === pr.url) return next(`Pinote merges ${number}`, `Merging ${number}`, true);
    if (pr.state === 'passing' && pr.begunAt >= since) return held ? next(`Pinote merges ${number}: ${held}`, `${number} merge on hold`) : next(`Pinote merges ${number}`, `${number} merges next`);
    return checksAhead([pr], since) ? next(`Pinote merges ${number} after another check`, `${number} merges after a check`) : {};
  };
  /** What only this process knows about the tasks in progress, for their status in the list. */
  const outlook = (): TaskOutlook[] => {
    const notes = tasks(), ids = notes.map(({ id }) => id), asked = requests(), stops = LocalStore.lastStops(database, ids), used = LocalStore.sessionsUsed(database, ids);
    const open = new Map(LocalStore.openVerdicts(database, ids).map(item => [item.task, item])), rows = new Map(upcoming().map(row => [row.task, row])), verdicts = LocalStore.verdicts(database);
    // One that is not started yet has nothing but the request.
    return [...[...asked.keys()].filter(id => !ids.includes(id)).map((task): TaskOutlook => ({ task, asked: true })), ...notes.flatMap(note => {
      const { id } = note, stop = stops.get(id), started = Date.parse(note.started) || 0, item = open.get(id), row = rows.get(id);
      const known: TaskOutlook = { task: id, ...((used.get(id) ?? -1) >= started && { used: true }), ...(fixed(id) && { fixed: true }), ...(asked.has(id) && { asked: true }) };
      if (stop?.working) known.works = stop.at;
      else if (stop && stop.at >= started) { // One from before says nothing about this start.
        const linked = prs(note), checks = checksAhead(linked, stop.at);
        Object.assign(known, { stopped: stop.at, ...(stop.touched && { touched: true }), ...(checks && { checks }), ...(item && plan(item, note, linked)) });
        // Pinote cannot act on a stop that an older pi-note recorded.
        const shown = item ? undefined : verdicts[id];
        const last = shown && shown.at >= stop.at ? shown : undefined;
        // It can be about the stop before a crash that left nothing to read.
        const earlier = !!last && !last.outdated && LocalStore.stops(database, [id], [id]).length > 0;
        if (last && !last.outdated && !earlier && last.verdict !== 'needs_user') known.left = OLDER_PI;
        if (typeof ready(id, linked, stop.at) === 'string') known.held = true;
        if (row && checks) known.reads = true;
        // One that waits for checks nobody makes, such as those of a draft, does not come.
        if (row && typeof finishedPRs(linked, row.stopped) !== 'string') known.next = { ...(row.until && { until: row.until }), judge: row.state === 'judging' ? 'reads' : 'waits', why: row.state === 'judging' ? 'the judge reads it now' : row.state === 'limit' ? 'the judge waits for its usage limit'
          : row.state === 'retry' ? `the judge failed, and tries again (${row.count} of ${row.of})` : row.state === 'next' ? 'the judge reads it next' : `the judge waits for ${row.why}` };
        else if ((tries.get(stop.run)?.failed ?? 0) >= TRIES) known.gaveUp = true;
        else if (earlier) known.missed = 'interrupted';
        else if (!row && !item && (!last || last.outdated) && mayAct(note)) known.missed = last ? 'changed' : 'interrupted';
      }
      return Object.keys(known).length > 1 ? [known] : [];
    })];
  };
  /** Asks for one check of a task's last stop, or the next one, or takes that back. False when nothing changed, as with a verdict that counts. */
  const request = (task: number, on: boolean): boolean => {
    const note = tasks().find(({ id }) => id === task), stop = LocalStore.lastStop(database, task), over = !!note && !!stop && !stop.working && stop.at >= (Date.parse(note.started) || 0);
    const last = on && over && !LocalStore.stops(database, [task], [task]).length ? LocalStore.verdicts(database)[task] : undefined, done = !!last && !last.outdated && last.at >= stop!.at, changes = !done && LocalStore.requestJudge(database, task, on ? now() : null);
    if (on && over && changes) tries.delete(stop.run);
    log(`Check of task ${task} ${on ? 'asked for' : 'taken back'} by the user${!on ? changes ? '' : ': there was none' : done ? ': not needed, as it has a verdict' : !changes ? ': it is not open' : !over ? ', once its agent stops' : ''}${on && note && !mayAct(note) ? ', for its verdict and follow-ups only' : ''}`);
    changed(false); return changes;
  };
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      let open = new Map(tasks().map(task => [task.id, task]));
      outdate(open);
      if (settings()) { await act(); open = new Map(tasks().map(task => [task.id, task])); }
      const asked = requests(), stops = LocalStore.stops(database, [...open.values()].filter(task => mayJudge(task, asked)).map(task => task.id), [...asked.keys()]);
      for (const id of noted.keys()) if (!open.has(id)) noted.delete(id);
      for (const known of [tries, waits, before]) for (const run of known.keys()) if (!stops.some(stop => stop.run === run)) known.delete(run);
      for (const { task: id, run, at } of stops) {
        // The user may have asked for it, or taken that back, while another one was judged.
        const own = settings(), note = open.get(id), tried = tries.get(run), asks = requests(), since = asks.get(id);
        if (!own || !note || !mayJudge(note, asks) || Date.parse(note.started) > at) continue; // That stop was before it was started again.
        const linked = prs(note), found = ready(id, linked, at);
        if (typeof found === 'string') {
          // No check of a closed one is planned, but it may be open again.
          if (linked.some(({ state, begunAt }) => state === 'closed' && begunAt < at)) recheck(id);
          if (waits.get(run) !== found) { log(`Judging task ${id} waits for ${found}`); recordBefore(run, { step: 'waited', why: found }); }
          waits.set(run, found); continue;
        }
        waits.delete(run);
        if (tried && (tried.failed >= TRIES || tried.next > now()) || limit?.model === own.model && limit.until > now()) continue;
        LocalStore.judgeAgain(database, run, since !== undefined); for (const known of [pauses, holds, blocked, unmerged]) known.delete(run); // Those are about the verdict before.
        const started = now(), acts = mayAct(note), { model, launchThinking, mergesSince, length, links, accepts, sendsSince } = own;
        const result = await ask({ id, revision: note.updated_at, run, content: judgedContent(note), model, ...(launchThinking && { launchThinking }), ...(acts && mergesSince !== undefined && { merges: true }), ...(length && { length }), ...(links && { links }), ...(acts && accepts && sendsSince !== undefined && { accepts: true }), ...(since !== undefined && { asked: true }), ...(!acts && { advice: true }), prs: found }, at, tried?.failed ?? 0, since);
        open = new Map(tasks().map(task => [task.id, task])); // They may have changed meanwhile.
        if (result.moved) { log(`Task ${id} not judged: a pull request changed since its last check`); recheck(id); tries.set(run, { failed: tried?.failed ?? 0, next: now() + NOTIFY_MS }); continue; }
        if (result.failure === undefined) {
          log(!result.changed ? `Task ${id} not judged: it changed or its agent went on` : `Judged task ${id}: ${result.verdict} ` +
            (result.model ? `by ${model}, ${result.thinking} thinking, ${result.usd == null ? 'cost unknown' : '$' + result.usd.toFixed(4)}, ${now() - started} ms` : 'without a model: too long for it') +
            (result.worthKnowing ? `; ${result.worthKnowing.length} worth knowing` : '') +
            (result.followUps ? `; suggested follow-ups ${result.followUps.map(({ id, ticked }) => id + (ticked ? ' (ticked)' : '')).join(', ')}` : ''));
          continue;
        }
        if (result.retryAt) { limit = { model, until: result.retryAt }; log(`Task ${id} not judged by ${model}: ${result.failure} Trying again at ${new Date(result.retryAt).toISOString()}`); continue; }
        const failed = (tried?.failed ?? 0) + 1;
        tries.set(run, { failed, next: now() + RETRY_MS * 5 ** (failed - 1) });
        log(`Task ${id} not judged by ${model}: ${result.failure} ${failed < TRIES ? `Try ${failed} of ${TRIES}` : 'Giving up until its agent stops again or the user asks'}`);
      }
    } finally { busy = false; }
  };
  return { tick, withdraw, note, upcoming, outlook, live: () => judging, request };
}
