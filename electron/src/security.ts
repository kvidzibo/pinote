import { CUSTOM_ACTION_LIMITS, customActionId, customActionProblem, SETTINGS_TABS, TASK_ACTION_IDS, TASK_ACTION_STATES, TEMPLATE_LIMITS, TOOLBAR_ITEMS, TOOLBAR_LABELLED, TOOLBAR_REQUIRED, taskActionIds, templateProblem, validKittyStartPrompt, validKittyTabTitle, validTagBaseFolder } from './protocol.ts';
import type { CustomAction, Template } from './protocol.ts';
import { fieldTypes } from '../../pi/field-values.ts';
import type { MenuRequest, Operation, PreviewData, PreviewRequest, UIState, WindowStartup } from './protocol.ts';

export const MAX_STATE_PAYLOAD_BYTES = 1024 * 1024;
// JSON escaping can use six bytes per warning code unit; reserve it separately from drafts.
export const MAX_STATE_FILE_BYTES = MAX_STATE_PAYLOAD_BYTES + 4096 * 6;

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v));
const id = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const str = (v: unknown, max = 16384) => typeof v === 'string' && v.length <= max;
// Task text: the backend's 32768 characters, each at most two UTF-16 units.
const taskText = (v: unknown) => str(v, 65536);
const nullable = (v: unknown) => v === null || str(v);
const count = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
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
const specs: Record<Operation, Record<string, (v: unknown) => boolean>> = {
  handshake: {}, snapshot: { view: v => ['active', 'archive', 'scheduled'].includes(String(v)) },
  add: { text: taskText, tag: nullable }, edit: { id, revision: str, text: taskText },
  transition: { id, revision: str, state: v => ['active','in_progress','done','removed','scheduled'].includes(String(v)), action: v => ['start','reset','done','rm','restore'].includes(String(v)) },
  tag: { id, revision: str, tag: nullable }, agent: { id, revision: str, fields: v => agentFields(v, true) }, schedule: { id, revision: str, when: str },
  create_tag: { name: str, folder: nullable, folderIfNew: v => v === undefined || nullable(v), id: v => v === undefined || id(v), revision: v => v === undefined || str(v) },
  rename_tag: { name: str, newName: str }, delete_tag: { name: str, archive: v => v === undefined || typeof v === 'boolean' }, tag_folder: { name: str, folder: nullable },
  completions: { ids: v => Array.isArray(v) && v.length <= 1000 && v.every(id) },
  kitty: { id, revision: str, directory: str, tabTitle: v => v === undefined || typeof v === 'string' && validKittyTabTitle(v),
    prompt: v => v === undefined || typeof v === 'string' && validKittyStartPrompt(v),
    command: v => command(v), handoff: v => typeof v === 'boolean' },
  action_command: { id, revision: str, directory: str, command: v => command(v), handoff: v => typeof v === 'boolean',
    prompt: v => v === undefined || typeof v === 'string' && validKittyStartPrompt(v) },
  image_add: { data: v => base64(v) }, image: { hash: imageHash },
  image_prune: { keep: v => Array.isArray(v) && v.length <= 10000 && v.every(imageHash) }, stats: {},
  // The backend's own limits; a text it would not save is refused there per task, not here for the whole sync.
  phone_sync: { link: v => v === null || str(v, 64), last: count, tasks: v => Array.isArray(v) && v.length <= 20000 && [...v].every(task => exact(task, ['id', 'pc', 'text', 'tag', 'state']) &&
    id(task.id) && (task.pc === null || id(task.pc)) && typeof task.text === 'string' && (task.tag === null || typeof task.tag === 'string') && ['open', 'in_progress', 'done', 'deleted'].includes(String(task.state))) },
};
export function validParams(op: unknown, value: unknown): op is Operation {
  if (typeof op !== 'string' || !Object.hasOwn(specs, op) || !record(value)) return false;
  const spec = specs[op as Operation];
  return Object.keys(value).every(k => Object.hasOwn(spec, k)) && Object.entries(spec).every(([k, check]) => check(value[k]));
}
export function validMenuRequest(value: unknown): value is MenuRequest {
  if (!record(value) || !['x', 'y'].every(k => typeof value[k] === 'number' && Number.isSafeInteger(value[k]) && value[k] >= 0 && value[k] <= 100000)) return false;
  return value.kind === 'app' && Object.keys(value).every(k => ['kind', 'x', 'y'].includes(k));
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
const fieldOptions = (v: unknown) => Array.isArray(v) && v.length <= 64 && [...v].every(option => record(option) && Object.keys(option).every(k => ['value', 'label'].includes(k)) &&
  str(option.value, 1024) && (option.label === undefined || str(option.label, 256)));
export function validPreviewData(value: unknown): value is PreviewData {
  return record(value) && Object.keys(value).every(k => ['task','markdown','unread','fields'].includes(k)) &&
    validTask(value.task) && typeof value.markdown === 'boolean' && typeof value.unread === 'boolean' &&
    (value.fields === undefined || Array.isArray(value.fields) && value.fields.length <= 128 && [...value.fields].every(field => record(field) &&
      Object.keys(field).every(k => ['name', 'type', 'link', 'format', 'options', 'icon'].includes(k)) && str(field.name, 256) && (fieldTypes as readonly unknown[]).includes(field.type) && typeof field.link === 'boolean' && str(field.format, 4096) &&
      (field.options === undefined || fieldOptions(field.options)) && (field.icon === undefined || str(field.icon, 64)))) &&
    Buffer.byteLength(JSON.stringify(value)) <= MAX_STATE_PAYLOAD_BYTES;
}
export function validPreviewRequest(value: unknown): value is PreviewRequest {
  return record(value) && Object.keys(value).every(k => ['token','data','point'].includes(k)) &&
    id(value.token) && validPreviewData(value.data) && record(value.point) && Object.keys(value.point).every(k => ['x','y'].includes(k)) &&
    validMenuRequest({ ...value.point, kind: 'app' });
}
export const mutating = (op: string) => !['handshake','snapshot','completions','image','stats','action_command'].includes(op);
export function validCustomActions(value: unknown): value is CustomAction[] {
  return Array.isArray(value) && value.length <= CUSTOM_ACTION_LIMITS.count && [...value].every((action, index) => Object.hasOwn(value, index) &&
    exact(action, ['id','name','icon','command','mode','start','handoff', ...(record(action) ? ['prompt', 'tags'].filter(key => Object.hasOwn(action, key)) : [])])) && customActionProblem(value as CustomAction[]) === undefined;
}
// `custom` actions may be placed like the built-in ones, but a saved order need not list them.
function validTaskActionPreferences(value: unknown, builtin: readonly string[], legacy: boolean, custom: readonly string[] = []): boolean {
  const ids = [...builtin, ...custom];
  const action = (v: unknown) => typeof v === 'string' && ids.includes(v);
  const uniqueList = (v: unknown, allowed: readonly string[]): v is string[] => Array.isArray(v) && v.length <= allowed.length &&
    [...v].every((entry, index) => Object.hasOwn(v, index) && typeof entry === 'string' && allowed.includes(entry)) && new Set(v).size === v.length;
  if (!record(value) || Object.keys(value).length !== 3 || !['order','hidden',legacy ? 'primary' : 'row'].every(k => Object.hasOwn(value, k))) return false;
  // An order saved before Export existed lacks only it.
  const order = value.order;
  if (!uniqueList(order, ids) || !builtin.every(id => id === 'export' || order.includes(id)) || !uniqueList(value.hidden, ids)) return false;
  return legacy ? action(value.primary) : uniqueList(value.row, [...ids, 'task-tag', 'task-text', 'actions']) &&
    value.row.includes('task-tag') && value.row.includes('task-text');
}
function validTaskActions(value: unknown, custom: readonly string[]): boolean {
  if (!record(value)) return false;
  if (Object.hasOwn(value, 'order')) return validTaskActionPreferences(value, TASK_ACTION_IDS.filter(id => id !== 'preview' && id !== 'export'), true);
  const active = value.active;
  const legacy = record(active) && Object.hasOwn(active, 'primary');
  return Object.keys(value).length === TASK_ACTION_STATES.length && TASK_ACTION_STATES.every(state =>
    Object.hasOwn(value, state) && validTaskActionPreferences(value[state], taskActionIds(state).filter(id => !legacy || id !== 'preview' && id !== 'export'), legacy, legacy ? [] : custom));
}
// A saved order may lack items added since; Settings is never missing or hidden.
function validToolbar(value: unknown): boolean {
  const list = (v: unknown, allowed: readonly string[]): v is string[] => Array.isArray(v) && v.length <= allowed.length &&
    [...v].every((entry, index) => Object.hasOwn(v, index) && typeof entry === 'string' && allowed.includes(entry)) && new Set(v).size === v.length;
  return exact(value, ['order', 'hidden', 'compact']) && list(value.order, TOOLBAR_ITEMS) && value.order.includes('settings') &&
    list(value.hidden, TOOLBAR_ITEMS.filter(id => !TOOLBAR_REQUIRED.includes(id))) && list(value.compact, TOOLBAR_LABELLED);
}
export function validState(value: unknown): value is UIState {
  if (!record(value) || Object.keys(value).some(k => !['draft','filters','read','edits','warning','taskActions','creationTag','creationFields','collapsed','scroll','composerStartAsMarkdown','composerAtTop','autosave','kittyTabTitle','kittyStartPrompt','tagBaseFolder','exportFolder','settingsTab','templates','customActions','toolbar'].includes(k))) return false;
  if (Object.hasOwn(value, 'customActions') && !validCustomActions(value.customActions)) return false;
  if (Object.hasOwn(value, 'creationTag') && value.creationTag !== null && (typeof value.creationTag !== 'string' || !str(value.creationTag, 256) || !value.creationTag.length)) return false;
  const creationFields = value.creationFields;
  if (Object.hasOwn(value, 'creationFields') && (!record(creationFields) || Object.keys(creationFields).length > 64 ||
    !Object.entries(creationFields).every(([name, picked]) => str(name, 256) && str(picked, 1024)))) return false;
  if (Object.hasOwn(value, 'collapsed') && typeof value.collapsed !== 'boolean') return false;
  if (Object.hasOwn(value, 'composerStartAsMarkdown') && typeof value.composerStartAsMarkdown !== 'boolean') return false;
  if (Object.hasOwn(value, 'composerAtTop') && typeof value.composerAtTop !== 'boolean') return false;
  if (Object.hasOwn(value, 'autosave') && typeof value.autosave !== 'boolean') return false;
  if (Object.hasOwn(value, 'kittyTabTitle') && (typeof value.kittyTabTitle !== 'string' || !validKittyTabTitle(value.kittyTabTitle))) return false;
  if (Object.hasOwn(value, 'kittyStartPrompt') && (typeof value.kittyStartPrompt !== 'string' || !validKittyStartPrompt(value.kittyStartPrompt))) return false;
  if (Object.hasOwn(value, 'tagBaseFolder') && (typeof value.tagBaseFolder !== 'string' || !validTagBaseFolder(value.tagBaseFolder))) return false;
  if (Object.hasOwn(value, 'exportFolder') && (typeof value.exportFolder !== 'string' || !validTagBaseFolder(value.exportFolder))) return false;
  if (Object.hasOwn(value, 'settingsTab') && !(SETTINGS_TABS as readonly unknown[]).includes(value.settingsTab)) return false;
  const templates = value.templates;
  if (Object.hasOwn(value, 'templates') && (!Array.isArray(templates) || templates.length > TEMPLATE_LIMITS.count ||
    ![...templates].every((t, index) => Object.hasOwn(templates, index) && exact(t, ['name','text']) && str(t.name, 1024) && str(t.text, 65536)) || templateProblem(templates as Template[]) !== undefined)) return false;
  const scroll = value.scroll;
  if (Object.hasOwn(value, 'scroll') && (!record(scroll) || Object.keys(scroll).length !== 2 ||
    !['ordinary','pinned'].every(k => typeof scroll[k] === 'number' && Number.isFinite(scroll[k]) && scroll[k] >= 0 && scroll[k] <= 100000000))) return false;
  if (Object.hasOwn(value, 'taskActions') && !validTaskActions(value.taskActions, ((value.customActions ?? []) as CustomAction[]).map(customActionId))) return false;
  if (Object.hasOwn(value, 'toolbar') && !validToolbar(value.toolbar)) return false;
  if (!str(value.draft, 65536) || !str(value.warning, 4096)) return false;
  if (value.filters !== null && (!Array.isArray(value.filters) || value.filters.length > 10000 || !value.filters.every(v => str(v, 256)))) return false;
  if (!record(value.read) || !Object.entries(value.read).every(([k,v]) => /^[1-9]\d*$/.test(k) && Number.isSafeInteger(Number(k)) && typeof v === 'number' && Number.isSafeInteger(v) && v >= 0)) return false;
  return record(value.edits) && Object.keys(value.edits).length <= 1000 && Object.entries(value.edits).every(([k,v]) => /^[1-9]\d*$/.test(k) && Number.isSafeInteger(Number(k)) && record(v) && Object.keys(v).every(x => ['text','revision','pendingTag','pendingTagFolder','pendingTagFolderIfNew','fields'].includes(x)) && (!Object.hasOwn(v, 'fields') || agentFields(v.fields)) && str(v.text,65536) && str(v.revision,128) && (!Object.hasOwn(v, 'pendingTag') || v.pendingTag === null || str(v.pendingTag,256)) && (!Object.hasOwn(v, 'pendingTagFolder') || typeof v.pendingTag === 'string' && (v.pendingTagFolder === null || str(v.pendingTagFolder))) && (!Object.hasOwn(v, 'pendingTagFolderIfNew') || typeof v.pendingTag === 'string' && str(v.pendingTagFolderIfNew))) && Buffer.byteLength(JSON.stringify({ ...value, warning: '' })) <= MAX_STATE_PAYLOAD_BYTES;
}
export function safeLink(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 8192 || /[\x00-\x20\x7f]/.test(value)) return false;
  try { return ['https:', 'http:', 'mailto:'].includes(new URL(value).protocol); } catch { return false; }
}
function validTask(value: unknown): boolean {
  if (!record(value) || !id(value.id) || !taskText(value.text) || !['active','in_progress','scheduled','done','removed'].includes(String(value.state))) return false;
  if (!str(value.created_at,128) || !str(value.updated_at,128) || !value.updated_at || !nullable(value.tag)) return false;
  if (!['remind_at','reminder_due_at','archived_at'].every(k => nullable(value[k]))) return false;
  if (!Array.isArray(value.pi_sessions) ||
    ![...value.pi_sessions].every(session => str(session,256) && /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(session as string))) return false;
  return typeof value.agent_event_id === 'number' && Number.isSafeInteger(value.agent_event_id) && value.agent_event_id >= 0 && record(value.agent_notes) && Object.entries(value.agent_notes).every(([k,v]) => str(k,256) && fieldValue(v));
}
const oneOf = (...values: string[]) => (v: unknown) => values.includes(String(v));
// A task named in a sync report, with the members particular to its list.
const reported = (v: unknown, more: Record<string, (v: unknown) => boolean> = {}) => exact(v, ['id', 'text', ...Object.keys(more)]) && id(v.id) && taskText(v.text) && Object.entries(more).every(([k, check]) => check(v[k]));
const PHONE_REPORT: Record<string, (v: unknown) => boolean> = {
  tags: v => str(v, 256), conflicts: v => reported(v, { copy: id, copyText: taskText }), added: v => reported(v), sent: v => reported(v),
  changes: v => reported(v, { what: oneOf('text', 'tag', 'state'), by: oneOf('phone', 'computer'), state: oneOf('open', 'in_progress', 'done', 'deleted') }),
  removed: v => reported(v, { revision: v => str(v, 128) && !!v }), refused: v => exact(v, ['text', 'error']) && str(v.text, 400) && str(v.error, 500),
};
export function validEnvelope(operation: Operation, value: unknown): boolean {
  if (!record(value) || value.protocol !== 1 || typeof value.ok !== 'boolean') return false;
  if (!value.ok) return record(value.error) && ['invalid','conflict','busy','internal','unknown'].includes(String(value.error.code)) && str(value.error.message,16384);
  const result = value.result;
  if (operation === 'completions') return Array.isArray(result) && result.every(id);
  if (!record(result)) return false;
  if (operation === 'image') return result.found === false ? Object.keys(result).length === 1 : result.found === true && imageMime(result.mime) && base64(result.data);
  if (operation === 'image_add') return typeof result.changed === 'boolean' && imageHash(result.hash) && imageMime(result.mime) && [result.width, result.height].every(n => typeof n === 'number' && Number.isSafeInteger(n) && n > 0);
  if (operation === 'image_prune') return typeof result.changed === 'boolean' && Array.isArray(result.removed) && result.removed.every(imageHash);
  // The reply is the phone's to read; the report is shown here.
  if (operation === 'phone_sync') return exact(result, ['reply', 'report']) && record(result.reply) && (result.report === null ||
    exact(result.report, Object.keys(PHONE_REPORT)) && Object.entries(PHONE_REPORT).every(([k, check]) => { const list = (result.report as Record<string, unknown>)[k]; return Array.isArray(list) && [...list].every(check); }));
  if (operation === 'handshake') return result.protocol === 1 && str(result.version,128) && absolute(result.database);
  if (operation === 'stats') {
    const { database, log, tasks, images } = result;
    return exact(result, ['database','log','tasks','images','events']) && count(result.events) &&
      exact(database, ['path','bytes','modified']) && absolute(database.path) && count(database.bytes) && str(database.modified,128) && !Number.isNaN(Date.parse(database.modified as string)) &&
      exact(log, ['path','bytes']) && absolute(log.path) && (log.bytes === null || count(log.bytes)) &&
      exact(tasks, ['active','in_progress','scheduled','done','removed']) && Object.values(tasks).every(count) && exact(images, ['count','bytes']) && count(images.count) && count(images.bytes);
  }
  if (operation === 'action_command' && !(Array.isArray(result.command) && result.command.length > 0 && result.command.length <= CUSTOM_ACTION_LIMITS.arguments && result.command.every(part => str(part, 131072)) && absolute(result.directory) && (result.launch === undefined || str(result.launch, 65536)))) return false;
  if (operation === 'snapshot') {
    return Array.isArray(result.notes) && result.notes.every(validTask) && Array.isArray(result.tags) && result.tags.every(tag => record(tag) && str(tag.name,256) && nullable(tag.folder) && (tag.available === undefined || typeof tag.available === 'boolean')) && record(result.config) && typeof result.config.maxVisibleNotes === 'number' && Number.isSafeInteger(result.config.maxVisibleNotes) && result.config.maxVisibleNotes > 0 && typeof result.config.markdownPreview === 'boolean';
  }
  if (typeof result.changed !== 'boolean' || (result.id !== undefined && !id(result.id)) || (result.tag !== undefined && !str(result.tag,256))) return false;
  if (Object.hasOwn(result, 'revision') && (typeof result.revision !== 'string' || !str(result.revision,128) || !result.revision || /[\p{C}\p{Z}]/u.test(result.revision.replaceAll(' ', '')))) return false;
  if (result.agentEvent !== undefined && !(typeof result.agentEvent === 'number' && Number.isSafeInteger(result.agentEvent) && result.agentEvent >= 0)) return false;
  // The editor needs the event to keep its own field edit from showing as unread.
  if (operation === 'agent') return id(result.id) && typeof result.revision === 'string' && typeof result.agentEvent === 'number';
  if (operation === 'add') return result.changed && id(result.id);
  return operation !== 'create_tag' || (typeof result.tag === 'string' && result.tag.length > 0);
}
