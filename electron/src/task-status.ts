import type { Task, TaskOutlook, TaskVerdict, WatcherAlert } from './protocol.ts';

/** What a click opens: the task page, the alert's menu, the alert session, the closed session or the task's Kitty tab. */
export type Opens = 'page' | 'alert' | 'session' | 'resume' | 'kitty';
/** `reason` is what {reason} says, `note` what else the label covers, `yours` that you are the one to act. */
type SituationInfo = { label: string; reason: string; note?: string; yours?: true; opens: readonly Opens[] };
/** What can be true of a task, in the order of situationOf. Exactly one counts. */
const TABLE = {
  asks: { label: 'Agent asks', reason: 'question', yours: true, opens: ['page', 'session'] },
  fixing: { label: 'Alert fix running', reason: 'alert fix', opens: ['session'] },
  works: { label: 'Agent works', reason: 'agent works', note: 'a Manager’s task whose agent is in no turn comes only after “Waiting for Manager”', opens: ['kitty', 'page'] },
  fix: { label: 'Alert needs your choice', reason: 'choose who fixes', yours: true, opens: ['alert'] },
  'needs-you': { label: 'Judge leaves it to you', reason: 'decision', yours: true, opens: ['page'] },
  complete: { label: 'Ready for review', reason: 'finished', yours: true, opens: ['page'] },
  'fix-queued': { label: 'Alert fix queued', reason: 'fix queued', opens: ['alert', 'session'] },
  ci: { label: 'CI running', reason: 'CI', opens: ['kitty'] },
  judge: { label: 'Judge or merge pending', reason: 'judge', opens: ['kitty', 'page'] },
  assigned: { label: 'Waiting for Manager', reason: 'Manager', note: 'also while its agent’s report waits for the merge of its PRs', opens: ['page'] },
  closed: { label: 'Session closed', reason: 'session closed', yours: true, opens: ['resume'] },
  stopped: { label: 'Agent stopped', reason: 'agent stopped', yours: true, opens: ['kitty'] },
} satisfies Record<string, SituationInfo>;
export type Situation = keyof typeof TABLE;
export const SITUATIONS: Record<Situation, SituationInfo> = TABLE;
export const SITUATION_IDS = Object.keys(TABLE) as Situation[];
/** Their ink and background are in style.css, by `data-ink`. */
export const STATUS_COLORS: Record<string, string> = { amber: 'Amber', green: 'Green', grey: 'Grey', blue: 'Blue', red: 'Red' };
/** The colour to show for a saved one, which a newer version may have chosen. */
export const statusInk = (color: string): string => Object.hasOwn(STATUS_COLORS, color) ? color : 'grey';
/** How a status looks and which situations it stands for, as saved. `hidden` ones are not in rows. `on` can name situations of a newer version.
 * The order of the list is that of the sort by status; it does not decide which situation counts. */
export type TaskStatus = { id: string; name: string; text: string; icon: string; color: string; hidden?: true; on: string[] };
/** What the Status filter offers beside the statuses, so no status can have these ids. */
export const STATUS_FILTERS = ['all', 'unassigned', 'agent'];
export const STATUS_LIMITS = { count: 30, name: 64, text: 64 } as const;
export const defaultStatuses = (): TaskStatus[] => [
  { id: 'turn', name: 'Your turn', text: '{name} · {time}', icon: 'message-square', color: 'amber', on: ['asks', 'fix', 'needs-you', 'closed', 'stopped'] },
  { id: 'review', name: 'Review', text: '{name}', icon: 'eye', color: 'green', on: ['complete'] },
  { id: 'wait', name: 'Waiting', text: '{name}', icon: 'clock', color: 'grey', on: ['ci', 'judge', 'fix-queued', 'assigned'] },
  { id: 'work', name: 'Working', text: '{name} · {time}', icon: 'orbit', color: 'blue', on: ['works', 'fixing'] },
];
export const newStatus = (id: string): TaskStatus => ({ id, name: 'New status', text: '{name}', icon: 'flag', color: 'red', on: [] });
/** The statuses in use: a situation that no saved one has joins its default status, or the first one. */
export function taskStatuses(saved?: readonly TaskStatus[]): TaskStatus[] {
  const usual = defaultStatuses();
  if (!saved?.length) return usual;
  const list = saved.map(status => ({ ...status, on: [...status.on] })), known = new Set(list.flatMap(({ on }) => on));
  for (const { id, on } of usual) for (const situation of on) if (!known.has(situation)) (list.find(status => status.id === id) ?? list[0]).on.push(situation);
  return list;
}
export const statusFor = (situation: Situation, list: readonly TaskStatus[]): TaskStatus => list.find(({ on }) => on.includes(situation))!;
/** Why a status cannot be saved, or nothing. */
export function statusProblem({ name, text }: Pick<TaskStatus, 'name' | 'text'>): string | undefined {
  if (!name.trim()) return 'Give the status a name.';
  for (const [value, max] of [[name, STATUS_LIMITS.name], [text, STATUS_LIMITS.text]] as const) if (value.length > max || /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(value)) return `A name or text takes at most ${max} characters on one line.`;
  return /[{}]/.test(text.replace(/\{(name|reason|time)\}/g, '')) ? 'The text takes only {name}, {reason} and {time}.' : undefined;
}
/** What is saved of a list: nothing while it is the default. */
export function savedStatuses(list: readonly TaskStatus[]): TaskStatus[] | undefined {
  const tidy = list.map(({ id, name, text, icon, color, hidden, on }) => ({ id, name: name.trim(), text: text.trim(), icon, color, ...(hidden && { hidden }), on: [...on] }));
  return statusKey(tidy) === statusKey(defaultStatuses()) ? undefined : tidy;
}
/** The same for lists that are saved the same. The order of the situations in a status means nothing. */
export const statusKey = (list: readonly TaskStatus[]): string => JSON.stringify(list.map(({ id, name, text, icon, color, hidden, on }) => [id, name.trim(), text.trim(), icon, color, !!hidden, [...on].sort()]));
/** Before statuses could be set, each had a slot for its icon in the other icon choices: takes those over. True if there were any. */
export function adoptStatusIcons(state: { icons?: Record<string, string>; statuses?: TaskStatus[] }): boolean {
  const slots: Record<string, string> = { turn: 'agent-needs_input', review: 'agent-complete', wait: 'agent-assigned', work: 'agent-working' }, icons = state.icons ?? {};
  if (!Object.values(slots).some(slot => Object.hasOwn(icons, slot))) return false;
  if (!state.statuses) { const list = savedStatuses(defaultStatuses().map(status => ({ ...status, icon: icons[slots[status.id]] ?? status.icon }))); if (list) state.statuses = list; }
  for (const slot of Object.values(slots)) delete icons[slot];
  if (!Object.keys(icons).length) delete state.icons;
  return true;
}
/** The text of a status around its time, which is drawn apart. `open` and `close` are the punctuation that goes with the time. */
export type StatusText = { before: string; open: string; time: string; close: string; after: string };
/** Fills the text of a status. What is empty takes the space and punctuation before it along, or those after it at the start. */
export function statusText({ name, text }: Pick<TaskStatus, 'name' | 'text'>, reason = '', time = ''): StatusText {
  const values: Record<string, string> = { name, reason, time }, [head, ...rest] = text.split(/\{(name|reason|time)\}/), shown: StatusText = { before: '', open: '', time: '', close: '', after: '' };
  const add = (text: string) => { if (shown.time) shown.after += text; else shown.before += text; };
  const split = (text: string) => { const at = text.search(/[\s·•:|,;/–—([-]+$/); return at < 0 ? [text, ''] : [text.slice(0, at), text.slice(at)]; };
  let gap = head, any = !rest.length;
  for (let at = 0; at < rest.length; at += 2) {
    const value = values[rest[at]]; let next = rest[at + 1];
    if (!value) {
      if (/[([]$/.test(gap)) next = next.replace(/^[)\]]/, '');
      const [words] = split(gap); if (words) { add(words); any = true; }
      gap = any ? next : next.replace(/^[\s·•:|,;/–—-]+/, ''); continue;
    }
    any = true;
    if (rest[at] === 'time' && !shown.time) { const close = /^[)\]]*/.exec(next)![0], [words, open] = split(gap); add(words); Object.assign(shown, { open, time: value, close }); gap = next.slice(close.length); }
    else { add(gap + value); gap = next; }
  }
  add(gap);
  // Without words before it, what separates the time from those after it goes with the time.
  if (shown.time && !shown.before) { const lead = /^[\s·•:|,;/–—-]*/.exec(shown.after)![0]; shown.close += lead; shown.after = shown.after.slice(lead.length); }
  return shown;
}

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
