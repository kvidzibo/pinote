// What the usage gauge and page say.
import type { ClaudeUsage, Usage, UsageLimit } from '../../backend/src/usage.ts';
import type { LimitContent, LimitPart } from './protocol.ts';

export type Status = 'ok' | 'early' | 'tight' | 'out' | 'full' | 'stale' | 'none';
const MINUTE = 60_000;

export type Dashboard = Usage | ClaudeUsage;
export const providerName = (usage: Dashboard) => 'limits' in usage ? 'Codex' : 'Claude';
function duration(limit: UsageLimit) {
  const minutes = (limit.reset - limit.start) / MINUTE;
  return minutes % 1440 === 0 ? minutes / 1440 + 'd' : minutes % 60 === 0 ? minutes / 60 + 'h' : minutes + 'm';
}
export function windows(usage: Dashboard | null): { name: string; limit: UsageLimit }[] {
  if (!usage) return [];
  if ('limits' in usage) return usage.limits.map(limit => ({ name: duration(limit), limit }));
  return [{ name: '5h', limit: usage.five }, { name: '7d', limit: usage.seven }].flatMap(({ name, limit }) => limit ? [{ name, limit }] : []);
}
export const paceText = (value: number, limit: UsageLimit) => limit.reset - limit.start > 86_400_000 ?
  `${(value * 24).toFixed(1)}%/day` : `${Math.round(value)}%/h`;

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
const day = (at: number, now: number) => at - now >= 7 * 86_400_000 ? new Date(at).toLocaleDateString('en', { month: 'short', day: 'numeric' }) + ' ' : new Date(at).toDateString() === new Date(now).toDateString() ? '' : new Date(at).toLocaleDateString('en', { weekday: 'short' }) + ' ';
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

/** Agents the Usage page lists: busy ones, and idle ones with a share of the minutes counted. */
export const listedAgents = (usage: Dashboard) => usage.agents.filter(agent => agent.state !== 'idle' || agent.share > 0);
/** Agents that are busy now. */
export const activeAgents = (usage: Dashboard) => usage.agents.filter(agent => agent.state !== 'idle');
/** Words of the shortest limit at the top of the window: what is used, then what follows. Marked parts leave narrower windows, 'wide' ones first; 'extra' ones, from the last, when the words do not fit. */
export type StripPart = string | [text: string, hides: 'wide' | 'mid' | 'extra'];
export function limitWords(usage: Dashboard, content: LimitContent): [StripPart[], StripPart[]] {
  const first = windows(usage)[0];
  if (!first) return [[], []];
  const has = (part: LimitPart) => content.show.includes(part), [left, right] = limitParts(first.name, first.limit, usage.now, has);
  if (has('agents')) left.push([` · ${activeAgents(usage).length} active`, 'extra']);
  // An external backend may predate the models.
  if (has('models')) for (const model of usage.recent?.models.slice(0, content.models) ?? []) left.push([` · ${modelName(model.name!)} ${share(model.share)}`, 'extra']);
  return [left, right];
}
function limitParts(name: string, limit: UsageLimit, now: number, has: (part: LimitPart) => boolean): [StripPart[], StripPart[]] {
  const { forecast } = limit, status = limitStatus(limit), used: StripPart[] = [`${name} ${limit.stale ? 'at least ' : ''}${percent(limit.used)}`, [' used', 'wide']];
  const time = (at: number) => clock(at, limit.reset - limit.start > 86_400_000 ? now : at), left: StripPart = [', in ' + span(limit.reset - now), 'wide'], end = has('forecast'), resets: StripPart[] = end ? ['resets ' + time(limit.reset), left] : [];
  if (status === 'full') return [[`${name} limit reached`], resets];
  if (status === 'stale') return [used, [`read ${span(now - limit.seen)} ago`, ...(end ? [[' · resets ' + time(limit.reset), 'mid'] as StripPart] : [])]];
  if (!forecast) return [[...used, ...(end ? [[' · too early to forecast', 'mid'] as StripPart] : [])], resets];
  if (has('pace')) used.push(' · ', ['pace ', 'mid'], paceText(forecast.pace, limit));
  if (has('safe')) used.push([` · safe ${paceText(forecast.safe, limit)}`, 'mid']);
  return [used, !end ? [] : forecast.runsOut !== null ? ['runs out ~' + time(forecast.runsOut), [' · resets ' + time(limit.reset), 'mid']] : [expected(forecast.likely) + ' at reset', [' ' + time(limit.reset), 'mid'], left]];
}
export function usageSummary(usage: Dashboard | null, provider = usage ? providerName(usage) : 'Claude'): string {
  const parts = windows(usage).map(({ name, limit }) => {
    const end = outcome(limit, usage!.now);
    return `${name} ${percent(limit.used)}${end && ', ' + end}${limit.stale ? ' or more' : ''}`;
  });
  return provider + ' usage: ' + (parts.join(' · ') || 'no reading yet');
}
export function usageVerdict(usage: Dashboard): { status: Status; title: string; detail: string } {
  const { now } = usage;
  const limits = windows(usage).map(({ name, limit }) => ({ name: name === '7d' ? 'Week' : name, limit, status: limitStatus(limit) }));
  if (!limits.length) return { status: 'none', title: `No current ${providerName(usage)} usage reading`, detail: 'limits' in usage ?
    'Waiting for Codex to report limits in Pi. Local activity cannot determine account usage.' : 'It appears after the next Claude reply in Pi.' };
  const [{ name, limit, status }, other] = limits.sort((a, b) => urgency.indexOf(a.status) - urgency.indexOf(b.status) ||
    // Of two limits reached, the later reset is when work can go on.
    (a.status === 'full' ? b.limit.reset - a.limit.reset : 0) || (b.limit.forecast?.likely ?? 0) - (a.limit.forecast?.likely ?? 0));
  const { forecast } = limit, end = other && outcome(other.limit, now);
  const rest = end ? ` ${other.name}: ${end}.` : '';
  switch (status) {
    case 'full': return { status, title: `${name} limit reached. Resets in ${span(limit.reset - now)}`, detail: `Agents can continue at ${clock(limit.reset, now)}.${rest}` };
    case 'out': return { status, title: `${name} runs out ~${clock(forecast!.runsOut!, now)}, ${span(limit.reset - forecast!.runsOut!)} before reset`, detail: `Hold new agents, or pause the busiest.${rest}` };
    case 'stale': return { status, title: `Last reading is ${span(Math.floor((now - limit.seen) / MINUTE) * MINUTE)} old`, detail: 'Usage may be higher now. No forecast until the next reading.' };
    case 'early': return { status, title: 'Too early to forecast', detail: `${name}: ${percent(limit.used)} used.${rest}` };
    default: return { status, title: `${name} is ${status === 'tight' ? 'tight' : 'on track'}: ${expected(forecast!.likely)} by reset`,
      detail: percent(forecast!.low) === percent(forecast!.high) ? `At the current pace.${rest}` : `Range ${Math.round(forecast!.low)}–${percent(forecast!.high)}.${rest}` };
  }
}
