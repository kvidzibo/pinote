import type { Task, TaskOutlook, TaskVerdict, WatcherAlert } from './protocol.ts';

/** What can be true of a task. Exactly one counts: see situationOf. */
export type Situation = 'asks' | 'fix' | 'needs-you' | 'closed' | 'stopped' | 'complete' | 'ci' | 'judge' | 'fix-queued' | 'assigned' | 'works' | 'fixing';
export type StatusId = 'turn' | 'review' | 'wait' | 'work';
/** What a status is called and which situations it stands for. Their order is that of "Your turn first". `timed`: the row also says for how long. */
export type TaskStatus = { id: StatusId; name: string; timed?: true; on: readonly Situation[] };
export const STATUSES: readonly TaskStatus[] = [
  { id: 'turn', name: 'Your turn', timed: true, on: ['asks', 'fix', 'needs-you', 'closed', 'stopped'] },
  { id: 'review', name: 'Review', on: ['complete'] },
  { id: 'wait', name: 'Waiting', on: ['ci', 'judge', 'fix-queued', 'assigned'] },
  { id: 'work', name: 'Working', timed: true, on: ['works', 'fixing'] },
];
export const statusFor = (situation: Situation): TaskStatus => STATUSES.find(({ on }) => on.includes(situation))!;

/** Times in ms. */
export type StatusFacts = {
  /** The Manager's status of an assigned task, since when, and when its agent asked its open question. */
  agent?: Task['agent_status']; changed?: number; asked?: number;
  /** The judge found it finished, and it waits for you as Agent complete. */
  complete?: boolean;
  /** When its agent's run now began, when the last one ended, and when the Manager's agent took the task. */
  running?: number; finished?: number; picked?: number;
  /** Nothing until the main process knows it: a stopped task then has no status yet. */
  outlook?: TaskOutlook;
  verdict?: Pick<TaskVerdict, 'verdict' | 'outdated' | 'at'>; alert?: WatcherAlert;
  /** No running Pi has the task open, and one of its sessions can be resumed. */
  closed?: boolean;
};
/** What a click opens: the task page, the alert's menu, the alert session, the closed session or the task's Kitty tab. */
export type Opens = 'page' | 'alert' | 'session' | 'resume' | 'kitty';
export type Situated = { situation: Situation; opens: Opens; since?: number };

/** Whether an agent gets the alert, or had it and a check has yet to tell, without the user. */
const inHand = ({ session, waiting, open, waitsFor, sends }: WatcherAlert): boolean =>
  session ? session.state === 'queued' || session.state === 'own' && (!waiting || open || !!sends) : waiting ? open : !!(waitsFor || sends);

/** The one situation of a task: the first that is true counts. */
export function situationOf({ agent, changed, asked, complete, running, finished, picked, outlook = { task: 0 }, verdict, alert, closed }: StatusFacts): Situated | undefined {
  const { stopped, touched, next, left } = outlook, session = alert?.session?.state, current = stopped !== undefined && verdict && !verdict.outdated ? verdict : undefined;
  const is = (situation: Situation, opens: Opens, since?: number): Situated => ({ situation, opens, ...(since !== undefined && { since }) });
  const works = running ?? outlook.works;
  // An agent asks, or two agents change the same files.
  if (session === 'needs_you') return is('asks', 'session', alert!.since);
  if (agent === 'needs_input') return is('asks', 'page', asked ?? changed);
  if (session === 'working' && (alert!.agentBusy || works !== undefined)) return is('fix', 'alert', alert!.since);
  // An agent works on it.
  if (session === 'working') return is('fixing', 'session', alert!.since);
  if (works !== undefined || alert?.agentBusy) return is('works', agent ? 'page' : 'kitty', works ?? (agent ? changed : undefined));
  // Something needs you.
  if (alert && !inHand(alert)) return is('fix', 'alert', alert.since ?? stopped ?? finished);
  if (!complete && (left || current?.verdict === 'needs_user' && !next)) return is('needs-you', 'page', current?.at ?? stopped);
  if (agent === 'complete' || complete) return is('complete', 'page', finished ?? changed);
  // Something comes by itself, unless you typed since the stop: Pinote then does nothing.
  if (!touched) {
    if (alert) return is('fix-queued', 'alert', alert.since ?? stopped);
    if (outlook.fixed) return is('fix-queued', 'session', stopped);
    if (outlook.checks) return is('ci', 'kitty', stopped);
    if (next) return is('judge', current ? 'page' : 'kitty', stopped);
  }
  // To the Manager a task counts as worked on until its report is released. An alert says that its agent is in no turn.
  if (agent === 'assigned' || outlook.reported) return is('assigned', 'page', changed);
  if (agent === 'working' && !closed) return is('works', 'page', picked ?? changed);
  if (closed && (agent || stopped !== undefined || outlook.used)) return is('closed', 'resume', stopped);
  return stopped === undefined ? undefined : is('stopped', 'kitty', stopped);
}
