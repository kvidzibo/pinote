import { fieldIconUrl, type FieldDisplay, type ReviewPR, type Task } from './protocol';
import { fieldItems, fieldText, isListType, optionLabel } from '../../pi/field-values.ts';
import { previewChipText } from './field-format';
import { parsePR } from '../../pi/pr-url.js';
import { parsePullRequests } from '../../pi/pull-requests.js';
import MarkdownIt, { type Token } from 'markdown-it';
import { workerCostLabel } from '../../backend/src/worker-cost.ts';
import { parsePreview } from '../../backend/src/preview-markdown.ts';
import { imageElement, imageSource } from './image-refs';
const markdown = new MarkdownIt({ html: false, linkify: false, typographer: false });
type PreviewOptions = {
  markdown: boolean; workerCost?: number | null; openLink: (url: string) => void; fields?: FieldDisplay[];
  review?: { sidebar: HTMLElement; copy: (label: string, value: string) => HTMLButtonElement };
};
export function el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}
/** A field's name with its icon before it, where it has one. */
export function withFieldIcon<T extends HTMLElement>(node: T, field: { icon?: string } | undefined): T {
  const src = field && fieldIconUrl(field);
  if (src) { const image = el('img', undefined, 'field-icon'); image.src = src; image.alt = ''; image.setAttribute('aria-hidden', 'true'); node.prepend(image); }
  return node;
}

// Markdown tokens become only known DOM elements. No HTML, style, or event attributes are copied.
const allowed = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'em', 'strong', 's', 'blockquote', 'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tr', 'th', 'td']);
function safeLink(value: string): boolean { try { return ['http:', 'https:', 'mailto:'].includes(new URL(value).protocol); } catch { return false; } }
function previewLink(url: string, options: PreviewOptions, inline = true): HTMLAnchorElement {
  const a = el('a');
  if (safeLink(url)) {
    a.href = url; a.title = url;
    a.addEventListener('click', e => { e.preventDefault(); options.openLink(url); });
    if (options.review && inline) {
      // URL schemes are case-insensitive; preserve the path's spelling for Forgejo.
      const pr = parsePullRequests(url.replace(/^https?:/i, scheme => scheme.toLowerCase()))[0];
      if (pr) a.dataset.pr = pr.url;
    }
  }
  return a;
}
// Markdown-it pads short rows and discards extra cells. In a report, stop before
// a mismatched row so that adjacent prose or an unescaped pipe can't hide text.
function reportColumns(line: string): number {
  const cells = line.trim().split(/(?<!\\)\|/);
  if (cells.length === 1) return 0;
  return cells.length - Number(cells[0] === '') - Number(cells.at(-1) === '');
}
// Only task text shows stored images: they are kept while task text uses them, not agent fields.
function markdownDOM(text: string, parent: HTMLElement, options: PreviewOptions, source: 'task' | 'field' | 'report' = 'task'): void {
  if (source === 'report' && (!options.markdown || !text.includes('|'))) { parent.append(reportText(text, options)); return; }
  if (!options.markdown) { parent.append(el('pre', text, 'literal')); return; }
  const stack: HTMLElement[] = [parent];
  function tokens(items: Token[]): void {
    for (const token of items) {
      const top = () => stack[stack.length - 1];
      if (token.type === 'inline') {
        if (source === 'report') reportText(token.content, options, top());
        else tokens(token.children ?? []);
        continue;
      }
      if (token.type === 'text' || token.type === 'html_inline' || token.type === 'html_block') { top().append(document.createTextNode(token.content)); continue; }
      if (token.type === 'softbreak' || token.type === 'hardbreak') { top().append(el('br')); continue; }
      if (token.type === 'image') {
        // Only images stored by Pinote load; other sources (such as the web) stay text.
        const src = String(token.attrGet('src') ?? ''), image = source === 'task' && text.includes(src) ? imageSource(src) : null;
        top().append(image ? imageElement(image, token.content || 'image', 'note-image') : document.createTextNode(token.content || '(image)')); continue;
      }
      if (token.type === 'code_inline') { top().append(el('code', token.content)); continue; }
      if (token.type === 'fence' || token.type === 'code_block') { const pre = el('pre'); pre.append(el('code', token.content)); top().append(pre); continue; }
      if (token.type === 'hr') { top().append(el('hr')); continue; }
      if (token.type === 'link_open') {
        const url = String(token.attrGet('href') ?? '');
        const a = previewLink(url, options);
        top().append(a); stack.push(a); continue;
      }
      if (token.type === 'link_close') { if (stack.length > 1) stack.pop(); continue; }
      if (allowed.has(token.tag)) {
        if (token.nesting === 1) {
          const node = document.createElement(token.tag);
          if (token.tag === 'th' || token.tag === 'td') {
            const align = /^text-align:(left|center|right)$/.exec(String(token.attrGet('style') ?? ''));
            if (align) node.style.textAlign = align[1];
          }
          if (token.tag === 'table') {
            const scroll = el('div', undefined, 'table-scroll');
            scroll.append(node); top().append(scroll);
          } else top().append(node);
          stack.push(node);
        } else if (token.nesting === -1 && stack.length > 1) stack.pop();
      } else if (token.content) top().append(document.createTextNode(token.content));
    }
  }
  const { heading, body } = parsePreview(markdown, text, source === 'task');
  if (source === 'report') {
    // Only top-level tables are Markdown. Keep prose and fenced examples literal.
    const lines = text.split(/\r\n?|\n/);
    let line = 0, start = 0;
    for (const [i, token] of body.entries()) {
      if (token.level !== 0) continue;
      if (token.type === 'table_open') start = i;
      if (token.type !== 'table_close') continue;
      const [from, to] = body[start].map!;
      if (from > line) parent.append(reportText(lines.slice(line, from).join('\n'), options));
      const columns = reportColumns(lines[from]);
      line = from + 2;
      while (line < to && reportColumns(lines[line]) === columns) line++;
      tokens(line === to ? body.slice(start, i + 1) : markdown.parse(lines.slice(from, line).join('\n'), {}));
    }
    if (line < lines.length) parent.append(reportText(lines.slice(line).join('\n'), options));
    return;
  }
  if (heading) {
    const title = el('h1');
    parent.append(title); stack.push(title);
    tokens(heading); stack.pop();
  }
  tokens(body);
}
// In report prose and cells, make only recognised PR URLs interactive.
function reportText(text: string, options: PreviewOptions, container: HTMLElement = el('p')): HTMLElement {
  if (!options.review) { container.append(text); return container; }
  for (const token of text.split(/(https?:\/\/[^\s<>()\[\]]+)/i)) {
    const url = token.replace(/[.,;:!?]+$/, '');
    const a = /^https?:\/\//i.test(url) ? previewLink(url, options) : undefined;
    if (!a?.dataset.pr) { container.append(token); continue; }
    a.textContent = url;
    container.append(a, token.slice(url.length));
  }
  return container;
}

/** Refresh watcher decorations without replacing the report, selection or focused links. */
export function updateReviewPRs(parent: HTMLElement, checks: ReviewPR[]): void {
  const byUrl = new Map(checks.map(check => [check.url, check]));
  for (const node of parent.querySelectorAll<HTMLElement>('[data-pr]')) {
    const check = byUrl.get(node.dataset.pr!);
    node.dataset.color = check?.color ?? 'muted';
    if (node.tagName !== 'LI') continue;
    const status = check?.state === 'error' ? 'Unavailable' : check?.state;
    const label = status ? status[0].toUpperCase() + status.slice(1) : '';
    const diff = node.querySelector('.pr-diff')!;
    diff.replaceChildren();
    if (check?.diff) diff.append(' ', el('em', '+' + check.diff.additions, 'added'), ' ', el('em', '−' + check.diff.deletions, 'removed'));
    node.querySelector('.pr-state')!.textContent = label ? ' ' + label : '';
  }
}

/** A list field's entries as chips, shown through its definition's format; a URL entry is a link unless the definition turns links off. */
function fieldChips(key: string, items: string[], display: FieldDisplay | undefined, options: PreviewOptions): HTMLElement {
  const list = el('ul', undefined, 'field-chips'), format = display?.format ?? '<value>';
  for (const item of items) {
    const link = /^\[([^\]\n]*)\]\((https?:\/\/[^\s()]+)\)$/.exec(item);
    const url = link?.[2] ?? (/^https?:\/\/\S+$/.test(item) ? item : undefined), value = link?.[1] || item;
    const pr = options.review && (key === 'PRs' || key === 'PR') ? parsePullRequests(item)[0] : undefined;
    const number = pr?.number ?? parsePR(item)?.number ?? (/^\d+$/.test(value) ? value : undefined);
    const text = previewChipText(format, item, { value, url, number });
    const chip = el('li'); chip.title = item;
    const target = url ?? pr?.url;
    const content = target && display?.link !== false && safeLink(target) ? previewLink(target, options, false) : el('span');
    content.textContent = text;
    chip.append(content);
    if (pr) {
      chip.dataset.pr = pr.url;
      content.append(el('span', undefined, 'pr-diff'));
      chip.append(el('span', undefined, 'pr-state'));
    }
    if (options.review && key === 'Worktrees') chip.append(options.review.copy('Copy worktree path', item));
    list.append(chip);
  }
  return list;
}
export const agentLabels = { assigned: 'Assigned', working: 'Working', needs_input: 'Needs input', complete: 'Agent complete' };

export function fillPreview(parent: HTMLElement, task: Task, options: PreviewOptions): void {
  parent.replaceChildren();
  const sidebar = options.review?.sidebar ?? parent;
  if (!options.review) markdownDOM(task.text, parent, options);
  const { workerCost } = options;
  if (task.agent_status || task.agent_origin || task.agent_report || task.agent_feedback || workerCost !== undefined) {
    const review = el('section', undefined, 'agent-review');
    if (task.agent_status && !options.review) review.append(el('h3', agentLabels[task.agent_status]));
    if (task.agent_report) {
      // Older queue reports have a generated suffix. Don't repeat it alongside live data.
      const report = !options.review && workerCost === undefined ? task.agent_report : task.agent_report.replace(
        /^([^\n]+) Estimated worker cost: (?:<?\$\d+\.\d+ USD|usage unavailable\.)(?=\n\nPreview:)/i, '$1');
      review.append(el('h3', task.agent_status === 'needs_input' ? 'Agent question' : 'Agent summary'));
      markdownDOM(report, review, options, 'report');
    }
    if (workerCost !== undefined) review.append(el('p', workerCostLabel(workerCost), 'worker-cost'));
    if (task.agent_feedback) review.append(el('h3', 'Your feedback'), el('p', task.agent_feedback));
    if (task.agent_origin) {
      const creator = el('p', task.creator_session ? 'Pi session: ' + task.creator_session : 'Session unknown');
      if (options.review && task.creator_session) creator.append(options.review.copy('Copy creator session', task.creator_session));
      review.append(el('h3', 'Created by agent', 'creator'), creator);
      if (task.related_task_id) review.append(el('p', 'Related task: #' + task.related_task_id));
    }
    if (review.childNodes.length) parent.append(review);
  }
  if (options.review) {
    const description = el('section', undefined, 'review-task');
    markdownDOM(task.text, description, options);
    parent.append(description);
    sidebar.replaceChildren();
  }
  if (Object.keys(task.agent_notes).length || task.agent_event_id > 0) {
    const agent = el('section', undefined, 'agent');
    if (!options.review) agent.append(el('h3', 'Agent'));
    if (!Object.keys(task.agent_notes).length) agent.append(el('p', 'Agent fields were removed.'));
    for (const [key, value] of Object.entries(task.agent_notes)) {
      // The definition's type decides, whatever shape is stored: a value changes shape only when next edited.
      const name = options.review && key === 'PR' ? 'PRs' : key;
      const display = options.fields?.find(field => field.name === name), list = display ? isListType(display.type) : Array.isArray(value);
      const heading = withFieldIcon(el('h4', key), display);
      if (options.review && !heading.querySelector('img')) {
        if (name === 'PRs') heading.classList.add('pulls');
        if (name === 'Worktrees') heading.classList.add('worktrees');
      }
      agent.append(heading);
      if (list) { agent.append(fieldChips(key, fieldItems(value), display, options)); continue; }
      if (display?.type === 'checkbox') { agent.append(el('p', fieldText(value))); continue; }
      // A choice shows its option's label; a value whose option was removed shows as saved.
      if (display?.type === 'choice') { agent.append(el('p', optionLabel(display.options, fieldText(value)))); continue; }
      // Match the watcher's saved lines before adding Markdown bullets to old list values.
      let remaining = value;
      if (options.review && name === 'PRs') {
        const prs: string[] = [], notes: string[] = [];
        for (const line of fieldText(value).split(/\r?\n/)) {
          if (parsePullRequests(line).length) prs.push(line.trim().replace(/^-\s+/, ''));
          else notes.push(line);
        }
        if (prs.length) agent.append(fieldChips(key, prs, display, options));
        remaining = Array.isArray(value) ? notes : notes.join('\n');
      }
      const text = Array.isArray(remaining) ? remaining.map(item => `- ${item}`).join('\n') : remaining;
      if (text) { const body = el('div'); markdownDOM(text, body, options, 'field'); agent.append(body); }
    }
    sidebar.append(agent);
  }
  if (task.pi_sessions.length) {
    const sessions = el('section', undefined, 'sessions');
    sessions.append(el('h3', 'Pi sessions'));
    for (const session of task.pi_sessions) {
      const value = el('pre', session, 'literal');
      if (options.review) value.append(options.review.copy('Copy Pi session', session));
      sessions.append(value);
    }
    sidebar.append(sessions);
  }
}
