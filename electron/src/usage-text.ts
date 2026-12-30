// What the Claude usage gauge and page say.
import type { ClaudeUsage, UsageLimit } from '../../backend/src/claude-usage.ts';
import type { LimitContent, LimitPart } from './protocol.ts';

export type Status = 'ok' | 'early' | 'tight' | 'out' | 'full' | 'stale' | 'none';
const MINUTE = 60_000;

export function limitStatus(limit: UsageLimit | null): Status {
  if (!limit) return 'none';
  if (limit.full) return 'full';
  if (limit.stale) return 'stale';
  const { forecast } = limit;
  return !forecast ? 'early' : forecast.runsOut !== null ? 'out' : forecast.likely >= 90 || forecast.high >= 100 ? 'tight' : 'ok';
}
const urgency: Status[] = ['full', 'out', 'stale', 'tight', 'early', 'ok', 'none'];
export const percent = (value: number) => `${Math.round(value)}%`;
/** Never rounds a small share down to nothing, or a forecast below its limit up to it. */
export const share = (value: number) => value > 0 && value < 1 ? '<1%' : '~' + percent(value);
export const expected = (value: number) => `~${Math.min(99, Math.round(value))}%`;
const day = (at: number, now: number) => new Date(at).toDateString() === new Date(now).toDateString() ? '' : new Date(at).toLocaleDateString('en', { weekday: 'short' }) + ' ';
export const clock = (at: number, now: number) => day(at, now) + new Date(at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
export function span(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / MINUTE)), hours = Math.floor(minutes / 60);
  return hours >= 24 ? `${Math.floor(hours / 24)}d ${hours % 24}h` : hours ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
}
/** claude-opus-5-6 reads as Opus 5.6. */
export function modelName(id: string): string {
  const [, name, version] = /^claude-([a-z]+)-(\d+(?:-\d{1,2})?)(?:-|$)/.exec(id) ?? [];
  return name ? `${name[0].toUpperCase()}${name.slice(1)} ${version.replace('-', '.')}` : id;
}
export const outcome = (limit: UsageLimit, now: number): string => {
  switch (limitStatus(limit)) {
    case 'full': return 'limit reached';
    case 'out': return 'runs out ~' + clock(limit.forecast!.runsOut!, now);
    case 'ok': case 'tight': return expected(limit.forecast!.likely) + ' at reset';
    default: return '';
  }
};

export const activeAgents = (usage: ClaudeUsage) => usage.agents.filter(agent => agent.state !== 'idle' || agent.share > 0);
/** Words of the 5h limit at the top of the window: what is used, then what follows. Marked parts leave narrower windows, 'wide' ones first; 'extra' ones, from the last, when the words do not fit. */
export type StripPart = string | [text: string, hides: 'wide' | 'mid' | 'extra'];
export function limitWords(usage: ClaudeUsage, content: LimitContent): [StripPart[], StripPart[]] {
  const has = (part: LimitPart) => content.show.includes(part), [left, right] = limitParts(usage.five, usage.now, has);
  if (has('agents')) left.push([` · ${activeAgents(usage).length} active`, 'extra']);
  // An external backend may predate the models.
  if (has('models')) for (const model of usage.recent?.models.slice(0, content.models) ?? []) left.push([` · ${modelName(model.name!)} ${share(model.share)}`, 'extra']);
  return [left, right];
}
function limitParts(limit: UsageLimit | null, now: number, has: (part: LimitPart) => boolean): [StripPart[], StripPart[]] {
  if (!limit) return [['5h: no current reading'], []];
  const { forecast } = limit, status = limitStatus(limit), used: StripPart[] = [`5h ${limit.stale ? 'at least ' : ''}${percent(limit.used)}`, [' used', 'wide']];
  // Never more than five hours away, so without the weekday.
  const time = (at: number) => clock(at, at), left: StripPart = [', in ' + span(limit.reset - now), 'wide'], end = has('forecast'), resets: StripPart[] = end ? ['resets ' + time(limit.reset), left] : [];
  if (status === 'full') return [['5h limit reached'], resets];
  if (status === 'stale') return [used, [`read ${span(now - limit.seen)} ago`, ...(end ? [[' · resets ' + time(limit.reset), 'mid'] as StripPart] : [])]];
  if (!forecast) return [[...used, ...(end ? [[' · too early to forecast', 'mid'] as StripPart] : [])], resets];
  if (has('pace')) used.push(' · ', ['pace ', 'mid'], `${Math.round(forecast.pace)}%/h`);
  if (has('safe')) used.push([` · safe ${Math.round(forecast.safe)}%/h`, 'mid']);
  return [used, !end ? [] : forecast.runsOut !== null ? ['runs out ~' + time(forecast.runsOut), [' · resets ' + time(limit.reset), 'mid']] : [expected(forecast.likely) + ' at reset', [' ' + time(limit.reset), 'mid'], left]];
}
export function usageSummary(usage: ClaudeUsage | null): string {
  const parts = ([['5h', usage?.five], ['7d', usage?.seven]] as const).flatMap(([name, limit]) => {
    if (!limit) return [];
    const end = outcome(limit, usage!.now);
    return [`${name} ${percent(limit.used)}${end && ', ' + end}${limit.stale ? ' or more' : ''}`];
  });
  return 'Claude usage: ' + (parts.join(' · ') || 'no reading yet');
}
export function usageVerdict({ now, five, seven }: ClaudeUsage): { status: Status; title: string; detail: string } {
  const limits = [{ name: '5h', other: '5h limit', limit: five }, { name: 'Week', other: 'Week', limit: seven }].flatMap(({ limit, ...names }) => limit ? [{ ...names, limit, status: limitStatus(limit) }] : []);
  if (!limits.length) return { status: 'none', title: 'No current Claude usage reading', detail: 'It appears after the next Claude reply in Pi.' };
  const [{ name, limit, status }, other] = limits.sort((a, b) => urgency.indexOf(a.status) - urgency.indexOf(b.status) ||
    // Of two limits reached, the later reset is when work can go on.
    (a.status === 'full' ? b.limit.reset - a.limit.reset : 0) || (b.limit.forecast?.likely ?? 0) - (a.limit.forecast?.likely ?? 0));
  const { forecast } = limit, end = other && outcome(other.limit, now);
  const rest = end ? ` ${other.other}: ${end}.` : '';
  switch (status) {
    case 'full': return { status, title: `${name} limit reached. Resets in ${span(limit.reset - now)}`, detail: `Agents can continue at ${clock(limit.reset, now)}.${rest}` };
    case 'out': return { status, title: `${name} runs out ~${clock(forecast!.runsOut!, now)}, ${span(limit.reset - forecast!.runsOut!)} before reset`, detail: `Hold new agents, or pause the busiest.${rest}` };
    case 'stale': return { status, title: `Last reading is ${span(Math.floor((now - limit.seen) / MINUTE) * MINUTE)} old`, detail: 'Usage may be higher now. No forecast until the next reading.' };
    case 'early': return { status, title: 'Too early to forecast', detail: `${name}: ${percent(limit.used)} used.${rest}` };
    default: return { status, title: `${name} is ${status === 'tight' ? 'tight' : 'on track'}: ${expected(forecast!.likely)} by reset`,
      detail: `Range ${Math.round(forecast!.low)}–${percent(forecast!.high)}.${rest}` };
  }
}
