import { lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { spawn, execFile } from 'node:child_process';
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path';
import { getAgentDir, type StartCommand } from '../../pi/config-path.js';
import { GuiConfig } from './config.ts';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { NoteError, type Note } from './store.ts';
import { findExecutable, jsonStringify, checkCancelled, realpathUtf8, checkedEnv, nulFields, expandHome, discoverPaths, resolvePath } from './runtime.ts';
import type { LaunchOptions } from './launch.ts';
import { strip } from './compat.ts';
const exec = promisify(execFile);
const macos = () => process.platform === 'darwin';
// Kitty resolves relative `listen_on unix:` paths in its temporary directory.
const temporary = () => (checkedEnv('TMPDIR') || '/tmp').replace(/(.)\/+$/, '$1');
// A launch request may have reached Kitty, so a tab or window can exist.
// `reason`: what Kitty said, for a message that names the task.
export class UncertainLaunch extends Error { readonly reason: string; constructor(message: string, reason = '') { super(message); this.reason = reason; } }
class RemoteError extends NoteError { readonly reason: string; constructor(address: string, reason: string) { super(`Kitty remote control failed at ${address}: ${reason}`); this.reason = reason.replace(/^Error: /, ''); } }
// Keep diagnostics printable and well below Electron's 16 KiB error-message limit.
const shown = (text: string, limit = 300) => {
  const characters = Array.from(text.replace(/[\p{Cc}\p{Cf}]/gu, ''));
  return characters.length > limit ? `${characters.slice(0, limit).join('')}…` : characters.join('');
};
function reason(error: any): string {
  if (error?.killed) return 'no response within 5 s';
  const line = String(error?.stderr ?? '').split('\n').map(text => shown(text).trim()).find(Boolean);
  return line || (error?.signal ? `terminated by ${error.signal}` : typeof error?.code === 'number' ? `exit status ${error.code}` : shown(String(error?.code ?? error?.message ?? 'unknown error')));
}
export async function remote(kitty: string, address: string, ...args: string[]): Promise<string> {
  checkCancelled();
  try { return strip((await exec(kitty, ['@', '--to', address, ...args], { timeout: 5000, maxBuffer: Infinity })).stdout); }
  catch (error) { throw new RemoteError(shown(address), reason(error)); }
}
const x11Display = () => checkedEnv('DISPLAY')?.replace(/\.0$/, '');
export function kittyAddressEnv(): { explicit?: string; display?: string } {
  const explicit = checkedEnv('KITTY_LISTEN_ON');
  // macOS Kitty does not use X11; XQuartz's DISPLAY does not identify it.
  return explicit ? { explicit } : macos() ? {} : { display: x11Display() };
}
// macOS has no /proc or abstract sockets, so Kitty sockets live in $TMPDIR. Only a
// private directory guarantees that a socket path still belongs to this user when the
// task is sent; macOS gives each user one. Shared directories such as /tmp are refused.
function privateTemporary(): string | undefined {
  try {
    // Resolve symlinks and `..` once so Kitty listens in the directory checked here.
    const directory = realpathUtf8(temporary()), stat = statSync(directory);
    if (stat.isDirectory() && stat.uid === process.getuid!() && !(stat.mode & 0o022)) return directory;
  } catch { /* Missing directory or unverifiable TMPDIR. */ }
  return undefined;
}
// Find `listen_on unix:mykitty` sockets, which Kitty suffixes with -<pid>.
function macosSockets(): string[] {
  const directory = privateTemporary(), sockets: [number, string][] = [];
  if (!directory) return [];
  let names: string[] = [];
  try { names = readdirSync(directory); } catch { /* Unreadable directory. */ }
  for (const name of names) {
    const pid = /^mykitty-(\d+)$/.exec(name)?.[1], path = join(directory, name);
    try { const socket = lstatSync(path); if (pid && socket.isSocket() && socket.uid === process.getuid!()) sockets.push([Number(pid), `unix:${path}`]); }
    catch { /* Removed while listing. */ }
  }
  return sockets.sort(([a], [b]) => a - b).map(([, target]) => target);
}
export async function address(kitty: string, match?: string): Promise<string | null> {
  for await (const [target] of reachable(kitty, match)) return target;
  return null;
}
// Kitty instances in the order a launch considers them, with their probe's output. `all` includes other displays.
async function* reachable(kitty: string, match?: string, all = !!match): AsyncGenerator<[target: string, output: string]> {
  const { explicit } = kittyAddressEnv();
  const probe = (target: string) => match ? remote(kitty, target, 'focus-tab', `--match=${match}`) : remote(kitty, target, 'ls');
  // Pinote may outlive the Kitty it inherited KITTY_LISTEN_ON from; then search like without it.
  // A Kitty that answers but refuses the command is still the chosen one, so that error stands.
  if (explicit) try { yield [explicit, await probe(explicit)]; }
  catch (error) {
    if (!(error instanceof NoteError) || (!match && !error.message.includes(': Error: Failed to connect to '))) throw error;
  }
  if (macos()) {
    for (const target of macosSockets()) {
      try { yield [target, await probe(target)]; } catch (error) { if (!(error instanceof NoteError)) throw error; }
    }
    return;
  }
  const display = x11Display(); // Read only now: a reachable explicit address does not need it.
  // A Wayland-only launch also has an abstract control socket. Without an
  // X display, only search for the manager token or a selected task, never a launch target.
  if (!display && !all) return;
  const matches = display && (match || !all) && [Buffer.from('DISPLAY=' + display), Buffer.from('DISPLAY=' + display + '.0')];
  for (const pid of readdirSync('/proc')) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      if (statSync(`/proc/${pid}`).uid !== process.getuid!() || strip(readFileSync(`/proc/${pid}/comm`, 'utf8')) !== 'kitty') continue;
      const fields = nulFields(readFileSync(`/proc/${pid}/environ`));
      if (matches && !Array.from(fields).some(field => matches.some(value => value.equals(field)))) continue;
      const target = `unix:@mykitty-${pid}`; yield [target, await probe(target)];
    } catch (error) { if ((error as Error).name === 'AbortError') throw error; /* Inaccessible or unavailable instance. */ }
  }
}
// The pane where a running Pi has the task selected: pi-note names it in its pane's user variables. A crashed Pi leaves the
// variable behind, so Pi must also be in the pane's foreground. Pi sets its process title to `pi`.
async function task_pane(id: bigint, database: string): Promise<{ kitty: string; target: string; window?: number } | undefined> {
  const kitty = locate('kitty');
  if (!kitty) return undefined;
  type Window = { id?: number; user_vars?: Record<string, string>; foreground_processes?: { pid?: number; cmdline?: string[] }[] };
  for await (const [target, output] of reachable(kitty, undefined, true)) {
    const listed = JSON.parse(output) as { tabs: { windows: Window[] }[] }[];
    const pane = listed.flatMap(os => os.tabs.flatMap(tab => tab.windows)).find(window => window.user_vars?.pinote_task === String(id) &&
      window.foreground_processes?.some(({ pid, cmdline }) => basename(cmdline?.[0] ?? '') === 'pi' && uses_database(pid, database)));
    if (pane) return { kitty, target, window: pane.id };
  }
  return undefined;
}
export const open_in_kitty = async (id: bigint, database: string): Promise<boolean> => !!await task_pane(id, database);
/** Brings the pane where a running Pi has the task selected to the front, with its tab. False without one. */
export async function focus_task_in_kitty(id: bigint, database: string): Promise<boolean> {
  const pane = await task_pane(id, database);
  if (!pane) return false;
  await remote(pane.kitty, pane.target, 'focus-window', `--match=id:${pane.window}`);
  return true;
}
// Task IDs repeat across databases, and pi-note finds its own from its environment. macOS has no /proc to read it
// from: there the ID alone decides.
function uses_database(pid: number | undefined, database: string): boolean {
  try {
    const env = Object.fromEntries(Array.from(nulFields(readFileSync(`/proc/${pid}/environ`)), field => {
      const text = field.toString(), equals = text.indexOf('=');
      return [text.slice(0, equals), text.slice(equals + 1)];
    }));
    return resolvePath(discoverPaths(env).database) === resolvePath(database);
  } catch { return macos(); }
}
export function validate_directory(directory: string): string {
  try {
    const folder = realpathUtf8(directory);
    if (statSync(folder).isDirectory()) return folder;
  } catch { /* Invalid, inaccessible or missing directory. */ }
  throw new NoteError('Choose an existing directory.');
}
// Apps opened from the macOS Dock or Finder inherit a minimal PATH.
function locate(name: string): string | undefined {
  const found = findExecutable(name);
  if (found || !macos()) return found;
  const home = expandHome('~');
  const directories = name === 'kitty' ? ['/Applications/kitty.app/Contents/MacOS', `${home}/Applications/kitty.app/Contents/MacOS`] : name === 'pi' ? [`${home}/.pi/agent/bin`] : [];
  return [...directories, '/opt/homebrew/bin', '/usr/local/bin'].map(directory => findExecutable(join(directory, name))).find(Boolean);
}
// Tab name for Start in Kitty: {tag} is "[tag] " when tagged, {id} the task number,
// {title} the first line without a Markdown heading marker; {title:N} keeps its first N characters.
export const DEFAULT_TAB_TITLE = '{tag}{title:30}';
export function validate_tab_title(template: string): void {
  if (!strip(template) || Array.from(template).length > 256 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(template))
    throw new NoteError('The Kitty tab name must be one line of at most 256 characters without control characters.');
}
// Start in Kitty's draft for an empty Pi editor; empty disables it.
export const DEFAULT_START_PROMPT = 'is task clear?';
export function validate_start_prompt(prompt: string): void {
  if (Array.from(prompt).length > 4000 || /[\x00-\x08\x0b-\x1f\x7f-\x9f\p{Bidi_Control}]/u.test(prompt))
    throw new NoteError('The Kitty start prompt must be at most 4000 characters without control characters (except tabs/newlines).');
}
// The first line without a Markdown heading marker.
const first_line = (note: Note) => note.text.split(/[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/u)[0].replace(/^ {0,3}#{1,6}[ \t]+/, '');
// {id}, {tag}, {title}, {text}, {folder}, {state} and {field:Name} take the task's values; a list field joins its items
// with commas. Text after the first `|` replaces an empty value: {field:Model|sonnet}. A field the task has under the
// whole name, `|` included, is read as before that syntax existed. `each` hears every value.
function fill(template: string, note: Note, folder: string, each?: (value: string) => void, launch?: LaunchOptions): string {
  return template.replace(/\{(?:(id|tag|title|text|folder|state|launch:model|launch:thinking)(?:\|([^{}]*))?|field:([^{}]+))\}/g, (match, name?: string, fallback?: string, whole?: string) => {
    // Launch preferences apply only to arguments, never prompts.
    if (name?.startsWith('launch:') && !launch) return match;
    let field = whole;
    if (whole !== undefined && !Object.hasOwn(note.agent_notes, whole) && whole.indexOf('|') > 0) { field = whole.slice(0, whole.indexOf('|')); fallback = whole.slice(field.length + 1); }
    const found = field !== undefined && Object.hasOwn(note.agent_notes, field) ? note.agent_notes[field] : '';
    const text = (name === 'launch:thinking' ? launch?.launchThinking : name === 'launch:model' ? launch?.launchModel
      : name === 'id' ? String(note.id) : name === 'tag' ? note.tag ?? '' : name === 'title' ? strip(first_line(note)) : name === 'text' ? note.text
      : name === 'folder' ? folder : name === 'state' ? note.state : Array.isArray(found) ? found.join(',') : found) || (fallback ?? '');
    each?.(text);
    return text;
  });
}
// Keep the first occurrence, collapse duplicates and add missing flags before positional-only arguments.
function mergeArguments(command: string[], overrides: Map<string, string | null>): string[] {
  const result = [command[0]], seen = new Set<string>();
  let i = 1;
  for (; i < command.length && command[i] !== '--'; i++) {
    const part = command[i], flag = part.split('=', 1)[0], value = overrides.get(flag);
    if (value === undefined) { result.push(part); continue; }
    if (part === flag && i + 1 < command.length && !command[i + 1].startsWith('-')) i++;
    if (value !== null && !seen.has(flag)) result.push(flag, value);
    seen.add(flag);
  }
  for (const [flag, value] of overrides) if (value !== null && !seen.has(flag)) result.push(flag, value);
  result.push(...command.slice(i));
  return result;
}
// A custom action's command: placeholders expand inside an argument, and the result stays one argument whatever it
// contains. An argument holding an empty value is dropped, together with a flag just before it: an argument other than
// `--` that starts with `-` and has no placeholder.
export function expand_command(command: string[], note: Note, folder: string, launch: LaunchOptions & { piLaunch?: boolean } = {}): string[] {
  const out: string[] = []; let flag = false;
  command.forEach((part, index) => {
    let used = false, empty = false;
    const value = fill(part, note, folder, text => { used = true; if (!text) empty = true; }, launch);
    if (empty && !index) throw new NoteError('The command has no program for this task: its first argument is empty.');
    if (value.includes('\0')) throw new NoteError('A command argument cannot hold a NUL character.');
    if (empty) { if (flag) out.pop(); flag = false; return; }
    out.push(value); flag = !used && index > 0 && value.startsWith('-') && value !== '--';
  });
  // Apply overrides only after empty fields and their own flags have been removed. Otherwise
  // dropping a provider or duplicate option could leave a different flag next to an empty field.
  if (!launch.piLaunch) return out;
  const overrides = new Map<string, string | null>();
  if (launch.launchModel) {
    // The picker already supplies a provider-qualified ID.
    overrides.set('--provider', null);
    overrides.set('--model', launch.launchModel);
  }
  if (launch.launchThinking) overrides.set('--thinking', launch.launchThinking);
  return mergeArguments(out, overrides);
}
// The prompt takes the same placeholders. What a value brings is held to the prompt's own rules: no control characters
// except tabs and newlines, at most 4000 characters.
export const launch_request = (note: Note, prompt: string, folder: string, launch_id?: string) => jsonStringify({ task_id: note.id, updated_at: note.updated_at, launch_id,
  prompt: Array.from(fill(prompt, note, folder).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\p{Bidi_Control}]/gu, '').slice(0, 8000)).slice(0, 4000).join('') });
// Runs a custom command in its tab without parsing it; a failed one keeps the tab open until Enter, so its output can be read.
// The program is a path, found before the launch: the shell runs that file, never a builtin or a name on the tab's PATH.
// Each argument arrives behind a colon, removed here: Kitty replaces launch arguments such as `@selection`.
// Without the handoff the command gets no task, not one Kitty or Pinote was started with.
// For a dispatch, keep the one-shot launch ID in the wrapper's $0. The
// worker can verify the tab's root command without inheritable environment.
export const custom_command = (command: string[], handoff: boolean, launchId?: string) => ['/bin/sh', '-c',
  `n=$#; while [ "$n" -gt 0 ]; do a=$1; shift; set -- "$@" "\${a#:}"; n=$((n-1)); done; ${handoff ? '' : 'unset PINOTE_LAUNCH_TASK; '}${HOLD_FAILED}`, launchId ? `pinote-worker-${launchId}` : 'sh', ...command.map(part => `:${part}`)];
const HOLD_FAILED = '"$@"; status=$?; [ "$status" -eq 0 ] && exit 0; printf \'\\n[exit status %s] Press Enter to close. \' "$status"; read -r _; exit "$status"';
export function tab_title(note: Note, template = DEFAULT_TAB_TITLE): string {
  const summary = Array.from(first_line(note));
  // Repeated placeholders can expand far beyond a useful name; stay well within one process argument.
  return strip(Array.from(template.replace(/\{tag\}|\{id\}|\{title(?::([1-9]\d{0,3}))?\}/g, (match, limit?: string) =>
    match === '{tag}' ? (note.tag ? `[${note.tag}] ` : '') : match === '{id}' ? String(note.id) : summary.slice(0, limit ? Number(limit) : undefined).join(''))).slice(0, 1024).join(''));
}
// Runs an action's expanded command in a Kitty tab; the task is handed over only when it asks. A program named without
// a folder is found here, on Pinote's PATH and in absolute folders only: not on the PATH of a Kitty already running,
// nor in the task folder.
export async function start_in_kitty(directory: string, note: Note, title: string, prompt: string, command: string[], handoff: boolean,
  { live, startCommand, ownStartCommand, resume, background }: { live?: string; startCommand?: StartCommand; ownStartCommand?: true; resume?: string; background?: true } = {}, cli?: { launch_id: string; dispatch: false | 'standalone' | 'manager'; firstTab: boolean; dataHome: string }): Promise<void> {
  const folder = validate_directory(directory);
  const kitty = locate('kitty'), program = command[0].includes('/') ? command[0] : locate(command[0]);
  if (!kitty || !program) throw new NoteError(`Start in Kitty cannot find ${[kitty ? '' : 'kitty', program ? '' : shown(command[0], 100)].filter(Boolean).join(' and ')} on PATH${macos() ? ' or in the usual macOS locations' : ''}. PATH: ${shown(checkedEnv('PATH') || '(empty)', 1000)}`);
  // A live task carries only a one-use capability, never the phone's prompt or pairing key.
  const launch = live ? jsonStringify({ task_id: note.id, updated_at: note.updated_at, live })
    : cli?.dispatch ? jsonStringify({ task_id: note.id, updated_at: note.updated_at, launch_id: cli.launch_id, dispatch: true })
    // Keep an explicit start choice separate from the draft, whose placeholders are expanded below.
    : handoff && startCommand ? jsonStringify({ task_id: note.id, updated_at: note.updated_at, startCommand, ownStartCommand })
    // Only this session may select the task, without a new turn. Older Pi extensions ignore the draft but reject a prompt.
    : handoff && resume ? jsonStringify({ task_id: note.id, updated_at: note.updated_at, resume, draft: prompt || undefined })
    : handoff ? launch_request(note, prompt, folder, cli?.launch_id) : '';
  // Existing Kitty instances need not share the dispatcher's profile.
  const profile = cli?.dispatch ? ['/usr/bin/env', `XDG_DATA_HOME=${cli.dataHome}`] : [];
  const run = custom_command([...profile, program, ...command.slice(1)], handoff, cli?.dispatch ? cli.launch_id : undefined);
  await launchInKitty(kitty, folder, title, run, { launch, firstTab: cli?.firstTab, worker: cli?.dispatch === 'manager', background,
    reuse: !!resume && !background }); // A background launch leaves the panes of the user's tabs alone.
}

type Pane = { id: number; untouched: boolean };
// A pane with nothing running in a tab of this name: a shell waiting for a command, such as in a tab Kitty restored
// after a restart, or a failed command held open by the wrapper above. A worker's tab keeps its launch mark.
function idle_pane(output: string, title: string): Pane | undefined {
  type Window = { id: number; pid: number; cmdline?: string[]; at_prompt?: boolean; last_reported_cmdline?: string; foreground_processes?: { pid?: number }[] };
  const listed = JSON.parse(output) as { tabs: { title?: string; windows: Window[]; groups?: { windows: number[] }[] }[] }[];
  for (const tab of listed.flatMap(os => os.tabs)) {
    if (tab.title !== title && tab.title !== `🤖 ${title}`) continue;
    for (const { id, pid, cmdline, at_prompt, last_reported_cmdline, foreground_processes: running } of tab.windows) {
      // Another pane may cover this one.
      if (tab.groups?.some(({ windows }) => windows.includes(id) && windows.at(-1) !== id)) continue;
      const held = !!cmdline?.[2]?.endsWith(HOLD_FAILED);
      if ((held || at_prompt) && running?.length === 1 && running[0].pid === pid) return { id, untouched: held || last_reported_cmdline === '' };
    }
  }
  return undefined;
}

async function launchInKitty(kitty: string, folder: string, title: string, run: string[],
  { launch = '', firstTab, worker, background = worker, reuse }: { launch?: string; firstTab?: boolean; worker?: boolean; background?: boolean; reuse?: boolean }) {
  if (worker) title = `🤖 ${title}`; // Keep the launch mark outside the formatted title's length limit.
  const handoff = !!launch;
  // A Dock-launched macOS Kitty gives tabs launchd's minimal PATH, where pi cannot find node.
  const path = checkedEnv('PATH'), env = macos() && path ? [`--env=PATH=${path}`] : [];
  let target: string | null = null, pane: Pane | undefined;
  // Only the Kitty a new tab would open in is searched for a pane to reuse.
  for await (const [found, output] of reachable(kitty)) { target = found; if (reuse) pane = idle_pane(output, title); break; }
  if (target) {
    // Decide focus inside Kitty: a separate ls probe would race switches to another app.
    const action = background ? ['kitten', join(import.meta.dirname, 'worker_tab.py')] : ['launch'];
    // Cover a used shell, which may hold output and suspended jobs. An untouched one is replaced, so the tab closes with Pi.
    const place = pane ? [`--type=${pane.untouched ? 'window' : 'overlay-main'}`, `--match=window_id:${pane.id}`, `--next-to=id:${pane.id}`]
      : ['--type=tab', ...(firstTab ? ['--location=first'] : []), `--tab-title=${title}`];
    let window: string;
    try { window = await remote(kitty, target, ...action, ...place,
      `--cwd=${folder}`, ...(handoff ? [`--env=PINOTE_LAUNCH_TASK=${launch}`] : []), ...env, ...run); }
    catch (error) { throw error instanceof RemoteError ? new UncertainLaunch(error.message, error.reason) : error; }
    if (background) {
      if (!/^[1-9]\d*$/.test(window)) throw new UncertainLaunch('Kitty did not confirm the new pane.');
      return;
    }
    const optional = (...args: string[]) => remote(kitty, target!, ...args).catch(error => { if (!(error instanceof NoteError)) throw error; });
    if (pane?.untouched) {
      // End the shell with Ctrl+D rather than close its pane: it stays, beside Pi, if a command is typed there.
      // Look again first, for one started meanwhile.
      const output = await optional('ls'), now = output ? idle_pane(output, title) : undefined;
      if (now?.id === pane.id && now.untouched) await optional('send-text', `--match=id:${pane.id}`, '\\x04');
    }
    await optional('focus-window', `--match=id:${window}`);
    return;
  }
  checkCancelled();
  let socket = '@mykitty-';
  if (macos()) {
    const directory = privateTemporary();
    if (!directory) throw new NoteError('Start in Kitty on macOS needs TMPDIR to be a private directory owned by you.');
    socket = join(directory, 'mykitty-');
  }
  const child = spawn(kitty, ['--session=none', ...(background ? ['--start-as=minimized'] : []), `--listen-on=unix:${socket}{kitty_pid}`, '--override=allow_remote_control=socket-only', `--directory=${folder}`, `--title=${title}`, ...(handoff ? ['/usr/bin/env', `PINOTE_LAUNCH_TASK=${launch}`] : []), ...run], { stdio: 'ignore', detached: true });
  let failed: NodeJS.ErrnoException | undefined; child.on('error', error => { failed = error; }); child.unref();
  target = `unix:${socket}${child.pid}`;
  const deadline = performance.now() + 5000; let last = '';
  while (!failed && child.exitCode === null && child.signalCode === null && performance.now() < deadline) {
    try { await remote(kitty, target, 'set-tab-title', '--', title); return; }
    catch (error) {
      if (!(error instanceof NoteError)) throw new UncertainLaunch('Kitty may already have opened the window.');
      last = error.message; await sleep(100);
    }
  }
  if (failed) throw new NoteError(`Cannot start ${shown(kitty)}: ${shown(failed.code ?? failed.message)}`);
  // A command that succeeded has closed its window; a failed one keeps it open.
  if (child.exitCode === 0) return;
  if (child.exitCode !== null || child.signalCode !== null) throw new UncertainLaunch(`Kitty exited (${child.exitCode ?? child.signalCode}) before accepting remote control at ${shown(target)}`, `it exited (${child.exitCode ?? child.signalCode})`);
  throw new UncertainLaunch(`Kitty did not accept remote control within 5 s; ${last}`, 'no response within 5 s');
}

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
function managerBinding(token: string) {
  if (!uuid.test(token)) throw new NoteError('Invalid queue manager token.');
  return `PINOTE_QUEUE_MANAGER=${token}`;
}

// Accept the verification extension and launch tools, then optionally an
// explicit extension list. The plan cannot replace the queue session.
function managerArgs(args: unknown): args is string[] {
  if (!Array.isArray(args) || !args.every(arg => typeof arg === 'string' && !arg.includes('\0'))) return false;
  if (args[0] !== '-e' || !isAbsolute(args[1] ?? '') || args[2] !== '--tools' || args[3] !== 'read,bash') return false;
  if (args.length === 4) return true;
  if (args[4] !== '--no-extensions' || args.length < 7) return false;
  for (let i = 5; i < args.length; i += 2) {
    const extension = args[i + 1];
    if (args[i] !== '-e' || !extension || !(isAbsolute(extension) || extension.startsWith('builtin:'))) return false;
  }
  return true;
}

// Resolve the saved preset on every start, including resume. Neither the
// renderer nor task data can specify a program, extra arguments or environment.
async function managerPlan(preset: string | undefined, path: string) {
  if (!preset) return { args: [], env: [] };
  const agent = getAgentDir();
  if (!isAbsolute(agent)) throw new NoteError('Manager presets require an absolute Pi agent directory.');
  const planner = join(agent, 'extensions/pi-context/bin/pi-context.js');
  let plan;
  try {
    const { stdout } = await exec(process.execPath, [planner, 'launch', `--preset=${preset}`], {
      cwd: '/', env: { ...process.env, PATH: path }, timeout: 10000, killSignal: 'SIGKILL',
    });
    plan = JSON.parse(stdout);
  } catch {
    throw new NoteError(`Cannot load Manager preset "${shown(preset)}". Check Pi Context and the saved preset in /pi-context.`);
  }
  const fingerprint = plan?.env?.PI_CONTEXT_FINGERPRINT;
  const args: unknown = plan?.args;
  if (plan?.env?.PI_CONTEXT_PRESET !== preset || typeof fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(fingerprint) ||
      !managerArgs(args))
    throw new NoteError('Expected a verified Pi Context Manager preset with launch tools read,bash.');
  // The global cycling list can name providers excluded by this preset.
  // An empty --models makes Pi use the available models for this session only.
  if (args.includes('--no-extensions')) args.push('--models', '');
  return { args, env: [`PI_CODING_AGENT_DIR=${agent}`, `PI_CONTEXT_PRESET=${preset}`, `PI_CONTEXT_FINGERPRINT=${fingerprint}`] };
}

export async function start_manager_in_kitty(token: string, session: string | null, dataHome: string): Promise<void> {
  if (session !== null && !uuid.test(session)) throw new NoteError('Invalid saved queue manager session.');
  const kitty = locate('kitty'), pi = locate('pi');
  if (!kitty || !pi) throw new NoteError('Starting the queue manager requires Kitty and Pi on PATH or in their usual install locations.');
  const bundled = join(import.meta.dirname, 'bin');
  // Only the bundled CLI takes precedence. A Dock launch may also need
  // fallback directories for Pi or Node; don't override the user's tools.
  const path = [findExecutable(join(bundled, 'pinote')) && bundled, checkedEnv('PATH'),
    !findExecutable('pi') && dirname(pi), !findExecutable('node') && dirname(process.execPath)]
    .filter(Boolean).join(delimiter);
  const plan = await managerPlan(GuiConfig.load().manager_preset, path);
  // Scope the handoff to this one command, not the environment of later
  // Kitty tabs. --session-id also works if Pi quit before saving a first turn.
  const run = custom_command(['/usr/bin/env', managerBinding(token), `XDG_DATA_HOME=${dataHome}`, `PATH=${path}`, ...plan.env,
    pi, ...(session === null ? [] : ['--session-id', session]), ...plan.args], false);
  await launchInKitty(kitty, '/', 'Pinote Queue Manager', run, { firstTab: true, reuse: session !== null });
}

/** Opens the one Pi session for watcher alerts. It takes them from Pinote's queue itself; the command names no task. */
export async function start_alerts_in_kitty(launch: LaunchOptions & { tabTitle?: string }, session: string | undefined, paths: { data: string; state: string }): Promise<void> {
  const kitty = locate('kitty'), pi = locate('pi');
  if (!kitty || !pi) throw new NoteError('The alert session requires Kitty and Pi on PATH or in their usual install locations.');
  // An open Kitty may have another environment, and with it another queue.
  const agentDir = checkedEnv('PI_CODING_AGENT_DIR');
  const run = custom_command(['/usr/bin/env', ...(agentDir ? [`PI_CODING_AGENT_DIR=${agentDir}`] : ['-u', 'PI_CODING_AGENT_DIR']), 'PINOTE_ALERT_SESSION=1', `XDG_DATA_HOME=${dirname(paths.data)}`, `XDG_STATE_HOME=${dirname(paths.state)}`, pi, ...(session ? ['--session', session] : []),
    ...(launch.launchModel ? ['--model', launch.launchModel] : []), ...(launch.launchThinking ? ['--thinking', launch.launchThinking] : [])], false);
  await launchInKitty(kitty, expandHome('~'), launch.tabTitle ?? 'Pinote alerts', run, { reuse: !!session });
}
/** Brings the pane of this Pi process to the front. */
export async function focus_pid_in_kitty(pid: number): Promise<boolean> {
  const kitty = locate('kitty');
  if (!kitty) return false;
  for await (const [target, output] of reachable(kitty, undefined, true)) {
    const listed = JSON.parse(output) as { tabs: { windows: { id?: number; foreground_processes?: { pid?: number }[] }[] }[] }[];
    const pane = listed.flatMap(os => os.tabs.flatMap(tab => tab.windows)).find(window => window.foreground_processes?.some(process => process.pid === pid));
    if (pane) { await remote(kitty, target, 'focus-window', `--match=id:${pane.id}`); return true; }
  }
  return false;
}

export async function focus_manager_in_kitty(token: string): Promise<void> {
  const kitty = locate('kitty');
  // The fixed shell wrapper retains the binding in its argv while Pi runs.
  if (!kitty || !await address(kitty, `cmdline:${managerBinding(token)}`))
    throw new NoteError('The queue manager tab could not be found in Kitty.');
}
