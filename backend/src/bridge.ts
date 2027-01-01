import { statSync } from 'node:fs';
import { dirname } from 'node:path';
import { LocalStore } from '../../pi/extension/local-store.ts';
import { accountUsage, claudeUsage } from './usage.ts';
import { commandHistory } from './command-history.ts';
import { Store, NoteError, type Note, type PhoneTransfer, type Deferral } from './store.ts';
import { validate_tag, validate_text, validate_folder, validate_new_folder, validateAgentPatch, type AgentNotes, type AgentValue } from './compat.ts';
import { caseFold } from 'unicode-case-folding';
import { parse_reminder_time } from './reminders.ts';
import { timestamp } from './time.ts';
import { startTimings } from './timings.ts';
import { VERSION, MAX_REQUEST, discoverPaths, resolvePath, withDisplayLock, BusyError, jsonStringify, configureLogging, log, checkCancelled, checkProfileIdentity, checkedEnv, type Paths } from './runtime.ts';
import { GuiConfig, ConfigError, guiConfigPath } from './config.ts';
import { decodeImage, imageInfo, validImageHash } from './images.ts';
import { ReminderModel } from './model.ts';
import { completeJudged, judgeTask, mergeJudged, type DoneRequest, type JudgeProgress, type JudgeRequest, type MergeRequest } from './judge-task.ts';
import { judgeDetails, judgeLog } from './judge-log.ts';
import { summarize } from './task-summary.ts';
import { ModelError } from './ask-model.ts';
import { validLaunchModel, validLaunchThinking } from './launch.ts';
import { changesMessage } from '../../pi/extension/changes-message.ts';
import { validStartCommand } from '../../pi/config-path.js';
import { start_in_kitty, open_in_kitty, focus_task_in_kitty, expand_command, launch_request, validate_directory, kittyAddressEnv, UncertainLaunch, tab_title, validate_tab_title, validate_start_prompt, DEFAULT_START_PROMPT, start_manager_in_kitty, focus_manager_in_kitty, start_alerts_in_kitty, focus_pid_in_kitty } from './kitty.ts';
export const PROTOCOL = 1, MAX_ID = 9007199254740991;
export class BridgeError extends Error { readonly code: string; readonly reason?: string; constructor(code: string, message: string, reason?: string) { super(message); this.code = code; this.reason = reason; } }
const invalid = (): never => { throw new BridgeError('invalid', 'Invalid bridge request.'); };
const conflict = (): never => { throw new BridgeError('conflict', 'This task changed elsewhere. Refresh before trying again.'); };
export const safe_id = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
const sources: Record<string, string[]> = { start: ['active'], reset: ['in_progress'], done: ['active', 'in_progress'], rm: ['active', 'in_progress'], restore: ['done', 'removed', 'scheduled'] };
const fields: Record<string, string[]> = { handshake: [], snapshot: ['view'], add: ['text', 'tag'], agent_action: ['id', 'revision', 'action'], pr_review: ['id', 'revision', 'database', 'merged'], duplicate: ['id', 'revision'], duplicate_open: ['id', 'revision', 'keepFields'], focus_kitty: ['id'], alert_session: ['action'], edit: ['id', 'revision', 'text'], checkpoint: ['id', 'revision'], transition: ['id', 'revision', 'state', 'action'], tag: ['id', 'revision', 'tag'], agent: ['id', 'revision', 'fields'], schedule: ['id', 'revision', 'when'], create_tag: ['name', 'folder'], rename_tag: ['name', 'newName'], tag_usage: ['name'], delete_tag: ['name'], tag_folder: ['name', 'folder'], completions: ['ids'], command_history: [], judge_log: [], judge_try: ['try'], claude_usage: [], codex_usage: [], template_uses: ['tag', 'texts'], kitty: ['id', 'revision', 'directory', 'command', 'handoff'], action_command: ['id', 'revision', 'directory', 'command', 'handoff'], image_add: ['data'], image: ['hash'], image_prune: ['keep'], stats: [], summarize: ['id', 'model'], judge: ['id', 'revision', 'run', 'content', 'model', 'prs'], judge_merge: ['id', 'revision', 'run', 'url', 'head'], judge_done: ['id', 'revision', 'run', 'merged'], judge_check: ['id', 'run', 'checked'], judge_tick: ['id', 'run', 'suggestion', 'ticked'], request_changes: ['id', 'revision', 'run', 'message', 'command'], manager: ['action'], phone_transfer: ['batch', 'tasks'], save_chain: ['steps'], remove_chain: ['chain'], chain_start: ['database', 'later', 'command', 'handoff'] };
const judgedPR = (v: any) => isObject(v) && exact(v, ['url', 'state', ...['checks', 'head'].filter(key => Object.hasOwn(v, key))]) && wellFormed(v.url) && v.url.length <= 2048 &&
  ['open', 'merged', 'closed'].includes(v.state) && ['passed', 'none', undefined].includes(v.checks) && (v.checks !== undefined) === (v.state === 'open') && (v.head === undefined || /^[0-9a-f]{40,64}$/.test(v.head));
const mergedPR = (v: any) => isObject(v) && exact(v, ['url', ...['merge', 'checks'].filter(key => Object.hasOwn(v, key))]) && wellFormed(v.url) && v.url.length <= 2048 &&
  (v.merge === undefined || typeof v.merge === 'string' && /^[0-9a-f]{40,64}$/.test(v.merge)) && ['passed', 'none', 'failed', 'pending', undefined].includes(v.checks);
const MAX_PHONE_TASKS = 20000;
const phoneTask = (v: any) => isObject(v) && exact(v, ['id', 'text', 'tag', 'state']) && safe_id(v.id) && wellFormed(v.text) &&
  (v.tag === null || wellFormed(v.tag)) && ['open', 'in_progress', 'done'].includes(v.state);
// A bounded recursive-descent decoder retains numeric token types and rejects duplicate
// keys before JSON.parse could silently erase either distinction.
export function decode(data: Uint8Array): unknown {
  if (data.byteLength > MAX_REQUEST) invalid();
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data); } catch { return invalid(); }
  let i = 0;
  const ws = () => { while (/[\x20\t\r\n]/.test(text[i] ?? '\0')) i++; };
  const string = (): string => {
    const start = i++; let escaped = false;
    while (i < text.length) {
      const c = text[i++];
      if (!escaped && c === '"') { try { return JSON.parse(text.slice(start, i)); } catch { return invalid(); } }
      if (!escaped && c === '\\') escaped = true; else escaped = false;
    }
    return invalid();
  };
  const value = (depth: number): any => {
    if (depth > 16) invalid(); ws();
    const c = text[i];
    if (c === '"') return string();
    if (c === '{' || c === '[') {
      i++; ws(); const object = c === '{'; const out: any = object ? Object.create(null) : [];
      const end = object ? '}' : ']'; if (text[i] === end) { i++; return out; }
      while (true) {
        ws(); let key = '';
        if (object) { if (text[i] !== '"') invalid(); key = string(); ws(); if (text[i++] !== ':' || Object.hasOwn(out, key)) invalid(); }
        const item = value(depth + 1); if (object) out[key] = item; else out.push(item);
        ws(); if (text[i] === end) { i++; return out; } if (text[i++] !== ',') invalid();
      }
    }
    for (const [token, result] of [['true', true], ['false', false], ['null', null]] as const) if (text.startsWith(token, i)) { i += token.length; return result; }
    const match = /^-?(?:0|[1-9][0-9]*)/.exec(text.slice(i));
    if (!match) return invalid(); i += match[0].length;
    if (/[.eE]/.test(text[i] ?? '\0')) invalid();
    const integer = BigInt(match[0]);
    return integer <= BigInt(MAX_ID) && integer >= -BigInt(MAX_ID) ? Number(integer) : integer;
  };
  const result = value(0); ws(); if (i !== text.length) invalid(); return result;
}
const isObject = (v: any): v is Record<string, any> => v !== null && typeof v === 'object' && !Array.isArray(v);
const exact = (v: Record<string, any>, keys: string[]) => Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
export function validate(request: any): [string, Record<string, any>] {
  if (!isObject(request) || !exact(request, ['protocol', 'operation', 'params']) || request.protocol !== 1) invalid();
  const op = request.operation, p = request.params;
  if (typeof op !== 'string' || !Object.hasOwn(fields, op) || !isObject(p)) invalid();
  if (op === 'phone_transfer') {
    const attachments = Object.hasOwn(p, 'images');
    if (attachments && (!isObject(p.images) || !Object.entries(p.images).every(([hash,data]) => validImageHash(hash) && (data === null || typeof data === 'string')))) invalid();
    if (!exact(p, attachments ? [...fields[op], 'images'] : fields[op]) || !wellFormed(p.batch) || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(p.batch) ||
      !Array.isArray(p.tasks) || !p.tasks.length || p.tasks.length > MAX_PHONE_TASKS || !p.tasks.every(phoneTask) ||
      new Set(p.tasks.map((task: any) => task.id)).size !== p.tasks.length) invalid();
    return [op, p];
  }
  let allowed = fields[op];
  if ((op === 'edit' || op === 'agent') && Object.hasOwn(p, 'autosave')) allowed = [...allowed, 'autosave'];
  if ((op === 'claude_usage' || op === 'codex_usage') && Object.hasOwn(p, 'minutes')) allowed = [...allowed, 'minutes'];
  if (op === 'create_tag' && (Object.hasOwn(p, 'id') || Object.hasOwn(p, 'revision'))) allowed = [...allowed, 'id', 'revision'];
  if (op === 'add' && Object.hasOwn(p, 'tags')) allowed = ['text', 'tags', ...(Object.hasOwn(p, 'link') ? ['link'] : [])];
  if (op === 'add' && Object.hasOwn(p, 'assign')) allowed = [...allowed, 'assign'];
  if (op === 'agent_action') {
    if (p.action === 'reply' || p.action === 'changes') allowed = [...allowed, 'message'];
    else if (!['assign', 'unassign', 'requeue', 'force_done', 'accept', 'undo_accept'].includes(p.action)) invalid();
  }
  if ((op === 'transition' && p.action === 'done' || op === 'agent_action' && p.action === 'accept') && Object.hasOwn(p, 'closePi')) allowed = [...allowed, 'closePi'];
  if ((op === 'summarize' || op === 'judge') && Object.hasOwn(p, 'launchThinking')) allowed = [...allowed, 'launchThinking'];
  // An older Electron sends the last two. Agents save no follow-up tasks by themselves now.
  if (op === 'judge') allowed = [...allowed, ...['merges', 'length', 'links', 'followUps', 'acceptsTasks'].filter(key => Object.hasOwn(p, key))];
  if (op === 'judge_try' && Object.hasOwn(p, 'tasks')) allowed = [...allowed, 'tasks'];
  if (op === 'judge_done') allowed = [...allowed, ...['prs', 'review'].filter(key => Object.hasOwn(p, key))];
  if (op === 'request_changes') allowed = [...allowed, ...['tabTitle', 'piLaunch', 'launchModel', 'launchThinking'].filter(key => Object.hasOwn(p, key))];
  if (op === 'alert_session') allowed = [...allowed, ...['pid', 'session', 'launchModel', 'launchThinking', 'tabTitle'].filter(key => Object.hasOwn(p, key))];
  if (op === 'kitty') allowed = [...allowed, ...['tabTitle', 'live', 'startCommand', 'ownStartCommand', 'resume', 'background'].filter(key => Object.hasOwn(p, key))];
  if (op === 'save_chain' && Object.hasOwn(p, 'chain')) allowed = [...allowed, 'chain'];
  if ((op === 'save_chain' || op === 'remove_chain') && Object.hasOwn(p, 'chain') && Object.hasOwn(p, 'expected')) allowed = [...allowed, 'expected'];
  if (op === 'chain_start') allowed = [...allowed, ...['ids', 'tabTitle', 'startCommand', 'tags', 'own', 'ownPrompt', 'background'].filter(key => Object.hasOwn(p, key))];
  if (op === 'kitty' || op === 'action_command' || op === 'chain_start') {
    allowed = [...allowed, ...['prompt', 'piLaunch', 'launchModel', 'launchThinking'].filter(key => Object.hasOwn(p, key))];
    if (op !== 'chain_start' && Object.hasOwn(p, 'tag')) allowed = [...allowed, 'tag', 'folder'];
  }
  if (op === 'create_tag' && Object.hasOwn(p, 'folderIfNew')) allowed = [...allowed, 'folderIfNew'];
  if (op === 'delete_tag' && Object.hasOwn(p, 'archive')) allowed = [...allowed, 'archive'];
  if (!exact(p, allowed)) invalid();
  for (const [key, v] of Object.entries(p)) {
    if (key === 'try') { if (!Number.isSafeInteger(v) || v === 0) invalid(); }
    else if (key === 'id' || key === 'suggestion' || key === 'chain' || key === 'pid') { if (!safe_id(v)) invalid(); }
    else if (key === 'steps') { if (!Array.isArray(v) || v.length < 2 || !v.every(step => Array.isArray(step) && step.length && step.every(safe_id)) || v.flat().length > 1000 || new Set(v.flat()).size !== v.flat().length) invalid(); }
    else if (key === 'later') { if (!Array.isArray(v) || !v.every(deferral)) invalid(); }
    else if (key === 'startCommand') { if (!validStartCommand(v)) invalid(); }
    else if (key === 'own') { if (!Array.isArray(v) || v.length > 5000 || !v.every(ownLaunch)) invalid(); }
    else if (key === 'tags') { if (!Array.isArray(v) || v.length > 32 || !v.every(wellFormed)) invalid(); }
    else if (key === 'prs') { if (!Array.isArray(v) || v.length > 512 || !v.every(op === 'judge_done' ? mergedPR : judgedPR)) invalid(); }
    else if (key === 'merged') { if (!Array.isArray(v) || v.length > 512 || !v.every(url => wellFormed(url) && url.length <= 2048)) invalid(); }
    else if (key === 'ids') { if (!Array.isArray(v) || v.length > 1000 || !v.every(safe_id)) invalid(); }
    else if (key === 'texts') { if (!Array.isArray(v) || v.length > 100 || !v.every(wellFormed)) invalid(); }
    else if (key === 'keep') { if (!Array.isArray(v) || v.length > 10000 || !v.every(validImageHash)) invalid(); }
    else if (key === 'command') { if (!Array.isArray(v) || !v.length || v.length > 64 || !v[0] || !v.every(part => wellFormed(part) && part.length <= 4096 && !part.includes('\0'))) invalid(); }
    else if (key === 'minutes') { if (!Number.isSafeInteger(v) || Number(v) < 5 || Number(v) > 300) invalid(); }
    else if (key === 'piLaunch' || key === 'ownStartCommand' || key === 'background' || key === 'review' || key === 'merges' || key === 'links' || key === 'followUps' || key === 'acceptsTasks' || key === 'tasks' || key === 'closePi') { if (v !== true) invalid(); }
    else if (key === 'length') { if (v !== 'short' && v !== 'medium') invalid(); }
    else if (key === 'head') { if (typeof v !== 'string' || !/^[0-9a-f]{40,64}$/.test(v)) invalid(); }
    else if (key === 'model' || key === 'launchModel') { if (!validLaunchModel(v)) invalid(); }
    else if (key === 'launchThinking') { if (!validLaunchThinking(v)) invalid(); }
    else if (key === 'keepFields') { if (!Array.isArray(v) || v.length > 65 || !v.every(name => typeof name === 'string' && name.length > 0 && name.length <= 128 && Array.from(name).length <= 64 && !/[\x00-\x1f\x7f-\x9f\uD800-\uDFFF]/u.test(name))) invalid(); }
    else if (key === 'assign' || key === 'ticked' || key === 'link' || key === 'handoff' || key === 'checked' || key === 'archive' || key === 'autosave') { if (typeof v !== 'boolean') invalid(); }
    else if (v === null && op !== 'template_uses' && ['tag', 'folder', 'folderIfNew'].includes(key)) continue;
    // A null field value removes that field; labels and values are validated below.
    else if (key === 'fields') { if (!isObject(v) || Object.keys(v).length > 64 || !Object.values(v).every(value => value === null || wellFormed(value) || Array.isArray(value) && value.length <= 256 && value.every(wellFormed))) invalid(); }
    else if (typeof v !== 'string' || /[\uD800-\uDFFF]/u.test(v)) invalid();
  }
  if (Object.hasOwn(p, 'revision') && (!p.revision || Array.from(p.revision).length > 128 || /[\p{C}\p{Zl}\p{Zp}]|[^\S\x20]/u.test(p.revision) || /[\p{Zs}]/u.test(p.revision.replaceAll(' ', '')))) invalid();
  if (op === 'snapshot' && !['active', 'archive', 'scheduled'].includes(p.view)) invalid();
  if (op === 'manager' && !['status', 'start', 'stop', 'focus'].includes(p.action)) invalid();
  if (op === 'alert_session' && !(p.action === 'start' || p.action === 'focus' && safe_id(p.pid))) invalid();
  if (op === 'transition' && (!Object.hasOwn(sources, p.action) || !sources[p.action].includes(p.state))) invalid();
  // Domain validation is also read-only: malformed input must not initialize
  // logging, the display lock, or SQLite, even on a fresh profile.
  if (op === 'add' || op === 'edit') validate_text(p.text);
  if ((op === 'agent_action' || op === 'request_changes') && Object.hasOwn(p, 'message')) validate_text(p.message);
  if (op === 'image_add') imageInfo(decodeImage(p.data));
  if (op === 'image' && !validImageHash(p.hash)) invalid();
  if (Object.hasOwn(p, 'tag')) validate_tag(p.tag);
  // The queue manager would hand out every linked task at once.
  if (op === 'add' && p.link && p.assign) throw new BridgeError('invalid', 'Linked tasks cannot be assigned as they are added.');
  if (op === 'add' && p.tags && (!p.tags.length || p.tags.some((tag: string) => validate_tag(tag) === null))) invalid();
  if (op === 'agent') validateAgentPatch(...agentPatch(p.fields));
  if (['create_tag', 'rename_tag', 'tag_usage', 'delete_tag', 'tag_folder'].includes(op)) {
    if (validate_tag(p.name) === null) throw new NoteError('Tag name cannot be empty.');
    if (op === 'rename_tag' && validate_tag(p.newName) === null) throw new NoteError('Tag name cannot be empty.');
  }
  // An action's folder is a precondition, not the chosen directory: it may be offline.
  if (op === 'create_tag' || op === 'tag_folder') validate_folder(p.folder);
  if (Object.hasOwn(p, 'folderIfNew')) validate_new_folder(p.folderIfNew);
  if (op === 'kitty' || op === 'action_command') validate_directory(p.directory);
  if (Object.hasOwn(p, 'tabTitle')) validate_tab_title(p.tabTitle);
  if (Object.hasOwn(p, 'prompt')) validate_start_prompt(p.prompt);
  if (Object.hasOwn(p, 'ownPrompt')) validate_start_prompt(p.ownPrompt);
  if (Object.hasOwn(p, 'startCommand') && (!p.handoff || Object.hasOwn(p, 'live') || Object.hasOwn(p, 'prompt'))) invalid();
  if (Object.hasOwn(p, 'ownStartCommand') && !Object.hasOwn(p, 'startCommand')) invalid();
  if (Object.hasOwn(p, 'live') && (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(p.live) ||
      !p.handoff || Object.hasOwn(p, 'prompt') || p.command.length !== 1 || p.command[0] !== 'pi')) invalid();
  if (Object.hasOwn(p, 'resume') && (!p.resume || !p.handoff || ['live', 'startCommand'].some(key => Object.hasOwn(p, key)))) invalid();
  if (op === 'schedule' && parse_reminder_time(p.when) <= timestamp()) throw new NoteError('Choose a reminder time in the future.');
  return [op, p];
}
// A task's own launch options, for when a chain starts it, and the tag they were resolved for. Their shared start prompt is `ownPrompt`.
const ownLaunch = (v: any) => isObject(v) && safe_id(v.id) && typeof v.created === 'string' && wellFormed(v.created) && Object.entries(v).every(([key, value]) =>
  key === 'id' || key === 'created' || (key === 'tag' ? value === null || wellFormed(value) : key === 'piLaunch' || key === 'ownStartCommand' ? value === true
    : key === 'launchModel' ? validLaunchModel(value)
    : key === 'launchThinking' ? validLaunchThinking(value)
    : key === 'startCommand' && validStartCommand(value)));
const deferral = (v: any) => isObject(v) && exact(v, ['id', 'created', 'event']) && safe_id(v.id) && wellFormed(v.created) && (v.event === null || wellFormed(v.event));
const wellFormed = (value: unknown) => typeof value === 'string' && !/[\uD800-\uDFFF]/u.test(value);
const agentPatch = (fields: Record<string, AgentValue | null>): [AgentNotes, string[]] => {
  const entries = Object.entries(fields);
  return [Object.fromEntries(entries.filter(([, v]) => v !== null)) as AgentNotes, entries.filter(([, v]) => v === null).map(([k]) => k)];
};
// Expand commands and prompts against the same revision without changing the stored task.
function actionNote(store: Store, p: Record<string, any>): Note {
  const [note, folder] = store.get_with_folder(BigInt(p.id));
  if (note.updated_at !== p.revision || !['active', 'in_progress'].includes(note.state)) conflict();
  if (p.handoff && !p.resume && note.agent_status !== null) throw new NoteError('Unassign this task before handing it off.');
  // Changing a tag's folder doesn't bump the task revision. Compare the saved path, not its
  // availability: the main process may have settled a native pick while the path was offline.
  if (Object.hasOwn(p, 'tag') && (note.tag !== p.tag || folder !== p.folder)) conflict();
  return note;
}

// Starts one ready chained task, of the named ones if there are any: it is in progress before Kitty opens, so no other request can start it again.
// A definite failure returns it to not started with the reason; an uncertain launch leaves it in progress.
async function startChained(store: Store, p: Record<string, any>) {
  const note = store.ready_task(p.later as Deferral[], p.ids?.map(BigInt));
  if (!note) return { changed: false };
  const [, folder] = store.get_with_folder(note.id);
  try {
    if (p.tags && (note.tag === null || !p.tags.includes(note.tag))) throw new NoteError('Start in Kitty is not available for its tag.');
    if (!folder) throw new NoteError('Its tag has no folder.');
    let directory: string;
    try { directory = validate_directory(folder); } catch { throw new NoteError('Its tag folder is unavailable.'); }
    const own = p.own?.find((entry: any) => entry.id === Number(note.id) && entry.created === note.created_at);
    if (own && Object.hasOwn(own, 'tag') && own.tag !== note.tag) conflict();
    if (store.transition_with_revision(note.id, 'start', { expected_states: new Set(['active']), expected_updated_at: note.updated_at }) === null) conflict();
    await launchTask(store.get(note.id), directory, own ? { command: p.command, tabTitle: p.tabTitle, background: p.background, ...(!own.startCommand && { prompt: p.ownPrompt }), ...own } : p, p.handoff);
    return { changed: true, id: note.id };
  } catch (error) {
    if (!(error instanceof NoteError)) throw error;
    try { store.chain_failed(note.id, error.message); }
    catch { throw new BridgeError('unknown', `Task #${note.id} did not start (${error.message}) and may still show as in progress. Check it before retrying.`); }
    return { changed: true, id: note.id, error: error.message };
  }
}

/** Reopens a task the judge completed, or goes on with one that is Agent complete, for its Pi session to take the user's text. A closed one is resumed, one that is gone gets a successor.
 * Without a session nothing changes. */
async function requestChanges(store: Store, p: Record<string, any>, database: string) {
  const id = BigInt(p.id), [, folder] = store.get_with_folder(id), found = LocalStore.finishedSession(database, p.id, p.run) ?? conflict();
  if (found.at !== undefined && !((store.completed_at([p.id]).get(p.id) ?? Infinity) <= found.at)) conflict(); // The user completed it again since.
  const { state, session, file } = found, prompt = changesMessage(p.id, p.message.replace(/\r\n?/g, '\n'));
  if (state === 'busy') throw new NoteError(`Its Pi session works on task #${found.other} now.`);
  let directory = '';
  if (state !== 'open') {
    if (!folder) throw new NoteError('Its tag has no folder.');
    try { directory = validate_directory(folder); } catch { throw new NoteError('Its tag folder is unavailable.'); }
  }
  if (state === 'gone' && !validStartCommand({ prompt })) throw new NoteError('Its Pi session is gone, and a new one takes at most 3,800 characters without control characters.');
  const uncertain = (error: unknown) => error instanceof BridgeError && error.code === 'unknown';
  let undo: (() => void) | undefined;
  await store.reopen(id, p.revision, found.at === undefined ? 'in_progress' : 'done', async note => {
    undo = LocalStore.requestChanges(database, p.id, state === 'gone' ? undefined : file, p.message, store.last_start(id));
    const { command, launchModel, launchThinking, piLaunch, tabTitle } = p;
    if (state === 'closed') await launchTask(note, directory, { command: ['pi', '--session', session!], tabTitle, resume: session }, true);
    if (state === 'gone') await launchTask(note, directory, { command, launchModel, launchThinking, piLaunch, tabTitle, startCommand: { prompt }, ownStartCommand: true }, true);
  }, uncertain).catch(error => { if (!uncertain(error)) undo?.(); throw error; });
  return { changed: true, id: p.id, session: state, ...(state === 'closed' && { resumed: session }) };
}

/** Accepts a task and has the Pi sessions that hold it close. They look for that once the task is done, so they are asked first. */
function closingPi<T>(p: Record<string, any>, database: string, accept: () => T): T {
  let asked: ReturnType<typeof LocalStore.requestClose> | undefined;
  if (p.closePi) try {
    asked = LocalStore.requestClose(database, p.id);
    log('info', `Task ${p.id} accepted: asked ${asked.sessions} Pi session(s) to close.`);
  } catch (error) { log('warning', `Pi stays open after accepting task ${p.id}: ${(error as Error).message}`); }
  try { return accept(); }
  catch (error) { try { asked?.undo(); } catch { /* The request expires. */ } throw error; }
}

async function launchTask(note: Note, directory: string, p: Record<string, any>, handoff: boolean) {
  const title = tab_title(note, p.tabTitle);
  // Expanded before anything starts: a command that cannot run for this task launches nothing.
  const command = expand_command(p.command, note, directory, p);
  try { await start_in_kitty(directory, note, title, p.prompt ?? (p.resume ? '' : DEFAULT_START_PROMPT), command, handoff, { live: p.live, startCommand: p.startCommand, ownStartCommand: p.ownStartCommand, resume: p.resume, background: p.background }); }
  catch (error) {
    // NoteError: nothing was launched. Otherwise a tab or window may exist.
    if (error instanceof NoteError) throw error;
    throw new BridgeError('unknown', `Kitty launch outcome is uncertain${error instanceof UncertainLaunch ? ` (${error.message})` : ''}. Check the tab or new window before retrying.`, error instanceof UncertainLaunch ? error.reason : '');
  }
}

// Reserve under the same display lock as Stop and CLI dispatch. A toolbar
// label describes resumable work, not whether the user stopped the manager.
type ManagerLaunch = ReturnType<LocalStore['startManager']> & { reconnect: boolean };
function reserveManager(store: Store, local: LocalStore, automatic: boolean): ManagerLaunch | undefined {
  const { reconnect } = local.managerState();
  if (automatic && !reconnect) return;
  const { state, session } = local.managerStatus(store.connection);
  if (state === 'running' || state === 'starting') throw new BridgeError('busy', 'The queue manager is already running or starting.');
  return { ...local.startManager(session), reconnect };
}

async function launchManager(paths: Paths, launch: ManagerLaunch) {
  try { await start_manager_in_kitty(launch.token, launch.session, dirname(paths.data)); }
  catch (error) {
    if (error instanceof UncertainLaunch) throw new BridgeError('unknown', 'Kitty may have opened the queue manager. Check its tab or window before retrying.');
    const local = LocalStore.open(paths.database);
    try { local?.cancelManager(launch.token, launch.reconnect); } finally { local?.close(); }
    throw error;
  }
}

async function manager(action: 'status' | 'start' | 'stop' | 'focus', paths: Paths) {
  const create = action === 'start';
  if (!create) {
    try { statSync(paths.database); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      if (action === 'focus') throw new NoteError('The queue manager is not running.');
      return { state: 'stopped', occupied: 0, max_parallel: 3, waiting: 0 };
    }
  }
  const store = new Store(paths.database, { timeout: 0.1, readOnly: !create });
  let local: LocalStore | undefined;
  try {
    local = LocalStore.open(paths.database, create);
    local?.reap('');
    const counts = store.managerCounts();
    if (action === 'start') {
      if (!local) throw new Error('Missing local database after creation.');
      const launch = await withDisplayLock(paths, false, () => reserveManager(store, local!, false));
      await launchManager(paths, launch!);
    } else if (action === 'stop' || action === 'focus') {
      const token = local?.managerState().token;
      if (action === 'focus') {
        if (!token) throw new NoteError('The queue manager is not running.');
        await focus_manager_in_kitty(token);
      } else if (token) local!.stopManager(token);
    }
    const state = local?.managerStatus(store.connection).state ?? 'stopped';
    return { state, ...counts };
  } finally { local?.close(); store.close(); }
}

/** Writes how a judgement goes to stderr, only for a caller that reads it. Never through log(): it holds what the model thinks about a conversation. */
function judgeProgress(): ((part: JudgeProgress) => void) | undefined {
  const wanted = process.env.PINOTE_PROGRESS === '1';
  delete process.env.PINOTE_PROGRESS; // Not for programs launched by the bridge.
  return wanted ? part => { process.stderr.write(`pinote-progress ${JSON.stringify(part)}\n`); } : undefined;
}
export async function dispatch(op: string, p: Record<string, any>, paths: Paths): Promise<any> {
  checkCancelled();
  if (op === 'handshake') return { version: VERSION, protocol: PROTOCOL, database: resolvePath(paths.database) };
  // Stop and the CLI's lease check + Kitty dispatch must serialize. Once
  // Stop succeeds, only already launched workers may still attach.
  if (op === 'manager') return p.action === 'stop'
    ? withDisplayLock(paths, false, () => manager('stop', paths))
    : manager(p.action, paths);
  const model = new ReminderModel(paths);
  if (op === 'snapshot') {
    const config = GuiConfig.load();
    const { notes, tags, agentRuns, starts, questions, taskRuns, unsummarized, lostSessions, liveSessions, openTasks, chains, chainFinished, workerCosts, taskCosts, workerTimes, taskChildren, generated, outdated, workerTasks, failed, verdicts, unchecked, finishedTasks, suggested, followUps } = await model.snapshot(p.view);
    if (notes.some(n => n.id < 1n || n.id > BigInt(MAX_ID) || n.agent_event_id < 0n || n.agent_event_id > BigInt(MAX_ID) ||
      n.related_task_id !== null && (n.related_task_id < 1n || n.related_task_id > BigInt(MAX_ID)))) throw new BridgeError('internal', 'Database IDs exceed the supported range.');
    return { notes, tags, agentRuns, starts, questions, taskRuns, unsummarized, lostSessions, liveSessions, openTasks, chains, chainFinished, workerCosts, taskCosts, workerTimes, taskChildren, generated, outdated, workerTasks, failed, verdicts, unchecked, finishedTasks, suggested, followUps, config: { maxVisibleNotes: config.max_visible_notes, markdownPreview: config.markdown_preview,
      // Electron 0.23 requires this field; newer releases keep the start prompt in their own settings.
      kittyStartPrompt: DEFAULT_START_PROMPT } };
  }
  if (op === 'judge') return judgeTask(paths.database, p as JudgeRequest, judgeProgress());
  if (op === 'judge_try') return judgeDetails(paths.database, p.try, p.tasks) ?? conflict();
  if (op === 'judge_log') {
    const store = new Store(paths.database, { timeout: 0.1 });
    try { return judgeLog(store, paths.database); } finally { store.close(); }
  }
  if (op === 'judge_merge') return mergeJudged(paths.database, p as MergeRequest);
  if (op === 'judge_done') return completeJudged(paths, p as DoneRequest);
  if (op === 'judge_check') return { changed: LocalStore.checkFinished(paths.database, p.id, p.run, p.checked), id: p.id };
  if (op === 'summarize') {
    try { return { changed: await summarize(paths.database, p.id, p.model, p.launchThinking) }; }
    catch (error) {
      if (!(error instanceof ModelError)) throw error;
      // Only its reason: the message can quote the conversation.
      log('warning', `Task ${p.id} not summarized by ${p.model}: ${error.reason}.`);
      throw new BridgeError('invalid', `The summary model did not answer: ${error.reason}.`, error.reason);
    }
  }
  if (op === 'completions') return [...model.completed_ids(new Set(p.ids.map((id: number) => BigInt(id))))].sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  if (op === 'focus_kitty') return { found: await focus_task_in_kitty(BigInt(p.id), paths.database) };
  if (op === 'alert_session') {
    if (p.action === 'focus') return { found: await focus_pid_in_kitty(p.pid) };
    await start_alerts_in_kitty(p, p.session, paths); return { found: true };
  }
  if (op === 'codex_usage') return accountUsage(paths, 'codex', Date.now(), p.minutes);
  if (op === 'claude_usage') return claudeUsage(paths, Date.now(), p.minutes);
  if (op === 'command_history') {
    const store = new Store(paths.database, { timeout: 0.1 });
    try { return commandHistory(store, paths.database); } finally { store.close(); }
  }
  if (op === 'template_uses') {
    const store = new Store(paths.database, { timeout: 0.1 });
    try { return store.template_uses(p.tag, p.texts); } finally { store.close(); }
  }
  if (op === 'tag_usage') {
    const store = new Store(paths.database, { timeout: 0.1 });
    try { return store.tag_usage(p.name); } finally { store.close(); }
  }
  if (op === 'image') {
    const store = new Store(paths.database, { timeout: 0.1 });
    try { const image = store.image(p.hash); return image ? { found: true, mime: image.mime, data: Buffer.from(image.bytes).toString('base64') } : { found: false }; }
    finally { store.close(); }
  }
  // A background custom action: the caller runs the expanded command itself, so nothing is launched or written here.
  if (op === 'action_command') {
    const store = new Store(paths.database, { timeout: 0.1 });
    try {
      const note = actionNote(store, p);
      const directory = validate_directory(p.directory);
      return { changed: false, id: p.id, command: expand_command(p.command, note, directory, p), directory,
        ...(p.handoff ? { launch: launch_request(note, p.prompt ?? DEFAULT_START_PROMPT, directory) } : {}) };
    } finally { store.close(); }
  }
  if (op === 'stats') {
    const file = (path: string) => { try { return statSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; } };
    // Files are measured before SQLite opens, which can create WAL sidecars beside the real file.
    // Until a checkpoint the newest writes are only in the WAL; the -shm index holds no data and a reader leaves it behind.
    const path = resolvePath(paths.database), database = file(path), wal = file(`${path}-wal`), logFile = file(paths.log);
    if (!database) throw new NoteError('The database does not exist yet.');
    const store = new Store(path, { timeout: 0.1, readOnly: true });
    try {
      return { database: { path, bytes: database.size + (wal?.size ?? 0), modified: new Date(Math.max(database.mtimeMs, wal?.size ? wal.mtimeMs : 0)).toISOString() },
        log: { path: resolvePath(paths.log), bytes: logFile?.size ?? null }, ...store.stats() };
    } finally { store.close(); }
  }
  // As in the window, nothing is written while the configuration does not load.
  if (op === 'phone_transfer') GuiConfig.load();
  let wake: ManagerLaunch | undefined;
  const result = await withDisplayLock(paths, false, async () => {
    // A queued watcher or chain request must still belong to this exact profile.
    const fenced = op === 'pr_review' || op === 'chain_start';
    if (fenced && p.database !== resolvePath(paths.database)) conflict();
    const store = new Store(fenced ? p.database : paths.database, { timeout: 0.1 });
    try {
      const id = Object.hasOwn(p, 'id') ? BigInt(p.id) : undefined;
      const target = id === undefined ? {} : { id }; const options = { expected_updated_at: p.revision, autosave: p.autosave };
      let changed: boolean;
      if (op === 'checkpoint') return { changed: store.checkpoint(id!, p.revision), ...target };
      if (op === 'pr_review') {
        const launch = store.get(id!).worker_launch_id;
        const local = launch ? LocalStore.open(p.database) : undefined;
        const publish = () => store.agentAction(id!, 'publish_review', p.revision, undefined,
          { merged: p.merged, launchId: launch, inbox: local });
        try {
          const note = local && launch ? local.publishReview(launch, publish) : publish();
          if (!note) throw new BridgeError('busy', 'The worker is still active.');
          return { changed: true, ...target, revision: note.updated_at };
        } finally { local?.close(); }
      }
      if (op === 'add' || op === 'agent_action') {
        let saved;
        if (op === 'add') {
          const ids = store.addEach(p.text, p.tags ?? [p.tag], { assign: p.assign, link: p.link });
          saved = { changed: true, id: ids[0], ...(p.tags && { ids }) };
          if (!p.assign) return saved;
        } else {
          const note = closingPi(p, paths.database, () => store.agentAction(id!, p.action, p.revision, p.message, { desktop: true }));
          saved = { changed: true, ...target, revision: note.updated_at };
          if (note.agent_status !== 'assigned') return saved;
        }
        let local: LocalStore | undefined;
        try {
          local = LocalStore.open(paths.database);
          if (local) wake = reserveManager(store, local, true);
          return saved;
        } catch { return { ...saved, managerWake: 'failed' }; }
        finally { local?.close(); }
      }
      if (op === 'save_chain') return { changed: true, chain: store.save_chain(p.steps.map((step: number[]) => step.map(BigInt)), p.chain === undefined ? undefined : BigInt(p.chain), p.expected) };
      if (op === 'remove_chain') return { changed: store.remove_chain(BigInt(p.chain), p.expected) };
      if (op === 'chain_start') return await startChained(store, p);
      if (op === 'judge_tick') return { changed: store.tickSuggestion(id!, p.run, BigInt(p.suggestion), p.ticked), ...target };
      if (op === 'request_changes') return await requestChanges(store, p, paths.database);
      if (op === 'duplicate') return { changed: true, id: store.duplicate(id!, p.revision).id };
      // Start in Kitty on a task already open in Pi continues with a copy; otherwise nothing changes.
      if (op === 'duplicate_open') {
        if (!await open_in_kitty(id!, paths.database)) return { changed: false, ...target };
        const copy = store.duplicate(id!, p.revision, p.keepFields);
        return { changed: true, id: copy.id, revision: copy.updated_at };
      }
      if (op === 'phone_transfer') return store.phone_transfer(p as PhoneTransfer);
      if (op === 'image_add') { const { changed, hash, mime, width, height } = store.add_image(decodeImage(p.data)); return { changed, hash, mime, width, height }; }
      if (op === 'image_prune') { const removed = store.prune_images(p.keep); return { changed: removed.length > 0, removed }; }
      if (op === 'transition') {
        let created: number[] | undefined;
        const revision = closingPi(p, paths.database, () => store.transition_with_revision(id!, p.action, { ...options, expected_states: new Set([p.state]), created: made => { created = made.tasks.map(({ id }) => id); store.noteCreated(made); } }) ?? conflict());
        return { changed: true, ...target, revision, ...(created && { created }) };
      }
      if (op === 'edit' || op === 'tag') { const [changed, revision] = op === 'edit' ? store.edit_with_revision(id!, p.text, options) : store.set_tag_with_revision(id!, p.tag, options); return { changed, ...target, revision }; }
      else if (op === 'agent') {
        const note = store.update_agent(id!, ...agentPatch(p.fields), options);
        return { changed: note.updated_at !== p.revision, ...target, revision: note.updated_at, agentEvent: note.agent_event_id };
      }
      else if (op === 'schedule') changed = store.schedule(id!, parse_reminder_time(p.when), options);
      else if (op === 'create_tag') {
        const name = validate_tag(p.name); if (name === null) throw new NoteError('Tag name cannot be empty.');
        if (id === undefined) return { changed: true, tag: store.create_tag(name, { folder: p.folder, folderIfNew: p.folderIfNew }) };
        const tags = store.tags(), saved = tags.includes(name) ? name : tags.find(t => caseFold(t) === caseFold(name)) ?? name;
        const [, revision] = store.set_tag_with_revision(id, name, { ...options, folder: p.folder, folderIfNew: p.folderIfNew });
        return { changed: true, id, tag: saved, revision };
      }
      else if (op === 'rename_tag') changed = store.rename_tag(p.name, p.newName);
      else if (op === 'delete_tag') changed = store.delete_tag(p.name, p.archive === true);
      else if (op === 'tag_folder') changed = store.set_tag_folder(p.name, p.folder);
      else if (op === 'kitty') {
        const note = actionNote(store, p);
        // A managed task stays with its worker: only its own session can restore it. Pi never selects one
        // from a resume, so a draft for that session is safe to hand over.
        await launchTask(note, validate_directory(p.directory), p, p.handoff && !(p.resume && !p.prompt && note.agent_status !== null));
        changed = true;
      } else return invalid();
      return { changed, ...target };
    } finally { store.close(); }
  });
  // Don't hold the task lock across Kitty, or report a committed assignment
  // as failed if its independent manager launch fails.
  if (!wake) return result;
  try {
    await launchManager(paths, wake);
    return { ...result, managerWake: 'started' };
  } catch (error) {
    return { ...result, managerWake: error instanceof BridgeError && error.code === 'unknown' ? 'uncertain' : 'failed' };
  }
}
function failure(error: any): any {
  let code = 'internal', message = 'Backend operation failed.', reason: string | undefined;
  if (error instanceof BridgeError) { code = error.code; message = error.message; reason = error.reason; }
  else if (error instanceof BusyError) { code = 'busy'; message = 'Another frontend is busy. Try again shortly.'; }
  else if (error instanceof NoteError) { code = /^(This task changed|No note with ID)/.test(error.message) ? 'conflict' : 'invalid'; message = error.message; }
  else if (error instanceof ConfigError) { code = 'invalid'; message = 'Invalid GUI configuration. Check config.toml.'; }
  else if (error?.code === 'ERR_SQLITE_ERROR') { code = [5, 6].includes(Number(error.errcode) & 255) ? 'busy' : 'internal'; message = code === 'busy' ? 'Database is busy.' : 'Database operation failed.'; }
  return { protocol: PROTOCOL, ok: false, error: { code, message, ...(reason !== undefined && { reason }) } };
}
export async function respond(request: unknown, paths?: Paths): Promise<any> {
  try { const [op, params] = validate(request); return { protocol: PROTOCOL, ok: true, result: await dispatch(op, params, paths ?? discoverPaths()) }; }
  catch (error) { return failure(error); }
}
/** The launcher always reads the input, except when there are arguments. */
export async function main(argv = process.argv.slice(2), input?: Uint8Array): Promise<number> {
  if (argv.length) {
    if (argv.length === 1 && ['--help', '-h', '--version'].includes(argv[0])) { process.stdout.write(argv[0] === '--version' ? VERSION + '\n' : 'Usage: pinote-electron-backend [--help] [--version]\n\nOne-request JSON boundary for Electron.\n'); return 0; }
    process.stderr.write('Unrecognized bridge arguments.\n'); return 2;
  }
  const timings = startTimings();
  let response: any;
  try {
    checkCancelled();
    const request = decode(input!); const [op, params] = validate(request); const paths = discoverPaths();
    const reportOnly = op === 'stats' || op === 'manager' && params.action === 'status';
    if (op !== 'handshake') {
      checkProfileIdentity(paths);
      if (op === 'snapshot' || op === 'kitty' || op === 'chain_start') guiConfigPath();
      if (op === 'kitty' || op === 'alert_session' || op === 'chain_start' || op === 'manager' && ['start', 'focus'].includes(params.action)) { checkedEnv('PATH'); kittyAddressEnv(); }
      if (!reportOnly) configureLogging(paths, { stderr: true });
    }
    response = await respond(request, paths);
    checkCancelled();
    if (!response.ok && op !== 'handshake' && !reportOnly) log('warning', `Electron bridge request failed: ${op} (${response.error.code}).`);
  } catch (error) {
    response = failure((error as Error).name === 'AbortError'
      ? new BridgeError('unknown', 'Backend interrupted. Check saved state before retrying.') : error);
  }
  const output = () => jsonStringify(response) + '\n';
  if (timings) await timings.finish(output); else process.stdout.write(output());
  // The launcher installs cancellation and records signal exit statuses. Never
  // turn an interrupted/possibly committed request into a clean process exit.
  return process.exitCode === 130 || process.exitCode === 143 ? process.exitCode : 0;
}
