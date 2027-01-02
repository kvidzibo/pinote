import type { JudgeNow, TaskOutlook } from './protocol.ts';

/** A time span in its largest units. */
export const span = (ms: number): string => { const seconds = Math.max(0, Math.round(ms / 1000)), minutes = Math.floor(seconds / 60); return seconds < 60 ? `${seconds} s` : minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`; };
export const ago = (ms: number): string => `${ms < 48 * 3_600_000 ? span(ms) : `${Math.floor(ms / 86_400_000)} d`} ago`;
const clock = (at: number, seconds = false) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', ...(seconds && { second: '2-digit' }), hour12: false });

/** What the strip says of a stop that waits: whether somebody has to fix its PRs first, or only their checks are missing. */
const waitsFor = (why = '') => !/^(the checks of|another check) /.test(why) ? 'Waiting' : / \((failed|conflict)\)/.test(why) ? 'Waiting for a fix' : 'Waiting for checks';
/** The same in full, without what changes every second. */
function inFull({ state, since, until = 0, count, of, why }: JudgeNow): string {
  switch (state) {
    case 'judging': return `The judge reads it since ${clock(since, true)}`;
    case 'next': return 'The judge reads it next';
    case 'retry': return `The judge failed, and tries again at ${clock(until, true)} (${count} of ${of})`;
    case 'limit': return `The usage limit of the judge model is reached until ${new Date(until).toLocaleString()}`;
    default: return `Waits for ${why}`;
  }
}

/** The step the judge strip shows. `ink`: blue while something is under way, amber for trouble, grey while it waits. `task` is missing when the step is about all of them.
 * `reasons`: of every task that waits for the judge or Pinote, in full, the shown one first. */
export type JudgeStrip = { text: string; ink: 'busy' | 'trouble' | 'idle'; task?: number; count: string; reasons: Map<number, string> };
export function judgeStrip(rows: readonly JudgeNow[], outlooks: Iterable<TaskOutlook>, now = Date.now()): JudgeStrip {
  const acts = [...outlooks].flatMap(({ task, next }) => next?.short ? [{ task, text: next.short, busy: !!next.now, why: next.why }] : []);
  const first = (state: JudgeNow['state'], rank = (_row: JudgeNow) => 0) => rows.filter(row => row.state === state).sort((a, b) => rank(a) - rank(b))[0];
  const judging = first('judging'), act = acts.find(({ busy }) => busy) ?? acts[0], next = first('next'), retry = first('retry', ({ until }) => until!), limit = first('limit'), waiting = first('waiting', ({ stopped }) => -stopped);
  const [text, ink, task]: [string, JudgeStrip['ink'], number?] = judging ? [`Judging · ${span(now - judging.since)}`, 'busy', judging.task]
    : act ? [act.text, act.busy ? 'busy' : 'idle', act.task]
    : next ? ['Next', 'idle', next.task]
    : retry ? [`Try ${retry.count} of ${retry.of} in ${span(retry.until! - now)}`, 'trouble', retry.task]
    : limit ? [`Usage limit until ${clock(limit.until!)}`, 'trouble']
    : waiting ? [`${waitsFor(waiting.why)} · ${span(now - waiting.since)}`, 'idle', waiting.task] : ['Idle', 'idle'];
  const all = new Map([...acts.map(({ task, why }): [number, string] => [task, why.charAt(0).toUpperCase() + why.slice(1)]), ...rows.map((row): [number, string] => [row.task, inFull(row)])]);
  const reasons = new Map(task === undefined ? all : [[task, all.get(task)!], ...all]), others = all.size - (task === undefined ? 0 : 1);
  return { text, ink, ...(task !== undefined && { task }), count: others ? `${task === undefined ? '' : '+'}${others} waiting` : '', reasons };
}
