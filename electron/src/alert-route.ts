// Gives watcher alerts to the alert session, or with 'Judge decides' to whichever agent fixes them for less: the task's own session while its prompt cache lasts, or else the alert session.
import { ACTIVE } from '../../pi/alert-queue.ts';
import type { FieldAlert, SendMode } from '../../pi/field-events.ts';
import { LocalStore, TAKE_MS, type JudgeStep } from '../../pi/extension/local-store.ts';
import type { startFieldWatchers } from '../../pi/watcher-host.ts';
import type { JudgeTask } from './judge.ts';
import { ALERT_DEFAULTS, type AlertSession } from './protocol.ts';
import { cacheFacts, cacheGone, minutes, sessionUse, thousands } from './session-cache.ts';

export type AlertHost = Pick<Awaited<ReturnType<typeof startFieldWatchers>>, 'alerts' | 'alertQueue' | 'compareConflicts' | 'dueConflicts' | 'handOver' | 'sendToSession'>;
export type AlertRouter = {
  database: string;
  /** Nothing while the watchers do not run. */
  host(): AlertHost | undefined;
  /** The saved settings. */
  settings(): AlertSession;
  /** Whether alerts may be sent without the user now. */
  ready(): boolean;
  /** Started tasks with Judge on, by ID. */
  judged(): Map<number, JudgeTask>;
  /** Opens the alert session in Kitty. */
  open(host: AlertHost): Promise<void>;
  /** Opens the closed Pi session of a task in the background, if that is still `wanted`. `failed`: why it is not open. */
  resume(task: JudgeTask, session: string, wanted: () => boolean): Promise<{ failed?: string }>;
  /** The alert session has another alert. */
  sent(): void;
  /** For the judge log. */
  note(task: number, step: Omit<JudgeStep, 'at'>): void;
  log(line: string): void;
  failed(text: string, error: unknown): void;
  now?(): number;
};
/** `own`: the task's own agent, in this session; `expires`: when its cache does. `wait`: neither yet, and not until the user goes on when they `typed`. `stopped`: when the task's own agent did. `why` is for the user, `facts` for the log. */
export type AgentChoice = { agent: 'own' | 'session' | 'wait'; why: string; typed?: true; facts?: string; session?: string; closed?: boolean; expires?: number; stopped?: number };

/** Who should fix an alert of this task now. */
export function chooseAgent(database: string, task: number, settings: AlertSession, now: number): AgentChoice {
  const stop = LocalStore.lastStop(database, task);
  return { ...choose(database, task, stop, settings, now), ...(stop && !stop.working && { stopped: stop.at }) };
}
function choose(database: string, task: number, stop: ReturnType<typeof LocalStore.lastStop>, { ownTokens = ALERT_DEFAULTS.ownTokens, cacheMinutes = ALERT_DEFAULTS.cacheMinutes }: AlertSession, now: number): AgentChoice {
  if (!stop) return { agent: 'session', why: 'the task has no session of its own' };
  if (stop.working) return { agent: 'wait', why: 'its own agent works' };
  if (stop.touched) return { agent: 'wait', typed: true, why: 'you typed or sent something after its own agent stopped' };
  const { state, session } = LocalStore.sessionState(database, task, stop.file);
  if (state === 'elsewhere') return { agent: 'session', why: 'its own session is open without the task, or the task in another session' };
  if (state === 'gone' || !session) return { agent: 'session', why: 'its own session is gone' };
  const use = sessionUse(stop.file);
  if (!use) return { agent: 'session', why: 'its own session has no complete reply' };
  const { tokens, usedAt, changed } = use, idle = now - usedAt;
  const facts = `${state} session, ${cacheFacts(use, ownTokens, cacheMinutes, now)}`;
  if (changed || tokens === undefined) return { agent: 'session', facts, why: `the cache of its own session no longer counts: ${changed}` };
  if (cacheGone(use, cacheMinutes, now)) return { agent: 'session', facts, why: `its own session was idle for ${minutes(idle)} min, and its cache lasts ${cacheMinutes}` };
  if (tokens >= ownTokens) return { agent: 'session', facts, why: `its own session has ${thousands(tokens)} tokens, and the limit is ${thousands(ownTokens)}` };
  return { agent: 'own', facts, why: `its session has ${thousands(tokens)} tokens and was idle for ${minutes(idle)} min, so its cache still counts`, session, closed: state === 'closed', expires: usedAt + cacheMinutes * 60_000 };
}

export function alertRouter({ database, host, settings, ready, judged, open, resume, sent, note, log, failed, now = Date.now }: AlertRouter) {
  // One request at a time, or two could open two tabs.
  let work: Promise<unknown> = Promise.resolve(), routing = false;
  /** Alerts that wait although nothing is ahead of them, by task, and why. */
  const waiting = new Map<number, AgentChoice>();
  const turn = <T>(run: (host: AlertHost) => Promise<T>): Promise<T> => {
    const mine = work.then(() => { const watching = host(); if (!watching) throw new Error('Field watchers are not running.'); return run(watching); });
    work = mine.catch(() => {}); return mine;
  };
  /** Whether alerts of this task are sent without the user. */
  const automatic = (task: number) => settings().auto === true || settings().auto === 'judge' && judged().has(task);
  /** Differs once the user or a session did something about a task's alerts. */
  const place = (id: number) => host()?.alertQueue.mark(id);
  /** Puts alerts into the alert session's queue, and opens the session when it is closed. */
  const queue = async <T>(watching: AlertHost, put: () => T, queued: (result: T) => boolean): Promise<T> => {
    const { model, thinking } = settings();
    if (!model) throw new Error('Choose a model for the alert session first.');
    watching.alertQueue.use({ model, thinking });
    // Before queueing, or the new alert would go back to the user with those of the closed session.
    const closed = watching.alertQueue.starting();
    let result: T;
    try { result = put(); } catch (error) { if (closed) watching.alertQueue.notStarted(); throw error; }
    sent(); // Its own agent must not take up the judge's reason beside it.
    if (closed) if (queued(result)) await open(watching); else watching.alertQueue.notStarted();
    return result;
  };
  /** The alert session gets what was left for the task's own agent. */
  const handOver = (id: number, why: string) => turn(async watching => {
    // Then it stays where it is, and the user can choose an agent.
    if (settings().auto !== 'judge' || !judged().has(id)) return log(`Watcher alerts of task ${id} not handed over, as Judge no longer decides on them: ${why}`);
    const moved = await queue(watching, () => watching.handOver(id), done => done);
    log(`Watcher alerts of task ${id} ${moved ? 'handed over to the alert session' : 'not handed over, they changed meanwhile'}: ${why}`);
    if (moved) note(id, { step: 'alert', why: `The alert session gets it instead: ${why}.` });
  });
  /** Resumes the closed session that alerts were left for. */
  const wake = async (id: number, session: string) => {
    const closed = () => { const stop = LocalStore.lastStop(database, id); return !!stop && !stop.working && LocalStore.sessionState(database, id, stop.file).state === 'closed'; };
    const task = judged().get(id), { failed: why } = task ? await resume(task, session, () => settings().auto === 'judge' && judged().has(id) && !!host()?.alertQueue.own(id).some(({ failed }) => !failed) && closed()) : { failed: 'Judge is off' };
    // One the user opened meanwhile takes the alert.
    if (why && closed()) await handOver(id, `its own session was not resumed, ${why}`);
  };
  /** Without a mode the user chose the alert session for this alert: it is sent though its conflict overlaps with one sent before. */
  const send = async (id: number, ids: string[], mode?: SendMode, due = false, before = place(id)) => {
    const auto = mode === 'auto';
    if (mode) await host()?.compareConflicts(ids, auto); // Git may take a while: a click on another alert need not wait for it.
    const session = await turn(async watching => {
      if (auto && !automatic(id)) return; // Turned off while this waited for its turn.
      if (mode && place(id) !== before) { log(`Watcher alerts of task ${id} not sent: the task's place in the alert queue changed meanwhile`); return; }
      const { auto: decides, tries } = settings(), choice = auto && decides === 'judge' ? chooseAgent(database, id, settings(), now()) : undefined;
      if (choice?.agent === 'wait') return;
      const own = choice?.agent === 'own', put = () => watching.sendToSession(id, ids, mode, { due, own, tries });
      const result = own ? put() : await queue(watching, put, answer => answer === 'queued');
      if (!choice) { log(`Watcher alerts of task ${id} ${auto ? 'sent automatically' : mode ? 'sent with send all' : 'sent by the user'} to the alert session: ${result ?? 'nothing to send'}`); return; }
      const held = watching.alertQueue.conflicts().flatMap(({ taskId, waits }) => taskId === id && waits ? ['#' + waits.split('/').at(-1)] : []);
      log(`Judge decides on the alerts of task ${id}: ${result === 'own' ? 'own agent' : result === 'queued' ? 'alert session' : result === 'held' ? `left to the user, sent ${tries ?? ALERT_DEFAULTS.tries} times in a day` : result === 'waits' ? 'held' : 'nothing to send'}; ${choice.why}${choice.facts ? ` (${choice.facts})` : ''}; overlap ${held.length ? `with PR ${held.join(', ')}` : 'none'}`);
      if (result) note(id, { step: 'alert', why: result === 'own' ? `Its own agent gets it: ${choice.why}.` : result === 'queued' ? `The alert session gets it: ${choice.why}.`
        : result === 'held' ? `Left to you: it was sent to an agent ${tries ?? ALERT_DEFAULTS.tries} times today.` : `Waits until PR ${held.join(', ')} is merged: both change the same places, or Git cannot compare them.` });
      return result === 'own' && choice.closed ? choice.session : undefined;
    });
    if (session) await wake(id, session);
  };
  /** Sends new alerts as the settings say. Those the alert session gave back wait for the user. Conflicts held back by that or by 'send all' go once the PR they wait for is merged. */
  const route = async () => {
    const watching = host();
    if (routing || !watching || !ready() || !settings().model) return;
    routing = true;
    try {
      // As it is now: what was held for the setting is no request of the user once that changes.
      const mode = settings().auto, judges = mode === 'judge' ? judged() : undefined, sends = (id: number) => mode === true || !!judges?.has(id), due = await watching.dueConflicts(sends);
      const alerts = watching.alerts(), choices = new Map<number, AgentChoice>();
      for (const id of waiting.keys()) if (!judges?.has(id) || !alerts.some(({ taskId }) => taskId === id)) waiting.delete(id);
      if (judges) for (const { taskId, session, waiting: left } of alerts) if (judges.has(taskId)) {
        const choice = chooseAgent(database, taskId, settings(), now());
        choices.set(taskId, choice);
        // While the user is at it, or its agent in a turn, the alert waits for its idle agent.
        if (session?.since && !session.asked && left && now() - Math.max(session.since, choice.stopped ?? 0) > TAKE_MS && choice.agent !== 'wait') await handOver(taskId, 'its own session did not take it');
      }
      // The cache that ends first goes first, as an overlapping conflict waits for each one before it. The others stay in order: the oldest conflict first.
      const ends = (id: number) => choices.get(id)?.expires ?? Number.MAX_SAFE_INTEGER;
      // One order for all: what a merge released does not go before others.
      for (const { taskId, ids, session, waiting: left, waitsFor, returned } of alerts.sort((a, b) => ends(a.taskId) - ends(b.taskId))) {
        const released = due.get(taskId), choice = choices.get(taskId);
        if (!sends(taskId)) { if (released) await send(taskId, released, 'all', true); continue; }
        if (!released && (session || left || waitsFor || returned)) { waiting.delete(taskId); continue; }
        if (choice?.agent === 'wait') {
          if (waiting.get(taskId)?.why !== choice.why) { log(`Watcher alerts of task ${taskId} wait: ${choice.why}`); note(taskId, { step: 'alert', why: `Waits, as ${choice.why}.` }); }
          waiting.set(taskId, choice); continue;
        }
        waiting.delete(taskId); await send(taskId, ids, 'auto');
      }
    } catch (error) { failed('Watcher alerts were not sent', error); }
    finally { routing = false; }
  };
  return { send, route, turn, place,
    /** Why an alert waits that could be sent. */
    waits: (id: number) => waiting.get(id)?.why,
    /** Whether the next look sends this alert without the user, or hands it over when the task's own agent does not take it. */
    sends: ({ taskId, session, waiting: left, waitsFor, returned }: Pick<FieldAlert, 'taskId' | 'session' | 'waiting' | 'waitsFor' | 'returned'>) => ready() && !!settings().model &&
      (session ? session.state === 'own' && left && !session.asked && settings().auto === 'judge' : !left && !waitsFor && !returned && !waiting.get(taskId)?.typed) && automatic(taskId),
    /** Whether the alert session has an alert of this task. */
    busy: (id: number) => { const job = host()?.alertQueue.job(id); return !!job && ACTIVE.includes(job.state); } };
}
