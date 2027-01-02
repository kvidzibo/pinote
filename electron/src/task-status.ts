import type { OpenQuestion, TaskOutlook, TaskVerdict, WatcherAlert } from './protocol.ts';

/** What a click opens: the task page, the alert's menu, the alert session, the closed session or the task's Kitty tab. */
export type Opens = 'page' | 'alert' | 'session' | 'resume' | 'kitty';
/** `reason` is what {reason} says, `yours` that you are the one to act. */
type SituationInfo = { label: string; reason: string; yours?: true; opens: readonly Opens[] };
/** What can be true of a task, in the order of situationOf. Exactly one counts. */
const TABLE = {
  asks: { label: 'Agent asks', reason: 'question', yours: true, opens: ['session'] },
  fixing: { label: 'Alert fix running', reason: 'alert fix', opens: ['session'] },
  works: { label: 'Agent works', reason: 'agent works', opens: ['kitty'] },
  fix: { label: 'Alert needs your choice', reason: 'choose who fixes', yours: true, opens: ['alert'] },
  'needs-you': { label: 'Judge leaves it to you', reason: 'decision', yours: true, opens: ['kitty', 'resume', 'page'] },
  complete: { label: 'Ready for review', reason: 'finished', yours: true, opens: ['page'] },
  'fix-queued': { label: 'Alert fix queued', reason: 'fix queued', opens: ['alert', 'session'] },
  ci: { label: 'CI running', reason: 'CI', opens: ['kitty'] },
  judging: { label: 'Judge reads it', reason: 'reading', opens: ['kitty', 'page'] },
  'judge-next': { label: 'Waits for the judge', reason: 'waiting', opens: ['kitty', 'page'] },
  judge: { label: 'Merge or other step pending', reason: 'finishing', opens: ['kitty', 'page'] },
  closed: { label: 'Session closed', reason: 'session closed', yours: true, opens: ['resume'] },
  stopped: { label: 'Agent stopped', reason: 'agent stopped', yours: true, opens: ['kitty', 'resume', 'page'] },
} satisfies Record<string, SituationInfo>;
export type Situation = keyof typeof TABLE;
export const SITUATIONS: Record<Situation, SituationInfo> = TABLE;
export const SITUATION_IDS = Object.keys(TABLE) as Situation[];
/** Their ink and background are in style.css, by `data-ink`. */
export const STATUS_COLORS: Record<string, string> = { amber: 'Amber', green: 'Green', grey: 'Grey', blue: 'Blue', red: 'Red' };
/** The colour to show for a saved one, which a newer version may have chosen. */
export const statusInk = (color: string): string => Object.hasOwn(STATUS_COLORS, color) ? color : 'grey';
/** Where a click on a status can go, by its `click`. Without one, or with one of a newer version, it goes where you can act. */
export const STATUS_CLICKS: Record<string, string> = { '': 'Where you can act', kitty: 'Kitty tab', page: 'Task page' };
export const statusClick = ({ click = '' }: Pick<TaskStatus, 'click'>): string => Object.hasOwn(STATUS_CLICKS, click) ? click : '';
/** What a click can open for a situation in such a status. */
export const clickOpens = (situation: Situation, status: Pick<TaskStatus, 'click'>): readonly Opens[] => ({ page: ['page'], kitty: ['kitty', 'resume', 'page'] } as Record<string, Opens[]>)[statusClick(status)] ?? SITUATIONS[situation].opens;
/** How a status looks and which situations it stands for, as saved. `hidden` ones are not in rows. `on` can name situations of a newer version.
 * The order of the list is that of the sort by status; it does not decide which situation counts. */
export type TaskStatus = { id: string; name: string; text: string; icon: string; color: string; hidden?: true; click?: string; on: string[] };
/** What the Status filter offers beside the statuses, so no status can have these ids. */
export const STATUS_FILTERS = ['all'];
export const STATUS_LIMITS = { count: 30, name: 64, text: 64 } as const;
export const defaultStatuses = (): TaskStatus[] => [
  { id: 'turn', name: 'Your turn', text: '{name} · {time}', icon: 'message-square', color: 'amber', on: ['asks', 'fix', 'closed', 'stopped'] },
  { id: 'needs', name: 'Needs you', text: '{name} · {time}', icon: 'message-circle-question-mark', color: 'amber', on: ['needs-you'] },
  { id: 'review', name: 'Review', text: '{name}', icon: 'eye', color: 'green', on: ['complete'] },
  { id: 'judging', name: 'Judging', text: '{name}', icon: 'gavel', color: 'blue', on: ['judging'] },
  { id: 'judge', name: 'Judge · waiting', text: '{name}', icon: 'gavel', color: 'grey', on: ['judge-next'] },
  { id: 'wait', name: 'Waiting', text: '{name}', icon: 'clock', color: 'grey', on: ['ci', 'judge', 'fix-queued'] },
  { id: 'work', name: 'Working', text: '{name} · {time}', icon: 'orbit', color: 'blue', on: ['works', 'fixing'] },
];
export const newStatus = (id: string): TaskStatus => ({ id, name: 'New status', text: '{name}', icon: 'flag', color: 'red', on: [] });
/** The statuses in use. A situation that no saved one has is newer than the list: it joins its default status, which is added if it is missing too. */
export function taskStatuses(saved?: readonly TaskStatus[]): TaskStatus[] {
  const usual = defaultStatuses();
  if (!saved?.length) return usual;
  const list = saved.map(status => ({ ...status, on: [...status.on] })), known = new Set(list.flatMap(({ on }) => on));
  for (const [at, status] of usual.entries()) {
    const on = status.on.filter(situation => !known.has(situation)), own = list.find(({ id }) => id === status.id);
    if (!on.length) continue;
    // A full list takes no other one: the status for what Pinote does next then has it, as you are not the one to act.
    if (own || list.length >= STATUS_LIMITS.count) (own ?? list.find(({ on }) => on.includes('judge')) ?? list[0]).on.push(...on); else list.splice(at, 0, { ...status, on });
  }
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
  const tidy = list.map(({ id, name, text, icon, color, hidden, click, on }) => ({ id, name: name.trim(), text: text.trim(), icon, color, ...(hidden && { hidden }), ...(click && { click }), on: [...on] }));
  return statusKey(tidy) === statusKey(defaultStatuses()) ? undefined : tidy;
}
/** The same for lists that are saved the same. The order of the situations in a status means nothing. */
export const statusKey = (list: readonly TaskStatus[]): string => JSON.stringify(list.map(({ id, name, text, icon, color, hidden, click, on }) => [id, name.trim(), text.trim(), icon, color, !!hidden, click ?? '', [...on].sort()]));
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
  /** The judge found it finished, and it waits for you as Agent complete. */
  complete?: boolean;
  /** Its verdict was only asked for, with Judge off or for a READ ONLY task: the status stays that of a stopped agent. */
  advised?: boolean;
  /** When its agent's run now began, and when the last one ended. */
  running?: number; finished?: number;
  /** Nothing until the main process knows it: a stopped task then has no status yet. */
  outlook?: TaskOutlook;
  verdict?: Pick<TaskVerdict, 'verdict' | 'outdated' | 'at'>; alert?: WatcherAlert;
  /** No running Pi has the task open, and one of its sessions can be resumed. */
  closed?: boolean;
  /** A running Pi has the task open; with a question, only one has. */
  open?: boolean;
  /** The state of the session with the judge's question, which need not be the one used last. */
  asked?: OpenQuestion['session'];
};
export type Situated = { situation: Situation; opens: Opens; since?: number };

/** Whether an agent gets the alert, or had it and a check has yet to tell, without the user. */
const inHand = ({ session, waiting, open, waitsFor, sends }: WatcherAlert): boolean =>
  session ? session.state === 'queued' || session.state === 'own' && (!waiting || open || !!sends) : waiting ? open : !!(waitsFor || sends);

/** The task's own Pi session, the one with the judge's question if there is any, or its page without one to go to. */
const ownSession = ({ closed, open, asked }: Pick<StatusFacts, 'closed' | 'open' | 'asked'>): Opens =>
  (asked ? asked === 'closed' : closed) ? 'resume' : open && (!asked || asked === 'open') ? 'kitty' : 'page';
/** What a click on a task's status opens, as set for that status. */
export function opensFor({ opens }: Situated, status: Pick<TaskStatus, 'click'>, facts: StatusFacts): Opens {
  const click = statusClick(status); return click === 'page' ? 'page' : click === 'kitty' ? ownSession(facts) : opens;
}

/** The one situation of a task: the first that is true counts. */
export function situationOf({ complete, advised, running, finished, outlook = { task: 0 }, verdict, alert, closed, open, asked }: StatusFacts): Situated | undefined {
  const { stopped, touched, next, left } = outlook, session = alert?.session?.state, current = stopped !== undefined && verdict && !verdict.outdated ? verdict : undefined;
  const is = (situation: Situation, opens: Opens, since?: number): Situated => ({ situation, opens, ...(since !== undefined && { since }) });
  const works = running ?? outlook.works;
  // An agent asks, or two agents change the same files.
  if (session === 'needs_you') return is('asks', 'session', alert!.since);
  if (session === 'working' && (alert!.agentBusy || works !== undefined)) return is('fix', 'alert', alert!.since);
  // An agent works on it.
  if (session === 'working') return is('fixing', 'session', alert!.since);
  if (works !== undefined || alert?.agentBusy) return is('works', 'kitty', works);
  // Something needs you.
  if (alert && !inHand(alert)) return is('fix', 'alert', alert.since ?? stopped ?? finished);
  // The judge's question is answered in its session, if that is known. Any other verdict left to you is about what Pinote may do.
  if (!complete && (left || current?.verdict === 'needs_user' && !next)) return is(advised ? 'stopped' : 'needs-you', current?.verdict === 'needs_user' && asked ? ownSession({ closed, open, asked }) : 'page', current?.at ?? stopped);
  if (complete) return is('complete', 'page', finished);
  // Something comes by itself, unless you typed since the stop: Pinote then does nothing.
  if (!touched) {
    if (alert) return is('fix-queued', 'alert', alert.since ?? stopped);
    if (outlook.fixed) return is('fix-queued', 'session', stopped);
    if (outlook.checks) return is('ci', 'kitty', stopped);
    if (next) return is(next.judge === 'reads' ? 'judging' : next.judge ? 'judge-next' : 'judge', current ? 'page' : 'kitty', stopped);
  }
  if (closed && (stopped !== undefined || outlook.used)) return is('closed', 'resume', stopped);
  return stopped === undefined ? undefined : is('stopped', 'kitty', stopped);
}
