import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { notesVersion, profileDatabase } from './notes-version.ts';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { appendFileSync, mkdirSync, readFileSync, statSync, watchFile, unwatchFile } from 'node:fs';
import { getAgentDir } from './config-path.js';
import { z } from 'zod';
import { parsePullRequests, pullRequestValues, watcherPullRequests } from './pull-requests.js';
import { fieldItems, fieldTexts, fieldType, fieldTypes, isListType, withoutDiff, type FieldValue } from './field-values.ts';
import { truncateToWidth, visibleWidth } from '@earendil-works/pi-tui';
import { stripVTControlCharacters } from 'node:util';
import { defaultFooterField, defaultFieldInstructions, defaultHandoffPrompt, footerBarNames, footerCatalog, footerDisplayFields, type FooterField, parseAgentInterface, parseHandoffPrompt, parseKittyOneTaskPerTab, parseStartPriority, parseTaskAdditions, readConfigDocument, readFooterDocument, saveAgentInterface, saveFooterConfig } from './footer-config.ts';
import { prDisplay, prObservation, type FieldAutomation, type FieldResult, type FieldStatus } from './field-events.ts';
import { discoverFieldWatchers, parseFieldWatchers, validateWatcherExecutable, type FieldWatcherConfig } from './field-watchers.ts';
import { taskTitle } from './task-title.ts';
import { addToTask, missingAdditions } from './task-additions.ts';
import { describeFailure } from './failure-cause.ts';
import { launchDescription, taskImages } from './extension/task-images.ts';
import { parsePR } from './pr-url.js';

const CONTEXT = 'native-ui/context';
const exec = promisify(execFile);
export const noteCommand = () => process.env.PINOTE_NOTE_COMMAND || 'note';
/** noteCommand() quoted for a shell command shown to the agent. */
export const noteShellCommand = () => {
  const note = noteCommand();
  return /^[\w./-]+$/.test(note) ? note : `'${note.replaceAll("'", "'\\''")}'`;
};
export const database = profileDatabase;
const icons = Object.fromEntries(['add', 'check', 'cross', 'note', 'network', 'external-link'].map((name) => [name, readFileSync(new URL(`./icons/${name}.txt`, import.meta.url), 'utf8').trim()]));
/** The Pinote Icons font draws the desktop's field icons from U+100100, in the order listed. */
const glyphIcons: string[] = JSON.parse(readFileSync(new URL('./fonts/icons.json', import.meta.url), 'utf8'));
const fieldGlyph = (icon?: string) => { const index = icon ? glyphIcons.indexOf(icon) : -1; return index < 0 ? undefined : String.fromCodePoint(0x100100 + index); };
const TaskId = z.number().int().positive().safe();
const TaskRead = z.object({ task_id: TaskId }).strict();
const PiSessionId = z.string().max(256).regex(/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/).optional();
// Unknown keys, such as former suggestions, are dropped.
const Context = z.object({ conversationId: z.string().min(1).max(256), piSessionId: PiSessionId, contextId: z.string().min(1).max(256).optional(), fieldReceipts: z.array(z.string().uuid()).max(4096).optional(), state: z.object({
  launch: z.object({ task_id: TaskId, updated_at: z.string().min(1).max(128), dispatch: z.literal(true).optional(), launch_id: z.string().uuid().optional() }).strict().optional(),
  dispatchedId: TaskId.optional(),
  worker: z.object({ launch: z.string().uuid(), session: z.string(), reviewFeedbackHash: z.string().regex(/^[a-f0-9]{64}$/).optional() }).optional(),
  launchCommandHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  // The task this session started with the Start command picker.
  startCommandId: TaskId.optional(),
  selectedId: z.number().int().positive().safe().nullable().optional(), screen: z.enum(['tasks', 'settings', 'field']).optional(),
  field: z.string().refine((value) => [...value].length <= 64, 'Field name exceeds 64 code points').optional(), search: z.string().max(256).optional(),
}).default({}) });
type State = z.infer<typeof Context>['state'];
type Task = { id: number; text: string; state: string; agent_origin?: 'agent' | null; agent_status?: string | null; agent_feedback?: string | null; agent_report?: string | null; worker_launch_id?: string; review_launch_id?: string; unassigned_worker?: { launch: string; session: string }; tag: string | null; updated_at: string; agent_notes: Record<string, FieldValue>; 'pi-sessions': string[] };
type Scalar = string | number | boolean | null;
type Control = { id: string; label: string; revision?: string; kind: 'action' | 'text' | 'number' | 'toggle' | 'select'; value?: Scalar; icon?: string; description?: string; multiline?: boolean; confirm?: string; options?: { label: string; value: Scalar }[] };
const Action = z.object({
  revision: z.string().min(1).max(256), action: z.string().min(1).max(256),
  value: z.union([z.string().max(20_000), z.number().finite(), z.boolean(), z.null()]).optional(), _meta: z.record(z.string(), z.unknown()).optional(),
});
// Serialize complete read/check/write cycles even when a host sends parallel calls.
let queue = Promise.resolve();
function sharedSerial<T>(run: () => Promise<T>): Promise<T> {
  const result = queue.then(run);
  queue = result.then(() => {}, () => {});
  return result;
}
function context(meta: Record<string, unknown> | undefined) {
  const caller = Context.parse(meta?.[CONTEXT]);
  // A fork or /new can inherit the branch but not the worker's ownership.
  if (caller.state.worker?.session !== caller.piSessionId) delete caller.state.worker;
  return caller;
}
// Absolute executables that already reported a supported version, by file
// identity: a replaced CLI is checked again, and a failed check is not remembered.
// A name resolved through PATH is checked on every call.
const supported = new Map<string, { managedFooter: boolean; canFail: boolean }>();
async function executable(command: string): Promise<string | null> {
  if (!isAbsolute(command)) return null;
  try {
    const stat = await fs.stat(command);
    return [await fs.realpath(command), stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
  } catch { return null; } // Running it reports the actual error.
}
async function prepareNote(signal: AbortSignal, { forCreation = false } = {}) {
  signal.throwIfAborted();
  // Sized for task lists whose notes hold up to 32768 characters each, as the desktop does.
  // Never inherit a parent shell's Pi session.
  const options = { signal, timeout: 10_000, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, PI_SESSION_ID: undefined } };
  const command = noteCommand(), identity = await executable(command);
  // The same wrapper can point to a rebuilt CLI. Check its creation commands
  // before writing rather than retrying a possibly successful creation.
  let addJson: boolean | undefined;
  let features = identity === null ? undefined : supported.get(identity);
  if (forCreation || !features) {
    const version = (await exec(command, ['--version'], options)).stdout.trim();
    const match = /^pinote (\d+)\.(\d+)\.(\d+)$/.exec(version);
    if (!match || Number(match[1]) === 0 && Number(match[2]) < 25) throw new Error('Pinote requires note 0.25.0+');
    const supports = (minor: number) => Number(match[1]) > 0 || Number(match[2]) >= minor;
    features = { managedFooter: supports(58), canFail: supports(118) };
    if (identity !== null) supported.set(identity, features);
    if (forCreation) addJson = supports(52);
  }
  return {
    addJson, ...features,
    run: async (args: string[]) => (await exec(command, ['--no-notify', ...args], options)).stdout,
  };
}
async function note(args: string[], signal: AbortSignal): Promise<string> {
  return (await prepareNote(signal)).run(args);
}
type NoteReader = Pick<Awaited<ReturnType<typeof prepareNote>>, 'managedFooter' | 'canFail' | 'run'>;
/** Reads tasks for views. A refresh that only shows new watcher results or settings may reuse the last
 * reads while the task database's files are unchanged: it reaches every open session at once. */
function viewReads(files: readonly string[]) {
  const notes = notesVersion(files[0]);
  const version = () => files.map((path) => {
    const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
    return stat ? [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':') : '';
  }).join('|');
  // A CLI read also activates due scheduled tasks, which a minimized desktop does not.
  const reminderDue = () => {
    try { return notes.read() === undefined || notes.reminderDue() !== false; }
    catch { return true; }
    finally { notes.close(); }
  };
  let saved: { version: string; managedFooter: boolean; canFail: boolean; outputs: Map<string, string> } | undefined;
  return async (signal: AbortSignal, reuse: boolean): Promise<NoteReader> => {
    // Taken before reading: a change during a read is read again.
    const current = version();
    let run = (args: string[]) => note(args, signal);
    if (!reuse || saved?.version !== current || reminderDue()) {
      saved = undefined;
      const cli = await prepareNote(signal);
      run = cli.run;
      saved = { version: current, managedFooter: cli.managedFooter, canFail: cli.canFail, outputs: new Map() };
    }
    const { managedFooter, canFail, outputs } = saved;
    return { managedFooter, canFail, run: async (args) => {
      const key = JSON.stringify(args);
      const output = outputs.get(key) ?? await run(args);
      outputs.set(key, output);
      return output;
    } };
  };
}
// The picker and Kitty pickup both run ordinary Start. A selection is also
// released if the task is delegated from Electron during the conversation.
export function selectable(task: { state?: unknown; agent_status?: unknown }, launch?: State['launch']): boolean {
  if (launch?.dispatch) return task.agent_status === 'assigned' && task.state === 'active';
  return !task.agent_status && (task.state === 'active' || task.state === 'in_progress');
}
const awaitingWork = (task: Task) => task.agent_status === 'complete' || task.agent_status === 'assigned' && task.state === 'active';
async function selected(state: State, signal: AbortSignal, includeWaiting = false, run = (args: string[]) => note(args, signal)): Promise<Task | null> {
  if (!state.selectedId) return null;
  const task: Task | null = JSON.parse(await run(['agent', 'get', String(state.selectedId)]));
  if (state.dispatchedId === state.selectedId) {
    if (!state.worker || !task) return null;
    const launch = state.worker.launch;
    // Unassign converts this exact worker into an ordinary selection, including
    // on a cold resume. Historical session IDs alone do not identify the launch.
    if (selectable(task) && task.unassigned_worker?.launch === launch &&
        task.unassigned_worker.session === state.worker.session) return task;
    // Older CLIs release the dispatch on completion but still identify its review.
    if (task.agent_status === 'complete')
      return includeWaiting && task.review_launch_id === launch && (!task.worker_launch_id || task.worker_launch_id === launch) ? task : null;
    if (task.worker_launch_id !== launch) return null;
    return task.agent_status === 'working' || task.agent_status === 'needs_input' || includeWaiting && awaitingWork(task) ? task : null;
  }
  return task && selectable(task) ? task : null;
}
function fields(config: ReturnType<typeof readFooterDocument>['config'], notes?: Record<string, FieldValue>) {
  return footerCatalog(config, fieldTexts(notes));
}
function settings() {
  const document = readFooterDocument();
  const root = document.raw === null ? {} : JSON.parse(document.raw);
  const handoffPrompt = 'handoffPrompt' in root ? parseHandoffPrompt(root.handoffPrompt) : defaultHandoffPrompt;
  return { ...document, handoffPrompt, agentInterface: parseAgentInterface(root), oneTaskPerTab: parseKittyOneTaskPerTab(root), watchers: discoverFieldWatchers(root) };
}
async function snapshot(state: State, signal: AbortSignal, automation?: FieldAutomation, receipts: readonly string[] = [], groupReceipts = false, reader?: NoteReader) {
  const cli = reader ?? await prepareNote(signal);
  const launchTask: Task | null = state.launch ? JSON.parse(await cli.run(['agent', 'get', String(state.launch.task_id)])) : null;
  const tasks: Task[] = state.launch
    ? launchTask && selectable(launchTask, state.launch) ? [launchTask] : []
    : JSON.parse(await cli.run(['list', '--json']));
  const task = await selected(state, signal, true, cli.run);
  const managedFooter = !!task?.agent_status && task.agent_status !== 'assigned' && cli.managedFooter;
  // A removal counts as failed only while the task is in progress.
  const canFail = !!task && !task.agent_status && task.state === 'in_progress' && cli.canFail;
  const config = settings();
  state = { ...state, selectedId: task?.id ?? null };
  if (!task?.agent_status || state.dispatchedId !== task.id) { delete state.dispatchedId; delete state.worker; }
  if (state.launchCommandHash && (!task || state.launchCommandHash !== launchCommandHash(task))) delete state.launchCommandHash;
  if (state.startCommandId !== task?.id) delete state.startCommandId;
  if (state.screen === 'field' && !fields(config.config, task?.agent_notes).some((f) => f.name === state.field)) state.screen = 'settings';
  state = Context.parse({ conversationId: 'canonical', state }).state;
  const fieldStatuses = task ? automation?.statuses(task) ?? [] : [];
  const fieldNotifications = task && !awaitingWork(task) ? automation?.notices(task, receipts, groupReceipts) ?? [] : [];
  const watcherFailures = automation?.failures() ?? [];
  const revision = createHash('sha256').update(JSON.stringify({ state, tasks, task, raw: config.raw, fieldStatuses, fieldNotifications, watcherFailures })).digest('hex');
  return { state, tasks, task, managedFooter, canFail, config, revision, fieldStatuses, fieldNotifications, watcherFailures };
}
type Snapshot = Awaited<ReturnType<typeof snapshot>>;
function scopedActions(meta: Record<string, unknown> | undefined): boolean {
  return z.object({ actionRevisions: z.literal(true) }).safeParse(meta?.['native-ui/features']).success;
}
function actionRevision(data: Snapshot, control: Control): string {
  const { id, revision: _revision, ...semantics } = control;
  let dependency: unknown = null;
  if (id === 'done' || id === 'fail' || id === 'force-done' || id === 'accept-done') dependency = data.task && { id: data.task.id, updated_at: data.task.updated_at };
  else if (id.startsWith('select:')) dependency = data.tasks.find((task) => task.id === Number(id.slice(7)));
  else if (!['preview', 'continue', 'clear', 'search', 'add'].includes(id) && !id.startsWith('screen:') && !id.startsWith('field:')) {
    dependency = { raw: data.config.raw, ...(['add-field', 'remove-field', 'label', 'format', 'width', 'link', 'add-preset', 'instructions'].includes(id) ? { fields: fields(data.config.config, data.task?.agent_notes) } : {}) };
  }
  return createHash('sha256').update(JSON.stringify({ action: id, semantics, state: data.state, dependency })).digest('hex');
}
/** The displayed view no longer matches storage; nothing was written. */
export class StaleAction extends Error { constructor() { super('View changed; refresh before acting'); } }
function staleAction(): never { throw new StaleAction(); }
function footerFeatures(meta: Record<string, unknown> | undefined) {
  return {
    footerNativeActions: z.object({ footerNativeActions: z.literal(true) }).safeParse(meta?.['native-ui/features']).success,
    footerStyles: z.object({ footerStyles: z.literal(true) }).safeParse(meta?.['native-ui/features']).success,
    fieldReceiptGroups: z.object({ fieldReceiptGroups: z.literal(true) }).safeParse(meta?.['native-ui/features']).success,
    fieldEvents: z.object({ fieldEvents: z.literal(true) }).safeParse(meta?.['native-ui/features']).success,
    fieldWatchers: z.object({ fieldWatchers: z.literal(true) }).safeParse(meta?.['native-ui/features']).success,
    watcherDiagnostics: z.object({ watcherDiagnostics: z.literal(true) }).safeParse(meta?.['native-ui/features']).success,
    footerDoubleActions: z.object({ footerDoubleActions: z.literal(true) }).safeParse(meta?.['native-ui/features']).success,
  };
}
const PR_STATUSES = { failed: 'failing', conflict: 'failing', pending: 'pending', passing: 'passing', merged: 'merged' } as const;
const PR_STATUS_ORDER = ['failing', 'pending', 'passing', 'merged', 'unknown', 'closed'] as const;
/** The selected task's most urgent PR state. A PR without a current one (unchecked, stale or failed check) is unknown. */
export function prStatus(data: Pick<Snapshot, 'task' | 'fieldStatuses'>): (typeof PR_STATUS_ORDER)[number] | undefined {
  if (!data.task) return undefined;
  // The tab summarizes all checked URLs, even those that don't fit in the footer.
  const notes = fieldTexts(data.task.agent_notes);
  const urls = new Set(['PRs', 'PR'].flatMap((name) => watcherPullRequests(notes[name]).map((pr) => pr.url)));
  const states = new Set([...urls].map((url) => {
    // Only a PR state (including closed) supersedes an older one; other watchers' summaries do not.
    const { status, result } = prObservation(data.fieldStatuses, url, (item) => item.state === 'closed' || Object.hasOwn(PR_STATUSES, item.state ?? ''));
    if (!status || status.stale) return 'unknown';
    if (result?.state === 'closed') return 'closed';
    return Object.hasOwn(PR_STATUSES, result?.state ?? '') ? PR_STATUSES[result!.state as keyof typeof PR_STATUSES] : 'unknown';
  }));
  return PR_STATUS_ORDER.find((state) => states.has(state));
}
type FooterItem = { text: string; newLine?: true; managed?: string; compact?: string; openApp?: true; url?: string; action?: string; doubleAction?: string; style?: { italic?: boolean; strikeFrom?: number } & NonNullable<FieldResult['display']>; width?: number };
const footerLine = (text: string) => stripVTControlCharacters(text).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');
const separator = ' · ';
/** Ordinary field text without its separator, including any non-PR lines alongside a PR group. */
function fieldContent(field: FooterField, raw: string | undefined, label: string) {
  if (!raw) return;
  const link = /^\[([^\n]*)\]\((https?:\/\/[^\s]+)\)$/.exec(raw);
  const url = link?.[2] ?? (/^https?:\/\/[^\s]+$/.test(raw) ? raw : undefined);
  const text = link?.[1] ?? raw, number = parsePR(raw)?.number ?? (/^\d+$/.test(text) ? text : undefined);
  if (field.format.includes('<url>') && !url || field.format.includes('<number>') && !number) return;
  const substitutions: Record<string, string> = { value: text, url: url ?? '', number: number ?? '' };
  const format = withoutDiff(field.format);
  if (!format && field.format) return;
  const rendered = `${label}${format.replace(/<(value|url|number)>/g, (_match, key: string) => substitutions[key])}`;
  const target = field.link && url && url.length <= 2048 ? url : undefined;
  return { rendered, target };
}
/** A PR group shares one field width; `lead` precedes its label. Retry without counts rather than clip a count or lose a link. */
function prFooter(data: Snapshot, prs: ReturnType<typeof parsePullRequests>, field: FooterField, lead: string, label: string,
    width: number, slots: number, features: { fieldEvents?: boolean; footerNativeActions?: boolean }, remainder: ReturnType<typeof fieldContent>) {
  const plainFormat = withoutDiff(field.format);
  function render(expanded: boolean) {
    const items: FooterItem[] = [];
    let room = width;
    for (const pr of prs) {
      if (room <= 0 || items.length >= slots) return expanded ? undefined : { items, room };
      const display = prDisplay(data.fieldStatuses, pr.url);
      // Merged PRs need no attention: dim and strike them, without counts.
      const merged = display.state === 'merged';
      const color = merged ? 'muted' : display.color, diff = expanded && !merged ? display.diff : undefined;
      // A counts-only format still needs a link once merged.
      const template = plainFormat || (merged && field.format ? '#<number>' : '');
      if (!diff && !template && field.format) continue;
      const substitutions: Record<string, string> = { value: pr.label ?? pr.url, url: pr.url, number: pr.number };
      const format = (part: string) => footerLine(part.replace(/<(value|url|number)>/g, (_match, key: string) => substitutions[key]));
      const prefix = items.length ? ' ' : `${lead}${label}`;
      // Split the template, never a substituted label. Keep the original link for terminal resizes.
      const parts = diff ? field.format.split('<diff>') : [template];
      const compact = diff && features.footerNativeActions ? (plainFormat ? prefix + format(plainFormat) : '') : undefined;
      const append = (plain: string, count?: 'success' | 'error', narrow = '') => {
        if (!plain) return true;
        if (room <= 0 || items.length >= slots) return false;
        const text = truncateToWidth(plain.slice(0, 20_000), room);
        items.push({ text, width: Math.max(3, room), ...(field.link ? { url: pr.url } : {}),
          ...(compact !== undefined ? { compact: narrow } : {}),
          ...(features.fieldEvents ? { style: { color: count ?? color, ...(merged ? { strikethrough: true, strikeFrom: prefix.length } : {}), ...(count ? { italic: true } : {}) } } : {}) });
        room -= visibleWidth(text);
        return text === plain;
      };
      if (!append(prefix + format(parts[0]), undefined, compact)) return expanded ? undefined : { items, room };
      if (diff) for (const part of parts.slice(1)) {
        if (!append(`+${diff.additions}`, 'success') || !append(` −${diff.deletions}`, 'error') || !append(format(part))) return;
      }
    }
    if (expanded && remainder) {
      // The legacy PR text shares this field. Don't let optional counts displace it or its link icon.
      const icon = features.footerNativeActions && remainder.target ? ` ${icons['external-link']}` : '';
      if (room < Math.max(3, visibleWidth(footerLine(separator + remainder.rendered).slice(0, 20_000)) + visibleWidth(icon)) || items.length + (icon ? 2 : 1) > slots) return;
    }
    return { items, room };
  }
  const expanded = features.fieldEvents && plainFormat !== field.format ? render(true) : undefined;
  return expanded ?? render(false)!;
}
function humanStatus(state: string): string {
  return state === 'in_progress' ? 'In progress' : state === 'active' ? 'Not started' : state;
}
function fullPreview(task: { text: string; agent_report?: string | null; agent_notes?: Record<string, FieldValue> }): string {
  const notes = task.agent_notes && Object.keys(task.agent_notes).length ? `\n\nHandoff notes:\n${JSON.stringify(task.agent_notes, null, 2)}` : '';
  const report = task.agent_report ? `\n\nAgent report:\n${task.agent_report}` : '';
  const document = task.text + report + notes;
  return document.length <= 20_000 ? document : 'Full preview exceeds the 20000-character display limit. Nothing has been truncated here: read the complete task and handoff notes through the Pinote CLI.';
}
function view(data: Snapshot, scoped = false, features: { footerNativeActions?: boolean; footerStyles?: boolean; footerDoubleActions?: boolean; fieldReceiptGroups?: boolean; fieldEvents?: boolean; fieldWatchers?: boolean; watcherDiagnostics?: boolean } = {}, watcherLogPath?: string) {
  const { tasks, task, config, revision } = data;
  const state = Context.parse({ conversationId: 'outgoing-state', state: { ...data.state, selectedId: task?.id ?? null } }).state;
  const controls: Control[] = [];
  const action = (id: string, label: string, extra: Partial<Control> = {}) => controls.push({ id, label: label.slice(0, 2000), kind: 'action', ...extra });
  let title = 'Pinote · Tasks';
  let body = task ? `#${task.id} · ${task.tag || 'No tag'} · ${humanStatus(task.state)} · CURRENT\n${taskTitle(task.text)}` : 'Select a task or create one. No task is selected for this conversation.';
  const managedAction = task?.agent_status === 'complete' ? 'accept-done' : 'force-done';
  const canFinish = data.managedFooter && features.footerNativeActions && features.footerDoubleActions;
  // Footer actions remain valid on every screen, including Settings.
  if (task) {
    action('preview', 'Preview full task', { description: 'Display only; never sent to the model' });
    if (canFinish) action(managedAction, managedAction === 'accept-done' ? 'Accept & mark Done' : 'Force complete');
    if (!task.agent_status) action('done', 'Complete task', { icon: icons.check, ...(features.footerNativeActions ? { description: 'Complete the selected task' } : {}) });
    if (data.canFail) action('fail', 'Mark as failed', { icon: icons.cross, description: 'Move the selected task to the archive as failed' });
  }
  action('screen:tasks', 'Tasks', { icon: icons.note });
  action('screen:settings', 'Settings', { description: 'Prompts, agent interface, Kitty tabs and footer fields; affects every Pi session using this configuration' });
  if (state.screen === 'settings') {
    title = 'Pinote · Settings'; body = 'Shared pi-note.json · changes affect every Pi session using this configuration.';
    controls.push({ id: 'handoffPrompt', label: 'Task prompt', value: config.handoffPrompt, kind: 'text', multiline: true, description: 'Inserted into the composer only on request; never submitted. Must be nonblank; tabs/newlines allowed; editor limit 20000 characters.', confirm: 'Save this global prompt?' });
    controls.push({ id: 'agentInterface', label: 'Agent interface', kind: 'select', value: config.agentInterface,
      description: 'Saves immediately. Use /reload or start a new session to apply.',
      options: [{ label: 'CLI', value: 'cli' }, { label: 'Direct tools', value: 'tools' }] });
    controls.push({ id: 'kittyOneTaskPerTab', label: 'One task per Kitty tab', kind: 'toggle', value: config.oneTaskPerTab, description: 'When another pane in the Kitty tab has a different task, selecting a task moves this pane to a new tab beside it. Off renames the shared tab.', confirm: 'Save this global Kitty tab setting?' });
    for (const [key, label, description] of [['titleWidth', 'Task title width', '3–1000 terminal cells.'], ['fieldWidth', 'Default field width', '3–1000 terminal cells; inherited by fields without a width override.'], ['maxFields', 'Maximum visible fields', '0–64 fields; 0 hides all task fields.']] as const) controls.push({ id: key, label, description, kind: 'number', value: config.config[key], confirm: 'Save this global footer setting?' });
    controls.push({ id: 'fieldIcons', label: 'Field icons', kind: 'toggle', value: config.config.fieldIcons === true, description: 'Show the desktop icon of a field that has one instead of its label. Needs the Pinote Icons font; see pi-note\'s README.', confirm: 'Save this global footer setting?' });
    const catalog = fields(config.config, task?.agent_notes);
    const selected = footerBarNames(config.config, catalog);
    const rank = new Map(selected.map((name, index) => [name, index]));
    const ordered = [...catalog].sort((a, b) => {
      const left = rank.get(a.name), right = rank.get(b.name);
      if (left === undefined && right === undefined) return 0;
      if (left === undefined) return 1;
      if (right === undefined) return -1;
      return left - right;
    });
    for (const field of ordered) {
      const index = rank.get(field.name);
      controls.push({
        id: `bar:${field.name}`,
        label: index === undefined ? field.name : `${index + 1} ${field.name}`,
        kind: 'action',
        description: index === undefined
          ? 'Hidden. Select to show it after the numbered bottom-bar fields. Empty values stay hidden.'
          : `Shown as bottom-bar field ${index + 1}. Select to hide it and renumber the rest.`,
        confirm: index === undefined
          ? `Show ${field.name} in the bottom bar after the numbered fields?`
          : `Hide ${field.name} from the bottom bar and renumber the remaining fields?`,
      });
    }
    controls.push({ id: 'add-field', label: 'Add field', icon: icons.add, kind: 'text', value: '', description: 'Unique nonblank field name, at most 64 characters; Bar is reserved. Changes display definitions, not task values.', confirm: 'Add this global footer field?' });
    fields(config.config, task?.agent_notes).forEach((field) => action(`field:${field.name}`, field.name, { description: `${field.preset ? 'Preset, not added' : (field.instructions ?? defaultFieldInstructions(field.name)).trim() ? 'Maintained by agents' : 'Not maintained by agents'} · ${field.label || '(no label)'} · ${field.format}` }));
    controls.push({ id: 'add-watcher', label: 'Add watcher file', icon: icons.add, kind: 'text', value: '',
      description: 'Absolute executable path. Added disabled; enable separately after reviewing trusted code.',
      confirm: 'Add this trusted watcher file to shared fieldWatchers (disabled)?' });
    for (const watcher of config.watchers) {
      controls.push({ id: `watcher:${watcher.id}`, label: watcher.name, kind: 'toggle', value: watcher.enabled,
        description: `${watcher.bundled ? 'Bundled' : 'Custom'} · ${watcher.path}${watcher.problem ? ` · ${watcher.problem}; set it in the desktop's Watchers settings` : ''}`,
        confirm: `Change this shared watcher?\n${watcher.path}\n${watcher.description ? `${watcher.description}\n` : ''}Enabling executes trusted code with the desktop user’s permissions and credentials. Its alerts mark the task in the desktop. Selecting the mark wakes the owning Pi worker to investigate and fix it. Disabling stops checks and hides its results.` });
      if (!watcher.bundled) action(`remove-watcher:${watcher.id}`, `Remove ${watcher.name}`, { icon: icons.cross,
        description: watcher.path, confirm: `Remove this watcher from shared settings? The file and task values are retained.\n${watcher.path}` });
    }
  } else if (state.screen === 'field') {
    const field = fields(config.config, task?.agent_notes).find((f) => f.name === state.field);
    if (!field) throw new Error('Field no longer exists; open Settings again');
    title = `Pinote · ${field.name}`; body = 'Shared field display and agent instructions; affects all connected clients. Saved task values are retained, including in Electron.';
    if (field.preset) action('add-preset', 'Add field', { icon: icons.add, description: `Not saved yet. Adding it asks agents to maintain it: ${field.instructions}`, confirm: 'Add this shared field?' });
    else {
      controls.push({ id: 'instructions', label: 'Agent instructions', kind: 'text', multiline: true, value: field.instructions ?? defaultFieldInstructions(field.name), description: 'What to save and when; up to 4096 characters. Trusted shared rule for the field\'s agent tool, applied from the next session start; not task data. A field without instructions gets no agent tool.', confirm: 'Save these shared agent instructions?' });
      controls.push({ id: 'label', label: 'Label', kind: 'text', value: field.label, description: 'Up to 64 characters; blank hides the label.', confirm: 'Save this global field label?' });
      controls.push({ id: 'format', label: 'Format', kind: 'text', value: field.format, description: `Up to 4096 characters; placeholders: <value>, <url>, <number>.${field.name === 'PRs' ? ' Use #<number> <diff> for PR line counts from the watcher.' : ''} URL/number formats hide fields without matching values.`, confirm: 'Save this global field format?' });
      controls.push({ id: 'width', label: 'Width', kind: 'number', value: field.width ?? config.config.fieldWidth, description: `3–1000 terminal cells. ${field.width === undefined ? 'Inherited from Default field width; saving creates an override.' : 'Custom width override; not inherited.'}`, confirm: 'Save this global field width?' });
      controls.push({ id: 'link', label: 'Link', kind: 'toggle', value: field.link, description: 'Make recognized HTTP(S) URLs clickable.', confirm: 'Change this global link setting?' });
      action('remove-field', 'Remove field', { confirm: 'Remove this global display definition? Task values are retained.' });
    }
  } else {
    if (task) {
      if (!awaitingWork(task) && config.handoffPrompt.length <= 20_000) action('continue', 'Insert task prompt…', { description: 'Request insertion of the task prompt; never submit it' });
      action('clear', 'Clear selection', { description: 'Keep the task and its progress unchanged' });
    }
    controls.push({ id: 'add', label: 'New task', icon: icons.add, kind: 'text', multiline: true, value: '', confirm: 'Create and select this task?' });
    controls.push({ id: 'search', label: 'Filter tasks', kind: 'text', value: state.search ?? '' });
    const terms = (state.search ?? '').toLowerCase().trim().split(/\s+/).filter(Boolean);
    // Only an explicit dispatch may claim the exact assigned revision.
    const matches = tasks.filter((t) => selectable(t, state.launch) && (state.launch
      ? t.id === state.launch.task_id && t.updated_at === state.launch.updated_at
      : terms.every((term) => `${t.text} ${t.tag ?? ''} #${t.id}`.toLowerCase().includes(term))));
    // IDs are assigned by SQLite AUTOINCREMENT at creation and retained on edits/restores.
    matches.sort((a, b) => b.id - a.id);
    for (const candidate of matches.slice(0, 200)) action(`select:${candidate.id}`, taskTitle(candidate.text), { description: `#${candidate.id} · ${candidate.tag || 'No tag'} · ${humanStatus(candidate.state)}${candidate.id === task?.id ? ' · CURRENT' : ''} · Select and start this task for this conversation` });
    if (matches.length > 200) body += '\nShowing the first 200 matches; use Filter tasks to narrow the list.';
  }
  const footer: FooterItem[] = [
    { text: `${icons.note} `, width: 3, ...(features.footerNativeActions ? { openApp: true as const } : {}) },
  ];
  if (task?.agent_status) {
    const [managed, color] = task.agent_status === 'complete' ? ['Ready for review', 'success'] as const :
      task.agent_status === 'assigned' ? ['Queued', 'muted'] as const :
      task.agent_status === 'needs_input' ? ['Needs input', 'warning'] as const : ['Working', 'accent'] as const;
    // Kitty expands the network symbol into the first blank; keep a second before the title.
    footer.push({ text: `${icons.network}  `, managed, width: 3, ...(features.footerStyles && { style: { color } }) });
  }
  if (features.footerNativeActions) {
    if (task) footer.push({ text: `${task.tag ? `[${task.tag}] ` : ''}${taskTitle(task.text).slice(0, 2000)}`, action: 'preview', ...(canFinish ? { doubleAction: managedAction } : features.footerDoubleActions && !task.agent_status ? { doubleAction: 'done' } : {}), width: config.config.titleWidth });
    else footer.push({ text: 'Pinote · No task', width: config.config.titleWidth });
  } else if (task) {
    if (!task.agent_status) footer.push({ text: `${icons.check} `, action: 'done', width: 3 });
    footer.push({ text: `${task.tag ? `[${task.tag}] ` : ''}${taskTitle(task.text).slice(0, 2000)}`, action: 'preview', width: config.config.titleWidth });
  } else footer.push({ text: 'Pinote · no task', width: config.config.titleWidth });
  const slots = 128, firstField = footer.length;
  let fieldCount = 0;
  // The first field on its own line needs no separator, nor any of its width for one.
  const lead = () => config.config.fieldsOnNewLine && footer.length === firstField ? '' : separator;
  const fieldLabel = (field: { label: string; icon?: string }) => {
    const glyph = config.config.fieldIcons ? fieldGlyph(field.icon) : undefined;
    return glyph ? `${glyph} ` : field.label ? `${field.label}: ` : '';
  };
  if (task) {
    // The footer shows a list in its text form, one item per line.
    const notes = fieldTexts(task.agent_notes);
    for (const field of footerDisplayFields(config.config, fields(config.config, task.agent_notes))) {
      if (fieldCount >= config.config.maxFields || footer.length >= slots) break;
      const prs = field.name === 'PRs' ? parsePullRequests(pullRequestValues(notes)) : [];
      const legacy = field.name === 'PRs' ? notes.PR : undefined;
      const legacyRemainder = (legacy ?? '').split(/\r?\n/).filter((line) => !parsePullRequests(line).length).join('\n');
      const legacyExtra = Boolean(prs.length && legacyRemainder.trim());
      let raw = Object.hasOwn(notes, field.name) ? notes[field.name] : undefined;
      if (field.name === 'PRs') raw = legacyExtra ? legacyRemainder : raw?.trim() ? raw : legacy;
      const label = fieldLabel(field);
      const content = prs.length && !legacyExtra ? undefined : fieldContent(field, raw, label);
      let width = field.width ?? config.config.fieldWidth;
      if (prs.length) {
        const group = prFooter(data, prs, field, lead(), label, width, slots - footer.length, features, content);
        footer.push(...group.items);
        width = group.room;
        if (group.items.length) fieldCount++;
        if (width < 3) continue;
      }
      if (footer.length >= slots) break;
      if (!content) continue;
      const { target } = content, rendered = lead() + content.rendered;
      const status = data.fieldStatuses.find((item) => item.field === (legacyExtra ? 'PR' : field.name))
        ?? (field.name === 'PRs' ? data.fieldStatuses.find((item) => item.field === 'PR') : undefined);
      const style = features.fieldEvents && status ? { ...(status.result.display ?? {}), ...(status.stale ? { color: 'muted' as const } : {}) } : undefined;
      if (features.footerNativeActions) {
        if (footer.length + (target ? 2 : 1) > slots) break;
        // Clip before splitting: each field still consumes one field slot, and
        // the icon (including its space) shares the field's cell budget.
        const icon = target ? ` ${icons['external-link']}` : '';
        const plain = footerLine(rendered);
        footer.push({ text: truncateToWidth(plain.slice(0, 20_000), Math.max(0, width - visibleWidth(icon)), ''), width, ...(style ? { style } : {}) });
        if (target) footer.push({ text: icon, url: target });
      } else footer.push({ text: rendered.slice(0, 20_000), ...(target ? { url: target } : {}), width, ...(style ? { style } : {}) });
      if (!prs.length) fieldCount++;
    }
  }
  if (config.config.fieldsOnNewLine && footer[firstField]) footer[firstField].newLine = true;
  const editable = controls.filter((control) => {
    if (typeof control.value !== 'string' || control.value.length <= 20_000) return true;
    body = `${control.label} exceeds the editor limit; edit it outside this UI.\n${body}`;
    return false;
  });
  if (scoped) for (const control of editable) control.revision = actionRevision(data, control);
  const pr = features.fieldEvents ? prStatus(data) : undefined;
  const result = { version: 1, title, body: body.slice(0, 20_000), revision, state, ...(task && awaitingWork(task) && { reviewing: true }), retainOnNew: true, controls: editable, footer, ...(pr ? { prStatus: pr } : {}), ...(features.watcherDiagnostics && watcherLogPath ? { watcherDiagnostics: { logPath: watcherLogPath, failures: data.watcherFailures } } : {}), ...(features.fieldEvents ? { fieldNotifications: data.fieldNotifications.map((notice) => ({ ...notice, ...(features.fieldWatchers ? { triggerWorker: true } : {}) })) } : {}) };
  // JSON escaping and expanded footer formats can exceed the host budget even
  // with bounded row counts. Preserve navigation/filter controls ahead of rows.
  let shortened = false;
  while (JSON.stringify(result).length > 240_000) {
    const row = result.controls.map((control) => control.id.startsWith('select:')).lastIndexOf(true);
    if (row >= 0) { result.controls.splice(row, 1); shortened = true; }
    else if (result.footer.length > 1) result.footer.pop();
    else throw new Error('UI exceeds its display budget; shorten configuration values');
  }
  if (shortened) result.body = `More matches omitted to fit the display budget; narrow Filter tasks.\n${result.body}`.slice(0, 20_000);
  return result;
}
/** Truncation notices appear only when the corresponding text was cut from its end. */
export type AgentTask = { id: number; text: string; tag: string | null; state: string; fields: Record<string, FieldValue>;
  /** Set only for a recorded agent; otherwise the author is a person or unknown. */
  createdBy?: 'agent';
  /** Where to read the referenced images. */
  images?: string;
  /** Where to read the attached Markdown files. */
  files?: string;
  textTruncated?: string; requestChangesFeedback?: string; requestChangesFeedbackTruncated?: string };
export type TaskMetadata = Pick<AgentTask, 'id' | 'createdBy' | 'tag' | 'state' | 'fields'>;
export type TaskRequest = Pick<AgentTask, 'id' | 'text' | 'images' | 'files' | 'textTruncated' | 'requestChangesFeedback' | 'requestChangesFeedbackTruncated'>;
export type AgentChecks = { fields: Omit<FieldStatus, 'value' | 'checkedAt'>[]; omitted: number };
/** Only task and checks go in the message. */
export type AgentContext = { task: AgentTask | null; checks?: AgentChecks; requestHash?: string };
export const requestHash = ({ id, text, images, files, requestChangesFeedback }: TaskRequest) =>
  createHash('sha256').update(JSON.stringify([id, text, requestChangesFeedback, ...(images ? [images] : []), ...(files ? [files] : [])])).digest('hex');
const imageLimit = 20, fileLimit = 10; // Every context read looks up the files that are missing.
/** Copy referenced images and attached Markdown files to private files, so the model can open them with its ordinary read tool.
 * The stored type decides which it is. Until that is known, or if the file is gone, a hash that is linked but never shown as an image counts as Markdown.
 * Paths depend only on the database and hash: a new path would make the task message look changed.
 * Runs with every context read, which restores files a temporary-directory cleanup removed. */
async function storedFiles(text: string, signal: AbortSignal): Promise<Pick<AgentTask, 'images' | 'files'>> {
  const hashes = [...new Set([...text.matchAll(/pinote:sha256-([0-9a-f]{64})/g)].map((match) => match[1]))];
  if (!hashes.length) return {};
  const shown = new Set(taskImages(text).map(({ hash }) => hash));
  const markdown = new Set(taskImages(text, 'link').map(({ hash }) => hash).filter((hash) => !shown.has(hash)));
  const images = hashes.filter((hash) => !markdown.has(hash)), files = [...markdown];
  const uid = process.getuid?.(), profile = createHash('sha256').update(database()).digest('hex').slice(0, 12);
  const directory = join(tmpdir(), `pinote-images-${uid ?? 'user'}-${profile}`);
  try {
    await fs.mkdir(directory, { mode: 0o700 }).catch((error) => { if (error.code !== 'EEXIST') throw error; });
    // Another user can take the name first in a shared temporary directory.
    const stat = await fs.lstat(directory);
    if (!stat.isDirectory() || uid !== undefined && (stat.uid !== uid || stat.mode & 0o077)) return {};
  } catch { return {}; }
  await Promise.all([...images.slice(0, imageLimit), ...files.slice(0, fileLimit)].map(async (hash) => {
    const path = join(directory, hash), partial = `${path}.${randomUUID()}`;
    const exists = (path: string) => fs.access(path).then(() => true, () => false);
    if (await exists(path)) { markdown.delete(hash); return; }
    if (await exists(`${path}.md`)) { markdown.add(hash); return; }
    try {
      const image = await storedImage(hash, signal);
      if (typeof image?.data !== 'string') return;
      await fs.writeFile(partial, Buffer.from(image.data, 'base64'), { mode: 0o600, flag: 'wx' });
      const isMarkdown = image.mime === 'text/markdown';
      await fs.rename(partial, isMarkdown ? `${path}.md` : path);
      if (isMarkdown) markdown.add(hash); else markdown.delete(hash);
    } catch {
      await fs.rm(partial, { force: true }).catch(() => {});
      signal.throwIfAborted(); // Otherwise an unreadable image must not hide the task; the next read retries.
    }
  }));
  return {
    ...(hashes.some((hash) => !markdown.has(hash)) && { images: `Read the image pinote:sha256-HASH from ${join(directory, 'HASH')}. If there is no such file, the image is unavailable.${images.length > imageLimit ? ` Only the first ${imageLimit} images are provided.` : ''}` }),
    ...(markdown.size && { files: `Read the attached Markdown file (not an image) linked as pinote:sha256-HASH from ${join(directory, 'HASH.md')}. If there is no such file, the attachment is unavailable.${files.length > fileLimit ? ` Only the first ${fileLimit} Markdown files are provided.` : ''}` }),
  };
}
/** Null when it was deleted or never stored in this database. */
async function storedImage(hash: string, signal: AbortSignal): Promise<{ mime?: unknown; data?: unknown; unsupported?: true } | null> {
  // The hash is already valid, so a usage error (exit 2) means a note CLI before 0.30.0, which is otherwise still usable.
  try { return JSON.parse(await note(['agent', 'image', hash], signal)); }
  catch (error) { if ((error as { code?: unknown }).code !== 2) throw error; return { unsupported: true }; }
}
const encodeContext = (value: unknown) => JSON.stringify(value).replace(/[<>&\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,
  (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
const contextLimit = 64_000;
const contextLength = (value: object) => encodeContext({ service: 'pinote', ...value }).length;
const fitsContext = (value: object) => contextLength(value) <= contextLimit;
/** The hidden Pinote context message exactly as delivered: JSON with markup and bidi characters escaped.
 * The 64000-character budget applies to this string; a larger one throws. */
export function agentMessage(context: { task: AgentTask | TaskMetadata | TaskRequest | null; checks?: AgentChecks } | { error: string }): string {
  const content = encodeContext({ service: 'pinote', ...context });
  if (content.length > contextLimit) throw new Error('Pinote agent context exceeds 64000 characters');
  return content;
}
/** Pending PRs use the warning colour even when no action is needed. */
function needsAttention(result: FieldResult): boolean {
  return result.state !== 'error' && (result.notification !== undefined || result.state === 'failed' || result.state === 'conflict'
    || result.display?.color === 'error' || result.display?.color === 'warning' && result.state !== 'pending');
}
// A fingerprint fits the session state budget even for long, heavily quoted arguments.
// It lets reloads omit the same line for the same task, never replay the command.
function launchCommandHash(task: Task, description = launchDescription(task.text)) {
  return createHash('sha256').update(String(task.id) + ':' + description.slice(description.lastIndexOf('\n') + 1)).digest('hex');
}
const reviewFeedbackHash = (text: string) => createHash('sha256').update(text).digest('hex');
function truncateContextText(data: AgentTask, key: 'text' | 'requestChangesFeedback', updatedAt: string, fits: (candidate: AgentTask) => boolean): AgentTask {
  const characters = [...(data[key] ?? '')];
  const cut = (shown: number): AgentTask => ({ ...data, [key]: characters.slice(0, shown).join(''),
    [`${key}Truncated`]: `${key} holds the first ${shown} of ${characters.length} characters, as saved at ${updatedAt}; \`note agent get ${data.id}\` prints the complete task.` });
  let shown = 0;
  for (let low = 1, high = characters.length - 1; low <= high;) {
    const middle = (low + high) >> 1;
    if (fits(cut(middle))) { shown = middle; low = middle + 1; } else high = middle - 1;
  }
  return cut(shown);
}
/** Adds a line to `pi.log`. */
export function logLine(line: string) {
  const state = process.env.XDG_STATE_HOME;
  const directory = join(state && isAbsolute(state) ? state : join(homedir(), '.local/state'), 'pinote');
  try { mkdirSync(directory, { recursive: true, mode: 0o700 }); appendFileSync(join(directory, 'pi.log'), `${new Date().toISOString()} ${line}\n`, { mode: 0o600 }); }
  catch { /* Logging must not hide the task. */ }
}
/** Whether the last line of a task's description, starting with the prefix, is a command Pi can run. */
export type IsCommand = (description: string, prefix: string) => boolean;
/** Whether the text's last line is a slash command that Start priority puts above autostart. Only a command that Pi has counts. */
function commandFirst(text: string, value: Record<string, unknown>, prefix: string | undefined, isCommand?: IsCommand): boolean {
  if (!prefix || !isCommand?.(launchDescription(text), prefix)) return false;
  let priority;
  try { priority = parseStartPriority(value); } catch { priority = parseStartPriority({}); }
  return priority.indexOf('last-line-command') < priority.indexOf('autostart');
}
/** The selected task, first saving the additions its title calls for, unless a command starts it. If they cannot be saved, the agent still gets them. */
async function selectedWithAdditions(state: State, signal: AbortSignal, isCommand?: IsCommand): Promise<Task | null> {
  const { value } = readConfigDocument(), additions = parseTaskAdditions(value);
  // Not parseAutostart: invalid autostart settings must not hide the task.
  const { commandOnStart, commandPrefix = '/' } = value;
  const lastLine = commandOnStart === true && typeof commandPrefix === 'string' ? commandPrefix : undefined;
  const add = (text: string) => commandFirst(text, value, lastLine, isCommand) ? text : addToTask(text, additions, lastLine);
  let task = await selected(state, signal);
  // A command started this session, whatever the settings now.
  if (task && (state.startCommandId === task.id || state.launchCommandHash === launchCommandHash(task))) return task;
  // Twice: an edit made meanwhile is kept and gets the additions too.
  for (let attempt = 1; task && attempt <= 2; attempt++) {
    const text = add(task.text);
    if (text === task.text) return task;
    try {
      await note(['edit', '--expected-updated-at', task.updated_at, '--', String(task.id), text], signal);
      logLine(`task additions saved: task ${task.id}`);
    } catch (error) {
      signal.throwIfAborted();
      logLine(`task additions not saved: task ${task.id}, attempt ${attempt}: ${describeFailure(error)}`);
    }
    task = await selected(state, signal);
  }
  if (!task) return null;
  const { text } = task;
  const missing = commandFirst(text, value, lastLine, isCommand) ? [] : missingAdditions(text, additions);
  if (!missing.length) return task;
  // First, as truncation cuts the end and the saved task lacks them.
  return { ...task, text: [...missing, text].join('\n\n') };
}
/** The selected task as the model sees it, with current field automation results; `task` is null when unselected. */
async function agentContext(state: State, signal: AbortSignal, automation?: FieldAutomation, isCommand?: IsCommand): Promise<AgentContext> {
  const task = await selectedWithAdditions(state, signal, isCommand);
  if (!task) {
    // Read storage anyway: unreadable storage must report unavailable context, not no task.
    await note(['agent', 'tags'], signal);
    return { task: null };
  }
  readFooterDocument(); // Invalid field settings report unavailable context.
  let text = task.text;
  if (state.launchCommandHash) {
    const description = launchDescription(text);
    if (state.launchCommandHash === launchCommandHash(task, description)) {
      const line = description.lastIndexOf('\n');
      text = line < 0 ? text.slice(description.length).trimStart() : description.slice(0, line) + text.slice(description.length);
    }
  }
  const stored = await storedFiles(task.text, signal); // Including those in a launch command left out above.
  let data: AgentTask = { id: task.id, ...(task.agent_origin === 'agent' && { createdBy: 'agent' }), text, ...stored, tag: task.tag, state: task.state,
    fields: task.agent_notes };
  const original = data; // Truncation replaces data, leaving the complete request here.
  const feedback = task.agent_feedback;
  if (state.dispatchedId === task.id && state.worker?.reviewFeedbackHash && typeof feedback === 'string' && reviewFeedbackHash(feedback) === state.worker.reviewFeedbackHash) {
    data.requestChangesFeedback = feedback;
    if (!fitsContext({ task: data })) {
      // Leave room for the original task even when escaped feedback could fill the message on its own.
      const room = contextLimit - contextLength({ task: { ...data, text: '', requestChangesFeedback: '' } });
      const textRoom = Math.min(encodeContext(text).length - 2, Math.max(0, Math.floor(room / 2)));
      const fits = (candidate: AgentTask) => contextLength({ task: { ...candidate, text: '' } }) <= contextLimit - textRoom;
      if (!fits(data)) data = truncateContextText(data, 'requestChangesFeedback', task.updated_at, fits);
    }
  }
  if (!fitsContext({ task: data })) {
    data = truncateContextText(data, 'text', task.updated_at, (candidate) => fitsContext({ task: candidate }));
    agentMessage({ task: data }); // Fields too large on their own fail closed.
  }
  const statuses = (automation?.statuses(task) ?? [])
    .filter((status) => !status.stale && status.result.state !== 'error')
    .flatMap((status) => {
      const { observation: _observation, ...own } = status.result; // The commit is for the judge.
      if (!own.items) return needsAttention(own) ? [{ ...status, result: own }] : [];
      const items = own.items.filter(needsAttention).map(({ observation: _observation, ...item }) => item);
      // Batch-level notifications can retain old failure identities through
      // outages. Only the current, available per-item observations belong here.
      const { notification: _notification, ...result } = own;
      return items.length ? [{ ...status, result: { ...result, items } }] : [];
    });
  const result: AgentContext = { task: data };
  // A metadata write can change both the cutoff and the revision in the notice.
  if (data !== original) result.requestHash = requestHash(original);
  if (!statuses.length) return result;
  // Values already appear in the task's fields. Preserve the complete task
  // ahead of optional automation details, with an explicit omission count.
  // A successful poll with unchanged results must not change the context.
  const checks: AgentChecks = { fields: statuses.map(({ value: _value, checkedAt: _checkedAt, begunAt: _begunAt, ...status }) => status), omitted: 0 };
  const fits = () => fitsContext({ task: data, checks });
  while (checks.fields.length && !fits()) { checks.fields.pop(); checks.omitted++; }
  if (fits()) result.checks = checks;
  return result;
}
export interface EngineOptions { fieldAutomation?: FieldAutomation; watcherLogPath?: string; onChanged?: () => void }
/** In-process task engine for one Pi session: views, agent context, UI actions and agent tools.
 * Callers pass the conversation's saved state with every call; the engine keeps none. */
export function createPinoteEngine(options: EngineOptions = {}) {
// Observe shared storage, including writes by the CLI, desktop and other Pi sessions.
// Stat polling survives missing files and atomic config replacement.
const databaseFiles = [database(), `${database()}-wal`];
const readTasks = viewReads(databaseFiles);
const paths = [...databaseFiles, join(getAgentDir(), 'pi-note.json'), ...(options.fieldAutomation ? [options.fieldAutomation.changes] : [])];
let timer: ReturnType<typeof setTimeout> | undefined;
let closed = false;
// What changed since the last view. Views without a reported change always read tasks again.
let tasksChanged = false, othersChanged = false;
const changed = (tasks = true) => {
  if (tasks) tasksChanged = true; else othersChanged = true;
  if (closed || timer) return;
  timer = setTimeout(() => { timer = undefined; options.onChanged?.(); }, 100);
  timer.unref();
};
const listeners = paths.map((path) => {
  const listener = (current: import('node:fs').Stats, previous: import('node:fs').Stats) => {
    if (current.mtimeMs !== previous.mtimeMs || current.ctimeMs !== previous.ctimeMs || current.size !== previous.size || current.ino !== previous.ino || current.nlink !== previous.nlink) changed(databaseFiles.includes(path));
  };
  watchFile(path, { persistent: false, interval: 1000 }, listener);
  return listener;
});
const close = () => {
  closed = true;
  if (timer) clearTimeout(timer);
  paths.forEach((path, index) => unwatchFile(path, listeners[index]));
};
const features = (meta: Record<string, unknown> | undefined) => [scopedActions(meta), footerFeatures(meta)] as const;
return {
  view: (meta: Record<string, unknown> | undefined, signal: AbortSignal) => sharedSerial(async () => {
    const caller = context(meta);
    const reuse = othersChanged && !tasksChanged;
    tasksChanged = othersChanged = false;
    const data = await snapshot(caller.state, signal, options.fieldAutomation, caller.fieldReceipts, footerFeatures(meta).fieldReceiptGroups, await readTasks(signal, reuse));
    return view(data, ...features(meta), options.watcherLogPath);
  }),
  context: (meta: Record<string, unknown> | undefined, signal: AbortSignal, isCommand?: IsCommand) => sharedSerial(() => agentContext(context(meta).state, signal, options.fieldAutomation, isCommand)),
  action: (input: unknown, signal: AbortSignal) => sharedSerial(async () => {
  const params = Action.parse(input);
  const caller = context(params._meta);
  const state = caller.state;
  const sessionArgs = caller.piSessionId ? ['--pi-session-id', caller.piSessionId] : [];
  const before = await snapshot(state, signal, options.fieldAutomation, caller.fieldReceipts, footerFeatures(params._meta).fieldReceiptGroups);
  const scoped = scopedActions(params._meta);
  const { action, value } = params;
  const control = view(before, scoped, footerFeatures(params._meta)).controls.find((item) => item.id === action);
  if (!control || (control.revision ?? before.revision) !== params.revision) staleAction();
  const next: State = { ...before.state };
  // A launcher filter is one-shot; read-only previews preserve it.
  if (action !== 'preview') delete next.launch;
  let draft: string | undefined, preview: string | undefined;
  if (action.startsWith('screen:')) next.screen = action.slice(7) as State['screen'];
  else if (action.startsWith('field:')) { next.screen = 'field'; next.field = action.slice(6); }
  else if (action === 'search') next.search = z.string().max(256).parse(value);
  else if (action === 'clear') next.selectedId = null;
  else if (action === 'continue') draft = before.config.handoffPrompt;
  else if (action === 'preview') preview = fullPreview(before.task!);
  else if (action.startsWith('select:')) {
    const id = Number(action.slice(7));
    const candidate = before.tasks.find((task) => task.id === id);
    if (!candidate) staleAction();
    const target: Task = JSON.parse(await note(['agent', 'get', String(id)], signal));
    if (!selectable(target, state.launch) || target.text !== candidate.text || target.state !== candidate.state || target.tag !== candidate.tag || state.launch && target.updated_at !== state.launch.updated_at) staleAction();
    if (state.launch && value === 'consume-command') next.launchCommandHash = launchCommandHash(target);
    const dispatch = state.launch?.dispatch;
    const launchId = state.launch?.launch_id;
    if (dispatch && (!launchId || !caller.piSessionId)) staleAction();
    await note(['agent', dispatch ? 'work' : 'start', String(id), '--expected-updated-at', target.updated_at, ...sessionArgs,
      ...(dispatch ? ['--launch-id', launchId!] : [])], signal);
    next.selectedId = id;
    if (dispatch) {
      next.dispatchedId = id;
      // Feedback on the claimed assigned revision can only come from Request changes.
      // Store a fingerprint, not feedback text in UI state. A later Reply to agent is not review feedback.
      const feedback = target.agent_feedback;
      next.worker = { launch: launchId!, session: caller.piSessionId!,
        ...(typeof feedback === 'string' && feedback ? { reviewFeedbackHash: reviewFeedbackHash(feedback) } : {}) };
    }
  } else if (action === 'add') {
    const text = z.string().min(1).parse(value);
    const cli = await prepareNote(signal, { forCreation: true });
    // The user typed this task. Before 0.52, only the legacy agent command returned its revision.
    const task: Task = JSON.parse(await cli.run(cli.addJson ? ['add', '--json', '--', text] : ['agent', 'add', `--text=${text}`]));
    await note(['agent', 'start', String(task.id), '--expected-updated-at', task.updated_at, ...sessionArgs], signal); next.selectedId = task.id;
  } else if (action === 'force-done' || action === 'accept-done') {
    await note(['done', String(before.task!.id), '--from-footer', action === 'force-done' ? 'force' : 'accept',
      '--launch-id', before.state.worker!.launch, ...sessionArgs, '--expected-updated-at', before.task!.updated_at], signal);
    next.selectedId = null;
  } else if (action === 'done') {
    await note(['agent', 'done', String(before.task!.id), '--expected-updated-at', before.task!.updated_at], signal);
    next.selectedId = null;
  } else if (action === 'fail') {
    await note(['agent', 'rm', String(before.task!.id), '--expected-updated-at', before.task!.updated_at], signal);
    next.selectedId = null;
  } else if (action === 'agentInterface') {
    signal.throwIfAborted();
    saveAgentInterface(value, before.config.raw);
  } else {
    const cfg = structuredClone(before.config.config);
    let handoff = before.config.handoffPrompt;
    let oneTaskPerTab: boolean | undefined;
    let watchers: FieldWatcherConfig[] | undefined, reset: string | undefined;
    if (action === 'add-watcher' || action.startsWith('watcher:') || action.startsWith('remove-watcher:')) {
      watchers = before.config.watchers.map(({ config }) => ({ ...config }));
      if (action === 'add-watcher') {
        const entry = parseFieldWatchers({ fieldWatchers: [{ path: z.string().parse(value), enabled: false }] })[0];
        validateWatcherExecutable(entry.path);
        watchers.push(entry);
      } else {
        const watcher = before.config.watchers.find((item) => item.id === action.split(':')[1]);
        if (!watcher) staleAction();
        if (action.startsWith('remove-watcher:')) { watchers = watchers.filter((item) => item.path !== watcher.path); reset = watcher.id; }
        else {
          const enabled = z.boolean().parse(value);
          if (enabled && watcher.problem) throw new Error(`${watcher.problem}. Set it in the desktop's Watchers settings before enabling.`);
          if (enabled) validateWatcherExecutable(watcher.path); else reset = watcher.id;
          watchers.find((item) => item.path === watcher.path)!.enabled = enabled;
        }
      }
      watchers = parseFieldWatchers({ fieldWatchers: watchers });
    } else if (action === 'handoffPrompt') handoff = z.string().parse(value);
    else if (action === 'kittyOneTaskPerTab') oneTaskPerTab = z.boolean().parse(value);
    else if (action === 'fieldIcons') cfg.fieldIcons = z.boolean().parse(value);
    else if (['titleWidth', 'fieldWidth', 'maxFields'].includes(action)) cfg[action as 'titleWidth'] = z.number().int().parse(value);
    else if (action.startsWith('bar:')) {
      const name = action.slice(4);
      const catalog = fields(before.config.config, before.task?.agent_notes);
      if (!catalog.some((field) => field.name === name)) staleAction();
      const order = footerBarNames(before.config.config, catalog);
      cfg.bar = order.includes(name) ? order.filter((entry) => entry !== name) : [...order, name];
    } else {
      const editing = !['add-field', 'remove-field'].includes(action) ? state.field : undefined;
      // Offered presets do not consume configuration slots until added.
      const catalog = fields(cfg, before.task?.agent_notes);
      cfg.fields ??= catalog.filter((field) => !field.preset);
      const matches = (field: { name: string }) => (field.name === 'PR' ? 'PRs' : field.name) === state.field;
      if (editing && !cfg.fields.some(matches)) cfg.fields.push(catalog.find(matches)!);
      if (action === 'add-field') cfg.fields.push(defaultFooterField(z.string().parse(value)));
      else if (action === 'remove-field') {
        cfg.fields = cfg.fields.filter((f) => !matches(f));
        if (cfg.bar) cfg.bar = cfg.bar.filter((entry) => entry !== state.field && !(state.field === 'PRs' && entry === 'PR'));
        next.screen = 'settings';
      }
      else {
        const field = cfg.fields.find(matches)!;
        if (action === 'link') field.link = z.boolean().parse(value);
        else if (action === 'instructions') field.instructions = z.string().parse(value);
        else if (action === 'width') field.width = z.number().int().parse(value);
        else if (action === 'label' || action === 'format') field[action] = z.string().parse(value);
        // Adding a preset only saves its definition, pushed above.
        else if (action !== 'add-preset') throw new Error('Unknown action');
      }
    }
    signal.throwIfAborted();
    saveFooterConfig(cfg, before.config.raw, handoff, watchers, oneTaskPerTab);
    // The desktop may be closed: forget a disabled watcher's results now, so re-enabling checks afresh.
    if (reset) options.fieldAutomation?.reset(reset);
  }
  const result = { view: view(await snapshot(next, signal, options.fieldAutomation, caller.fieldReceipts, footerFeatures(params._meta).fieldReceiptGroups), scoped, footerFeatures(params._meta), options.watcherLogPath), ...(draft ? { draft } : {}), ...(preview ? { preview } : {}) };
  changed();
  return result;
  }),
  /** Agent tools and their internal reads. Throws on invalid input or a rejected write; only a rejected field revision is retried. */
  tool: (name: string, input: unknown, meta: Record<string, unknown> | undefined, signal: AbortSignal) => sharedSerial(async () => {
    const caller = context(meta), state = caller.state;
    let result: unknown;
    if (name === 'get_task') {
      const args = TaskRead.parse(input);
      result = JSON.parse(await note(['agent', 'get', String(args.task_id)], signal));
    } else if (name === 'get_current') result = await selected(state, signal);
    else if (name === 'get_image') {
      const args = z.object({ hash: z.string().regex(/^[0-9a-f]{64}$/) }).strict().parse(input);
      result = await storedImage(args.hash, signal);
    }
    else if (name === 'update_field') {
      // A list type appends one entry; the others replace the value: the semantics of the type the tool was registered with,
      // written only to the task the model was shown.
      const args = z.object({ task_id: TaskId, field: z.string().min(1).max(64), type: z.enum(fieldTypes), value: z.string() }).strict().parse(input);
      const add = isListType(args.type), entry = args.value.trim();
      if (add && (!entry || /[\r\n]/.test(args.value))) throw new Error('value must be one nonblank line');
      {
        // An earlier CLI reads no lists, so even its text update would rewrite the task without them.
        const version = /^pinote (\d+)\.(\d+)\./.exec((await exec(noteCommand(), ['--version'], { signal, timeout: 10_000 })).stdout.trim());
        if (!version || Number(version[1]) === 0 && Number(version[2]) < 31) throw new Error('Updating fields requires note 0.31.0+: earlier versions drop list fields');
      }
      // The current revision is read here; a write rejected because the task changed meanwhile is retried once on a fresh read.
      for (let attempt = 0; ; attempt++) {
        const task = await selected(state, signal);
        if (!task) throw new Error('No task is selected');
        if (task.id !== args.task_id) throw new Error('The active Pinote task changed; wait for the updated Pinote context message.');
        const current = readFooterDocument().config;
        // The definition can change during either task read, including the one after a conflict.
        const definition = fields(current).find((field) => field.name === args.field) ?? defaultFooterField(args.field);
        const type = fieldType(definition);
        if (type !== args.type) throw new Error(`Field ${JSON.stringify(args.field)} is now ${type}; reload Pi to refresh its tools.`);
        const existing = Object.hasOwn(task.agent_notes, args.field) ? task.agent_notes[args.field] : undefined;
        // Text saved before a field became a list is split into lines here; a unique list skips an existing entry.
        const value: FieldValue = add ? fieldItems([...fieldItems(existing), entry], args.type === 'unique-list') : args.value;
        let updated: Task;
        try {
          updated = JSON.parse(await note(['agent', 'update', String(task.id), '--expected-updated-at', task.updated_at, '--set-json', JSON.stringify({ [args.field]: value })], signal));
        } catch (error) {
          const output = `${(error as { stdout?: unknown }).stdout ?? ''}${(error as { stderr?: unknown }).stderr ?? ''}`;
          if (attempt === 0 && /changed elsewhere/.test(output)) continue;
          throw error;
        }
        result = Object.hasOwn(updated.agent_notes, args.field) ? updated.agent_notes[args.field] : null;
        changed();
        break;
      }
    } else throw new Error('Unknown tool');
    return { result };
  }),
  close,
};
}
