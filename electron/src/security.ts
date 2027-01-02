import { ROW_REASON, OLD_ROW_ITEMS, ALERT_LIMITS, EXPIRED_CACHE, EXPIRED_TOKENS, JUDGE_SENDS, validLimitMinutes, LAUNCH_ITEMS, TAG_LAUNCH_KEYS, BULK_ACTIONS, CUSTOM_ACTION_LIMITS, customActionId, customActionProblem, LAUNCH_HISTORY_LIMIT, PROMPT_HISTORY_LIMIT, MAX_ADD_TAGS, MAX_LAYOUT_FIELDS, MAX_NEXT_ACTIONS, MAX_TOOLBAR_ITEMS, SETTINGS_TABS, TASK_ACTION_IDS, ARCHIVE_DETAIL_ITEMS, ARCHIVE_TITLE_ITEMS, TASK_ACTION_STATES, TASK_LAUNCH_LIMIT, ROW_ITEMS, ROW_STYLES, TEMPLATE_LIMITS, TOOLBAR_ITEMS, TOOLBAR_LABELLED, TOOLBAR_REQUIRED, taskActionIds, templateProblem, validActionIcon, validKittyStartPrompt, validKittyTabTitle, validTagBaseFolder } from './protocol.ts';
import type { CustomAction, NextAction, Template } from './protocol.ts';
import { ARCHIVE_SORTS, PROGRESS_SORTS, TASK_SORTS, type ArchiveSort, type ProgressSort, type TaskSort } from './task-order.ts';
import { STATUS_FILTERS, statusProblem, STATUS_LIMITS } from './task-status.ts';
import { validPromptName, validStartCommand } from '../../pi/config-path.js';
import type { JudgeProgress } from '../../backend/src/judge-task.ts';
import type { ChangesRequest, MenuRequest, Operation, UIState, WindowStartup } from './protocol.ts';
import { validLaunchModel, validLaunchThinking } from '../../backend/src/launch.ts';
import { MAX_STATE_PAYLOAD_BYTES } from '../../backend/src/electron-state.ts';

export { MAX_STATE_FILE_BYTES, MAX_STATE_PAYLOAD_BYTES } from '../../backend/src/electron-state.ts';

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v));
const id = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const str = (v: unknown, max = 16384) => typeof v === 'string' && v.length <= max;
// Task text: the backend's 32768 characters, each at most two UTF-16 units.
const taskText = (v: unknown) => str(v, 65536);
// Match validate_text's CRLF handling and whitespace (including information separators, not BOM).
function agentText(v: unknown): boolean {
  if (typeof v !== 'string' || !taskText(v)) return false;
  const normalized = v.replaceAll('\r\n', '\n'), space = /[\p{White_Space}\x1c-\x1f]/u;
  let start = 0, end = normalized.length;
  while (start < end && space.test(normalized[start])) start++;
  while (end > start && space.test(normalized[end - 1])) end--;
  const text = normalized.slice(start, end);
  return !!text && [...text].length <= 32768 && !/[\p{Cc}\p{Cs}]/u.test(text.replaceAll('\n', '').replaceAll('\t', ''));
}
const revision = (v: unknown) => typeof v === 'string' && !!v && v.length <= 128 && !/[\p{C}\p{Z}]/u.test(v.replaceAll(' ', ''));
const session = (v: unknown) => typeof v === 'string' && v.length <= 256 && /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(v);
const nullable = (v: unknown) => v === null || str(v);
const tagNames = (v: unknown) => Array.isArray(v) && v.length > 0 && v.length <= MAX_ADD_TAGS && [...v].every(tag => str(tag, 256) && tag !== '');
const count = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const reasonLength = (v: unknown) => v === 'short' || v === 'medium';
const absolute = (v: unknown) => typeof v === 'string' && v.startsWith('/') && !/[\p{Cs}\x00]/u.test(v) && str(v);
const exact = (v: unknown, keys: string[]): v is Record<string, unknown> => record(v) && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
/** Base64 of at most 4 MiB, the backend's stored image limit. */
export const MAX_IMAGE_BASE64 = Math.ceil(4 * 1024 * 1024 / 3) * 4;
export const imageHash = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
const base64 = (v: unknown, max = MAX_IMAGE_BASE64) => typeof v === 'string' && v.length > 0 && v.length <= max && v.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(v);
const imageMime = (v: unknown) => ['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(String(v));
const fieldValue = (v: unknown) => str(v) || Array.isArray(v) && v.length <= 256 && [...v].every(item => str(item));
// The store holds 32 KiB of fields per task; the total is bounded as well as each part.
const agentFields = (v: unknown, removable = false) => record(v) && Object.keys(v).length <= 64 && JSON.stringify(v).length <= 131072 && Object.entries(v).every(([k, value]) => str(k, 256) && (removable && value === null || fieldValue(value)));
const command = (v: unknown) => Array.isArray(v) && v.length > 0 && v.length <= CUSTOM_ACTION_LIMITS.arguments && [...v].every(part => str(part, CUSTOM_ACTION_LIMITS.command) && part !== '');
const fieldNames = (v: unknown) => Array.isArray(v) && v.length <= 65 &&
  [...v].every(name => typeof name === 'string' && /^[^\x00-\x1f\x7f-\x9f\p{Cs}]{1,64}$/u.test(name));
const launchOptions = {
  launchModel: (v: unknown) => v === undefined || validLaunchModel(v),
  launchThinking: (v: unknown) => v === undefined || validLaunchThinking(v),
};
const ownLaunch: Record<string, (v: unknown) => boolean> = { ...launchOptions, id, created: v => str(v, 128), tag: nullable,
  startCommand: v => v === undefined || validStartCommand(v), ownStartCommand: v => v === undefined || v === true,
  piLaunch: v => v === undefined || v === true };
const validOwnLaunch = (v: unknown) => record(v) && Object.hasOwn(v, 'id') && Object.hasOwn(v, 'created') &&
  Object.entries(v).every(([key, option]) => Object.hasOwn(ownLaunch, key) && ownLaunch[key](option));
const actionOptions = {
  piLaunch: (v: unknown) => v === undefined || v === true, ...launchOptions,
  tag: (v: unknown) => v === undefined || nullable(v), folder: (v: unknown) => v === undefined || nullable(v) };
const specs: Record<Operation, Record<string, (v: unknown) => boolean>> = {
  handshake: {}, snapshot: { view: v => ['active', 'archive', 'scheduled'].includes(String(v)) },
  add: { text: taskText, tag: v => v === undefined || nullable(v), tags: v => v === undefined || tagNames(v), link: v => v === undefined || typeof v === 'boolean' },
  edit: { id, revision: str, text: taskText, autosave: v => v === undefined || typeof v === 'boolean' },
  alert_session: { action: v => v === 'start' || v === 'focus', pid: v => v === undefined || id(v), session: v => v === undefined || absolute(v), ...launchOptions, tabTitle: v => v === undefined || typeof v === 'string' && validKittyTabTitle(v) },
  duplicate: { id, revision: str }, duplicate_open: { id, revision: str, keepFields: fieldNames }, checkpoint: { id, revision: str }, focus_kitty: { id },
  transition: { id, revision: str, state: v => ['active','in_progress','done','removed','scheduled'].includes(String(v)), action: v => ['start','reset','done','rm','restore'].includes(String(v)), closePi: v => v === undefined || v === true },
  tag: { id, revision: str, tag: nullable }, agent: { id, revision: str, autosave: v => v === undefined || typeof v === 'boolean', fields: v => agentFields(v, true) }, schedule: { id, revision: str, when: str },
  create_tag: { name: str, folder: nullable, folderIfNew: v => v === undefined || nullable(v), id: v => v === undefined || id(v), revision: v => v === undefined || str(v) },
  rename_tag: { name: str, newName: str }, tag_usage: { name: str }, command_history: {}, judge_log: {}, judge_try: { try: v => typeof v === 'number' && Number.isSafeInteger(v) && v !== 0, tasks: v => v === undefined || v === true, accepted: v => v === undefined || v === true }, claude_usage: { minutes: v => v === undefined || validLimitMinutes(v) }, codex_usage: { minutes: v => v === undefined || validLimitMinutes(v) }, delete_tag: { name: str, archive: v => v === undefined || typeof v === 'boolean' }, tag_folder: { name: str, folder: nullable },
  completions: { ids: v => Array.isArray(v) && v.length <= 1000 && v.every(id) },
  template_uses: { tag: v => str(v), texts: v => Array.isArray(v) && v.length <= TEMPLATE_LIMITS.count && [...v].every(taskText) },
  kitty: { id, revision: str, ...actionOptions, directory: str, live: v => v === undefined || typeof v === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(v), tabTitle: v => v === undefined || typeof v === 'string' && validKittyTabTitle(v),
    startCommand: v => v === undefined || validStartCommand(v), ownStartCommand: ownLaunch.ownStartCommand, resume: v => v === undefined || str(v), send: v => v === undefined || v === true, background: v => v === undefined || v === true,
    prompt: v => v === undefined || typeof v === 'string' && validKittyStartPrompt(v),
    command: v => command(v), handoff: v => typeof v === 'boolean' },
  save_chain: { steps: v => Array.isArray(v) && v.length > 1 && v.every(step => Array.isArray(step) && step.length > 0 && step.every(id)) &&
    v.flat().length <= 1000 && new Set(v.flat()).size === v.flat().length, chain: v => v === undefined || id(v), expected: v => v === undefined || str(v, 65536) },
  remove_chain: { chain: id, expected: v => v === undefined || str(v, 65536) },
  chain_start: { background: v => v === undefined || v === true, ids: v => Array.isArray(v) && v.length > 0 && v.length <= 1000 && v.every(id), database: absolute, later: v => Array.isArray(v) && v.every(entry => exact(entry, ['id','created','event']) && id(entry.id) && str(entry.created, 128) && (entry.event === null || str(entry.event, 128))),
    command: v => command(v), handoff: v => typeof v === 'boolean', prompt: v => v === undefined || typeof v === 'string' && validKittyStartPrompt(v),
    startCommand: v => v === undefined || validStartCommand(v), piLaunch: actionOptions.piLaunch, launchModel: actionOptions.launchModel, launchThinking: actionOptions.launchThinking,
    tabTitle: v => v === undefined || typeof v === 'string' && validKittyTabTitle(v),
    tags: v => v === undefined || Array.isArray(v) && v.length <= CUSTOM_ACTION_LIMITS.tags && v.every(tag => str(tag, 256)),
    own: v => v === undefined || Array.isArray(v) && v.length <= TASK_LAUNCH_LIMIT && v.every(validOwnLaunch),
    ownPrompt: v => v === undefined || typeof v === 'string' && validKittyStartPrompt(v) },
  action_command: { id, revision: str, ...actionOptions, directory: str, command: v => command(v), handoff: v => typeof v === 'boolean',
    prompt: v => v === undefined || typeof v === 'string' && validKittyStartPrompt(v) },
  image_add: { data: v => base64(v) }, image: { hash: imageHash },
  image_prune: { keep: v => Array.isArray(v) && v.length <= 10000 && v.every(imageHash) }, stats: {}, judge_check: { id, run: v => str(v, 128), checked: v => typeof v === 'boolean' }, judge_tick: { id, run: v => str(v, 128), suggestion: id, ticked: v => typeof v === 'boolean' },
  request_changes: { id, revision, run: v => str(v, 128), message: agentText, asked: v => v === undefined || id(v), ...launchOptions, piLaunch: actionOptions.piLaunch, command: v => command(v), tabTitle: v => v === undefined || typeof v === 'string' && validKittyTabTitle(v) },
  judge_merge: { id, revision, run: v => str(v, 128), url: v => str(v, 2048), head: v => typeof v === 'string' && /^[0-9a-f]{40,64}$/.test(v) },
  judge_done: { id, revision, review: v => v === undefined || v === true, early: v => v === undefined || v === true, prs: v => v === undefined || Array.isArray(v) && v.length <= 512 && v.every(mergedPR), run: v => str(v, 128), merged: v => Array.isArray(v) && v.length <= 512 && v.every(url => str(url, 2048)) },
  judge: { id, revision, run: v => str(v, 128), content: v => str(v, 64), model: validLaunchModel, launchThinking: launchOptions.launchThinking, merges: v => v === undefined || v === true, length: v => v === undefined || reasonLength(v), links: v => v === undefined || v === true, accepts: v => v === undefined || v === true, asked: v => v === undefined || v === true, advice: v => v === undefined || v === true, prs: Array.isArray }, summarize: { id, model: validLaunchModel, launchThinking: launchOptions.launchThinking },
  phone_transfer: { batch: v => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v),
    images: v => v === undefined || record(v) && Object.entries(v).every(([hash, data]) => imageHash(hash) && (data === null || base64(data))),
    tasks: v => Array.isArray(v) && v.length > 0 && v.length <= 20000 && [...v].every(task => exact(task, ['id', 'text', 'tag', 'state']) &&
      id(task.id) && typeof task.text === 'string' && (task.tag === null || typeof task.tag === 'string') &&
      typeof task.state === 'string' && ['open', 'in_progress', 'done'].includes(task.state)) },
};
export const OPERATIONS = Object.keys(specs);
export function validParams(op: unknown, value: unknown): op is Operation {
  if (typeof op !== 'string' || !Object.hasOwn(specs, op) || !record(value)) return false;
  if (op === 'add' && ((value.tag === undefined) === (value.tags === undefined) || value.link !== undefined && value.tags === undefined)) return false;
  const spec = specs[op as Operation];
  return Object.keys(value).every(k => Object.hasOwn(spec, k)) && Object.entries(spec).every(([k, check]) => check(value[k]));
}
export function validMenuRequest(value: unknown): value is MenuRequest {
  if (!record(value) || !['x', 'y'].every(k => typeof value[k] === 'number' && Number.isSafeInteger(value[k]) && value[k] >= 0 && value[k] <= 100000)) return false;
  return value.kind === 'app' && Object.keys(value).every(k => ['kind', 'x', 'y', 'unchecked'].includes(k)) && (value.unchecked === undefined || count(value.unchecked));
}
// Fixed start-up geometry: desktop coordinates and a size no smaller than the window minimum.
export const MIN_WINDOW = { width: 280, height: 120 };
export function validWindowStartup(value: unknown): value is WindowStartup {
  const ints = (v: unknown, keys: string[], min: (k: string) => number) => record(v) && Object.keys(v).length === keys.length &&
    keys.every(k => typeof v[k] === 'number' && Number.isSafeInteger(v[k]) && v[k] >= min(k) && v[k] <= 100000);
  return record(value) && Object.keys(value).every(k => ['position', 'size'].includes(k)) &&
    (value.position === undefined || ints(value.position, ['x', 'y'], () => -100000)) &&
    (value.size === undefined || ints(value.size, ['width', 'height'], k => MIN_WINDOW[k as 'width' | 'height']));
}
const mergedPR = (v: unknown) => record(v) && Object.keys(v).every(key => ['url', 'merge', 'checks'].includes(key)) && str(v.url, 2048) &&
  (v.merge === undefined || str(v.merge, 64)) && [undefined, 'passed', 'failed', 'pending', 'none'].includes(v.checks as string | undefined);
/** What the page asks for: the main process adds how to open a new session. */
export const validChangesRequest = (v: unknown): v is ChangesRequest => record(v) && exact(v, ['id', 'revision', 'run', 'message', ...(Object.hasOwn(v, 'asked') ? ['asked'] : [])]) && (v.asked === undefined || id(v.asked)) && id(v.id) && revision(v.revision) && str(v.run, 128) && agentText(v.message);
const workerCost = (v: unknown) => v === null || (typeof v === 'number' && Number.isFinite(v) && v >= 0);
export const mutating = (op: string) => !['handshake','snapshot','completions','template_uses','tag_usage','command_history','judge_log','judge_try','focus_kitty','alert_session','claude_usage','codex_usage','image','stats','action_command'].includes(op);
export function validCustomActions(value: unknown): value is CustomAction[] {
  return Array.isArray(value) && value.length <= CUSTOM_ACTION_LIMITS.count && [...value].every((action, index) => Object.hasOwn(value, index) &&
    exact(action, ['id','name','icon','command','mode','start','handoff', ...(record(action) ? ['prompt', 'tags'].filter(key => Object.hasOwn(action, key)) : [])])) && customActionProblem(value as CustomAction[]) === undefined;
}
const uniqueList = (v: unknown, allowed: readonly string[]): v is string[] => Array.isArray(v) && v.length <= allowed.length &&
  [...v].every((entry, index) => Object.hasOwn(v, index) && typeof entry === 'string' && allowed.includes(entry)) && new Set(v).size === v.length;
// Field definitions live outside this device's state. Validate the name, not whether it still exists.
const validLayoutField = (id: unknown): boolean => typeof id === 'string' && /^field:[^\x00-\x1f\x7f-\x9f]{1,64}$/u.test(id) && !!id.slice(6).trim();
// `custom` actions may be placed like the built-in ones, but a saved order need not list them.
function validTaskActionPreferences(value: unknown, builtin: readonly string[], legacy: boolean, custom: readonly string[] = []): boolean {
  const ids = [...builtin, ...custom];
  const action = (v: unknown) => typeof v === 'string' && ids.includes(v);
  if (!record(value)) return false;
  // The flags after `shown` are from layouts saved before every row item had a place and a style of its own.
  const optional = legacy ? [] : ['styles', 'when', 'shown', 'hideAgentOrigin', 'hideSlashCommand', 'slashCommand', 'hideBodyCount', 'hideRunState', 'launchIcon', 'judgeIcon'].filter(key => Object.hasOwn(value, key));
  if (!exact(value, ['order', 'hidden', legacy ? 'primary' : 'row', ...optional])) return false;
  for (const key of ['hideAgentOrigin', 'hideSlashCommand', 'hideBodyCount', 'hideRunState', 'launchIcon', 'judgeIcon']) if (Object.hasOwn(value, key) && typeof value[key] !== 'boolean') return false;
  if (Object.hasOwn(value, 'slashCommand') && value.slashCommand !== 'name' && value.slashCommand !== 'icon') return false;
  if (Object.hasOwn(value, 'when') && !(record(value.when) && Object.entries(value.when).every(([id, when]) => action(id) && (when === 'active' || when === 'inactive')))) return false;
  // Older orders can predate Duplicate, Export, Resume, Link tasks, Launch options, Go to Kitty tab and Pin to top.
  const order = value.order;
  if (!uniqueList(order, ids) || !builtin.every(id => id === 'duplicate' || id === 'export' || id === 'resume' || id === 'link' || id === 'launch' || id === 'focus' || id === 'pin' || order.includes(id)) || !uniqueList(value.hidden, ids)) return false;
  if (legacy) return action(value.primary);
  const elements = [...ids, ...ROW_ITEMS, ...OLD_ROW_ITEMS];
  if (!Array.isArray(value.row) || value.row.length > elements.length + MAX_LAYOUT_FIELDS) return false;
  const fields = value.row.filter(validLayoutField);
  if (fields.length > MAX_LAYOUT_FIELDS || !uniqueList(value.row, [...elements, ...fields]) ||
      !value.row.includes('task-tag') || !value.row.includes('task-text')) return false;
  const items = [...ROW_ITEMS, ...OLD_ROW_ITEMS, ...fields].filter(id => id !== 'task-text');
  return (!Object.hasOwn(value, 'shown') || record(value.shown) && Object.entries(value.shown).every(([id, show]) => (items.includes(id) || id === ROW_REASON) && typeof show === 'boolean')) &&
    (!Object.hasOwn(value, 'styles') || validStyles(value.styles, id => items.includes(id) || action(id)));
}
const validStyles = (value: unknown, allowed: (id: string) => boolean) => record(value) && Object.entries(value).every(([id, style]) => allowed(id) && (ROW_STYLES as readonly unknown[]).includes(style));
function validArchiveLayout(value: unknown): boolean {
  if (!record(value) || !exact(value, ['title', 'below', 'hidden', ...(Object.hasOwn(value, 'styles') ? ['styles'] : [])]) || !Array.isArray(value.below) || value.below.length > MAX_LAYOUT_FIELDS + ARCHIVE_DETAIL_ITEMS.length) return false;
  const below = [...ARCHIVE_DETAIL_ITEMS, ...value.below.filter(validLayoutField)];
  return uniqueList(value.title, [...ARCHIVE_TITLE_ITEMS]) && uniqueList(value.below, below) &&
    uniqueList(value.hidden, [...ARCHIVE_TITLE_ITEMS, ...below].filter(id => id !== 'task-text')) &&
    (!Object.hasOwn(value, 'styles') || validStyles(value.styles, id => id !== 'task-text' && (ARCHIVE_TITLE_ITEMS as readonly string[]).includes(id) || (ARCHIVE_DETAIL_ITEMS as readonly string[]).includes(id) || validLayoutField(id)));
}
function validTaskActions(value: unknown, custom: readonly string[]): boolean {
  if (!record(value)) return false;
  if (Object.hasOwn(value, 'order')) return validTaskActionPreferences(value, TASK_ACTION_IDS.filter(id => id !== 'preview' && id !== 'export' && id !== 'duplicate' && id !== 'resume' && id !== 'link' && id !== 'launch' && id !== 'focus' && id !== 'pin'), true);
  const active = value.active;
  const legacy = record(active) && Object.hasOwn(active, 'primary');
  return exact(value, [...TASK_ACTION_STATES]) && TASK_ACTION_STATES.every(state =>
    validTaskActionPreferences(value[state], taskActionIds(state).filter(id => !legacy || id !== 'preview' && id !== 'export' && id !== 'duplicate' && id !== 'resume' && id !== 'link' && id !== 'launch' && id !== 'focus' && id !== 'pin'), legacy, legacy ? [] : custom));
}
// A saved order may lack items added since; Settings is never missing or hidden.
function validToolbar(value: unknown): boolean {
  const optional = ['corner', 'starts', 'adds', 'next'].filter(key => record(value) && Object.hasOwn(value, key));
  if (!exact(value, ['order', 'hidden', 'compact', ...optional]) || !Array.isArray(value.order) || value.order.length > MAX_TOOLBAR_ITEMS) return false;
  const next = value.next ?? [];
  if (!Array.isArray(next) || next.length > MAX_NEXT_ACTIONS || !next.every(validNextAction)) return false;
  const actions = next.map(action => action.id);
  const fields = value.order.filter(validLayoutField);
  const allowed = [...TOOLBAR_ITEMS, ...(fields.length ? fields : ['fields']), ...actions], order = value.order;
  const shows = [value.hidden, value.starts ?? [], value.adds ?? []], optionalItems = allowed.filter(id => !TOOLBAR_REQUIRED.includes(id));
  return uniqueList(order, allowed) && order.includes('settings') && uniqueList(value.corner ?? [], [...LAUNCH_ITEMS, ...actions].filter(id => order.includes(id))) && new Set(actions).size === actions.length && actions.every(id => order.includes(id)) &&
    shows.every(list => uniqueList(list, optionalItems)) && uniqueList(shows.flat(), optionalItems) && uniqueList(value.compact, [...TOOLBAR_LABELLED, ...fields, ...actions]);
}
function validNextAction(value: unknown): value is NextAction {
  if (!record(value)) return false;
  const { id, icon, name, startInKitty, ...options } = value;
  return typeof id === 'string' && /^next:[0-9a-f]{12}$/.test(id) && typeof icon === 'string' && validActionIcon(icon) &&
    (name === undefined || str(name, CUSTOM_ACTION_LIMITS.name) && !!(name as string).trim()) && (!Object.hasOwn(value, 'startInKitty') || startInKitty === true) && validTaskLaunch(options);
}
function validLaunchSelection(value: Record<string, unknown>) {
  return (!Object.hasOwn(value, 'launchModel') || validLaunchModel(value.launchModel)) &&
    (!Object.hasOwn(value, 'launchThinking') || validLaunchThinking(value.launchThinking)) &&
    (!Object.hasOwn(value, 'kittyStartCommand') || validStartCommand(value.kittyStartCommand)) && (!Object.hasOwn(value, 'launchJudge') || value.launchJudge === true);
}
const launchKeys = ['kittyStartCommand','launchModel','launchThinking','launchJudge'];
const onlyLaunchSelection = (value: unknown): value is Record<string, unknown> => record(value) && validLaunchSelection(value) &&
  Object.keys(value).every(k => launchKeys.includes(k));
// Null turns a global option off for one task.
const validTaskLaunch = (value: unknown) => record(value) && onlyLaunchSelection(Object.fromEntries(Object.entries(value).filter(([, option]) => option !== null))) &&
  Object.keys(value).every(key => launchKeys.includes(key));
const validLaunchTargets = (value: unknown) => record(value) && Object.entries(value).every(([key, change]) =>
  launchKeys.includes(key) && record(change) && Object.keys(change).every(k => k === 'tasks' || k === 'value' || k === 'fill' && change.fill === true) &&
  (!Object.hasOwn(change, 'value') || validTaskLaunch({ [key]: change.value })) &&
  record(change.tasks) && Object.keys(change.tasks).length <= TASK_LAUNCH_LIMIT &&
  Object.entries(change.tasks).every(([task, created]) => /^[1-9]\d*$/.test(task) && id(Number(task)) && str(created, 128)));
// Remembered rows only order the items put back, so they may name custom actions deleted since.
const validRowToggles = (value: unknown) => record(value) && Object.keys(value).every(key => key === 'last' || key === 'was') &&
  (!Object.hasOwn(value, 'last') || str(value.last, 256)) && record(value.was) && Object.keys(value.was).length <= 1000 &&
  Object.entries(value.was).every(([item, rows]) => str(item, 256) && record(rows) && Object.entries(rows).every(([state, row]) =>
    (TASK_ACTION_STATES as readonly string[]).includes(state) && Array.isArray(row) && row.length <= 1000 && row.every(id => str(id, 256)) && new Set(row).size === row.length));
const validSeenSettings = (seen: unknown) => Array.isArray(seen) && seen.length <= 10000 && [...seen].every(id => str(id, 512) && id) && new Set(seen).size === seen.length;
// A newer version may know more situations, colors and click targets: their names only have to be well-formed.
function validStatuses(list: unknown): boolean {
  if (!Array.isArray(list) || !list.length || list.length > STATUS_LIMITS.count) return false;
  const named = (v: unknown) => typeof v === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(v), unique = (values: unknown[]) => new Set(values).size === values.length;
  return [...list].every(one => exact(one, ['id','name','text','icon','color','on', ...(record(one) ? ['hidden','click'].filter(key => Object.hasOwn(one, key)) : [])]) && named(one.id) && !STATUS_FILTERS.includes(one.id as string) && typeof one.name === 'string' && typeof one.text === 'string' &&
    !statusProblem({ name: one.name, text: one.text }) && typeof one.icon === 'string' && validActionIcon(one.icon) && named(one.color) && (!Object.hasOwn(one, 'hidden') || one.hidden === true) && (!Object.hasOwn(one, 'click') || named(one.click)) && Array.isArray(one.on) && [...one.on].every(named)) &&
    unique(list.map(({ id }) => id)) && unique(list.flatMap(({ on }) => on));
}
/** Takes what older versions saved for assigning tasks to agents out of the layouts, before they are checked. True if there was any. */
export function dropAssignment(state: unknown): boolean {
  if (!record(state)) return false;
  let dropped = false;
  const gone = (key: string) => key === 'assign' || key === 'manager' || key === 'delegate' || key === 'assigned';
  const strip = (owner: unknown, ...keys: string[]) => { if (record(owner)) for (const key of keys) {
    const held = owner[key];
    if (Array.isArray(held) && held.some(gone)) { owner[key] = held.filter(id => !gone(id)); dropped = true; }
    else if (record(held)) for (const id of Object.keys(held).filter(gone)) { delete held[id]; dropped = true; }
  } };
  strip(state.toolbar, 'order', 'corner', 'hidden', 'compact', 'starts', 'adds');
  strip(state, 'taskActions');
  for (const layout of record(state.taskActions) ? [state.taskActions, ...Object.values(state.taskActions)] : []) strip(layout, 'order', 'hidden', 'row', 'when', 'styles');
  if (Array.isArray(state.statuses)) for (const status of state.statuses) strip(status, 'on');
  if (record(state.rowToggles)) {
    const toggles = state.rowToggles;
    if (gone(String(toggles.last))) { delete toggles.last; dropped = true; }
    strip(toggles, 'was');
    if (record(toggles.was)) for (const id of Object.keys(toggles.was)) { strip(toggles.was, id); if (record(toggles.was[id])) strip(toggles.was[id], ...Object.keys(toggles.was[id])); }
  }
  if (record(state.icons)) for (const slot of ['toolbar-assign', 'toolbar-manager', 'action-delegate', 'action-force_done']) if (Object.hasOwn(state.icons, slot)) { delete state.icons[slot]; dropped = true; }
  return dropped;
}
export function validState(value: unknown, saving = false): value is UIState {
  if (!record(value) || Object.keys(value).some(k => !['draft','filters','read','later','pins','edits','replies','warning','taskActions','archiveLayout','statuses','creationTag','creationLinked','creationFields','collapsed','scroll','composerStartAsMarkdown','composerAtTop','tasksAboveList','taskSort','progressSort','archiveSort','groupByTag','slashOnLastLine','autosave','enterStarts','phoneOnce','kittyTabTitle','kittyStartPrompt','kittyDuplicateOpen','kittyLaunchOptions','taskSummaries','summaryModel','summaryThinking','judgeOff','judgeModel','judgeThinking','judgeMergesSince','judgeMarksDone','judgeStartsNext','judgeStartsEarly','judgeLinksFollowUps','judgeResumes','judgeAccepts','judgeReason','judgeStatusHidden','judgeSendsSince','judgeSends','judgeExpired','judgeExpiredTokens','acceptClosesPi','resumeContinues','alertSession','pinnedPreset','modelHistory','kittyStartCommand','launchModel','launchThinking','launchJudge','launchHistory','promptHistory','clearedLaunch','taskLaunch','tagLaunch','tagBaseFolder','exportFolder','settingsTab','seenSettings','templates','customActions','toolbar','rowToggles','bulkActions','icons'].includes(k))) return false;
  if (Object.hasOwn(value, 'customActions') && !validCustomActions(value.customActions)) return false;
  if (Object.hasOwn(value, 'creationTag') && value.creationTag !== null && !tagNames(Array.isArray(value.creationTag) ? value.creationTag : [value.creationTag])) return false;
  // Saved by versions with new-task field pickers.
  const creationFields = value.creationFields;
  if (Object.hasOwn(value, 'creationFields') && (!record(creationFields) || Object.keys(creationFields).length > 64 ||
    !Object.entries(creationFields).every(([name, picked]) => str(name, 256) && str(picked, 1024)))) return false;
  if (Object.hasOwn(value, 'creationLinked') && typeof value.creationLinked !== 'boolean') return false;
  if (Object.hasOwn(value, 'collapsed') && typeof value.collapsed !== 'boolean') return false;
  if (Object.hasOwn(value, 'composerStartAsMarkdown') && typeof value.composerStartAsMarkdown !== 'boolean') return false;
  if (Object.hasOwn(value, 'composerAtTop') && typeof value.composerAtTop !== 'boolean') return false;
  if (Object.hasOwn(value, 'tasksAboveList') && typeof value.tasksAboveList !== 'boolean') return false;
  if (Object.hasOwn(value, 'taskSort') && !TASK_SORTS.includes(value.taskSort as TaskSort)) return false;
  if (Object.hasOwn(value, 'progressSort') && !PROGRESS_SORTS.includes(value.progressSort as ProgressSort)) return false;
  if (Object.hasOwn(value, 'archiveSort') && !ARCHIVE_SORTS.includes(value.archiveSort as ArchiveSort)) return false;
  if (Object.hasOwn(value, 'groupByTag') && typeof value.groupByTag !== 'boolean') return false;
  if (Object.hasOwn(value, 'slashOnLastLine') && typeof value.slashOnLastLine !== 'boolean') return false;
  if (Object.hasOwn(value, 'autosave') && typeof value.autosave !== 'boolean') return false;
  if (Object.hasOwn(value, 'enterStarts') && typeof value.enterStarts !== 'boolean') return false;
  if (Object.hasOwn(value, 'phoneOnce') && typeof value.phoneOnce !== 'boolean') return false;
  if (Object.hasOwn(value, 'kittyTabTitle') && (typeof value.kittyTabTitle !== 'string' || !validKittyTabTitle(value.kittyTabTitle))) return false;
  if (!validLaunchSelection(value)) return false;
  if (Object.hasOwn(value, 'pinnedPreset') && (typeof value.pinnedPreset !== 'string' || !/^next:[0-9a-f]{12}$/.test(value.pinnedPreset))) return false;
  if (Object.hasOwn(value, 'summaryThinking') && !validLaunchThinking(value.summaryThinking)) return false;
  const models = value.modelHistory;
  if (Object.hasOwn(value, 'modelHistory') && (!Array.isArray(models) || models.length > LAUNCH_HISTORY_LIMIT ||
    ![...models].every(item => record(item) && Object.keys(item).every(k => k === 'model' || k === 'thinking') &&
      validLaunchModel(item.model) && launchOptions.launchThinking(item.thinking)) ||
    new Set(models.map(item => item.model)).size !== models.length)) return false;
  const history = value.launchHistory;
  if (Object.hasOwn(value, 'launchHistory') && (!Array.isArray(history) || history.length > LAUNCH_HISTORY_LIMIT ||
    ![...history].every(item => onlyLaunchSelection(item) && typeof item.kittyStartCommand !== 'object' && (item.kittyStartCommand || item.launchModel)))) return false;
  const prompts = value.promptHistory;
  if (Object.hasOwn(value, 'promptHistory') && (!Array.isArray(prompts) || prompts.length > PROMPT_HISTORY_LIMIT || ![...prompts].every(validPromptName))) return false;
  if (Object.hasOwn(value, 'clearedLaunch') && !onlyLaunchSelection(value.clearedLaunch)) return false;
  if (Object.hasOwn(value, 'taskLaunch') && (!record(value.taskLaunch) || Object.keys(value.taskLaunch).length > TASK_LAUNCH_LIMIT || !Object.entries(value.taskLaunch).every(([key, entry]) =>
    /^[1-9]\d*$/.test(key) && id(Number(key)) && exact(entry, ['created','options']) && str(entry.created, 128) && validTaskLaunch(entry.options)))) return false;
  if (Object.hasOwn(value, 'tagLaunch') && (!record(value.tagLaunch) || !Object.entries(value.tagLaunch).every(([tag, options]) => tag !== '' && str(tag, 256) &&
    validTaskLaunch(options) && Object.keys(options as object).every(key => (TAG_LAUNCH_KEYS as readonly string[]).includes(key))))) return false;
  if (Object.hasOwn(value, 'kittyStartPrompt') && (typeof value.kittyStartPrompt !== 'string' || !validKittyStartPrompt(value.kittyStartPrompt))) return false;
  if (Object.hasOwn(value, 'kittyDuplicateOpen') && typeof value.kittyDuplicateOpen !== 'boolean') return false;
  // Saved by versions where launch options could skip existing tasks.
  if (Object.hasOwn(value, 'kittyLaunchOptions') && typeof value.kittyLaunchOptions !== 'boolean') return false;
  if (Object.hasOwn(value, 'taskSummaries') && typeof value.taskSummaries !== 'boolean') return false;
  if (Object.hasOwn(value, 'summaryModel') && !validLaunchModel(value.summaryModel)) return false;
  if (['judgeMergesSince','judgeSendsSince'].some(key => Object.hasOwn(value, key) && !count(value[key])) || ['judgeOff','judgeMarksDone','judgeStartsNext','judgeStartsEarly','judgeLinksFollowUps','judgeResumes','judgeAccepts','acceptClosesPi','resumeContinues'].some(key => Object.hasOwn(value, key) && typeof value[key] !== 'boolean')) return false;
  if (Object.hasOwn(value, 'judgeStatusHidden') && value.judgeStatusHidden !== true) return false;
  if (Object.hasOwn(value, 'judgeReason') && !reasonLength(value.judgeReason)) return false;
  if (Object.hasOwn(value, 'judgeSends') && !(count(value.judgeSends) && Number(value.judgeSends) >= JUDGE_SENDS.min && Number(value.judgeSends) <= JUDGE_SENDS.max)) return false;
  if (Object.hasOwn(value, 'judgeExpired') && !(EXPIRED_CACHE as readonly unknown[]).includes(value.judgeExpired) ||
    Object.hasOwn(value, 'judgeExpiredTokens') && !(count(value.judgeExpiredTokens) && Number(value.judgeExpiredTokens) >= EXPIRED_TOKENS.min && Number(value.judgeExpiredTokens) <= EXPIRED_TOKENS.max)) return false;
  if (Object.hasOwn(value, 'judgeModel') && !validLaunchModel(value.judgeModel) || Object.hasOwn(value, 'judgeThinking') && !validLaunchThinking(value.judgeThinking)) return false;
  if (Object.hasOwn(value, 'alertSession')) {
    const own = value.alertSession;
    if (!record(own) || !Object.keys(own).every(key => ['auto','model','thinking','tabTitle','ownTokens','cacheMinutes','tries'].includes(key)) || Object.hasOwn(own, 'auto') && typeof own.auto !== 'boolean' && own.auto !== 'judge' ||
      !(Object.entries(ALERT_LIMITS) as [string, readonly [number, number]][]).every(([key, [min, max]]) => !Object.hasOwn(own, key) || count(own[key]) && Number(own[key]) >= min && Number(own[key]) <= max) ||
      !launchOptions.launchModel(own.model) || !launchOptions.launchThinking(own.thinking) || Object.hasOwn(own, 'tabTitle') && (typeof own.tabTitle !== 'string' || !validKittyTabTitle(own.tabTitle))) return false;
  }
  if (Object.hasOwn(value, 'tagBaseFolder') && (typeof value.tagBaseFolder !== 'string' || !validTagBaseFolder(value.tagBaseFolder))) return false;
  if (Object.hasOwn(value, 'exportFolder') && (typeof value.exportFolder !== 'string' || !validTagBaseFolder(value.exportFolder))) return false;
  if (Object.hasOwn(value, 'settingsTab') && !(SETTINGS_TABS as readonly unknown[]).includes(value.settingsTab)) return false;
  if (Object.hasOwn(value, 'seenSettings') && !validSeenSettings(value.seenSettings)) return false;
  const templates = value.templates;
  if (Object.hasOwn(value, 'templates') && (!Array.isArray(templates) || templates.length > TEMPLATE_LIMITS.count ||
    ![...templates].every((t, index) => Object.hasOwn(templates, index) && exact(t, ['name','text']) && str(t.name, 1024) && str(t.text, 65536)) || templateProblem(templates as Template[]) !== undefined)) return false;
  const scroll = value.scroll;
  if (Object.hasOwn(value, 'scroll') && (!record(scroll) || Object.keys(scroll).length !== 2 ||
    !['ordinary','pinned'].every(k => typeof scroll[k] === 'number' && Number.isFinite(scroll[k]) && scroll[k] >= 0 && scroll[k] <= 100000000))) return false;
  if (Object.hasOwn(value, 'taskActions') && !validTaskActions(value.taskActions, ((value.customActions ?? []) as CustomAction[]).map(customActionId))) return false;
  if (Object.hasOwn(value, 'archiveLayout') && !validArchiveLayout(value.archiveLayout)) return false;
  if (Object.hasOwn(value, 'bulkActions')) {
    const bulk = value.bulkActions;
    if (!exact(bulk, ['order', 'hidden', ...(record(bulk) && Object.hasOwn(bulk, 'styles') ? ['styles'] : [])])) return false;
    const { order, hidden } = bulk;
    if (Object.hasOwn(bulk, 'styles') && !validStyles(bulk.styles, id => (BULK_ACTIONS as readonly string[]).includes(id))) return false;
    // Saved selection toolbars can predate Move to Later and Link; they still contain every other action.
    if (!uniqueList(order, BULK_ACTIONS) || !BULK_ACTIONS.every(id => id === 'later' || id === 'link' || order.includes(id)) ||
        !uniqueList(hidden, order)) return false;
  }
  if (Object.hasOwn(value, 'toolbar') && !validToolbar(value.toolbar)) return false;
  // Slots are part of CSS names, and may name items removed since.
  if (Object.hasOwn(value, 'icons') && (!record(value.icons) || Object.keys(value.icons).length > 200 ||
    !Object.entries(value.icons).every(([slot, icon]) => /^[a-z][a-zA-Z_-]{0,63}$/.test(slot) && typeof icon === 'string' && validActionIcon(icon)))) return false;
  if (Object.hasOwn(value, 'statuses') && !validStatuses(value.statuses)) return false;
  if (Object.hasOwn(value, 'rowToggles') && !validRowToggles(value.rowToggles)) return false;
  if (!str(value.draft, 65536) || !str(value.warning, 4096)) return false;
  if (value.filters !== null && (!Array.isArray(value.filters) || value.filters.length > 10000 || !value.filters.every(v => str(v, 256)))) return false;
  if (Object.hasOwn(value, 'later') && (!record(value.later) || !Object.entries(value.later).every(([key, entry]) =>
    /^[1-9]\d*$/.test(key) && id(Number(key)) && exact(entry, ['created','event']) && str(entry.created,128) && (entry.event === null || str(entry.event,128))))) return false;
  if (Object.hasOwn(value, 'pins') && (!record(value.pins) || !Object.entries(value.pins).every(([key, created]) =>
    /^[1-9]\d*$/.test(key) && id(Number(key)) && str(created,128)))) return false;
  if (Object.hasOwn(value, 'replies') && (!record(value.replies) || Object.keys(value.replies).length > 1000 || !Object.entries(value.replies).every(([key, reply]) =>
    /^[1-9]\d*$/.test(key) && id(Number(key)) && exact(reply, ['action','text','about']) && Number.isSafeInteger(reply.about) && ['reply','changes'].includes(reply.action as string) && str(reply.text,65536)))) return false;
  if (!record(value.read) || !Object.entries(value.read).every(([k,v]) => /^[1-9]\d*$/.test(k) && Number.isSafeInteger(Number(k)) && typeof v === 'number' && Number.isSafeInteger(v) && v >= 0)) return false;
  return record(value.edits) && Object.keys(value.edits).length <= 1000 && Object.entries(value.edits).every(([k,v]) => /^[1-9]\d*$/.test(k) && Number.isSafeInteger(Number(k)) && record(v) && Object.keys(v).every(x => ['text','revision','pendingTag','pendingTagFolder','pendingTagFolderIfNew','pendingLaunch','pendingLaunchTargets','fields'].includes(x)) &&
    (!Object.hasOwn(v, 'pendingLaunchTargets') || Object.hasOwn(v, 'pendingLaunch') && validLaunchTargets(v.pendingLaunchTargets)) && (!Object.hasOwn(v, 'pendingLaunch') || validTaskLaunch(v.pendingLaunch)) && (!Object.hasOwn(v, 'fields') || agentFields(v.fields)) && str(v.text,65536) && str(v.revision,128) && (!Object.hasOwn(v, 'pendingTag') || v.pendingTag === null || str(v.pendingTag,256)) && (!Object.hasOwn(v, 'pendingTagFolder') || typeof v.pendingTag === 'string' && (v.pendingTagFolder === null || str(v.pendingTagFolder))) && (!Object.hasOwn(v, 'pendingTagFolderIfNew') || typeof v.pendingTag === 'string' && str(v.pendingTagFolderIfNew))) && Buffer.byteLength(JSON.stringify({ ...value, warning: '', ...(saving && { modelHistory: undefined, seenSettings: undefined }) })) <= MAX_STATE_PAYLOAD_BYTES;
}
export function safeLink(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 8192 || /[\x00-\x20\x7f]/.test(value)) return false;
  try { return ['https:', 'http:', 'mailto:'].includes(new URL(value).protocol); } catch { return false; }
}
const taskKeys = ['id','text','state','created_at','updated_at','tag','remind_at','reminder_due_at','archived_at','agent_notes','agent_event_id','pi_sessions',
  'agent_status','agent_report','agent_feedback','agent_origin','creator_session','related_task_id'];
function validTask(value: unknown): boolean {
  if (!record(value) || !exact(value, Object.hasOwn(value, 'reminder_event_at') ? [...taskKeys, 'reminder_event_at'] : taskKeys)) return false;
  if (!id(value.id) || !taskText(value.text) || typeof value.state !== 'string' || !['active','in_progress','scheduled','done','removed'].includes(value.state)) return false;
  const { agent_status, agent_report, agent_feedback, agent_origin, creator_session, related_task_id } = value;
  if (agent_status !== null && !(agent_status === 'assigned' ? value.state === 'active' :
    value.state === 'in_progress' && typeof agent_status === 'string' && ['working','needs_input','complete'].includes(agent_status))) return false;
  if (agent_report !== null && !agentText(agent_report) || agent_feedback !== null && !agentText(agent_feedback)) return false;
  if (agent_origin !== null && agent_origin !== 'agent') return false;
  if (creator_session !== null && (!agent_origin || !session(creator_session))) return false;
  if (related_task_id !== null && (!agent_origin || !id(related_task_id) || related_task_id === value.id)) return false;
  if (!str(value.created_at,128) || !str(value.updated_at,128) || !value.updated_at || !nullable(value.tag)) return false;
  if (value.reminder_event_at !== undefined && value.reminder_event_at !== null && !str(value.reminder_event_at,128)) return false;
  if (!['remind_at','reminder_due_at','archived_at'].every(k => nullable(value[k]))) return false;
  if (!Array.isArray(value.pi_sessions) || ![...value.pi_sessions].every(session)) return false;
  return typeof value.agent_event_id === 'number' && Number.isSafeInteger(value.agent_event_id) && value.agent_event_id >= 0 && record(value.agent_notes) && Object.entries(value.agent_notes).every(([k,v]) => str(k,256) && fieldValue(v));
}
const validChain = (value: unknown) => exact(value, ['id','steps']) && id(value.id) && Array.isArray(value.steps) && value.steps.length > 0 &&
  value.steps.every(step => Array.isArray(step) && step.length > 0 && step.every(task => record(task) &&
    exact(task, ['id','title','state','status', ...(task.status === 'failed' ? ['error'] : [])]) && id(task.id) && str(task.title) &&
    ['active','in_progress','scheduled','done'].includes(String(task.state)) && ['waiting','ready','started','failed'].includes(String(task.status)) &&
    (task.status !== 'failed' || str(task.error))));
const validFinished = (value: unknown) => exact(value, ['id','text','tag','updated_at','accepted','progress']) && id(value.id) && taskText(value.text) && nullable(value.tag) && str(value.updated_at) &&
  typeof value.accepted === 'boolean' && typeof value.progress === 'boolean';
const VERDICTS = ['finished','send_back','needs_user'], judgeText = (v: unknown) => str(v, 16 * 1024 * 1024), list = (v: unknown, valid: (item: unknown) => boolean) => Array.isArray(v) && v.every(valid);
/** An object with at most these keys: a missing one fails only if its check does. */
const shaped = (v: unknown, checks: Record<string, (v: unknown) => boolean>): v is Record<string, unknown> => record(v) && Object.keys(v).every(key => Object.hasOwn(checks, key)) && Object.entries(checks).every(([key, valid]) => valid(v[key]));
const maybe = (valid: (v: unknown) => boolean) => (v: unknown) => v === undefined || valid(v), orNull = (valid: (v: unknown) => boolean) => (v: unknown) => v === null || valid(v);
const judgedPR = { url: (v: unknown) => str(v, 2048), state: (v: unknown) => str(v, 32), checks: maybe(v => str(v, 32)), draft: maybe(v => v === true) }, worktree = { path: (v: unknown) => str(v), merged: (v: unknown) => typeof v === 'boolean' };
const judgeFound = { prs: (v: unknown) => list(v, pr => shaped(pr, judgedPR)), worktrees: (v: unknown) => list(v, tree => shaped(tree, worktree)) };
const acceptedAnswer = { question: (v: unknown) => str(v), answer: (v: unknown) => str(v) };
const judgeStep = (v: unknown) => shaped(v, { at: count, step: v => str(v, 32), why: maybe(v => str(v)), verdict: maybe(v => VERDICTS.includes(String(v))), count: maybe(count), of: maybe(count), until: maybe(count), task: maybe(id), url: maybe(v => str(v, 2048)), asks: maybe(v => v === true), compacts: maybe(v => str(v)), answers: maybe(v => list(v, answer => shaped(answer, acceptedAnswer))), tasks: maybe(v => list(v, task => shaped(task, { title: v => str(v), id: maybe(id), ticked: maybe(v => v === true) }))), prs: maybe(judgeFound.prs), worktrees: maybe(judgeFound.worktrees) });
/** What a judgement reports while it goes on. */
export const validJudgeProgress = (v: unknown): v is JudgeProgress => shaped(v, { checked: maybe(v => shaped(v, judgeFound)), sent: maybe(v => str(v, 32)), session: maybe(session), again: maybe(v => v === true), thinking: maybe(judgeText), text: maybe(judgeText) });
const validJudgeEntry = (v: unknown) => shaped(v, { id: v => typeof v === 'number' && Number.isSafeInteger(v) && v !== 0, run: v => str(v, 128), task: id, title: v => str(v), state: v => str(v, 32), tag: nullable, stopped: count, started: count, ended: orNull(count), model: nullable,
  usd: workerCost, verdict: orNull(v => VERDICTS.includes(String(v))), reason: nullable, failure: nullable, steps: count, outcome: orNull(v => ['done','complete','taken','outdated','sent','merges','waits'].includes(String(v))), prs: v => list(v, url => str(url, 2048)) });
const validJudgeDetails = (v: unknown) => shaped(v, { id: v => typeof v === 'number', steps: v => list(v, judgeStep), model: nullable, thinking: nullable, usd: workerCost, session: maybe(session), path: maybe(nullable), prompt: maybe(judgeText), thought: maybe(judgeText), answer: maybe(judgeText),
  tokens: maybe(v => shaped(v, { input: count, output: count })), input: maybe(v => shaped(v, { task: judgeText, specs: v => list(v, spec => shaped(spec, { name: judgeText, text: maybe(judgeText) })), fields: record, conversation: v => list(v, item => shaped(item, { from: judgeText, text: judgeText, interrupted: maybe(v => v === true) })),
    prs: v => list(v, pr => shaped(pr, { ...judgedPR, title: maybe(judgeText), description: maybe(judgeText), diff: maybe(judgeText) })), worktrees: judgeFound.worktrees, accepted: maybe(v => list(v, answer => shaped(answer, { question: judgeText, answer: judgeText }))), tasks: maybe(v => shaped(v, { open: v => list(v, judgeText), saved: v => list(v, judgeText), previous: v => list(v, task => shaped(task, { title: judgeText, text: judgeText, chosen_by: judgeText, ticked: maybe(v => v === true), created: maybe(v => v === true) })) })) })) });
const outcomeTask = (v: unknown) => exact(v, ['id','title','state']) && id(v.id) && str(v.title) && str(v.state, 32);
export function validEnvelope(operation: Operation, value: unknown): boolean {
  if (!record(value) || value.protocol !== 1 || typeof value.ok !== 'boolean') return false;
  if (!value.ok) return record(value.error) && ['invalid','conflict','busy','internal','unknown'].includes(String(value.error.code)) && str(value.error.message,16384) && (value.error.reason === undefined || str(value.error.reason,16384));
  const result = value.result;
  if (operation === 'completions') return Array.isArray(result) && result.every(id);
  if (operation === 'focus_kitty' || operation === 'alert_session') return exact(result, ['found']) && typeof result.found === 'boolean';
  if (operation === 'tag_usage') return exact(result, ['tasks','open']) && count(result.tasks) && count(result.open) && (result.open as number) <= (result.tasks as number);
  if (operation === 'judge_log') return list(result, validJudgeEntry);
  if (operation === 'judge_try') return validJudgeDetails(result);
  if (operation === 'command_history') return exact(result, ['since','runs']) && (result.since === null || count(result.since)) && Array.isArray(result.runs) && result.runs.every(run => record(run) &&
    exact(run, ['id','title','state','command','args','tag','started','kind','usd', ...(run.finished === undefined ? [] : ['finished'])]) && id(run.id) && str(run.title) && ['active','in_progress','scheduled','done','removed'].includes(String(run.state)) &&
    str(run.command) && str(run.args) && nullable(run.tag) && count(run.started) && ['run','queued','estimated'].includes(String(run.kind)) && (run.finished === undefined || run.finished === null || count(run.finished)) && workerCost(run.usd));
  if (operation === 'claude_usage' || operation === 'codex_usage') {
    const codex = operation === 'codex_usage';
    const number = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0, share = (v: unknown) => exact(v, ['name','share']) && nullable(v.name) && number(v.share);
    const limit = (v: unknown) => exact(v, ['used','reset','seen','start','full','stale','forecast','points']) && [v.used, v.reset, v.seen, v.start].every(number) && (v.reset as number) > (v.start as number) && (v.reset as number) - (v.start as number) <= (codex ? 31 : 7) * 86_400_000 && (v.used as number) <= 100 && typeof v.full === 'boolean' && typeof v.stale === 'boolean' &&
      (v.forecast === null || exact(v.forecast, ['likely','low','high','pace','safe','runsOut']) && Object.entries(v.forecast).every(([key, value]) => number(value) || key === 'runsOut' && value === null)) &&
      Array.isArray(v.points) && v.points.length > 0 && v.points.every(point => Array.isArray(point) && point.length === 2 && point.every(number));
    // Backends before 0.110.0 have no `recent`.
    return record(result) && exact(result, ['now','agents','week', ...(codex ? ['limits'] : ['five','seven']), ...(codex || Object.hasOwn(result, 'recent') ? ['recent'] : [])]) &&
      (codex ? Array.isArray(result.limits) && result.limits.length <= 2 && result.limits.every(limit) :
        [result.five, result.seven].every(value => value === null || limit(value))) &&
      (result.recent === undefined || exact(result.recent, ['minutes','models']) && number(result.recent.minutes) && Array.isArray(result.recent.models) && result.recent.models.every(share)) && number(result.now) &&
      Array.isArray(result.agents) && result.agents.every(agent => exact(agent, ['task','title','state','model','context','share']) && (agent.task === null || id(agent.task)) && nullable(agent.title) &&
        ['working','needs_input','idle'].includes(String(agent.state)) && str(agent.model) && number(agent.context) && number(agent.share)) &&
      (result.week === null || exact(result.week, ['hits','windowsLeft','cached','models','tags','untagged','untracked','hours', ...(codex ? ['children'] : [])]) &&
        (!codex || number(result.week.children) && result.week.windowsLeft === null) && count(result.week.hits) && (result.week.windowsLeft === null || number(result.week.windowsLeft)) &&
        [result.week.cached, result.week.untagged, result.week.untracked].every(number) && [result.week.models, result.week.tags].every(list => Array.isArray(list) && list.every(share)) &&
        Array.isArray(result.week.hours) && result.week.hours.length === 24 && result.week.hours.every(number));
  }
  if (operation === 'template_uses') return Array.isArray(result) && [...result].every(v => v === null || str(v, 128) && !Number.isNaN(Date.parse(v as string)));
  if (!record(result)) return false;
  if (operation === 'image') return result.found === false ? Object.keys(result).length === 1 : result.found === true && (imageMime(result.mime) || result.mime === 'text/markdown') && base64(result.data);
  if (operation === 'image_add') return typeof result.changed === 'boolean' && imageHash(result.hash) && imageMime(result.mime) && [result.width, result.height].every(n => typeof n === 'number' && Number.isSafeInteger(n) && n > 0);
  if (operation === 'image_prune') return typeof result.changed === 'boolean' && Array.isArray(result.removed) && result.removed.every(imageHash);
  if (operation === 'phone_transfer' && exact(result, ['report', 'missing'])) return result.report === null && Array.isArray(result.missing) && result.missing.every(imageHash);
  if (operation === 'phone_transfer') return exact(result, ['report']) && (result.report === null ||
    exact(result.report, ['tags', 'added']) && Array.isArray(result.report.tags) && result.report.tags.every(tag => str(tag, 256)) &&
    Array.isArray(result.report.added) && result.report.added.every(entry => exact(entry, ['id', 'text']) && id(entry.id) && taskText(entry.text)));
  if (operation === 'handshake') return result.protocol === 1 && str(result.version,128) && absolute(result.database);
  if (operation === 'stats') {
    const { database, log, tasks, images, files } = result;
    return exact(result, ['database','log','tasks','images','events', ...(files === undefined ? [] : ['files'])]) && count(result.events) &&
      exact(database, ['path','bytes','modified']) && absolute(database.path) && count(database.bytes) && str(database.modified,128) && !Number.isNaN(Date.parse(database.modified as string)) &&
      exact(log, ['path','bytes']) && absolute(log.path) && (log.bytes === null || count(log.bytes)) &&
      exact(tasks, ['active','in_progress','scheduled','done','removed']) && Object.values(tasks).every(count) &&
      [images, ...(files === undefined ? [] : [files])].every(stored => exact(stored, ['count','bytes']) && count(stored.count) && count(stored.bytes));
  }
  if (operation === 'action_command' && !(Array.isArray(result.command) && result.command.length > 0 && result.command.length <= CUSTOM_ACTION_LIMITS.arguments && result.command.every(part => str(part, 131072)) && absolute(result.directory) && (result.launch === undefined || str(result.launch, 65536)))) return false;
  if (operation === 'snapshot') {
    if (result.chains !== undefined && (!Array.isArray(result.chains) || !result.chains.every(validChain))) return false;
    if (result.chainFinished !== undefined && (!record(result.chainFinished) ||
      !Object.entries(result.chainFinished).every(([key, value]) => id(Number(key)) && String(Number(key)) === key && validFinished(value)))) return false;
    if (!Array.isArray(result.notes) || !result.notes.every(validTask)) return false;
    if (result.lostSessions !== undefined && (!record(result.lostSessions) ||
      !Object.entries(result.lostSessions).every(([key, value]) => id(Number(key)) && String(Number(key)) === key && session(value)))) return false;
    if (result.liveSessions !== undefined && (!Array.isArray(result.liveSessions) || !result.liveSessions.every(session))) return false;
    for (const ids of [result.generated, result.outdated, result.failed, result.unchecked, result.openTasks, result.untaken]) if (ids !== undefined && (!Array.isArray(ids) || !ids.every(id))) return false;
    if (result.taskChildren !== undefined && (!record(result.taskChildren) || !Object.entries(result.taskChildren).every(([key, children]) => id(Number(key)) && String(Number(key)) === key &&
      exact(children, ['count','usd','partial']) && count(children.count) && workerCost(children.usd) && typeof children.partial === 'boolean'))) return false;
    if (result.taskRuns !== undefined && (!record(result.taskRuns) ||
      !Object.entries(result.taskRuns).every(([key, run]) => id(Number(key)) && String(Number(key)) === key &&
        exact(run, ['worked','running','finished','usd','partial','pending']) && count(run.worked) &&
        Array.isArray(run.running) && run.running.every(count) && (run.finished === null || count(run.finished)) &&
        workerCost(run.usd) && typeof run.partial === 'boolean' && typeof run.pending === 'boolean'))) return false;
    if (result.starts !== undefined && (!record(result.starts) ||
      !Object.entries(result.starts).every(([key, at]) => id(Number(key)) && String(Number(key)) === key && str(at, 128)))) return false;
    if (result.unsummarized !== undefined && (!record(result.unsummarized) ||
      !Object.entries(result.unsummarized).every(([key, value]) => id(Number(key)) && String(Number(key)) === key && count(value)))) return false;
    if (result.verdicts !== undefined && (!record(result.verdicts) ||
      !Object.entries(result.verdicts).every(([key, judged]) => id(Number(key)) && String(Number(key)) === key && exact(judged, ['verdict','reason','model','thinking','usd','at','outdated']) &&
        ['finished','send_back','needs_user'].includes(String(judged.verdict)) && str(judged.reason, 1000) && nullable(judged.model) && nullable(judged.thinking) &&
        workerCost(judged.usd) && count(judged.at) && typeof judged.outdated === 'boolean'))) return false;
    if (result.finishedTasks !== undefined && (!record(result.finishedTasks) ||
      !Object.entries(result.finishedTasks).every(([key, done]) => id(Number(key)) && String(Number(key)) === key &&
        exact(done, ['run','reason','model','thinking','usd','verdicts','checked','sent','session','followUps','next','prs']) &&
        str(done.run, 128) && str(done.reason, 1000) && nullable(done.model) && nullable(done.thinking) && workerCost(done.usd) && count(done.verdicts) && typeof done.checked === 'boolean' &&
        Array.isArray(done.prs) && done.prs.every(mergedPR) && Array.isArray(done.sent) && done.sent.every(sent => exact(sent, ['at','reason']) && count(sent.at) && str(sent.reason, 1000)) &&
        ['open','busy','closed','gone'].includes(String(done.session)) &&
        [done.followUps, done.next].every(tasks => list(tasks, outcomeTask))))) return false;
    if (result.questions !== undefined && (!record(result.questions) || !Object.entries(result.questions).every(([key, asked]) => id(Number(key)) && String(Number(key)) === key &&
      shaped(asked, { run: v => str(v, 128), session: v => ['open','busy','closed','gone'].includes(String(v)), resume: maybe(session), sent: maybe(v => v === true) })))) return false;
    if (result.followUps !== undefined && (!record(result.followUps) || !Object.entries(result.followUps).every(([key, tasks]) => id(Number(key)) && String(Number(key)) === key && list(tasks, outcomeTask)))) return false;
    if (result.accepted !== undefined && (!record(result.accepted) || !Object.entries(result.accepted).every(([key, answers]) => id(Number(key)) && String(Number(key)) === key && list(answers, answer => shaped(answer, { at: count, ...acceptedAnswer }))))) return false;
    if (result.advised !== undefined && (!record(result.advised) || !Object.entries(result.advised).every(([key, run]) => id(Number(key)) && String(Number(key)) === key && str(run, 128)))) return false;
    if (result.worthKnowing !== undefined && (!record(result.worthKnowing) || !Object.entries(result.worthKnowing).every(([key, lines]) => id(Number(key)) && String(Number(key)) === key && list(lines, line => str(line))))) return false;
    if (result.suggested !== undefined && (!record(result.suggested) || !Object.entries(result.suggested).every(([key, tasks]) => id(Number(key)) && String(Number(key)) === key && list(tasks, task =>
      shaped(task, { id, title: v => str(v), text: v => typeof v === 'string', important: v => typeof v === 'boolean', ticked: v => typeof v === 'boolean', linked: maybe(v => v === true) }))))) return false;
    if (result.suggestedFiles !== undefined && (!record(result.suggestedFiles) || !Object.entries(result.suggestedFiles).every(([key, files]) => id(Number(key)) && String(Number(key)) === key && list(files, file =>
      shaped(file, { name: v => str(v), path: v => str(v), problem: maybe(v => str(v)) }))))) return false;
    return Array.isArray(result.tags) && result.tags.every(tag => record(tag) && str(tag.name,256) && nullable(tag.folder) && (tag.available === undefined || typeof tag.available === 'boolean')) && record(result.config) && typeof result.config.maxVisibleNotes === 'number' && Number.isSafeInteger(result.config.maxVisibleNotes) && result.config.maxVisibleNotes > 0 && typeof result.config.markdownPreview === 'boolean';
  }
  if (typeof result.changed !== 'boolean' || (result.id !== undefined && !id(result.id)) || (result.tag !== undefined && !str(result.tag,256))) return false;
  if (Object.hasOwn(result, 'revision') && !revision(result.revision)) return false;
  if (result.agentEvent !== undefined && !(typeof result.agentEvent === 'number' && Number.isSafeInteger(result.agentEvent) && result.agentEvent >= 0)) return false;
  if (operation === 'transition' && result.created !== undefined && !list(result.created, id)) return false;
  if (operation === 'judge') return (result.worthKnowing === undefined || list(result.worthKnowing, line => str(line))) && (result.followUps === undefined || list(result.followUps, task => shaped(task, { id, title: v => str(v), ticked: v => typeof v === 'boolean' }))) && (result.failure === undefined || str(result.failure)) && (result.retryAt === undefined || count(result.retryAt));
  if (operation === 'judge_merge') return result.changed ? result.merged === true && (result.commit === undefined || str(result.commit, 64)) : str(result.refused ?? result.waits);
  if (operation === 'judge_done') return id(result.id) && (result.problem === undefined || str(result.problem)) && (result.created === undefined || list(result.created, id)) && (result.early === undefined || result.early === true) &&
    (result.next === undefined || Array.isArray(result.next) && result.next.every(task => exact(task, ['id','created_at']) && id(task.id) && str(task.created_at, 128)));
  if (operation === 'request_changes') return id(result.id) && ['open','closed','gone'].includes(String(result.session)) && (result.answer === undefined || result.answer === true) && (result.resumed === undefined || session(result.resumed));
  if (operation === 'save_chain') return exact(result, ['changed','chain']) && id(result.chain);
  if (operation === 'chain_start') return result.changed ? id(result.id) && (result.error === undefined || str(result.error)) : result.id === undefined;
  // The editor needs the event to keep its own field edit from showing as unread.
  if (operation === 'agent') return id(result.id) && typeof result.revision === 'string' && typeof result.agentEvent === 'number';
  if (operation === 'add' && result.ids !== undefined && !(Array.isArray(result.ids) && [...result.ids].every(id) && result.ids[0] === result.id)) return false;
  if (operation === 'add' || operation === 'duplicate') return result.changed && id(result.id);
  if (operation === 'duplicate_open') return id(result.id) && (!result.changed || typeof result.revision === 'string');
  return operation !== 'create_tag' || (typeof result.tag === 'string' && result.tag.length > 0);
}
