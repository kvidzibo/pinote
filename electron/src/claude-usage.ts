// The toolbar's Claude usage gauge, the 5h limit at the top of the window and the page they open.
import type { ClaudeUsage, UsageAgent, UsageLimit, UsageShare } from '../../backend/src/claude-usage.ts';
import { DEFAULT_LIMIT_CONTENT, type LimitContent, type LimitStrip, type PinoteApi } from './protocol.ts';
import { el } from './preview-content';
import { shortAge } from './reminder-times.ts';
import { activeAgents, clock, expected, limitStatus, limitWords, modelName, outcome, percent, share, span, usageSummary, usageVerdict, type Status } from './usage-text.ts';

const POLL = 60_000;
const colors = { used: '#89b4fa', tight: '#ffd399', out: '#e0707a', quiet: '#b6bfce', other: '#8f9bb0' };
const palette = [colors.used, '#73e6ba', '#cba6f7'];

function svg(viewBox: string, ...shapes: [string, Record<string, string | number>, string?][]): SVGSVGElement {
  const root = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); root.setAttribute('viewBox', viewBox); root.setAttribute('aria-hidden', 'true');
  for (const [name, attributes, text] of shapes) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', name);
    for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, String(value));
    if (text !== undefined) node.textContent = text;
    root.append(node);
  }
  return root;
}
/** Two tanks, 5h and 7d: solid is used, faint is the forecast. */
function gauge(usage: ClaudeUsage | null): SVGSVGElement {
  return svg('0 0 16 16', ...([[1, usage?.five], [9, usage?.seven]] as const).flatMap(([x, limit]): Parameters<typeof svg>[1][] => {
    const status = limitStatus(limit ?? null), color = status === 'tight' ? colors.tight : status === 'out' || status === 'full' ? colors.out : 'currentColor';
    if (status === 'out') return [['path', { fill: color, 'fill-rule': 'evenodd', d: `M${x} 1h6v14h-6zM${x + 2} 3v6h2v-6zM${x + 2} 11v2h2v-2z` }]];
    if (status === 'full') return [['path', { fill: color, 'fill-rule': 'evenodd', d: `M${x} 1h6v14h-6zM${x + 1} 7v2h4v-2z` }]];
    const dashed = status === 'none' || status === 'stale', outline: Parameters<typeof svg>[1] = ['rect', { x: x + .5, y: 1.5, width: 5, height: 13, rx: .5, fill: 'none', stroke: color, ...(dashed ? { 'stroke-dasharray': '2 1', opacity: .7 } : {}) }];
    if (!limit) return [outline];
    const used = Math.max(limit.used > 0 ? 1 : 0, Math.round(limit.used * .12)), later = Math.max(used, Math.round(Math.min(100, limit.forecast?.likely ?? 0) * .12));
    return [outline, ['rect', { x: x + 1, y: 14 - later, width: 4, height: later - used, fill: color, opacity: .4 }],
      ['rect', { x: x + 1, y: 14 - used, width: 4, height: used, fill: color, ...(dashed ? { opacity: .45 } : {}) }]];
  }));
}
const statusIcon = (status: Status) => {
  const line = { fill: 'none', stroke: 'currentColor', 'stroke-width': 1.4, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' };
  if (status === 'tight' || status === 'out') return svg('0 0 16 16', ['path', { ...line, d: 'M8 1.8L15 14H1zM8 6v4M8 11.6v.4' }]);
  if (status === 'ok') return svg('0 0 16 16', ['path', { ...line, d: 'M2.5 8.5l3.5 3.5 7.5-8' }]);
  return svg('0 0 16 16', ['circle', { ...line, cx: 8, cy: 8, r: 6.3 }], ['path', { ...line, d: status === 'full' ? 'M4.5 8h7' : 'M8 4.3V8l2.6 1.6' }]);
};
const statusColor = (status: Status) => status === 'tight' ? colors.tight : status === 'out' || status === 'full' ? colors.out : status === 'ok' ? colors.used : colors.quiet;

function bar(parts: [width: number, className?: string][], color: string, mark?: number): HTMLElement {
  const node = el('div', undefined, 'usage-bar'); node.style.setProperty('--usage', color); node.setAttribute('aria-hidden', 'true');
  for (const [width, className] of parts) { const fill = el('i', undefined, className); fill.style.width = Math.max(0, Math.min(100, width)) + '%'; node.append(fill); }
  if (mark !== undefined) { const tick = el('i', undefined, 'usage-now'); tick.style.left = mark + '%'; node.append(tick); }
  return node;
}
/** Use and forecast of one limit, with a line at the time passed. */
function meter(limit: UsageLimit, now: number): HTMLElement {
  const status = limitStatus(limit), color = status === 'early' ? colors.used : statusColor(status);
  return bar([[limit.forecast?.likely ?? 0, 'usage-later'], [limit.used]], color, (now - limit.start) / (limit.reset - limit.start) * 100);
}
const METER_KEY = 'Solid: used. Faint: forecast at reset. Line: time passed.';
function limitRow(name: string, limit: UsageLimit | null, now: number, minutes: number): HTMLElement {
  const row = el('div', undefined, 'usage-limit'), left = el('span'); left.append(el('b', name));
  if (!limit) { left.append(' No current reading'); row.append(left, el('span'), bar([], colors.quiet)); return row; }
  const { forecast } = limit, days = limit.reset - limit.start > 86_400_000;
  const pace = (value: number) => days ? `${(value * 24).toFixed(1)}%/day` : `${Math.round(value)}%/h`;
  left.append(`${limit.stale ? ' at least' : ''} ${percent(limit.used)}`, el('span', ' used', 'usage-extra'));
  row.classList.toggle('stale', limit.stale);
  const speed = el('span', forecast ? 'Pace ' + pace(forecast.pace) : '', 'usage-quiet'), reset = el('span', 'resets ' + clock(limit.reset, now), 'usage-quiet');
  if (forecast) { speed.append(el('span', ' · safe ' + pace(forecast.safe), 'usage-extra')); speed.title = `Pace over the last ${days ? '24 hours' : minutes + ' minutes'}. At the safe pace the limit lasts exactly until its reset.`; }
  reset.append(el('span', ' · ' + span(limit.reset - now), 'usage-extra'));
  const gauge = meter(limit, now); gauge.title = METER_KEY;
  row.append(left, el('span', outcome(limit, now)), gauge, speed, reset);
  return row;
}
function heading(text: string, note = ''): HTMLElement { const node = el('h3', text); if (note) node.append(el('span', note)); return node; }
function legend(items: [string, string][]): HTMLElement {
  const node = el('div', undefined, 'usage-legend');
  for (const [name, color] of items) { const item = el('span'), key = el('i'); key.style.background = color; item.append(key, name); node.append(item); }
  return node;
}
function split(title: string, parts: { name: string; share: number; color: string }[]): Node[] {
  const strip = el('div', undefined, 'usage-split'); strip.setAttribute('aria-hidden', 'true');
  for (const part of parts) { const fill = el('i'); fill.style.flexGrow = String(part.share); fill.style.background = part.color; strip.append(fill); }
  return [heading(title, 'est. share, 7 days'), strip, legend(parts.map(part => [`${part.name} ${part.share < 1 ? '<1%' : percent(part.share)}`, part.color]))];
}
/** The largest three, with the others added up. */
function largest(shares: UsageShare[], name: (share: UsageShare) => string) {
  const rest = shares.slice(3).reduce((sum, item) => sum + item.share, 0);
  return [...shares.slice(0, 3).map((item, i) => ({ name: name(item), share: item.share, color: palette[i] })), ...(rest > 0 ? [{ name: 'Other', share: rest, color: '#d9a07a' }] : [])];
}
function weekChart(limit: UsageLimit, now: number, width: number, height: number): SVGSVGElement {
  const left = 28, right = 36, top = 9, bottom = 16, status = limitStatus(limit), color = statusColor(status === 'early' ? 'ok' : status), { forecast } = limit;
  const x = (at: number) => +(left + (width - left - right) * (at - limit.start) / (limit.reset - limit.start)).toFixed(1), y = (used: number) => +(top + (height - top - bottom) * (1 - used / 100)).toFixed(1);
  const shapes: Parameters<typeof svg>[1][] = [];
  for (const used of [0, 50, 100]) shapes.push(['path', { d: `M${left} ${y(used)}H${x(limit.reset)}`, stroke: used === 100 ? colors.quiet : '#3a4453' }], ['text', { x: left - 5, y: y(used) + 3.5, 'text-anchor': 'end' }, String(used)]);
  const midnight = new Date(limit.start); midnight.setHours(24, 0, 0, 0);
  for (; midnight.getTime() < limit.reset; midnight.setDate(midnight.getDate() + 1)) {
    const at = midnight.getTime(), noon = at + 43_200_000;
    shapes.push(['path', { d: `M${x(at)} ${y(0)}v3`, stroke: '#4b5563' }]);
    if (noon < limit.reset) shapes.push(['text', { x: x(noon), y: height - 3, 'text-anchor': 'middle' }, midnight.toLocaleDateString('en', { weekday: 'short' })]);
  }
  shapes.push(['path', { d: `M${x(limit.start)} ${y(0)}L${x(limit.reset)} ${y(100)}`, stroke: colors.other, 'stroke-dasharray': '3 4', fill: 'none' }]);
  if (forecast) {
    // Where a pace meets the reset, or the limit before it.
    const end = (used: number): [number, number] => used <= 100 ? [x(limit.reset), y(used)] : [x(now + (limit.reset - now) * (100 - limit.used) / (used - limit.used)), y(100)];
    const high = end(forecast.high), corner = forecast.high > 100 ? `L${end(Math.min(100, forecast.low))[0]} ${y(100)}` : '';
    shapes.push(['path', { d: `M${x(now)} ${y(limit.used)}L${high}${corner}L${end(forecast.low)}Z`, fill: color, opacity: .2 }],
      ['path', { d: `M${x(now)} ${y(limit.used)}L${end(forecast.likely)}`, stroke: color, 'stroke-width': 1.6, 'stroke-dasharray': '4 3' }]);
    if (forecast.likely <= 100) shapes.push(['text', { x: x(limit.reset) + 4, y: y(forecast.likely) + 3.5 }, expected(forecast.likely).slice(0, -1)]);
  }
  shapes.push(['path', { d: 'M' + limit.points.map(([at, used]) => x(at) + ' ' + y(used)).join('L'), fill: 'none', stroke: colors.used, 'stroke-width': 2, 'stroke-linejoin': 'round' }],
    ['circle', { cx: x(limit.points.at(-1)![0]), cy: y(limit.used), r: 3.2, fill: '#f3f5f8' }]);
  const chart = svg(`0 0 ${width} ${height}`, ...shapes); chart.classList.add('usage-chart');
  chart.removeAttribute('aria-hidden'); chart.setAttribute('role', 'img'); chart.setAttribute('aria-label', `This week: ${percent(limit.used)} used${outcome(limit, now) && ', ' + outcome(limit, now)}`);
  chart.style.height = height + 'px';
  return chart;
}

/** An external backend may predate the setting. */
const recentMinutes = (usage: ClaudeUsage) => usage.recent?.minutes ?? DEFAULT_LIMIT_CONTENT.minutes;

export type ClaudeUsagePage = { panel: HTMLElement; isOpen: () => boolean };
export function claudeUsage({ request, button, resized, enabled, page, openTask }: {
  request: PinoteApi['claudeUsage'];
  button: (icon: { src: string } | null, label: string, action: () => unknown) => HTMLButtonElement;
  /** Called after the limit at the top of the window appears or goes. */
  resized: () => void;
  enabled: () => boolean;
  /** Opens an empty page, or null when it is already open. */
  page: () => ClaudeUsagePage | null;
  openTask: (id: number) => void;
}) {
  let usage: ClaudeUsage | null = null, failed = false, loading = false, readAt = 0, timer: ReturnType<typeof setTimeout> | undefined;
  let shown: ClaudeUsagePage | null = null;
  const body = el('div', undefined, 'usage-body scroll'), updated = el('span', undefined, 'usage-quiet usage-age');
  const control = button(null, usageSummary(null), open); control.className = 'usage-control';
  // Hidden until the settings are read.
  const strip = button(null, '', open); strip.className = 'limit-strip'; strip.hidden = true;
  let stripWhen: LimitStrip = 'never', content = DEFAULT_LIMIT_CONTENT;

  function agentRow(agent: UsageAgent): HTMLElement {
    const title = agent.title ?? 'Session without a task', state = agent.state === 'needs_input' ? 'Needs input' : agent.state === 'working' ? 'Working' : 'Idle';
    const row = agent.task === null ? el('div') : button(null, '', () => openTask(agent.task!)); row.className = 'usage-agent'; row.dataset.state = agent.state;
    const model = el('span', modelName(agent.model).split(' ')[0] + ' · ', 'usage-model'), context = el('span', Math.round(agent.context / 1000) + 'k');
    context.classList.toggle('large', agent.context >= 200_000); model.append(context);
    row.title = `${title}\n${state} · ${modelName(agent.model)} · ${Math.round(agent.context / 1000)}k tokens of context`;
    if (agent.task !== null) row.dataset.task = String(agent.task);
    if (agent.task !== null) row.setAttribute('aria-label', `${title}, ${state}, ${modelName(agent.model)}, ${Math.round(agent.context / 1000)}k context, ${share(agent.share)} of use`);
    const mark = el('span', agent.state === 'needs_input' ? '!' : '', 'usage-state'); mark.setAttribute('aria-hidden', 'true');
    row.append(mark, el('span', title, 'usage-task'), model, bar([[agent.share]], colors.used), el('span', share(agent.share), 'usage-share'));
    return row;
  }
  function agents(usage: ClaudeUsage): Node[] {
    const active = activeAgents(usage), idle = usage.agents.length - active.length;
    const other = 100 - active.reduce((sum, agent) => sum + agent.share, 0), used = !!usage.week && active.some(agent => agent.share > 0) || other < 100;
    const nodes: Node[] = [heading(active.length ? `${active.length} agent${active.length === 1 ? '' : 's'} active` : 'No agents active', `est. share, last ${recentMinutes(usage)} min`), ...active.map(agentRow)];
    if (used && other >= .5) {
      const row = el('div', undefined, 'usage-agent usage-rest'); row.title = 'Reviews, scripts and Claude sessions without an open Pinote task.';
      row.append(el('span'), el('span', 'Other Claude use on this computer', 'usage-task'), el('span', undefined, 'usage-model'), bar([[other]], colors.other), el('span', share(other), 'usage-share')); nodes.push(row);
    }
    if (idle) nodes.push(el('p', `${idle} open session${idle === 1 ? '' : 's'} idle`, 'usage-quiet usage-idle'));
    return nodes;
  }
  function week(usage: ClaudeUsage, width: number): Node[] {
    const { week, seven, now } = usage, nodes: Node[] = [];
    if (seven) {
      nodes.push(heading('This week', seven.forecast ? `forecast ${Math.round(seven.forecast.low)}–${percent(seven.forecast.high)}` : ''), weekChart(seven, now, width, innerWidth >= 720 ? 170 : 120),
        legend([['used', colors.used], ['even pace', colors.other], ...(seven.forecast ? [['forecast range', statusColor(limitStatus(seven))] as [string, string]] : [])]));
    }
    if (!week) return nodes;
    const facts = el('dl', undefined, 'usage-facts');
    const fact = (name: string, value: string, title: string) => { const term = el('dt', name); term.title = title; facts.append(term, el('dd', value)); };
    fact('5h limit hit, last 7 days', week.hits === 1 ? 'once' : week.hits ? week.hits + ' times' : 'never', '5-hour windows in which Claude refused a request');
    if (week.windowsLeft !== null) fact('Left this week', week.windowsLeft < 1 ? 'less than one full 5h window' : `~${Math.floor(week.windowsLeft)} full 5h window${Math.floor(week.windowsLeft) === 1 ? '' : 's'}`, 'Estimated from tokens used in both windows');
    fact('Read from cache', percent(week.cached), 'Share of input tokens; cached ones count for much less');
    nodes.push(facts, ...split('Models', largest(week.models, item => modelName(item.name!))),
      ...split('Tags', [...largest(week.tags, item => item.name!), ...(week.untagged > 0 ? [{ name: 'No tag', share: week.untagged, color: '#5d6a7d' }] : []), ...(week.untracked > 0 ? [{ name: 'No task', share: week.untracked, color: colors.other }] : [])]));
    const peak = Math.max(...week.hours), hour = new Date(now).getHours(), chart = svg('0 0 240 44', ...week.hours.map((value, i): Parameters<typeof svg>[1] =>
      ['rect', { x: i * 10 + 1, y: 44 - Math.max(1, value / peak * 42), width: 8, height: Math.max(1, value / peak * 42), fill: i === hour ? '#f3f5f8' : colors.used, opacity: i === hour ? 1 : .75 }]));
    chart.setAttribute('preserveAspectRatio', 'none'); chart.classList.add('usage-chart'); chart.style.height = '44px';
    const top = week.hours.indexOf(peak); chart.removeAttribute('aria-hidden'); chart.setAttribute('role', 'img'); chart.setAttribute('aria-label', `Use by hour of the day, most at ${top}:00 with ${percent(peak)}`);
    const axis = el('div', undefined, 'usage-axis'); axis.append(...['00', '06', '12', '18', '23'].map(text => el('span', text)));
    nodes.push(heading('Busiest hours', 'white is now'), chart, axis);
    return nodes;
  }
  function drawStrip(): void {
    const limit = usage?.five ?? null, status = limitStatus(limit), red = status === 'out' || status === 'full';
    const parts = failed ? [['Claude usage unavailable'], [['tried again every minute', 'mid'] as const]] : usage ? limitWords(usage, content) : [['Reading Claude usage…'], []];
    const text = parts.map(words => words.map(word => typeof word === 'string' ? word : word[0]).join('')).filter(Boolean);
    const models = content.show.includes('models') && usage?.recent || null;
    const all = models && models.models.length > content.models ? [`Models, last ${models.minutes} min: ${models.models.map(model => `${modelName(model.name!)} ${share(model.share)}`).join(', ')}`] : [];
    strip.title = [...text, ...all, ...(limit ? [METER_KEY] : []), 'Click for Claude usage'].join('\n');
    strip.setAttribute('aria-label', `Claude ${text.join(', ').replace(/^Claude /, '')}. Open Claude usage`);
    strip.classList.toggle('red', red); strip.classList.toggle('stale', status === 'stale');
    strip.style.setProperty('--usage', status === 'early' ? colors.used : statusColor(status));
    strip.replaceChildren(statusIcon(status), ...parts.map(words => { const node = el('span'); node.append(...words.map(word => typeof word === 'string' ? word : el('span', word[0], word[1]))); return node; }), ...(limit ? [meter(limit, usage!.now)] : []));
    const hidden = stripWhen === 'never' || stripWhen === 'red' && !red;
    if (strip.hidden !== hidden) { strip.hidden = hidden; resized(); }
    fitStrip();
  }
  /** Leaves out the extras that do not fit, from the last. */
  function fitStrip(): void {
    const extras = [...strip.querySelectorAll<HTMLElement>('.extra')]; for (const extra of extras) extra.hidden = false;
    for (const extra of extras.reverse()) { const words = extra.parentElement!; if (words.scrollWidth <= words.clientWidth) break; extra.hidden = true; }
  }
  function showStrip(when: LimitStrip, next: LimitContent): void {
    // The shown reading counts other minutes.
    if (next.minutes !== content.minutes) readAt = 0;
    stripWhen = when; content = next; drawStrip(); sync();
  }
  function draw(): void {
    drawStrip();
    const text = failed ? 'Claude usage: unavailable' : usageSummary(usage);
    control.title = text; control.setAttribute('aria-label', text); control.replaceChildren(gauge(usage));
    if (!shown?.isOpen()) { shown = null; return; }
    const top = body.scrollTop, focused = document.activeElement instanceof HTMLElement && body.contains(document.activeElement) ? document.activeElement.dataset.task : undefined;
    const seen = Math.max(usage?.five?.seen ?? 0, usage?.seven?.seen ?? 0);
    updated.textContent = seen ? 'Updated ' + shortAge(new Date(), new Date(seen)) : '';
    if (!usage) { body.replaceChildren(el('p', failed ? 'Could not read Claude usage. It is tried again every minute.' : 'Reading Claude session files… The first time can take a minute.', 'empty')); return; }
    const { status, title, detail } = usageVerdict(usage), verdict = el('div', undefined, 'usage-verdict'); verdict.setAttribute('role', 'status'); verdict.style.setProperty('--usage', statusColor(status));
    verdict.append(statusIcon(status), el('b', title), el('span', detail));
    const now = el('div'), later = el('div'); body.replaceChildren(now, later);
    now.append(verdict, limitRow('5h', usage.five, usage.now, recentMinutes(usage)), limitRow('7d', usage.seven, usage.now, recentMinutes(usage)), ...agents(usage));
    later.append(...week(usage, Math.max(200, later.clientWidth)));
    body.scrollTop = top;
    if (focused) (body.querySelector<HTMLElement>(`[data-task="${focused}"]`) ?? shown.panel).focus({ preventScroll: true });
  }
  const visible = () => enabled() && !document.hidden && (!!shown?.isOpen() || stripWhen !== 'never' || control.getClientRects().length > 0);
  async function read(): Promise<void> {
    clearTimeout(timer);
    if (loading || !visible()) return;
    loading = true; const { minutes } = content;
    try {
      const result = await request();
      // Old limits would pass for current ones, so a failed reading shows none.
      failed = !result.ok; usage = result.ok ? result.result : null;
    } catch { failed = true; usage = null; }
    // Minutes changed meanwhile: read again at once.
    finally { loading = false; readAt = minutes === content.minutes ? Date.now() : 0; draw(); sync(); }
  }
  /** Reads once a minute while the gauge or the page can be seen, or the 5h limit may have to appear. */
  function sync(): void {
    clearTimeout(timer);
    if (visible() && !loading) timer = setTimeout(() => void read(), Math.max(0, readAt + POLL - Date.now()));
  }
  function open(): void {
    const next = page(); if (!next) return;
    shown = next; shown.panel.classList.add('usage-page'); shown.panel.querySelector('header')!.append(updated); shown.panel.append(body);
    draw(); body.scrollTop = 0;
    if (Date.now() - readAt > 10_000) void read(); else sync();
  }
  // Also when a filter or a taller window brings the strip back.
  new ResizeObserver(fitStrip).observe(strip);
  let width = innerWidth;
  window.addEventListener('resize', () => { if (innerWidth !== width) { width = innerWidth; if (shown?.isOpen()) draw(); } });
  document.addEventListener('visibilitychange', sync);
  draw();
  return { control, strip, showStrip, open, sync };
}
