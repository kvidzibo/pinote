import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, protocol, screen, session, shell } from 'electron';
import { appendFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { access, chmod, constants, lstat, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createHash, randomInt, randomUUID } from 'node:crypto';
import { homedir, hostname, networkInterfaces } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import qrcode from 'qrcode-generator';
import { LiveTasks } from './live-tasks.ts';
import { piModels } from './pi-models.ts';
import { piPromptNames, piPrompts } from './pi-prompts.ts';
import { validAgentPermissions } from '../../pi/agent-permissions.ts';
import { validPromptName } from '../../pi/config-path.js';
import { countRepeats, describeFailure } from '../../pi/failure-cause.ts';
import { notesVersion } from '../../pi/notes-version.ts';
import { LocalStore } from '../../pi/extension/local-store.ts';
import { LiveStore } from '../../pi/extension/live-store.ts';
import { alertRouter } from './alert-route.ts';
import type { SendMode } from '../../pi/field-events.ts';
import { desktopBackups } from './backups.ts';
import { Backend } from './backend.ts';
import { perfLog, processAge, timedMethods } from './perf.ts';
import { useLine } from './use-log.ts';
import { idleTimer, lanAddresses, newPhoneKey, pairingUri, startPhoneLink, validPhoneConfig } from './phone-link.ts';
import type { PhoneConfig, PhoneReply, PhoneRequest, PhoneStatus } from './phone-link.ts';
import { compactTitle, imageHashes } from './image-refs.ts';
import { exportFileName, exportAssetName, exportMarkdown, linkExportedAssets, validExportNote } from './export.ts';
import { backendCommand, supportsBackend, supportsDelegation } from './backend-command.ts';
import { judgeRunner, type JudgeRunner } from './judge.ts';
import type { DoneResult, JudgeResult } from '../../backend/src/judge-task.ts';
import type { MergeResult } from '../../backend/src/pull-request.ts';
import { processEnvironment, verifyProfilePaths } from './environment.ts';
import { imageViewer } from './image-window.ts';
import { allSeen, seenBefore, type ListedSetting } from './new-settings.ts';
import { adoptStatusIcons } from './task-status.ts';
import { MARKDOWN } from '../../backend/src/images.ts';
import { ALERT_DEFAULTS, EXPIRED_TOKENS, JUDGE_ACTS, JUDGE_SENDS, DATA_FILES, UNREADABLE_STATE, IMAGE_VIEWS, PIN_PLACES, LIMIT_STRIPS, DEFAULT_LIMIT_CONTENT, DEFAULT_USAGE_SETTINGS, limitContent, usageProviders, AUTOSTART_MODES, SETTINGS_TABS, KITTY_ACTION, judgeable, judgeSource, LAUNCH_HISTORY_LIMIT, PROMPT_HISTORY_LIMIT, TASK_COMPLETION_ACTIONS, TASK_CONTEXT_UPDATES, actionForTag, customIconFile, initialState, summaryModel, tagLaunch, unconfirmedStart, normalizeTaskActions, shownCommand, tagFolderPath, validKittyCommandPrefix, validStartPriority, validTaskAdditions, validKittyEndings } from './protocol.ts';
import type { ActionFailure, AutostartMode, CustomAction, DataFile, DataStats, FooterSettings, ImageView, LaunchSelection, MenuAction, MenuRequest, ChainStart, Operations, PinPlace, ReviewPR, TaskPRs, TaskPRStates, Result, Snapshot, TagFolderStatus, Task, TaskCompletionAction, TaskContextUpdates, WindowStartup, UsageSettings } from './protocol.ts';
import { dropAssignment, MAX_STATE_FILE_BYTES, MIN_WINDOW, OPERATIONS, mutating, safeLink, validChangesRequest, validCustomActions, validMenuRequest, validParams, validState, validWindowStartup } from './security.ts';

/** Set by build.mjs from Git. */
declare const PINOTE_VERSION: string;
/** Set by build.mjs from settings-list.mjs. */
declare const SETTINGS_LIST: readonly ListedSetting[];
const processStarted = Date.now() - processAge(process.getCreationTime());
protocol.registerSchemesAsPrivileged([{ scheme: 'pinote-app', privileges: { standard: true, secure: true, supportFetchAPI: true } }]);
app.enableSandbox();
app.setName('pinote-electron');
app.commandLine.appendSwitch('class', 'pinote-electron');
const origin = 'pinote-app://ui';
const xdg = (name: string, fallback: string) => process.env[name] && isAbsolute(process.env[name]!) ? process.env[name]! : join(homedir(), fallback);
let window: BrowserWindow | undefined;
let activeMenu: Menu | undefined;
let state = initialState();
// The last state.json content known to be on disk: its drafts keep their images until a newer save succeeds.
let durableState = state;
let dataDir = ''; let logFile = ''; let readonly = false;
let uncertain = false; let closing = false; let exiting = false; let exporting = false;
type WatcherHost = typeof import('../../pi/watcher-host.ts');
let watchers: Promise<Awaited<ReturnType<WatcherHost['startFieldWatchers']>> | undefined> | undefined;
let watchersStop = false; const quit = new AbortController();
// Folders picked in this session or saved as the tag base folder; only these can become it.
const approvedFolders = new Set<string>();
// Bounded and never rejects: quitting must not hang on a watcher.
const stopWatchers = () => {
  watchersStop = true; quit.abort();
  return Promise.race([
    Promise.resolve(watchers).then(started => started?.close()).catch(() => log('Pinote field watchers did not stop cleanly.')),
    new Promise<void>(done => setTimeout(done, 5000)),
  ]);
};
let stateWrites = Promise.resolve(); let geometryWrites = Promise.resolve(); let tasks = Promise.resolve();
// Phone link: phone.json beside the drafts holds the pairing key, which reaches the renderer only inside the pairing QR code.
// The pairing is kept, but the port is open only while `phoneOn`: never at startup, and no longer after PHONE_IDLE_MS
// without a request from the phone unless the user opts into live tasks.
let phoneOn = false; let phoneStops = 0; const PHONE_IDLE_MS = 10 * 60 * 1000;
// Switches off a link that is on but could not listen, so it does not stay on without the idle limit.
let phoneUnheard: ReturnType<typeof idleTimer> | undefined;
let phone: PhoneConfig | undefined; let phoneServer: Awaited<ReturnType<typeof startPhoneLink>> | undefined;
let phoneProblem = ''; let phoneSaving = false; let phoneWrites = Promise.resolve();
// Set while a page such as Settings holds a fitted window taller than its content.
let contentHeight: number | undefined;
// Collapsed, the window fits the composer and toolbar: `height` until the page has measured them.
const COLLAPSED = { height: 89, least: 80 };
let manualSize = false; let geometryReady = false; let collapsed = false; let collapsedHeight = COLLAPSED.height; let fullSize = { width: 420, height: 360 };
// Window settings: fixed start-up position/size, kept in window.json beside the last geometry.
let startup: WindowStartup = {};
// Window settings: where a clicked image opens.
let imageView: ImageView = 'window';
// Window settings: where pinned tasks go in a list with empty space.
let pinPlace: PinPlace = 'above';
let usageSettings = DEFAULT_USAGE_SETTINGS;
// A fixed start-up position keeps its requested top edge through the first content fit.
let fixedTop: number | undefined;
const warning = 'A previous operation may have succeeded without confirmation. Check saved tasks or any new Kitty tab before retrying; drafts were preserved.';
const log = (message: string) => {
  console.log(message);
  try {
    if (!logFile) verifyProfilePaths(process.env, ['HOME', 'XDG_STATE_HOME']);
    const path = logFile || join(xdg('XDG_STATE_HOME', '.local/state'), 'pinote', 'electron', 'app.log');
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    appendFileSync(path, `${new Date().toISOString()} ${message}\n`, { mode: 0o600 });
  } catch { console.log('Cannot write Electron diagnostics.'); }
};
const failures = countRepeats(log);
// The cause never includes an error's message, which can hold task text.
const logFailure = (message: string, error: unknown) => failures.log(`${message} Cause: ${describeFailure(error)}`);

const perf = perfLog({ version: PINOTE_VERSION, run: randomUUID().slice(0, 8), failed: error => logFailure('Performance log entries were lost.', error),
  names: ['ok', 'timeout', 'oversized', 'invalid', 'conflict', 'busy', 'internal', 'unknown', 'Browser', 'Tab', 'Utility', 'Zygote', 'Sandbox helper', 'GPU', ...OPERATIONS, 'open', ...Object.getOwnPropertyNames(LiveStore.prototype)] });
// Milliseconds from process start; logged as one line once the first list is drawn and the window shown.
const startupMs: { handshakeMs?: number; readyMs?: number; shownMs?: number; listMs?: number } = {}; let startupLogged = false;
const logStartup = (quitting = false) => {
  if (startupLogged || !quitting && (startupMs.shownMs === undefined || startupMs.listMs === undefined)) return;
  startupLogged = true;
  perf.record('startup', { ms: startupMs.listMs, ...startupMs });
};
const started = (step: keyof typeof startupMs, at = Date.now()) => { startupMs[step] ??= at - processStarted; logStartup(); };
void app.whenReady().then(() => started('readyMs'));
const EVENT_LOOP_MS = 250;
let looped = performance.now();
// A tick that comes late waited for something that held up the main process.
setInterval(() => { const now = performance.now(); perf.sample('event-loop', Math.max(0, now - looped - EVENT_LOOP_MS)); looped = now; }, EVENT_LOOP_MS).unref();
type CpuSample = { created: number; seconds: number };
let lastSample = performance.now(), cpuSamples = new Map<number, CpuSample>();
const logMinute = () => {
  try {
    const now = performance.now(), wall = Date.now(), next = new Map<number, CpuSample>();
    for (const { type, pid, creationTime: created, cpu, memory } of app.getAppMetrics()) {
      const seconds = cpu.cumulativeCPUUsage;
      const previous = cpuSamples.get(pid);
      const same = previous?.created === created;
      const elapsed = same ? now - lastSample : Math.max(1, wall - created);
      // The built-in percentage is zero on its first reading of a process.
      const cpuPercent = seconds === undefined ? cpu.percentCPUUsage : Math.max(0, seconds - (same ? previous.seconds : 0)) * 100_000 / elapsed;
      if (seconds !== undefined) next.set(pid, { created, seconds });
      perf.record('process', { type, pid, cpuPercent, memoryKb: memory.workingSetSize });
    }
    cpuSamples = next; lastSample = now;
  } catch (error) { logFailure('Cannot sample Electron process usage.', error); }
  perf.summarize();
};
setInterval(logMinute, 60_000).unref();

async function atomic(path: string, content: unknown) {
  const temp = `${path}.${randomUUID()}.tmp`;
  try { await writeFile(temp, JSON.stringify(content), { mode: 0o600 }); await rename(temp, path); }
  catch (error) { await rm(temp, { force: true }).catch(() => {}); throw error; }
}
// Only successful starts determine command order. Literal prompt text never enters history.
function rememberLaunch({ startCommand }: Operations['kitty']['params']) {
  if (typeof startCommand !== 'string') return;
  state.launchHistory = [{ kittyStartCommand: startCommand }, ...(state.launchHistory ?? [])
    .filter(item => item.kittyStartCommand !== startCommand)].slice(0, LAUNCH_HISTORY_LIMIT);
}
// What is proposed here joins the saved state only once written, so a write queued meanwhile
// never carries a rejected list or permission: every write reads them when it runs.
const PROPOSED = ['templates', 'later', ...JUDGE_ACTS] as const;
type Proposal = Pick<typeof state, typeof PROPOSED[number]>;
const take = (to: Proposal, from: Proposal) => { for (const key of PROPOSED) if (from[key] === undefined) delete to[key]; else Object.assign(to, { [key]: structuredClone(from[key]) }); };
function persist(proposal?: Proposal) {
  const snapshot = structuredClone(state);
  if (uncertain) snapshot.warning = state.warning || warning;
  stateWrites = stateWrites.catch(() => {}).then(() => {
    take(snapshot, proposal ?? state);
    const fits = () => validState(snapshot) && Buffer.byteLength(JSON.stringify(snapshot)) <= MAX_STATE_FILE_BYTES;
    if (!fits()) {
      // Keep history in memory only while drafts and settings need the space.
      if (snapshot.modelHistory?.length) log('Keeping model history in memory only: drafts and settings need the space.');
      if (snapshot.seenSettings) log('Not saving which settings were seen: drafts and settings need the space.');
      delete snapshot.launchHistory; delete snapshot.promptHistory; delete snapshot.modelHistory; delete snapshot.seenSettings;
      if (!fits()) throw new Error('Draft state exceeds its storage limit');
    }
    return atomic(join(dataDir, 'state.json'), snapshot);
  }).then(() => {
    durableState = snapshot;
    if (proposal) take(state, proposal);
  });
  return stateWrites;
}
// A background custom action: no shell, no input. Resolves to nothing for exit status 0, otherwise to what went wrong
// with the end of the error output (of the standard output when there is none). Only the end of the output is kept.
// The commands end with Pinote: left running, their next write would fail on the closed pipes at some later time.
// Each leads its own process group, so the processes it started are asked to end with it.
const backgroundActions = new Set<number>();
app.on('quit', () => { for (const pid of backgroundActions) try { process.kill(-pid, 'SIGTERM'); } catch { /* Already gone. */ } });
function runBackground(command: string[], cwd: string, launch?: string): Promise<ActionFailure | null> {
  return new Promise(resolve => {
    const tails = [Buffer.alloc(0), Buffer.alloc(0)]; let done = false;
    const finish = (summary?: string) => {
      if (done) return; done = true;
      const text = (tails[1].length ? tails[1] : tails[0]).toString('utf8').replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, '').replace(/\r\n?/g, '\n').replace(/[^\n\t\P{C}]|\ufffd/gu, '');
      resolve(summary ? { summary, output: text.trim().split('\n').slice(-12).join('\n').slice(-2000) } : null);
    };
    const env = { ...process.env }; delete env.PINOTE_LAUNCH_TASK; if (launch !== undefined) env.PINOTE_LAUNCH_TASK = launch;
    try {
      const child = spawn(command[0], command.slice(1), { cwd, env, shell: false, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
      const pid = child.pid; if (pid) backgroundActions.add(pid);
      const ended = (code: number | null, signal: NodeJS.Signals | null) => finish(code === 0 ? undefined : signal ? `terminated by ${signal}` : `exit status ${code}`);
      [child.stdout!, child.stderr!].forEach((stream, index) => stream.on('data', (chunk: Buffer) => { tails[index] = Buffer.concat([tails[index], chunk]).subarray(-8192); }));
      child.on('error', error => { if (pid) backgroundActions.delete(pid); finish(`could not start ${command[0]} (${(error as NodeJS.ErrnoException).code ?? 'error'})`); });
      // A process the command left behind can hold the pipes open: the result waits for the output only briefly.
      child.on('exit', (code, signal) => { setTimeout(ended, 200, code, signal); });
      child.on('close', (code, signal) => { if (pid) backgroundActions.delete(pid); ended(code, signal); });
    } catch { finish(`could not start ${command[0]}`); }
  });
}
function trusted(event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent) {
  if (!window || event.sender !== window.webContents || event.senderFrame !== event.sender.mainFrame || event.senderFrame?.origin !== origin) throw new Error('Untrusted IPC sender');
}
function bounds() {
  return screen.getDisplayNearestPoint(window ? { x: window.getBounds().x, y: window.getBounds().y } : { x: 25, y: 1300 }).workArea;
}
type Size = { width: number; height: number };
const sameSize = (a: Size, b: Size) => Math.abs(a.width - b.width) <= 1 && Math.abs(a.height - b.height) <= 1;
// Sizes the window had and was asked to take in the last 150 ms, the latest request last. Empty once settled.
let fitSizes: Size[] = []; let fitSettles: ReturnType<typeof setTimeout> | undefined;
let refused: { asked: Size; given: Size } | undefined;
// A window manager that adjusts or refuses a fit leaves a size between these. Any other size is a resize by the user.
function fromFit(size: Size) {
  const asked = fitSizes.at(-1);
  const within = (side: keyof Size) => { const sides = fitSizes.map(each => each[side]); return size[side] >= Math.min(...sides) - 1 && size[side] <= Math.max(...sides) + 1; };
  if (!asked || !within('width') || !within('height')) return false;
  refused = sameSize(size, asked) ? undefined : { asked, given: { width: size.width, height: size.height } };
  return true;
}
function resize(width: number, height: number, anchored = true, top?: number) {
  if (!window) return;
  const area = bounds(); const old = window.getBounds();
  const w = Math.max(280, Math.min(Math.round(width), area.width));
  const h = Math.max(collapsed ? COLLAPSED.least : 120, Math.min(Math.round(height), area.height));
  const x = Math.max(area.x, Math.min(old.x, area.x + area.width - w));
  const y = Math.max(area.y, Math.min(top ?? (anchored ? old.y + old.height - h : old.y), area.y + area.height - h));
  // Settings can ask for more height than the screen has on every refresh. Repeating the same bounds would hide a resize by the user.
  if (x === old.x && y === old.y && w === old.width && h === old.height) return;
  // Every resize makes the page ask for its fit again: repeating a refused one would never end.
  if (refused && sameSize(refused.asked, { width: w, height: h }) && sameSize(refused.given, old)) return;
  fitSizes.push({ width: old.width, height: old.height }, { width: w, height: h });
  clearTimeout(fitSettles); fitSettles = setTimeout(() => { fitSizes = []; }, 150);
  window.setBounds({ x, y, width: w, height: h });
}

function geometry() {
  const current = window!.getBounds();
  fullSize = { width: current.width, height: collapsed ? fullSize.height : current.height };
  return { ...fullSize, x: current.x, y: current.y, manualSize };
}
// Settings are added when the write runs, so queued geometry keeps only saved settings.
const writeGeometry = (content: ReturnType<typeof geometry>, settings: WindowStartup, view: ImageView, place: PinPlace, { usageProviders, limitStrip, limitContent }: UsageSettings) =>
  atomic(join(dataDir, 'window.json'), { ...content, ...(settings.position || settings.size ? { startup: settings } : {}), ...(view === 'window' ? {} : { imageView: view }), ...(place === 'above' ? {} : { pinPlace: place }), ...(usageProviders.length ? { usageProviders } : {}), ...(limitStrip === 'red' ? {} : { limitStrip }), ...(isDeepStrictEqual(limitContent, DEFAULT_LIMIT_CONTENT) ? {} : { limitContent }) });
function saveGeometry() {
  if (!window || !geometryReady) return;
  const content = geometry();
  // Geometry is best-effort; it must not poison draft writes or trap a read-only window.
  geometryWrites = geometryWrites.then(() => writeGeometry(content, startup, imageView, pinPlace, usageSettings))
    .catch(() => log('Cannot save Electron window geometry.'));
  return geometryWrites;
}

function popupMenu(request: MenuRequest, judged: boolean): Promise<MenuAction | null> {
  if (!window || closing || activeMenu) return Promise.resolve(null);
  const owner = window;
  return new Promise(resolve => {
    let selected: MenuAction | null = null;
    // Native menus cannot load SVG: icons/menu holds 16/32 px PNG copies in a grey readable on light and dark menus.
    const item = (id: MenuAction, label: string, icon: string): Electron.MenuItemConstructorOptions => ({ id, label,
      icon: nativeImage.createFromPath(join(__dirname, 'icons', 'menu', `${icon}-symbolic.png`)), click: () => { selected = id; } });
    const separator: Electron.MenuItemConstructorOptions = { type: 'separator' };
    const menu = Menu.buildFromTemplate([
      item('select', 'Select tasks…', 'edit-select-all'), { ...item('find', 'Find tasks…', 'edit-find'), accelerator: 'CmdOrCtrl+F', registerAccelerator: false }, item('filter', 'Filter by tag…', 'view-filter'), separator,
      item('later', 'Later and reminders', 'preferences-system-notifications'),
      item('archive', request.unchecked ? `Archive (${request.unchecked} to check)` : 'Archive', 'archive'), item('commands', 'Command history', 'command-history'), ...(judged ? [item('judgeLog', 'Judge log', 'scroll')] : []), item('usage', 'Usage', 'claude-usage'), separator,
      collapsed ? item('collapse', 'Expand checklist', 'view-expand') : item('collapse', 'Collapse checklist', 'view-collapse'),
      phoneOn ? item('phoneOff', 'Stop phone connection', 'smartphone') : item('phoneOn', 'Allow phone connection', 'smartphone'), separator,
      item('drafts', 'Recover edit drafts…', 'document-revert'), separator, item('close', 'Quit Pinote', 'window-close'),
    ]);
    const content = owner.getContentBounds();
    activeMenu = menu;
    menu.popup({ window: owner,
      // With an owning window, Electron interprets these as content-relative DIPs.
      x: Math.min(request.x, content.width - 1),
      y: Math.min(request.y, content.height - 1),
      callback: () => { if (activeMenu === menu) activeMenu = undefined; resolve(selected); },
    });
  });
}

async function boot() {
  // Before respawning the backend, ensure our inherited profile paths were not
  // already lossily decoded by Node. Do not log to an unverified profile.
  try { await processEnvironment(process.pid); }
  catch { console.error('Cannot verify Pinote startup paths as UTF-8.'); app.exit(1); return; }
  // Profile paths are joined lexically here but resolved through symlinks by the backend.
  verifyProfilePaths(process.env, ['HOME', 'XDG_STATE_HOME', 'XDG_CONFIG_HOME']);
  const bundles = join(app.isPackaged ? process.resourcesPath : __dirname, 'pinote-backend');
  const bundle = join(bundles, 'bridge.mjs');
  const command = backendCommand(bundle);
  const connect = () => new Backend(command.executable, process.env, command.args, timing => perf.record('backend', timing));
  const backend = connect(), summaries = connect(), usage = connect(), judging = connect();
  const hello = await backend.call('handshake', {});
  started('handshakeMs');
  if (!hello.ok) throw new Error(hello.error.message);
  const identity = hello.result as { protocol?: unknown; database?: unknown; version?: unknown };
  if (identity.protocol !== 1 || typeof identity.database !== 'string' || !isAbsolute(identity.database) || !supportsDelegation(identity.version)) throw new Error('Incompatible Pinote backend; install Pinote 0.65.0+ with protocol 1.');
  const database = identity.database;
  const hash = createHash('sha256').update(database).digest('hex').slice(0,32);
  dataDir = join(dirname(identity.database), 'electron');
  const profile = join(xdg('XDG_STATE_HOME', '.local/state'), 'pinote', 'electron', hash);
  await mkdir(profile, { recursive: true, mode: 0o700 });
  // Electron's singleton lock must follow the database even when XDG_STATE_HOME differs.
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  app.setPath('userData', join(dataDir, 'profile')); app.setPath('sessionData', join(profile, 'session'));
  if (!app.requestSingleInstanceLock()) { app.quit(); return; }
  app.on('second-instance', () => { if (window) { if (window.isMinimized()) window.restore(); window.show(); window.focus(); } });
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  logFile = join(profile, 'app.log');
  perf.open(join(profile, 'perf.log'));
  const chainNotes = notesVersion(database);
  const localData = notesVersion(database + '.local.db');
  const localVersion = () => { try { return LocalStore.path(database, false) ? localData.read() : 'none'; } catch { return undefined; } };
  // Changes after another process commits to either database; an undefined part means it cannot tell.
  const dataVersions = () => ({ notes: chainNotes.read(), local: localVersion() });
  // The page's first list, read while the window loads. The versions come first, so a change during the read shows.
  let firstList: { versions: ReturnType<typeof dataVersions>; response: Promise<Result<unknown> | undefined> } | undefined =
    { versions: dataVersions(), response: backend.call('snapshot', { view: 'active' }).catch(() => undefined) };
  /** Used at most once, and only if nothing was written since it was requested. */
  const takeFirstList = async () => {
    const first = firstList; firstList = undefined;
    if (!first) return;
    const response = await first.response, { notes, local } = dataVersions();
    const reason = !response?.ok ? 'it could not be read' : notes === undefined || local === undefined ? 'changes cannot be checked'
      : notes !== first.versions.notes || local !== first.versions.local ? 'data changed' : '';
    log(reason ? `Startup task list discarded: ${reason}` : 'Startup task list used');
    return reason ? undefined : response;
  };
  // Window saves interrupted by a kill leave their temporary files. The lock is held, so no save is running.
  for (const name of await readdir(dataDir).catch(() => [])) if (/^window\.json\.[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}\.tmp$/.test(name)) await rm(join(dataDir, name), { force: true }).catch(error => logFailure('Cannot remove an old window save.', error));
  try {
    const raw = await readFile(join(dataDir, 'state.json'), 'utf8');
    if (Buffer.byteLength(raw) > MAX_STATE_FILE_BYTES) throw new Error('Oversized state');
    const value: unknown = JSON.parse(raw);
    const old = value as { clearedLaunch?: object; taskLaunch?: Record<string, { options?: object } | null> | null; edits?: Record<string, { pendingLaunch?: object } | null> | null; duplicateDetection?: unknown; decisionModel?: unknown; judgeFollowUps?: unknown; judgeAcceptsTasks?: unknown } | null;
    // Pi Child's models are no longer chosen here. Its older Light worker was removed too.
    for (const saved of [old, old?.clearedLaunch, ...Object.values(old?.taskLaunch ?? {}).map(own => own?.options), ...Object.values(old?.edits ?? {}).map(edit => edit?.pendingLaunch)] as (Record<string, unknown> | null | undefined)[])
      if (saved && typeof saved === 'object') for (const key of ['childModel', 'childThinking', 'lightModel', 'lightThinking']) delete saved[key];
    // Automatic duplicate detection was removed. Summaries never used its model.
    if (old) { delete old.duplicateDetection; delete old.decisionModel; }
    // The judge suggests follow-up tasks to the user. Agents no longer save them on their own.
    if (old) { delete old.judgeFollowUps; delete old.judgeAcceptsTasks; }
    if (dropAssignment(value)) log('Controls for assigning tasks to agents were removed from the saved layouts.');
    if (!validState(value)) throw new Error('Invalid state');
    // Entries that held only removed options.
    for (const [id, own] of Object.entries(value.taskLaunch ?? {})) if (!Object.keys(own.options).length) delete value.taskLaunch![id];
    if (value.taskLaunch && !Object.keys(value.taskLaunch).length) delete value.taskLaunch;
    if (value.clearedLaunch && !Object.keys(value.clearedLaunch).length) delete value.clearedLaunch;
    delete (value as { creationFields?: unknown }).creationFields; // New-task field pickers were removed.
    delete (value as { kittyLaunchOptions?: unknown }).kittyLaunchOptions; // Launch options now apply to every Start in Kitty.
    // Migrate the newest use of each model once. Starts no longer reorder model selections.
    if (value.launchHistory?.some(row => row.launchModel)) {
      const models = value.modelHistory ??= [], commands = new Set<string>();
      for (const { kittyStartCommand, launchModel, launchThinking } of value.launchHistory) {
        if (kittyStartCommand) commands.add(kittyStartCommand);
        if (launchModel && models.length < LAUNCH_HISTORY_LIMIT && !models.some(item => item.model === launchModel))
          models.push({ model: launchModel, ...(launchThinking && { thinking: launchThinking }) });
      }
      value.launchHistory = [...commands].map(kittyStartCommand => ({ kittyStartCommand }));
    }
    if (adoptStatusIcons(value)) log('Icons chosen for statuses moved to their own settings.');
    value.seenSettings = seenBefore(SETTINGS_LIST, value.seenSettings);
    state = durableState = value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { readonly = true; state.warning = UNREADABLE_STATE; }
    else state.seenSettings = allSeen(SETTINGS_LIST); // Nothing is new on a first install.
  }
  // Icon files nothing saved uses were picked for a change that was never saved, or replaced since.
  if (!readonly) {
    const directory = join(dataDir, 'action-icons'), used = new Set([...state.customActions ?? [], ...state.toolbar?.next ?? []].map(action => action.icon).concat(Object.values(state.icons ?? {}), (state.statuses ?? []).map(({ icon }) => icon)));
    for (const name of await readdir(directory).catch(() => [])) if (customIconFile(name) && !used.has(name)) await rm(join(directory, name), { force: true }).catch(() => {});
  }
  try {
    const value: unknown = JSON.parse(await readFile(join(dataDir, 'phone.json'), 'utf8'));
    if (!validPhoneConfig(value)) throw new Error('Invalid phone link settings');
    phone = value;
  } catch (error) {
    // Turning the link on writes a new pairing code.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { phoneProblem = 'The saved phone link settings could not be read, so the link is off.'; log('Cannot read phone link settings.'); }
  }
  await app.whenReady();
  const watcherHost = () => import(pathToFileURL(join(bundles, 'service/watcher-host.mjs')).href);
  let watcherSaving = false;
  // Settings → Data: main resolves every path it shows or reveals; the renderer only names a file.
  let dataPaths: Record<DataFile, string> | undefined;
  const dataStats = async (): Promise<DataStats> => {
    const response = await backend.call('stats', {});
    if (!response.ok) throw new Error(response.error.message);
    const path = resolve((await watcherHost()).settingsPath() as string);
    const bytes = await stat(path).then(file => file.size, (error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error; });
    const result = response.result as Operations['stats']['result'];
    dataPaths = { database: result.database.path, settings: path, log: result.log.path };
    return { ...result, settings: { path, bytes }, home: homedir() };
  };
  // Field watchers run exactly as long as this desktop; Pi sessions read their saved results.
  let watching: Awaited<typeof watchers>, watchersSettled = false;
  const startWatchers = async () => {
    if (watchersStop) return;
    try {
      const { startFieldWatchers } = await watcherHost() as WatcherHost;
      const started = await startFieldWatchers({
        log: event => log(`Pinote field watchers: ${event}`),
      });
      log('Pinote field watchers started');
      return watching = { ...started, close: async () => { await started.close(); log('Pinote field watchers stopped'); } };
    } catch (error) { logFailure('Pinote field watchers did not start; check the watcher state directory. The desktop remains usable.', error); }
  };
  const styleNonce = randomUUID();
  const assets = new Set(['index.html','renderer.js','image.html','image.js','style.css', ...readdirSync(join(__dirname, 'icons')).filter(f => /^[\w-]+\.svg$/.test(f)).map(f => `icons/${f}`)]);
  // Stored images never change under their hash: keep recent ones in memory and drop pruned ones.
  const images = new Map<string, { mime: string; bytes: Buffer }>(); let imageBytes = 0;
  // An image or attached Markdown file; null for one the backend no longer has. `strict` throws when it cannot be read instead.
  const loadStored = async (hash: string, strict = false) => {
    const cached = images.get(hash);
    if (cached) { images.delete(hash); images.set(hash, cached); return cached; }
    const response = await backend.call('image', { hash });
    if (!response.ok && strict) throw new Error(response.error.message);
    if (!response.ok || !(response.result as Operations['image']['result']).found) return null;
    const { mime, data } = response.result as { mime: string; data: string };
    // An overlapping request for the same image may have cached it meanwhile.
    if (images.has(hash)) return images.get(hash)!;
    const image = { mime, bytes: Buffer.from(data, 'base64') };
    images.set(hash, image); imageBytes += image.bytes.length;
    for (const [key, value] of images) { if (imageBytes <= 64 * 1024 * 1024) break; images.delete(key); imageBytes -= value.bytes.length; }
    return image;
  };
  const loadImage = async (hash: string) => { const stored = await loadStored(hash); return stored?.mime === MARKDOWN ? null : stored; };
  const forgetImages = (hashes?: string[]) => {
    for (const hash of hashes ?? [...images.keys()]) { const image = images.get(hash); if (image) { images.delete(hash); imageBytes -= image.bytes.length; } }
  };
  protocol.handle('pinote-app', async request => {
    const url = new URL(request.url);
    const path = decodeURIComponent(url.pathname).replace(/^\//,'');
    const image = /^images\/([0-9a-f]{64})$/.exec(path), actionIcon = /^action-icons\/([0-9a-f]{64}\.(?:svg|png))$/.exec(path);
    if (request.method !== 'GET' || url.protocol !== 'pinote-app:' || url.hostname !== 'ui' || url.port !== '' || url.username || url.password || url.search || !image && !actionIcon && !assets.has(path)) return new Response('Not found', { status: 404 });
    // A custom action's own icon file, shown only as an image: nothing in it runs or loads.
    if (actionIcon) {
      const bytes = await readFile(join(dataDir, 'action-icons', actionIcon[1])).catch(() => null);
      return bytes ? new Response(new Uint8Array(bytes), { headers: { 'Content-Type': actionIcon[1].endsWith('.png') ? 'image/png' : 'image/svg+xml', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'", 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' } }) : new Response('Not found', { status: 404 });
    }
    if (image) {
      const found = await loadImage(image[1]).catch(() => null);
      return found ? new Response(new Uint8Array(found.bytes), { headers: { 'Content-Type': found.mime, 'Content-Security-Policy': "default-src 'none'", 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' } }) : new Response('Not found', { status: 404 });
    }
    const rawContent = await readFile(join(__dirname, path));
    const content = path === 'index.html' ? rawContent.toString().replace('PINOTE_STYLE_NONCE', styleNonce) : rawContent;
    const mime = path.endsWith('.js') ? 'text/javascript' : path.endsWith('.css') ? 'text/css' : path.endsWith('.svg') ? 'image/svg+xml' : 'text/html';
    return new Response(content, { headers: { 'Content-Type': mime, 'Content-Security-Policy': `default-src 'none'; script-src 'self'; style-src 'self' 'nonce-${styleNonce}'; img-src 'self'; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; object-src 'none'`, 'X-Content-Type-Options': 'nosniff' } });
  });
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  session.defaultSession.on('will-download', event => event.preventDefault());
  let area = screen.getDisplayNearestPoint({ x:25, y:1300 }).workArea;
  let position: { x: number; y: number } | undefined;
  try {
    const saved = JSON.parse(await readFile(join(dataDir, 'window.json'), 'utf8'));
    // Fixed start-up values replace the last position and/or size; the last ones are still saved.
    if (validWindowStartup(saved.startup)) startup = saved.startup;
    if (IMAGE_VIEWS.includes(saved.imageView)) imageView = saved.imageView;
    if (PIN_PLACES.includes(saved.pinPlace)) pinPlace = saved.pinPlace;
    if (LIMIT_STRIPS.includes(saved.limitStrip)) usageSettings = { ...usageSettings, limitStrip: saved.limitStrip };
    if (saved.usageProviders !== undefined) {
      const providers = usageProviders(saved.usageProviders);
      if (providers) usageSettings = { ...usageSettings, usageProviders: providers }; else log('Ignored invalid usageProviders in window.json; none is on.');
    }
    if (saved.limitContent !== undefined) {
      const content = limitContent(saved.limitContent);
      if (content) usageSettings = { ...usageSettings, limitContent: content }; else log('Ignored invalid limitContent in window.json; using the defaults.');
    }
    const at = startup.position ?? (Number.isSafeInteger(saved.x) && Number.isSafeInteger(saved.y) ? { x: saved.x, y: saved.y } : undefined);
    if (at) { position = { ...at }; area = screen.getDisplayNearestPoint(position).workArea; fixedTop = startup.position?.y; }
    const size = startup.size ?? (Number.isFinite(saved.width) && Number.isFinite(saved.height) ? saved : undefined);
    if (size) { fullSize = { width: Math.max(280, Math.min(size.width,area.width)), height: Math.max(120,Math.min(size.height,area.height)) }; manualSize = !!startup.size || saved.manualSize !== false; }
  } catch { /* Missing/invalid geometry never damages drafts or task data. */ }
  const x = Math.max(area.x, Math.min(position?.x ?? area.x + 25, area.x + area.width - fullSize.width));
  collapsed = state.collapsed ?? false;
  const height = collapsed ? collapsedHeight : fullSize.height;
  const y = Math.max(area.y, Math.min(position?.y ?? area.y + area.height - height - 25, area.y + area.height - height));
  const bottom = y + height, keepTop = fixedTop;
  // Without a menu of its own, Electron's default one stays active: Ctrl+W quits Pinote and Ctrl+R reloads it, dropping unsaved typing.
  if (process.platform !== 'darwin') Menu.setApplicationMenu(Menu.buildFromTemplate([{ role: 'editMenu' },
    { label: 'View', submenu: [{ role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, ...(app.isPackaged ? [] : [{ role: 'toggleDevTools' as const }])] }]));
  window = new BrowserWindow({ width: fullSize.width, height, x, y,
    minWidth: 280, minHeight: collapsed ? COLLAPSED.least : 120, type: 'utility', frame: false, show: false, title: 'Pinote Electron', backgroundColor: '#232832', alwaysOnTop: true,
    webPreferences: { preload: join(__dirname, 'preload.cjs'), nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true, spellcheck: false, devTools: !app.isPackaged },
  });
  const viewer = imageViewer(window, loadImage, () => imageView);
  window.webContents.setWindowOpenHandler(() => ({ action:'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.on('will-attach-webview', event => event.preventDefault());
  window.webContents.on('render-process-gone', (_event, { reason, exitCode }) => {
    if (exiting) return;
    activeMenu?.closePopup(window);
    log(`Renderer exited unexpectedly; drafts and any uncertain operation were preserved. Cause: ${reason}, exit code ${exitCode}`);
    state.warning = warning; uncertain = true; closing = true;
    void (async () => {
      // Revoke Pi's database access before recovery can block on tasks or a draft prompt.
      await stopPhone();
      await tasks;
      await phoneWrites.catch(() => {});
      if (!readonly) for (;;) {
        try { await persist(); break; }
        catch {
          const result = await dialog.showMessageBox(window!, {
            type: 'warning', message: 'Recovered drafts could not be saved.',
            detail: 'Pinote will stay open to preserve recovered text. Restore access to draft storage and retry, or copy the recovered state before quitting. No task operation will be replayed.',
            buttons: ['Retry saving', 'Copy recovered state', 'Quit without saving'], defaultId: 0, cancelId: 0,
          });
          if (result.response === 1) clipboard.writeText(JSON.stringify(state));
          if (result.response === 2) break; // Explicit user consent to discard unsaved recovery state.
        }
      }
      exiting = true; window?.destroy(); app.quit();
    })().catch(() => log('Cannot show recovery controls; recovered drafts remain in memory. Do not force quit before recovering them.'));
  });
  window.on('ready-to-show', () => { window?.show(); window?.focus(); });
  window.once('show', () => started('shownMs'));
  window.once('show', () => setTimeout(() => {
    if (!window) return;
    const current = window.getBounds();
    // Clamp against the height actually shown, which a first content fit may have changed.
    window.setBounds({ x, y: Math.max(area.y, keepTop === undefined && !state.composerAtTop ? bottom - current.height : Math.min(keepTop ?? y, area.y + area.height - current.height)), width: current.width, height: current.height });
    setTimeout(() => { geometryReady = true; }, 150);
  }, 100));
  window.on('resize', () => {
    if (!window || fromFit(window.getBounds()) || !geometryReady || collapsed) return;
    if (!manualSize) { const { width, height } = window.getBounds(); log(`Window resized to ${width}x${height} by the user: it no longer fits its content.`); }
    manualSize = true; fitSizes = [];
    void saveGeometry();
  });
  window.on('move', () => {
    if (fitSizes.length) return;
    refused = undefined; // Another place may have room for it.
    void saveGeometry();
  });
  window.on('close', event => {
    if (exiting) return;
    event.preventDefault();
    if (!closing) { closing = true; activeMenu?.closePopup(window); window?.webContents.send('close-requested'); }
  });
  const savePhone = () => phoneWrites = phoneWrites.catch(() => {}).then(() => atomic(join(dataDir, 'phone.json'), phone));
  // The outbox lives only for this send, on this pairing. Keep returning the
  // same snapshot until the phone acknowledges its committed local copy.
  let outbox: { delivery: { batch: string; tasks: unknown[]; hashes: string[] }; photos: Map<string, string>; finish(ok: boolean): void; reject(error: Error): void } | undefined;
  let preparing: string | undefined;
  const finishSend = (ok: boolean) => { preparing = undefined; outbox?.finish(ok); outbox = undefined; };
  let liveTasks: LiveTasks | undefined;
  const stopLive = () => {
    const old = liveTasks; liveTasks = undefined;
    try { old?.close(); } catch { log('Could not finalize live tasks.'); }
  };
  // "Turn off after receiving": the batch being saved and the one saved on this connection. No other batch is taken.
  let importing: unknown, saves = 0, received: unknown, transfers = 0, ending: ReturnType<typeof setInterval> | undefined;
  // Follows the saved choice, not one still being written.
  let phoneOnce = !!state.phoneOnce;
  const oneTransfer = () => phoneOnce && !liveTasks;
  const resetTransfer = () => { transfers++; clearInterval(ending); importing = received = undefined; saves = 0; };
  // The delay lets the reply out. Tasks waiting for the phone are delivered or cancelled first.
  const endAfter = (batch: unknown) => {
    received = batch;
    ending = setInterval(() => {
      if (oneTransfer() && !outbox && !preparing) { log('Phone link: tasks received, turning off'); void stopPhone(); }
    }, 2000);
  };
  const phoneHandle = async (request: PhoneRequest): Promise<PhoneReply> => {
    if (exiting || closing || !window || window.isDestroyed()) return { ok: false, error: 'Pinote is closing.' };
    if (request.op === 'prompts') return { ok: true, prompts: (await piPromptNames()).slice(0, 4096) };
    if (request.op === 'tags') {
      // All views include every tag. Scheduled avoids active-view writes and loading the archive.
      const snapshot = await backend.call('snapshot', { view: 'scheduled' });
      if (!snapshot.ok) return { ok: false, error: 'Could not load tag names.' };
      return { ok: true, tags: (snapshot.result as Snapshot).tags.map(tag => tag.name).sort().slice(0, 4096) };
    }
    if (Object.hasOwn(request, 'live')) {
      if (!liveTasks || readonly || state.warning || phoneSaving) return { ok: false, error: 'Enable Live tasks in Settings → Phone on the computer.' };
      return liveTasks.handle(request.live);
    }
    if (Array.isArray(request.tasks) && !request.tasks.length && request.attachments === true && Array.isArray(request.fetch)) {
      const pending = outbox;
      if (!pending || readonly || state.warning || request.batch !== pending.delivery.batch ||
          request.fetch.length > pending.photos.size || !request.fetch.every(hash => typeof hash === 'string' && pending.photos.has(hash)))
        return { ok: false, error: 'This delivery is no longer available.' };
      return { ok: true, images: Object.fromEntries(request.fetch.map(hash => [hash, pending.photos.get(hash)])) };
    }
    if (Array.isArray(request.tasks) && !request.tasks.length && Object.keys(request).every(k => ['tasks', 'ack', 'attachments'].includes(k))) {
      if (outbox && request.ack === outbox.delivery.batch) finishSend(true);
      if (!outbox || readonly || state.warning) return { ok: true };
      if (outbox.delivery.hashes.length && request.attachments !== true) {
        const error = 'Update Pinote on the phone to receive images.';
        outbox.reject(new Error(error));
        outbox = undefined;
        return { ok: false, error };
      }
      return { ok: true, delivery: outbox.delivery };
    }
    if (Buffer.byteLength(JSON.stringify(request.tasks ?? [])) > 4 * 1024 * 1024 || Buffer.byteLength(JSON.stringify(request.images ?? {})) > 8 * 1024 * 1024)
      return { ok: false, error: 'Select fewer tasks or images.' };
    const batch = Array.isArray(request.tasks) && request.tasks.length && oneTransfer() ? request.batch : undefined;
    // A retry of the same batch is answered again; the backend saves it only once.
    if (batch !== undefined && (importing ?? received ?? batch) !== batch) {
      log('Phone link: refused another transfer');
      return { ok: false, error: 'This computer accepts one transfer at a time. Allow the connection there again, then resend.' };
    }
    const turn = transfers;
    if (batch !== undefined) { importing = batch; saves++; }
    let response: Awaited<ReturnType<typeof callBackend>>;
    try { response = await callBackend('phone_transfer', request); } finally { if (batch !== undefined && turn === transfers && !--saves) importing = undefined; }
    const done = 'result' in response ? response.result as Operations['phone_transfer']['result'] : undefined;
    if (done?.missing) return { ok: true, missing: done.missing };
    if (done && batch !== undefined && turn === transfers && received === undefined) endAfter(batch);
    return done ? { ok: true } : { ok: false, error: (response as { error: { message: string } }).error.message };
  };
  const showPhoneStatus = () => { if (window && !window.isDestroyed()) window.webContents.send('phone-status', phoneStatus()); };
  const listenPhone = async () => {
    if (!phoneOn || !phone || phoneServer) return;
    const port = phone.port, paired = phone.key;
    phoneUnheard?.stop();
    try { phoneServer = await startPhoneLink({ port, key: () => Buffer.from(paired, 'base64url'),
      handle: request => phoneOn && phone?.key === paired ? phoneHandle(request) : Promise.resolve({ ok: false, error: 'Phone link closed.' }), latest: phone.latest,
      // Saved, so that a request captured earlier is still refused after the link or Pinote starts again.
      onTaken: async ts => { if (phone?.key === paired) { phone = { ...phone, latest: ts }; await savePhone(); } }, idleMs: PHONE_IDLE_MS, keepOpen: () => !!liveTasks, onIdle: () => void stopPhone() }); phoneProblem = ''; log('Phone link listening'); }
    catch (error) { phoneProblem = `Cannot listen on port ${port}; another program may use it. Create a new pairing code to use another port.`; logFailure('Phone link cannot listen.', error); phoneUnheard = idleTimer(PHONE_IDLE_MS, () => void stopPhone()); }
    showPhoneStatus();
  };
  // By the switch, or after the idle time: the pairing stays.
  const stopPhone = async () => {
    finishSend(false); resetTransfer();
    stopLive(); phoneOn = false; phoneStops++; phoneProblem = ''; phoneUnheard?.stop();
    const server = phoneServer; phoneServer = undefined;
    showPhoneStatus();
    if (server) { await server.close(); log('Phone link stopped'); }
  };
  const phoneStatus = (): PhoneStatus => {
    const hosts = lanAddresses(networkInterfaces()), problem = phoneProblem || (phoneOn && !hosts.length ? 'This computer has no local network address.' : '');
    if (!phoneOn || !phone) return { enabled: false, listening: false, hosts, ...(problem ? { problem } : {}) };
    let qr: string[] | undefined;
    if (phoneServer && hosts.length) {
      const code = qrcode(0, 'M'); code.addData(pairingUri(phone, hosts, hostname())); code.make();
      const size = code.getModuleCount();
      qr = Array.from({ length: size }, (_, row) => Array.from({ length: size }, (_, column) => code.isDark(row, column) ? '1' : '0').join(''));
    }
    return { enabled: true, live: !!liveTasks, listening: !!phoneServer, port: phone.port, hosts, ...(qr ? { qr } : {}), ...(problem ? { problem } : {}) };
  };
  let actionSaving = false; const actionFolders = new Map<number, { created: string; tag: string | null; folder: string | null; directory: string; sessions: string[]; lost?: string; settled: number }>();
  /** The global launch options with its tag's in their place, then the task's own; null in either means none. `created` tells tasks of different databases apart. */
  const launchSelection = (task: number, created: string, tag: string | null | undefined, saved = state): LaunchSelection & { ownStartCommand?: true } => {
    const { kittyStartCommand, launchModel, launchThinking, launchJudge } = saved, own = saved.taskLaunch?.[task];
    const merged = { kittyStartCommand, launchModel, launchThinking, launchJudge, ...tagLaunch(saved, tag), ...(own?.created === created && { ...own.options, ownStartCommand: !!own.options.kittyStartCommand }) };
    return Object.fromEntries(Object.entries(merged).filter(([, value]) => value));
  };
  /** For the log: which options replace the global ones. */
  const launchSources = (task: number, created: string, tag: string | null | undefined, saved = state) => {
    const own = saved.taskLaunch?.[task], keys = [
      ['its own options', own?.created === created ? Object.keys(own.options) : []],
      ['its tag’s options', Object.keys(tagLaunch(saved, tag))]] as const;
    return keys.filter(([, names]) => names.length).map(([source, names]) => `${source}: ${names.join(', ')}`).join('; ');
  };
  // Expansion stays in the backend, with the checked task revision.
  const actionOptions = (action: CustomAction, launch: ReturnType<typeof launchSelection>, saved = state) => {
    const { command } = action, start = action.id === KITTY_ACTION.id;
    const { kittyStartCommand, launchModel, launchThinking } = launch;
    const startCommand = start && action.mode === 'kitty' && action.handoff ? kittyStartCommand : undefined;
    const piLaunch = start && /(?:^|\/)pi$/.test(command[0]) && !!(launchModel || launchThinking);
    const prompt = startCommand || !action.handoff ? undefined : action.prompt ?? saved.kittyStartPrompt;
    const model = command.some(part => /\{launch:model(?:\|[^{}]*)?\}/.test(part));
    return {
      command, ...(startCommand && { startCommand, ...(launch.ownStartCommand && { ownStartCommand: true as const }) }), ...(prompt === undefined ? {} : { prompt }),
      ...(piLaunch && { piLaunch }),
      ...(launchModel && (piLaunch || model) && { launchModel }),
      ...(launchThinking && (piLaunch || command.some(part => /\{launch:thinking(?:\|[^{}]*)?\}/.test(part))) && { launchThinking }),
    };
  };
  // Remember the saved path even when it is unavailable and a native pick is needed.
  const tagFolder = async (id: number) => {
    const snapshot = await backend.call('snapshot', { view: 'active' });
    if (!snapshot.ok) throw new Error(snapshot.error.message);
    const { notes, tags, lostSessions, questions } = snapshot.result as Snapshot, note = notes.find(task => task.id === id), lost = lostSessions?.[id], asked = questions?.[id]?.resume;
    if (!note) throw new Error('This task changed elsewhere. Refresh before trying again.');
    const tag = tags.find(saved => saved.name === note.tag), folder = tag?.folder ?? null;
    return { created: note.created_at, tag: note.tag, folder, directory: tag?.available === false ? null : folder, 
      // A conversation carried over by /new holds the task without being recorded on it.
      sessions: [...note.pi_sessions, ...(lost ? [lost] : []), ...(asked ? [asked] : [])], lost };
  };
  const validAlerts = (ids: unknown): ids is string[] => Array.isArray(ids) && ids.length <= 4096 && ids.every(id => typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id));
  const releaseAlerts = async (id: number, alerts: string[]) => {
    const host = await watchers;
    if (watchersStop || !host) throw new Error('Field watchers are not running.');
    try { log(`Watcher alerts released to the agent of task ${id}: ${host.wake(id, alerts, durableState.alertSession?.auto === 'judge')}`); }
    catch (error) { logFailure(`Watcher alerts of task ${id} were not released`, error); throw new Error('Could not wake the agent. Try again.'); }
  };
  // The alert session: its queue is in the watchers' database, its tab in Kitty.
  const startAlertSession = async (host: Pick<NonNullable<typeof watching>, 'alertQueue'>, session?: string) => {
    const { model, thinking, tabTitle } = durableState.alertSession ?? {};
    const named = tabTitle && supportsBackend(identity.version, 122);
    const started = await backend.call('alert_session', { action: 'start', ...(session && { session }), ...(model && { launchModel: model }), ...(thinking && { launchThinking: thinking }), ...(named && { tabTitle }) });
    log(`Alert session ${session ? 'reopened' : 'opened'} in Kitty with ${model ?? 'the Pi default model'}${thinking ? `, thinking ${thinking}` : ''}${tabTitle ? named ? ', own tab name' : ', default tab name: the backend is too old' : ''}: ${started.ok ? 'ok' : started.error.code}`);
    if (!started.ok) { host.alertQueue.notStarted(); throw new Error(started.error.message); }
  };
  const judgeSettings: JudgeRunner['settings'] = () => {
    const { judgeModel: model, judgeThinking: launchThinking, judgeMergesSince: mergesSince, judgeMarksDone: marksDone, judgeStartsNext: startsNext, judgeStartsEarly: startsEarly, judgeLinksFollowUps: links, judgeSendsSince: sendsSince, judgeResumes: resumes, judgeSends: sends, judgeExpired: expired, judgeExpiredTokens: expiredTokens, judgeReason: length, judgeAccepts: accepts } = durableState;
    if (!watching || watchersStop || closing || exiting || readonly || state.warning || !supportsBackend(identity.version, 125)) return;
    return { model: model ?? '', launchThinking, mergesSince, marksDone, startsNext, sendsSince, resumes, sends, expired, expiredTokens, cacheMinutes: durableState.alertSession?.cacheMinutes, ...(supportsBackend(identity.version, 129) && { length }), ...(supportsBackend(identity.version, 134) && { links }), ...(supportsBackend(identity.version, 137) && { accepts }), ...(supportsBackend(identity.version, 138) && { startsEarly }),
      // An older backend judges as if the agent may save follow-up tasks, so it would be sent back for those alone.
      ...(!supportsBackend(identity.version, 131) && { sendsBarred: 'this needs Pinote 0.131.0+' }), on: task => !!judgeSource(durableState, task),
      ...(supportsBackend(identity.version, 143) && { asks: !!model && !durableState.judgeOff }) };
  };
  const stillJudged = (task: { id: number; created_at: string }) => () => !!judgeSettings()?.on(task);
  const ownTasks = () => chainNotes.read() === undefined ? [] : chainNotes.ownTasks();
  /** Opens the closed Pi session of a task in a background tab, for what was left there. */
  const resumeOwn = async ({ id, updated_at: revision }: { id: number; updated_at: string }, session: string, allowed: () => boolean): Promise<{ failed?: string; retry?: boolean }> => {
    const settled = await tagFolder(id).catch(() => undefined);
    if (!settled) return { retry: true, failed: 'the task could not be read' };
    const { tag, folder, directory } = settled;
    if (!directory) return { failed: 'its tag has no available folder' };
    const response = await callBackend('kitty', { id, revision, tag, folder, directory, command: ['pi', '--session', session], handoff: true, resume: session, background: true,
      ...(state.kittyTabTitle === undefined ? {} : { tabTitle: state.kittyTabTitle }) }, undefined, allowed) as Result<Operations['kitty']['result']>;
    if (response.ok || response.error.code === 'unknown') return {}; // It may be open: it then takes what was left, or the wait for it ends.
    return response.error.code === 'invalid' ? { failed: response.error.message } : { retry: true, failed: response.error.message };
  };
  const alerts = alertRouter({
    database, log, failed: logFailure,
    host: () => watchersStop || closing ? undefined : watching,
    settings: () => durableState.alertSession ?? {},
    ready: () => !exiting && !readonly && !state.warning,
    judged: () => { const own = judgeSettings(); return new Map(own ? ownTasks().filter(task => own.on(task) && judgeable(task)).map(task => [task.id, task]) : []); },
    open: host => startAlertSession(host), resume: (task, session, wanted) => resumeOwn(task, session, wanted),
    sent: () => judge.withdraw(), note: (task, step) => judge.note(task, step),
  });
  // The page follows a judgement in steps of a tenth of a second.
  let watched: ReturnType<typeof setTimeout> | undefined;
  const showJudging = () => { watched = undefined; if (window && !window.isDestroyed() && !closing) window.webContents.send('judge-live', judge.live() ?? null); };
  const judge = judgeRunner({
    database, log, changed: text => { if (!text) { clearTimeout(watched); showJudging(); } else watched ??= setTimeout(showJudging, 100); },
    settings: judgeSettings, tasks: ownTasks,
    prs: task => watching?.linkedPRs(task.id, task.agent_notes) ?? [],
    recheck: id => watching?.recheckPRs(id),
    judge: async (request, progress) => {
      const response = await judging.call('judge', request, 0, undefined, progress);
      return response.ok ? response.result as JudgeResult : { changed: false, failure: response.error.message };
    },
    merge: async (request, signal) => {
      const response = await judging.call('judge_merge', request, 0, AbortSignal.any([signal, quit.signal]));
      return response.ok ? response.result as MergeResult : { failure: response.error.message };
    },
    complete: async (request, task, toRead) => {
      const response = await callBackend('judge_done', request, undefined, () => stillJudged(task)() && !request.review === (!!judgeSettings()?.marksDone && !toRead) && (!request.early || !!judgeSettings()?.startsEarly)) as Result<DoneResult>;
      return response.ok ? response.result : { failure: `backend error ${response.error.code}` };
    },
    start: async (task, allowed) => { const started = await startChain([task.id], allowed); return started.ok && started.result.started.includes(task.id); },
    resume: (task, session, wanted) => resumeOwn(task, session, () => stillJudged(task)() && wanted()),
    notify: () => watching?.refreshSessions(),
    alerted: id => alerts.busy(id), fixed: id => !!watching?.fixUnchecked(id),
  });
  /** Logs what changed: it decides a task's status in the list. */
  const taskOutlook = () => {
    const rows = judge.outlook(), now = new Map(rows.map(({ task, ...row }) => [task, JSON.stringify(row)]));
    for (const [task, row] of now) if (outlooks.get(task) !== row) log(`Outlook of task ${task}: ${row}`);
    outlooks = now; return rows;
  };
  let outlooks = new Map<number, string>();
  // Text for the open session of a reopened task: it looks for it when told, at rest. By task, when it was sent.
  const changesSent = new Map<number, { at: number; asked: number; answer?: true; noticed?: true }>();
  const followChanges = () => {
    for (const [id, sent] of changesSent) try {
      if (!LocalStore.changesWait(database, id)) { changesSent.delete(id); log(`${sent.answer ? 'Answer about' : 'Requested changes of'} task ${id} taken by its Pi session`); continue; }
      const now = Date.now();
      if (now - sent.asked > 30_000) { sent.asked = now; watching?.refreshSessions(); }
      if (now - sent.at < 60_000 || sent.noticed) continue;
      sent.noticed = true; log(`${sent.answer ? 'Answer about' : 'Requested changes of'} task ${id} not taken by its Pi session yet`);
      if (window && !window.isDestroyed()) window.webContents.send('notice', `The Pi session of task #${id} has not taken your ${sent.answer ? 'answer' : 'changes'} yet. It does once it is idle with an empty editor. ${sent.answer ? 'This needs pi-note 0.170.0: update an older one, then run /reload there.' : 'If it was opened before pi-note 0.153.0, run /reload there.'}`);
    } catch { /* Busy: the next tick looks again. */ }
  };
  const waitingAlert = async (id: number) => {
    try { return !watchersStop && !!(await watchers)?.alerts().some(alert => alert.taskId === id && alert.released); }
    catch { return false; }
  };
  // Saved settings only: a proposed change that fails to save must not start anything.
  const chainParams = (ids: number[], notes: Task[] = [], background = false): Operations['chain_start']['params'] => {
    const saved = durableState, action = saved.customActions?.find(entry => entry.id === KITTY_ACTION.id) ?? KITTY_ACTION;
    const resolved = (launch: Parameters<typeof actionOptions>[1]) => actionOptions({ ...action, mode: 'kitty' }, launch, saved);
    const own = ids.flatMap(id => {
      const note = notes.find(task => task.id === id), created = note?.created_at ?? saved.taskLaunch?.[id]?.created;
      const sources = created === undefined ? '' : launchSources(id, created, note?.tag, saved);
      if (created === undefined || !sources && !note) return [];
      const { command: _shared, prompt: _prompt, ...options } = resolved(launchSelection(id, created, note?.tag, saved));
      if (sources) log(`Chained task #${id} uses ${sources}`);
      // The tag can change before the backend starts the task: it then refuses these options.
      return [{ id, created, ...(note && supportsBackend(identity.version, 116) && { tag: note.tag }), ...options }];
    });
    return { ids, database, ...(background && { background }), later: Object.entries(saved.later ?? {}).map(([id, entry]) => ({ id: Number(id), ...entry })),
      handoff: action.handoff, ...resolved(saved), ...(own.length && { own, ownPrompt: resolved({}).prompt }), ...(action.tags && { tags: action.tags }),
      ...(saved.kittyTabTitle === undefined ? {} : { tabTitle: saved.kittyTabTitle }) };
  };
  /** The warning for a start nobody confirmed. Only fixed wording is logged: the rest can hold Kitty's output or a path. */
  const nameStart = async (id: number, error: { message: string; reason?: string }) => {
    const cause = /Kitty (?:remote control failed|did not accept remote control|did not confirm the new pane|may already have opened the window|exited)|did not start|Backend (?:response timed out|response exceeded|returned an incomplete|interrupted)|Cannot st(?:art|op) the configured/.exec(error.message)?.[0] ?? 'other';
    const detail = /no response within 5 s|exit status \d+|terminated by SIG[A-Z]+/.exec(error.reason ?? '')?.[0];
    log(`Start of task #${id} not confirmed; Pinote is locked until the user has checked. Cause: ${cause}${detail ? `, ${detail}` : ''}`);
    if (error.message.startsWith(`Task #${id} `)) return error.message; // It did not start, which could not be saved.
    const list = await backend.call('snapshot', { view: 'active' }), task = list.ok ? (list.result as Snapshot).notes.find(note => note.id === id) : undefined;
    return unconfirmedStart(id, task && { title: compactTitle(task.text), tag: task.tag }, error);
  };
  /** `allowed`: asked just before the backend runs, for a call that nobody clicked. */
  const callBackend = async (op: unknown, params: unknown, grant?: LiveTasks, allowed?: () => boolean) => {
      if (op === 'handshake' || op === 'image' || op === 'stats' || op === 'alert_session' || op === 'summarize' || op === 'judge' || op === 'judge_merge' || op === 'claude_usage' || op === 'codex_usage' || !validParams(op,params)) return { protocol:1,ok:false,error:{code:'invalid',message:'Invalid operation.'} };
      if ((readonly || state.warning) && mutating(op)) return { protocol:1,ok:false,error:{code:'invalid',message:'Draft storage is read-only; repair it before saving tasks.'} };
      // The backend may create only the new tag's own folder inside the saved base folder.
      if (op === 'create_tag' && (params as { folderIfNew?: string | null }).folderIfNew != null) {
        const { name, folderIfNew } = params as { name: string; folderIfNew: string };
        if (state.tagBaseFolder === undefined || folderIfNew !== tagFolderPath(state.tagBaseFolder, name)) return { protocol:1,ok:false,error:{code:'invalid',message:'The new tag folder no longer matches the base folder. Choose the tag again.'} };
      }
      // Pruning only deletes unused images: an uncertain outcome needs no reconciliation.
      const journaled = mutating(op) && op !== 'image_prune' && op !== 'judge_check' && op !== 'judge_tick';
      const queued = performance.now();
      const work = tasks.then(async () => {
        const waited = performance.now() - queued;
        if (grant && (liveTasks !== grant || closing || exiting)) throw new Error('Live tasks unavailable.');
        if (mutating(op) && (readonly || state.warning)) return { protocol:1 as const,ok:false as const,error:{code:'invalid' as const,message:'Resolve the previous warning before making further changes.'} };
        if (op === 'transition' && (params as { closePi?: true }).closePi && !supportsBackend(identity.version, 126)) {
          const { closePi: _, ...rest } = params as Operations['transition']['params']; params = rest;
          log(`Pi stays open after accepting task ${rest.id}: this needs Pinote 0.126.0 or newer`);
        }
        if (op === 'judge_try' && supportsBackend(identity.version, 133)) params = { ...params as Operations['judge_try']['params'], tasks: true, ...(supportsBackend(identity.version, 142) && { accepted: true }) };
        // Drafts last written to disk keep their images too, sampled after any write in flight.
        if (op === 'image_prune') {
          await stateWrites.catch(() => {});
          const saved = [durableState.draft, ...Object.values(durableState.edits).map(edit => edit.text), ...(durableState.templates ?? []).map(t => t.text)].flatMap(imageHashes);
          params = { keep: [...new Set([...(params as Operations['image_prune']['params']).keep, ...saved])] };
        }
        // A chained task's tag can have launch options. Read before anything is marked uncertain.
        let chained: Task[] | undefined;
        if (op === 'chain_start' && durableState.tagLaunch) {
          const list = await backend.call('snapshot', { view: 'active' });
          if (!list.ok) return list;
          chained = (list.result as Snapshot).notes;
        }
        if (journaled) { uncertain = true; await persist(); }
        if (grant && (liveTasks !== grant || closing || exiting)) {
          if (journaled) { uncertain = false; await persist(); }
          throw new Error('Live tasks unavailable.');
        }
        // Settings and the Later list can change while a chained start waits its turn.
        const early = op === 'snapshot' && (params as Operations['snapshot']['params']).view === 'active' ? await takeFirstList() : undefined;
        let response = early ?? await backend.call(op,op === 'chain_start' || allowed ? () => allowed && !allowed() ? undefined : op === 'chain_start' ? chainParams((params as Operations['chain_start']['params']).ids, chained, (params as Operations['chain_start']['params']).background) : params : params, waited);
        if (op === 'focus_kitty') log(`Go to Kitty tab of task #${(params as Operations['focus_kitty']['params']).id}: ${!response.ok ? `backend error ${response.error.code}` : (response.result as Operations['focus_kitty']['result']).found ? 'focused' : 'not open'}`);
        if (op === 'judge_tick') { const { id, suggestion, ticked } = params as Operations['judge_tick']['params']; log(`Suggested follow-up ${suggestion} of task ${id} ${ticked ? 'ticked' : 'unticked'}: ${!response.ok ? `backend error ${response.error.code}` : (response.result as Operations['judge_tick']['result']).changed ? 'saved' : 'no longer suggested'}`); }
        const created = op === 'transition' && response.ok ? (response.result as Operations['transition']['result']).created : undefined;
        if (created) log(`Task ${(params as Operations['transition']['params']).id} accepted: created its ticked follow-ups ${created.join(', ')}`);
        if (op === 'kitty' && response.ok) rememberLaunch(params as Operations['kitty']['params']);
        if (op === 'image_prune') {
          forgetImages(response.ok ? (response.result as Operations['image_prune']['result']).removed : undefined);
          if (!response.ok) failures.log(`Unused images were not deleted; the next cleanup tries again. Cause: backend error ${response.error.code}`);
        }
        if (journaled) {
          uncertain = !response.ok && response.error.code === 'unknown';
          if (!response.ok && uncertain && (op === 'kitty' || op === 'chain_start' || op === 'request_changes')) {
            const message = await nameStart(op === 'chain_start' ? (params as Operations['chain_start']['params']).ids[0] : (params as Operations['kitty']['params']).id, response.error);
            response = { ...response, error: { code: 'unknown', message } }; state.warning = message;
          } else if (uncertain) state.warning = warning;
          await persist().catch(() => { state.warning = 'Task operation finished, but local draft state could not be saved. Check tasks before retrying.'; log('Cannot persist Electron state after task operation.'); });
          // Writes by the phone or the judge have no renderer awaiting their result. Live starts
          // need the same recovery controls, but not an ordinary transfer report.
          if (grant || allowed || op === 'phone_transfer') {
            const report = op === 'phone_transfer' && !grant && response.ok ? (response.result as Operations['phone_transfer']['result']).report : null;
            if ((report || state.warning) && window && !window.isDestroyed()) window.webContents.send('phone-received', report, state.warning);
          }
        }
        return journaled && response.ok && state.warning ? { ...response, warning: state.warning } : response;
      });
      tasks = work.then(() => {}, () => {});
      return work;
  };
  // The backend's reasons can hold paths, titles or Kitty's output: only these fixed openings are logged.
  const chainCause = (error: string) => /^(?:Its tag has no folder|Its tag folder is unavailable|Start in Kitty (?:is not available|cannot find|on macOS needs TMPDIR)|Kitty remote control failed|Cannot start|The command has no program|A command argument cannot hold|The Kitty (?:tab name|start prompt) must be)/.exec(error)?.[0] ?? 'other';
  // Starts these tasks of a chain, one request each, and no others that became ready meanwhile. The backend marks each one started before it opens Kitty, so none can start twice.
  // `allowed`: the judge asks, so the focus stays.
  const startChain = async (ids: unknown, allowed?: () => boolean): Promise<Result<ChainStart>> => {
    if (!Array.isArray(ids) || !ids.length || !ids.every(id => Number.isSafeInteger(id) && id > 0)) {
      return { protocol: 1, ok: false, error: { code: 'invalid', message: 'Invalid operation.' } };
    }
    const started: number[] = [], failed: ChainStart['failed'] = [];
    let problem: string | undefined;
    for (const target of new Set<number>(ids)) {
      const response = await callBackend('chain_start', chainParams([target], [], !!allowed), undefined, allowed) as Result<Operations['chain_start']['result']>;
      if (!response.ok) {
        failures.log(`Cannot start the next task of a chain. Cause: backend error ${response.error.code}`);
        problem = response.error.message; break;
      }
      const { changed, id, error } = response.result;
      if (!changed) continue;
      if (error) {
        failures.log(`Chained task #${id} was not started. Cause: ${chainCause(error)}`);
        failed.push({ id: id!, error });
      } else started.push(id!);
      if (state.warning) break;
    }
    log(`Start next for ${ids.length} chained tasks: ${started.length} started, ${failed.length} not started`);
    return { protocol: 1, ok: true, result: { started, failed, ...(problem !== undefined && { problem }) }, ...(state.warning && { warning: state.warning }) };
  };
  const backups = desktopBackups(identity.database, () => window!, () => closing || readonly || !!state.warning, log);
  const handlers: Record<string, (event: Electron.IpcMainInvokeEvent, ...args: any[]) => unknown> = {
    'phone-link': () => phoneStatus(),
    'cancel-phone-send': () => finishSend(false),
    'send-to-phone': async (_event, selected: unknown) => {
      if (!phoneOn || !phoneServer || phoneSaving || readonly || state.warning || exiting || closing) throw new Error('The phone link is unavailable.');
      if (preparing || outbox) throw new Error('A transfer is already waiting for the phone.');
      const delivery = { batch: randomUUID(), tasks: selected };
      if (!Array.isArray(selected) || !validParams('phone_transfer', delivery) || Buffer.byteLength(JSON.stringify(delivery)) > 4 * 1024 * 1024)
        throw new Error('Select fewer tasks. One transfer carries up to 4 MB or 20,000 tasks.');
      const photos = new Map<string, string>(); let omitted = 0;
      preparing = delivery.batch;
      try {
        let size = 0;
        for (const hash of new Set(selected.flatMap(task => imageHashes(task.text)))) {
          const image = await loadStored(hash, true);
          // Closing the waiting dialog also cancels a snapshot still being prepared.
          if (preparing !== delivery.batch || exiting || closing) return null;
          if (!image) continue;
          // The phone shows images only; the task keeps its link.
          if (image.mime === MARKDOWN) { omitted++; continue; }
          const data = image.bytes.toString('base64');
          size += data.length + 70;
          if (size > 8 * 1024 * 1024) throw new Error('Select fewer images. One transfer carries up to 6 MiB of images.');
          photos.set(hash, data);
        }
        if (omitted) log(`Phone transfer leaves out attached files: ${omitted}`);
      } finally {
        if (preparing === delivery.batch) preparing = undefined;
      }
      const sent = await new Promise<boolean>((finish, reject) => { outbox = { delivery: { batch: delivery.batch, tasks: selected, hashes: [...photos.keys()] }, photos, finish, reject }; });
      return sent ? { omittedFiles: omitted } : null;
    },
    // Live access lasts only for this link and pairing.
    'set-live-tasks': async (_event, enabled: unknown) => {
      if (typeof enabled !== 'boolean' || phoneSaving || closing || exiting) throw new Error('Phone link unavailable.');
      if (!enabled) { stopLive(); return phoneStatus(); }
      if (!phoneOn || !phone || !phoneServer || readonly || state.warning) throw new Error('Turn on the phone link first.');
      if (liveTasks) return phoneStatus();
      phoneSaving = true;
      try {
        const paired = phone.key, stops = phoneStops;
        const opened = performance.now();
        const store = await LiveStore.open(database).finally(() => perf.sample('live', performance.now() - opened, 'open'));
        if (stops !== phoneStops || !phoneOn || closing || exiting) { store.close(); return phoneStatus(); }
        const grant: LiveTasks = new LiveTasks(timedMethods(store, (name, ms) => perf.sample('live', ms, name)), paired, (op, params) => {
          if (liveTasks !== grant || closing || exiting || readonly || state.warning) throw new Error('Live tasks unavailable.');
          return callBackend(op, params, grant);
        });
        liveTasks = grant;
        return phoneStatus();
      } finally { phoneSaving = false; }
    },
    'set-phone-link': async (_event, enabled: unknown, renew: unknown) => {
      // Switching the link off stays possible in recovery: it writes nothing.
      if ((readonly || state.warning) && enabled !== false) throw new Error('Resolve the saved-state warning before changing the phone link.');
      if (exiting || phoneSaving || typeof enabled !== 'boolean' || typeof renew !== 'boolean') throw new Error('Invalid phone link settings');
      // A new pairing code is for a link that is on: asked of one that switched itself off, it changes nothing.
      if (!phoneOn && (!enabled || renew)) return phoneStatus();
      phoneSaving = true;
      try {
        if (!enabled) { await stopPhone(); return phoneStatus(); }
        const stops = phoneStops, original = phone, fresh = renew || !original, key = fresh ? newPhoneKey() : original!.key, tried = new Set([original?.port]);
        // A new code moves to another port; one that turns out to be in use is replaced, a few times.
        for (;;) {
          const previous = phone;
          let port = original?.port ?? 0;
          if (fresh) { do port = 49152 + randomInt(16384); while (tried.has(port)); tried.add(port); }
          if (fresh) { stopLive(); finishSend(false); }
          phone = fresh ? { port, key } : original!;
          // An existing pairing is switched on without writing anything.
          if (fresh) try { await savePhone(); resetTransfer(); }
          catch { phone = previous; throw new Error('Cannot save phone link settings.'); }
          // The idle time may have ended meanwhile: the link then stays off until it is switched on again.
          if (stops !== phoneStops) return phoneStatus();
          phoneOn = true;
          if (phoneServer && phoneServer.port !== port) { const server = phoneServer; phoneServer = undefined; await server.close(); log('Phone link stopped'); }
          phoneProblem = '';
          await listenPhone();
          if (phoneServer || !fresh || tried.size > 5) return phoneStatus();
        }
      } finally { phoneSaving = false; }
    },
    'read-attachment': async (_event, hash: unknown) => {
      if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) throw new Error('Invalid attachment');
      const file = await loadStored(hash, true);
      if (file?.mime !== MARKDOWN) { log(`Attached file ${hash.slice(0, 16)} not opened: ${file ? file.mime : 'missing'}`); throw new Error('This attached file was deleted or cannot be loaded.'); }
      return new TextDecoder().decode(file.bytes);
    },
    'view-image': (_event, hash: unknown) => closing ? false : viewer.open(hash),
    'popup-menu': async (_event, request: unknown) => { if (!validMenuRequest(request)) throw new Error('Invalid menu request'); return popupMenu(request, !!state.judgeModel || LocalStore.anyTry(database)); },
    'judge-now': () => closing ? [] : judge.upcoming(),
    'judge-once': (_event, id: unknown, on: unknown) => {
      if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1 || typeof on !== 'boolean') throw new Error('Invalid task');
      if (closing || readonly || state.warning) throw new Error('Nothing was saved: Pinote is locked or closing.');
      if (!supportsBackend(identity.version, 143)) throw new Error('Judging a task once needs Pinote 0.143.0 or newer.');
      // At once, if nothing else is judged.
      if (judge.request(id, on) && on) void judge.tick().catch(error => logFailure('Stopped agents were not judged', error));
    },
    'task-outlook': () => watchersSettled || closing ? taskOutlook() : null,
    'data-version': () => {
      const { notes, local } = dataVersions();
      if (notes !== undefined && local !== undefined) return `${notes} ${local}`;
      failures.log(`Cannot check ${notes === undefined ? 'the task database' : 'local agent data'} for changes; the list is refreshed without the check.`);
    },
    'load-state': () => structuredClone(state),
    'acknowledge-warning': async () => {
      if (readonly) return false;
      // A write still in flight keeps its journal, and its outcome may need its own check.
      const seen = state.warning; await tasks;
      if (state.warning !== seen) return false;
      uncertain = false; state.warning = ''; await persist();
      log('Uncertain operation acknowledged by the user; writes enabled.'); return true;
    },
    // Field definitions from Pi's settings: the editor offers saved ones even when a task has no value yet.
    'pi-prompt-names': () => piPromptNames(),
    'pi-prompts': () => piPrompts(),
    'prompt-history': () => state.promptHistory ?? [],
    'remember-prompts': async (_event, names: unknown) => {
      if (!Array.isArray(names) || !names.every(name => typeof name === 'string')) throw new Error('Invalid command names');
      if (readonly || state.warning) return;
      // Change history before any wait, so saves keep their order and closing the window waits for this write.
      const used = names.filter(validPromptName).reverse();
      if (!used.length) return;
      state.promptHistory = [...new Set([...used, ...(state.promptHistory ?? [])])].slice(0, PROMPT_HISTORY_LIMIT);
      await persist().catch(error => logFailure('Could not save slash command history.', error));
    },
    'pi-models': () => piModels(),
    // Its own queue: reading session files must not hold up tasks.
    // The default stays unsent: external backends before 0.110.0 refuse it.
    usage: (_event, provider: unknown) => {
      if (provider !== 'Claude' && provider !== 'Codex') throw new Error('Invalid usage provider.');
      if (!usageSettings.usageProviders.includes(provider)) throw new Error(`${provider} is off in Settings → Usage.`);
      const { minutes } = usageSettings.limitContent;
      return usage.call(provider === 'Codex' ? 'codex_usage' : 'claude_usage', minutes === DEFAULT_LIMIT_CONTENT.minutes ? {} : { minutes });
    },
    // The model comes from the saved settings, so a renderer cannot send a conversation anywhere else.
    summarize: (_event, id: unknown) => {
      const model = summaryModel(durableState), launchThinking = durableState.summaryThinking;
      // Older external bridges reject unknown parameters. Preserve their default effort.
      const effort = launchThinking && supportsBackend(identity.version, 113) ? { launchThinking } : {};
      return !model || readonly || state.warning || closing || exiting
        ? { protocol: 1, ok: false, error: { code: 'invalid', message: 'Summaries are unavailable.' } } : summaries.call('summarize', { id, model, ...effort });
    },
    'launch-history': () => state.launchHistory ?? [],
    'agent-fields': async () => { try { return (await watcherHost()).fieldSettings().footer.fields; } catch { return []; } },
    'field-settings': async () => (await watcherHost()).fieldSettings(),
    // Pi validates the footer and rejects a file changed since it was read. Settings saves still run while the renderer
    // drains requested saves and pending autosaves on close; finish-close follows them.
    'save-field-settings': async (_event, footer: unknown, raw: unknown) => {
      if (readonly || state.warning) throw new Error('Resolve the saved-state warning before changing fields.');
      if (exiting || footer === null || typeof footer !== 'object' || Array.isArray(footer) || !(raw === null || typeof raw === 'string') ||
        Buffer.byteLength(JSON.stringify([footer, raw])) > 2 * 1024 * 1024) throw new Error('Invalid field settings');
      return (await watcherHost()).saveFieldSettings(footer, raw);
    },
    // A new base folder must come from the folder picker: the backend creates tag folders inside it.
    'save-state': async (_event, value: unknown) => {
      if (state.tagBaseFolder !== undefined) approvedFolders.add(state.tagBaseFolder);
      // Only the main process updates custom actions and command histories. Exclude the page's
      // stale history before checking the size of the proposed drafts and settings.
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const { customActions: _sent, launchHistory: _launches, promptHistory: _prompts, ...rest } = value as Record<string, unknown>;
        value = state.customActions === undefined ? rest : { ...rest, customActions: state.customActions };
      }
      if (readonly || !validState(value, true) || value.tagBaseFolder !== undefined && !approvedFolders.has(value.tagBaseFolder)) throw new Error('Cannot save invalid or unreadable state');
      const next = structuredClone(value), previous = state, proposal: Proposal = {};
      take(proposal, next); take(next, state);
      if (state.launchHistory) next.launchHistory = state.launchHistory;
      if (state.promptHistory) next.promptHistory = state.promptHistory;
      next.warning = state.warning; state = next;
      // A base folder, the editor position, the task order, the toolbar, the export folder and the one-transfer choice take effect only once saved; the renderer keeps its previous ones on failure.
      try { await persist(proposal); phoneOnce = !!next.phoneOnce; } catch (error) {
        if (state === next) for (const key of ['tagBaseFolder', 'composerAtTop', 'tasksAboveList', 'taskSort', 'progressSort', 'groupByTag', 'exportFolder', 'toolbar', 'bulkActions', 'icons', 'statuses', 'taskActions', 'rowToggles', 'archiveLayout', 'phoneOnce', 'alertSession', 'modelHistory', 'pinnedPreset', 'enterStarts', 'taskSummaries', 'summaryModel', 'summaryThinking', 'acceptClosesPi', 'resumeContinues'] as const) {
          if (previous[key] === undefined) delete next[key]; else Object.assign(next, { [key]: previous[key] });
        }
        throw error;
      }
      judge.withdraw();
      const acts = ({ judgeMergesSince, judgeMarksDone, judgeStartsNext, judgeStartsEarly, judgeLinksFollowUps, judgeSendsSince, judgeResumes, judgeAccepts, judgeSends = JUDGE_SENDS.default, judgeExpired, judgeExpiredTokens = EXPIRED_TOKENS.default }: Proposal) => `merge ${judgeMergesSince === undefined ? 'off' : 'on'}, finished tasks ${judgeMarksDone ? 'Done' : 'Agent complete'}, ` +
        Object.entries({ 'start next step': judgeStartsNext, 'start it before the review': judgeStartsEarly, 'link follow-ups': judgeLinksFollowUps, 'send back': judgeSendsSince !== undefined, 'resume closed sessions': judgeResumes, 'accept suggestions': judgeAccepts }).map(([name, on]) => `${name} ${on ? 'on' : 'off'}`).join(', ') + `, at most ${judgeSends} send-backs, expired cache ${judgeExpired ?? 'compact'} from ${judgeExpiredTokens} tokens`;
      if (acts(proposal) !== acts(previous)) log(`Judge settings: ${acts(proposal)}`);
      if (!isDeepStrictEqual(next.statuses, previous.statuses)) log(`Statuses: ${next.statuses?.map(({ id, hidden, click, on }) => `${id}${hidden ? ' (hidden)' : ''}${click ? ` (click: ${click})` : ''}: ${on.join(', ') || 'nothing'}`).join('; ') ?? 'default'}`);
      const own = next.alertSession;
      if (JSON.stringify(own) !== JSON.stringify(previous.alertSession)) try {
        log(`Alert session settings: alerts ${own?.auto === 'judge' ? 'as the judge decides' : own?.auto ? 'to the alert session' : 'only marked'}, model ${own?.model ?? 'none'}, thinking ${own?.thinking ?? 'default'}, own agent up to ${own?.ownTokens ?? ALERT_DEFAULTS.ownTokens} tokens, cache ${own?.cacheMinutes ?? ALERT_DEFAULTS.cacheMinutes} min, ${own?.tries ?? ALERT_DEFAULTS.tries} tries a day`);
        watching?.alertQueue.use({ model: own?.model, thinking: own?.thinking });
        // Turning it on also sends the alerts that wait for the user.
        if (own?.auto && !previous.alertSession?.auto) watching?.alertQueue.forgetReturned();
        void alerts.route();
      } catch (error) { logFailure('Alert session settings did not reach the queue', error); }
    },
    'request-changes': async (_event, request: unknown): Promise<Result<Operations['request_changes']['result']>> => {
      const refused = (message: string) => ({ protocol: 1 as const, ok: false as const, error: { code: 'invalid' as const, message } });
      if (!validChangesRequest(request)) return refused('Invalid operation.');
      if (!supportsBackend(identity.version, 123)) return refused('This needs Pinote 0.123.0 or newer.');
      const { id } = request;
      let note: Task | undefined;
      for (const view of ['active', 'archive']) { // As Agent complete it is still in the list.
        const list = note ? undefined : await backend.call('snapshot', { view });
        if (list && !list.ok) return list;
        note ??= (list?.result as Snapshot | undefined)?.notes.find(task => task.id === id);
      }
      if (!note) return refused('This task changed elsewhere. Refresh before trying again.');
      // Only a new session uses these, in place of one that is gone.
      const saved = durableState, action = saved.customActions?.find(entry => entry.id === KITTY_ACTION.id) ?? KITTY_ACTION;
      // Its command may be limited to other tags, or start something that takes no text.
      const own = action.handoff && /(?:^|\/)pi$/.test(action.command[0]) && actionForTag(action, note.tag);
      const { command, launchModel, launchThinking, piLaunch } = actionOptions({ ...(own ? action : KITTY_ACTION), mode: 'kitty' }, launchSelection(id, note.created_at, note.tag, saved), saved);
      const response = await callBackend('request_changes', { ...request, command, ...(launchModel && { launchModel }), ...(launchThinking && { launchThinking }), ...(piLaunch && { piLaunch }),
        ...(saved.kittyTabTitle === undefined ? {} : { tabTitle: saved.kittyTabTitle }) }) as Result<Operations['request_changes']['result']>;
      if (!response.ok) { log(`Changes or answer to task ${id} not sent: backend error ${response.error.code}`); return response; }
      const { session, answer } = response.result;
      log(`User ${answer ? 'answered what the judge left to them on' : 'requested changes to'} task ${id}: ${session === 'open' ? 'left for its open Pi session' : session === 'closed' ? 'its Pi session was resumed' : 'its Pi session is gone, a new one was started'}`);
      if (session !== 'gone') { const now = Date.now(); changesSent.set(id, { at: now, asked: now, ...(answer && { answer }) }); watching?.refreshSessions(); }
      return response;
    },
    // A page runs commands only as saved custom actions, through run-action.
    backend: (_event, op: unknown, params: unknown) => op === 'action_command' || op === 'kitty' || op === 'duplicate_open' || op === 'phone_transfer' || op === 'chain_start' || op === 'judge_done' || op === 'request_changes'
      ? { protocol:1,ok:false,error:{code:'invalid',message:'Invalid operation.'} } : callBackend(op, params),
    // The definitions are trusted like watchers: a new or changed command is confirmed in a native dialog, which a page cannot answer.
    'save-custom-actions': async (_event, value: unknown) => {
      if (readonly || state.warning) throw new Error('Resolve the saved-state warning before changing actions.');
      if (exiting || actionSaving || !validCustomActions(value)) throw new Error('Invalid custom actions');
      actionSaving = true;
      try {
        const saved = new Map((state.customActions ?? []).map(action => [action.id, action]));
        const runs = (action: CustomAction) => JSON.stringify([action.command, action.mode, action.handoff]);
        const changed = value.filter(action => !saved.has(action.id) || runs(saved.get(action.id)!) !== runs(action));
        if (changed.length) {
          // Every argument in full: the saved limits keep a command short enough to read here.
          const shown = (action: CustomAction) => `${action.name} (${action.mode === 'kitty' ? 'Kitty tab' : 'background'}${action.handoff ? ', gets the task in PINOTE_LAUNCH_TASK' : ''}):\n${shownCommand(action.command)}`;
          const result = await dialog.showMessageBox(window!, { type: 'warning', message: 'Save custom actions?',
            detail: `Custom actions are trusted commands, not sandboxed. Each runs with your permissions and credentials in the task folder when you use it:\n\n${changed.map(shown).join('\n\n')}`,
            buttons: ['Cancel', 'Save'], defaultId: 0, cancelId: 0 });
          if (result.response !== 1) return false;
        }
        const previous = { customActions: state.customActions, taskActions: state.taskActions }, next = structuredClone(value);
        if (next.length) state.customActions = next; else delete state.customActions;
        // Placements of deleted actions go with them, or the saved state would name unknown actions.
        if (state.taskActions) state.taskActions = normalizeTaskActions(state.taskActions, next);
        try { await persist(); } catch (error) {
          if (previous.customActions) state.customActions = previous.customActions; else delete state.customActions;
          if (previous.taskActions) state.taskActions = previous.taskActions;
          throw error;
        }
        return true;
      } finally { actionSaving = false; }
    },
    'choose-action-icon': async () => {
      if (readonly || closing) return null;
      const result = await dialog.showOpenDialog(window!, { title: 'Choose an icon', properties: ['openFile'], filters: [{ name: 'SVG or PNG image', extensions: ['svg', 'png'] }] });
      const path = result.canceled ? undefined : result.filePaths[0];
      if (!path) return null;
      const problem = 'Choose an SVG or PNG image of at most 256 KiB.';
      const file = await stat(path).catch(() => null);
      if (!file?.isFile() || file.size > 256 * 1024) throw new Error(problem);
      const bytes = await readFile(path), png = bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      if (!png && !/<(?:[\w.-]+:)?svg[\s>]/i.test(bytes.toString('utf8'))) throw new Error(problem);
      const name = `${createHash('sha256').update(bytes).digest('hex')}.${png ? 'png' : 'svg'}`, directory = join(dataDir, 'action-icons');
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await writeFile(join(directory, name), bytes, { mode: 0o600 });
      return name;
    },
    // The folder a command runs in is never the page's to name: the tag's, or one picked in the native dialog here.
    'action-folder': async (_event, id: unknown) => {
      if (closing || typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) throw new Error('Invalid task');
      actionFolders.delete(id);
      const project = await tagFolder(id);
      let directory = project.directory;
      if (!directory) {
        const result = await dialog.showOpenDialog(window!, { title: `Folder to run the action in for task #${id}`, properties: ['openDirectory'] });
        directory = result.canceled ? null : result.filePaths[0];
      }
      if (!directory) return false;
      actionFolders.set(id, { ...project, directory, settled: Date.now() }); return true;
    },
    'duplicate-open': async (_event, target: unknown) => {
      if (closing || !validParams('checkpoint', target)) throw new Error('Invalid action');
      const { id } = target as { id: number }, settled = actionFolders.get(id);
      if (!settled || !state.kittyDuplicateOpen) throw new Error('Invalid action');
      // Keep what only the user sets. Fields with agent instructions, PRs and Worktrees belong to the work on the original.
      let footer: FooterSettings;
      // Reported as a refusal: nothing was written yet.
      try { ({ footer } = (await watcherHost()).fieldSettings() as { footer: FooterSettings }); }
      catch { return { protocol:1,ok:false,error:{code:'invalid',message:'Cannot read the field settings to copy this open task.'} }; }
      const copied = await callBackend('duplicate_open', { ...target as object, keepFields: footer.fields.filter(field => !field.instructions.trim() && !['PRs', 'Worktrees'].includes(field.name)).map(field => field.name) }) as Result<Operations['duplicate_open']['result']>;
      if (copied.ok && copied.result.changed) { actionFolders.delete(id); actionFolders.set(copied.result.id, { ...settled, sessions: [] }); }
      return copied;
    },
    'start-chain': (_event, ids: unknown) => startChain(ids),
    'run-action': async (_event, id: unknown, target: unknown) => {
      if (closing || !validParams('checkpoint', target)) throw new Error('Invalid action');
      // A folder is settled for the run that follows it, not for one much later.
      const task = (target as { id: number }).id, settled = actionFolders.get(task);
      actionFolders.delete(task);
      if (!settled || Date.now() - settled.settled > 60000) throw new Error('Invalid action');
      const { tag, folder, directory } = settled;
      // Resume only a session from the trusted task snapshot. Pi treats *.jsonl as a file path.
      const resume = id && typeof id === 'object' && 'session' in id ? id.session : undefined;
      if (typeof resume === 'string') {
        if (!settled.sessions.includes(resume) || resume.endsWith('.jsonl')) return { protocol:1,ok:false,error:{code:'invalid',message:'Invalid Pi session for this task.'} };
        const wake = (id as { wake?: unknown }).wake;
        if (wake !== undefined && !validAlerts(wake)) throw new Error('Invalid watcher alerts');
        // Work stopped when this Pi closed: offer to go on, unless a released watcher alert or text the user sent starts a turn. That text waits for an empty editor.
        const goOn = resume === settled.lost && !wake && !LocalStore.untaken(database).includes(task) && !await waitingAlert(task),
          // Read now, as the judge can answer while a folder is picked: "continue" must not go out as the answer to what it left to the user.
          left = LocalStore.verdicts(database)[task], asks = left?.verdict === 'needs_user' && !left.outdated, send = goOn && !asks && !!state.resumeContinues && supportsBackend(identity.version, 141);
        const resumed = await callBackend('kitty', { ...target as object, tag, folder, directory, command: ['pi', '--session', resume], handoff: true, resume,
          ...(goOn && { prompt: 'continue' }), ...(send && { send }),
          ...(state.kittyTabTitle === undefined ? {} : { tabTitle: state.kittyTabTitle }) });
        if ((resumed as Result<unknown>).ok) log(`Pi session of task ${task} resumed in Kitty: ${send ? 'Pi sends "continue"' : goOn ? `"continue" left in its editor${!state.resumeContinues ? '' : asks ? ', as the judge has a question for the user' : ', as sending needs Pinote 0.141.0 or newer'}` : wake ? 'a watcher alert follows' : 'no prompt'}`);
        // Only after the tab opened: a cancelled or failed resume must not leave a turn waiting.
        if (wake && (resumed as Result<unknown>).ok) await releaseAlerts(task, wake);
        return resumed;
      }
      const action = (state.customActions ?? []).find(saved => saved.id === id) ?? (id === KITTY_ACTION.id ? KITTY_ACTION : undefined);
      if (!action || !actionForTag(action, tag)) throw new Error('Invalid action');
      const tabTitle = state.kittyTabTitle, launch = launchSelection(task, settled.created, tag), options = actionOptions(action, launch);
      const sources = launchSources(task, settled.created, tag);
      if (sources) log(`Task launch uses ${sources}`);
      const run = { ...target as { id: number; revision: string }, tag, folder, directory, handoff: action.handoff, ...options };
      if (action.mode === 'kitty') return callBackend('kitty', { ...run, ...(tabTitle === undefined ? {} : { tabTitle }) });
      if (readonly || state.warning) return { protocol:1,ok:false,error:{code:'invalid',message:'Draft storage is read-only; repair it before running actions.'} };
      const expanded = await backend.call('action_command', run);
      if (!expanded.ok) return expanded;
      const result = expanded.result as Operations['action_command']['result'];
      return await runBackground(result.command, result.directory, result.launch) ?? { protocol:1,ok:true,result:{ changed: false, id: run.id } };
    },
    // The editor's preview of an unsaved command: expanded like a run, in the folder a run would use, and not run.
    'expand-action': async (_event, command: unknown, target: unknown, startInKitty: unknown) => {
      const id = (target as { id?: unknown } | null)?.id;
      if (closing || typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) throw new Error('Invalid task');
      // A command is held to what could be saved.
      const preview = [{ ...KITTY_ACTION, id: startInKitty === true ? KITTY_ACTION.id : 'preview', command, handoff: false }];
      if (!validCustomActions(preview)) throw new Error('This command cannot be saved: check its length and characters.');
      const { directory, created, tag } = await tagFolder(id), options = actionOptions(preview[0], launchSelection(id, created, tag));
      if (!directory && options.command.some(part => /\{folder(\|[^{}]*)?\}/.test(part))) return { command: null, directory: null };
      const params = { ...target as object, directory: directory ?? homedir(), handoff: false, ...options };
      if (!validParams('action_command', params) || Object.keys(target as object).length !== 2) throw new Error('Invalid command');
      const expanded = await backend.call('action_command', params);
      if (!expanded.ok) throw new Error(expanded.error.message);
      return { command: (expanded.result as Operations['action_command']['result']).command, directory };
    },
    'review-prs': async (_event, id: unknown, prs: unknown): Promise<ReviewPR[]> => {
      // Saved agent fields together fit in 32 KiB. Pass only the PR text, not a renderer-supplied task.
      if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0 ||
        typeof prs !== 'string' || prs.length > 32768) throw new Error('Invalid PR review request');
      const host = await watchers;
      if (watchersStop || !host) return [];
      try { return host.reviewPRs(id, prs); }
      catch { throw new Error('Cannot read PR watcher results.'); }
    },
    // Like the alerts below, never waits for the watchers to start.
    'pr-states': (_event, tasks: unknown): TaskPRStates[] => {
      if (!Array.isArray(tasks) || !tasks.every((task): task is TaskPRs => Number.isSafeInteger(task?.id) && task.id > 0 && !!task.agent_notes &&
        Object.entries(task.agent_notes).every(([name, text]) => (name === 'PRs' || name === 'PR') && typeof text === 'string' && text.length <= 32768))) throw new Error('Invalid PR state request');
      if (watchersStop || !watching) return [];
      try { return watching.prStates(tasks); }
      catch { throw new Error('Cannot read PR watcher results.'); }
    },
    // Never waits for the watchers to start, as the task list waits for this: a later tick shows their alerts.
    'watcher-alerts': () => {
      if (watchersStop || !watching) return [];
      try {
        const jobs = new Map(watching.alertQueue.jobs().map(({ taskId, changed }) => [taskId, changed]));
        return watching.alerts().map(alert => {
          const { taskId, session } = alert, waits = alerts.waits(taskId), since = session && session.state !== 'own' ? jobs.get(taskId) : undefined;
          return { ...alert, ...(waits && { waits }), ...(since && { since }), ...(alerts.sends(alert) && { sends: true as const }) };
        });
      }
      catch { throw new Error('Cannot read watcher alerts.'); }
    },
    'wake-agent': async (_event, id: unknown, alerts: unknown) => {
      if (closing || typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0 || !validAlerts(alerts)) throw new Error('Invalid watcher alerts');
      await releaseAlerts(id, alerts);
    },
    'send-alerts': async (_event, list: unknown, all: unknown) => {
      if (closing || !Array.isArray(list) || list.length > 4096 || !list.every((alert): alert is { taskId: number; ids: string[] } => Number.isSafeInteger(alert?.taskId) && alert.taskId > 0 && validAlerts(alert.ids))) throw new Error('Invalid watcher alerts');
      // Comparing takes a while: what the user decides about a later one meanwhile stands.
      const chosen = list.map(alert => ({ ...alert, before: alerts.place(alert.taskId) }));
      for (const { taskId, ids, before } of chosen) await alerts.send(taskId, ids, all === true ? 'all' : undefined, false, before);
    },
    'unqueue-alert': (_event, id: unknown) => {
      if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0 || !watching) throw new Error('Invalid watcher alerts');
      log(`Watcher alerts of task ${id} taken out of the alert session's queue: ${watching.takeOut(id)}`);
    },
    'open-alert-session': () => alerts.turn(async host => {
      const { state: now, pid, file } = host.alertQueue.session();
      if (now === 'starting') return;
      if (now === 'open') {
        const focused = await backend.call('alert_session', { action: 'focus', pid });
        if (!focused.ok) throw new Error(focused.error.message);
        if (!(focused.result as { found: boolean }).found) throw new Error('The alert session’s Kitty tab was not found.');
        return;
      }
      if (host.alertQueue.starting()) await startAlertSession(host, file && existsSync(file) ? file : undefined);
    }),
    'open-asking-session': async (_event, id: unknown, run: unknown): Promise<boolean> => {
      if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0 || typeof run !== 'string' || run.length > 128) throw new Error('Invalid question');
      const found = LocalStore.finishedSession(database, id, run), pids = found?.pids ?? [];
      let focused = false;
      for (const pid of pids) {
        const response = await backend.call('alert_session', { action: 'focus', pid });
        if (!response.ok) { log(`Go to the Pi session that asked about task ${id}: backend error ${response.error.code}`); throw new Error(response.error.message); }
        if (focused = (response.result as Operations['alert_session']['result']).found) break;
      }
      log(`Go to the Pi session that asked about task ${id}: ${focused ? 'focused' : pids.length ? 'not in Kitty' : found?.state ?? 'no open question'}`);
      return focused;
    },
    'watcher-settings': async () => (await watcherHost()).watcherSettings(),
    'choose-watcher': async () => {
      const result = await dialog.showOpenDialog(window!, { title: 'Add watcher script', properties: ['openFile'] });
      return result.canceled || !result.filePaths[0] ? null : (await watcherHost()).describeWatcher(result.filePaths[0]);
    },
    // The running scheduler rereads pi-note.json: saved changes apply to its next check.
    'save-watchers': async (_event, entries: unknown, raw: unknown) => {
      if (readonly || state.warning) throw new Error('Resolve the saved-state warning before changing watchers.');
      if (exiting || watcherSaving || !Array.isArray(entries) || !(raw === null || typeof raw === 'string') || Buffer.byteLength(JSON.stringify([entries, raw])) > 2 * 1024 * 1024) throw new Error('Invalid watcher settings');
      watcherSaving = true;
      try {
        // Validated first: the confirmation names every enabled script and each shared value, such as a
        // Forgejo instance and the token variable sent to it.
        const host = await watcherHost(), trusted: string[] = host.watcherSaveSummary(entries);
        const result = await dialog.showMessageBox(window!, { type: 'warning', message: 'Save watcher settings?',
          detail: trusted.length ? `Enabled watchers are trusted code, not sandboxed. They run with your permissions and credentials while Pinote is open:\n\n${trusted.join('\n')}` : 'No watcher will be enabled.',
          buttons: ['Cancel', 'Save'], defaultId: 0, cancelId: 0 });
        if (result.response !== 1) return false;
        return host.saveWatcherSettings(entries, raw);
      } finally { watcherSaving = false; }
    },
    'kitty-settings': async () => (await watcherHost()).kittySettings(),
    'save-kitty-settings': async (_event, settings: unknown, raw: unknown) => {
      const { oneTaskPerTab, onTaskComplete, taskContextUpdates, autostart, autostartSuffix, autostartWithoutPrompt, autostartPrompt, commandOnStart, commandPrefix, startPriority, watcherPrompt, taskAdditions, agentPermissions } = (settings ?? {}) as Record<string, unknown>;
      if (readonly || state.warning) throw new Error('Resolve the saved-state warning before changing Pi settings.');
      if (exiting || typeof oneTaskPerTab !== 'boolean' || !TASK_COMPLETION_ACTIONS.includes(onTaskComplete as TaskCompletionAction) ||
        !TASK_CONTEXT_UPDATES.includes(taskContextUpdates as TaskContextUpdates) ||
        !AUTOSTART_MODES.includes(autostart as AutostartMode) || !validKittyEndings(autostartSuffix) ||
        typeof autostartWithoutPrompt !== 'boolean' || typeof autostartPrompt !== 'string' || autostartPrompt.length > 8000 ||
        typeof watcherPrompt !== 'string' || watcherPrompt.length > 8000 || typeof commandOnStart !== 'boolean' || !validAgentPermissions(agentPermissions) ||
        typeof commandPrefix !== 'string' || !validKittyCommandPrefix(commandPrefix) || !validStartPriority(startPriority) || !validTaskAdditions(taskAdditions) ||
        !(raw === null || typeof raw === 'string' && Buffer.byteLength(raw) <= 2 * 1024 * 1024)) throw new Error('Invalid Pi settings');
      return (await watcherHost()).saveKittySettings({ oneTaskPerTab, onTaskComplete, taskContextUpdates, autostart, autostartSuffix, autostartWithoutPrompt, autostartPrompt, commandOnStart, commandPrefix, startPriority, watcherPrompt, taskAdditions, agentPermissions }, raw);
    },
    'window-settings': () => {
      const current = window!.getBounds();
      return { startup: structuredClone(startup), imageView, pinPlace, current: { x: current.x, y: current.y, width: current.width, height: collapsed ? fullSize.height : !manualSize && contentHeight !== undefined ? contentHeight : current.height } };
    },
    // Unlike best-effort geometry, a settings save reports failure and keeps the previous settings.
    'save-window-settings': async (_event, value: unknown, view: unknown, place: unknown) => {
      if (readonly || state.warning) throw new Error('Resolve the saved-state warning before changing window settings.');
      if (exiting || !validWindowStartup(value) || !IMAGE_VIEWS.includes(view as ImageView) || !PIN_PLACES.includes(place as PinPlace)) throw new Error('Invalid window settings');
      if (!geometryReady) throw new Error('Pinote is still placing its window; try again.');
      const next = structuredClone(value), content = geometry();
      // Committed only once written; later queued geometry then keeps the new settings.
      const write = geometryWrites.then(async () => { await writeGeometry(content, next, view as ImageView, place as PinPlace, usageSettings); startup = next; imageView = view as ImageView; pinPlace = place as PinPlace; });
      geometryWrites = write.catch(() => {});
      try { await write; } catch { throw new Error('Cannot save window settings.'); }
    },
    'usage-settings': () => usageSettings,
    'save-usage-settings': async (_event, value: unknown) => {
      const saved = (value ?? {}) as Partial<UsageSettings>, providers = usageProviders(saved.usageProviders), shows = limitContent(saved.limitContent);
      if (readonly || state.warning) throw new Error('Resolve the saved-state warning before changing usage settings.');
      if (exiting || !providers || !LIMIT_STRIPS.includes(saved.limitStrip!) || !shows) throw new Error('Invalid usage settings');
      if (!geometryReady) throw new Error('Pinote is still placing its window; try again.');
      const next: UsageSettings = { usageProviders: providers, limitStrip: saved.limitStrip!, limitContent: shows }, content = geometry();
      const write = geometryWrites.then(async () => { await writeGeometry(content, startup, imageView, pinPlace, next); usageSettings = next; });
      geometryWrites = write.catch(() => {});
      try { await write; } catch { throw new Error('Cannot save usage settings.'); }
      log(`Usage settings saved. Providers on: ${providers.join(', ') || 'none'}.`);
    },
    'tag-folder-status': async (_event, tag: unknown, path: unknown): Promise<TagFolderStatus> => {
      // Only inspect a directory from the picker or the exact candidate under the saved base.
      const base = state.tagBaseFolder;
      if (typeof path !== 'string' || path.length > 16384) return 'unknown';
      if (tag === null) {
        if (!approvedFolders.has(path)) return 'unknown';
      } else {
        // The renderer sends the saved name (at most 64 code points), not the raw input.
        if (typeof tag !== 'string' || tag.length > 128 || !base || tagFolderPath(base, tag) !== path || normalize(path) !== path) return 'unknown';
      }
      try {
        // A dangling symlink occupies the name too. Only a missing entry can be created.
        const missing = (error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; };
        const entry = await lstat(path).catch(missing);
        if (!entry) {
          if (tag === null || !base) return 'unknown';
          await access(base, constants.W_OK | constants.X_OK);
          return 'new';
        }
        const target = entry.isSymbolicLink() ? await stat(path).catch(missing) : entry;
        return target?.isDirectory() ? 'exists' : 'blocked';
      } catch { return 'unknown'; }
    },
    'log-settings': async (_event, ids: unknown, shown: unknown) => {
      const known = SETTINGS_LIST.map(({ id }) => id).filter(id => Array.isArray(ids) && ids.includes(id));
      if (known.length) log(`New or changed settings ${shown === true ? 'seen' : 'not shown until Settings closed, so they count as seen'}: ${known.join(', ')}`);
    },
    'choose-folder': async () => {
      const result = await dialog.showOpenDialog(window!, { properties: ['openDirectory'] }), folder = result.canceled ? null : result.filePaths[0] ?? null;
      if (folder !== null) approvedFolders.add(folder);
      return folder;
    },
    backups: async (_event, action, policy) => {
      if (action === 'tick') throw new Error('Invalid backup action');
      await stateWrites; await geometryWrites;
      return backups.run(action, policy);
    },
    'data-stats': () => dataStats(),
    'show-data-file': (_event, which: unknown) => {
      if (!dataPaths || !DATA_FILES.includes(which as DataFile)) throw new Error('Invalid data file');
      shell.showItemInFolder(dataPaths[which as DataFile]);
    },
    copy: (_event, text: unknown) => { if (typeof text !== 'string' || text.length > 1024*1024) throw new Error('Invalid clipboard text'); clipboard.writeText(text); },
    // The save dialog starts in the default export folder; the user confirms the file, and replacing one, there.
    'export-note': async (_event, note: unknown) => {
      if (!validExportNote(note)) throw new Error('Invalid note');
      if (closing || exporting) return null;
      exporting = true;
      try {
        const result = await dialog.showSaveDialog(window!, { title: 'Export note', defaultPath: join(state.exportFolder ?? app.getPath('documents'), exportFileName(note)), filters: [{ name: 'Markdown', extensions: ['md'] }], properties: ['showOverwriteConfirmation'] });
        if (result.canceled || !result.filePath) return null;
        // Images and attached files go to `<file name without .md>.assets` beside the file, which links them by relative path. A deleted one keeps
        // its reference; one that cannot be read fails the export.
        const path = result.filePath, assets = `${path.replace(/\.md$/i, '')}.assets`, files = new Map<string, string>();
        try {
          for (const hash of new Set(imageHashes(note.text))) {
            const image = await loadStored(hash, true);
            if (!image) continue;
            const name = exportAssetName(hash, image.mime), file = join(assets, name);
            await mkdir(assets, { recursive: true });
            // Created exclusively, so nothing is ever replaced: a file already there must be the same. A failed write or close removes its own file.
            const created = await open(file, 'wx').catch((error: NodeJS.ErrnoException) => { if (error.code === 'EEXIST') return null; throw error; });
            if (!created) { if (!(await readFile(file)).equals(image.bytes)) throw new Error(`${file} is another file`); }
            else try { await created.writeFile(image.bytes); await created.close(); } catch (error) { await created.close().catch(() => {}); await rm(file, { force: true }); throw error; }
            files.set(hash, name);
          }
          // The dialog confirmed replacing the Markdown file. It is written beside the target, with the replaced file's permissions, and
          // renamed over it: a failed write leaves the earlier export intact.
          const mode = await stat(path).then(file => file.mode & 0o777, (error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return undefined; throw error; }), temp = join(dirname(path), `.${randomUUID()}.tmp`);
          try {
            await writeFile(temp, linkExportedAssets(exportMarkdown(note), basename(assets), files), { flag: 'wx', ...(mode === undefined ? {} : { mode }) });
            if (mode !== undefined) await chmod(temp, mode);
            await rename(temp, path);
          } finally { await rm(temp, { force: true }); }
        } catch (error) { throw new Error(`Could not export the note: ${error instanceof Error ? error.message : 'the file cannot be written'}`); }
        return path;
      } finally { exporting = false; }
    },
    'open-link': async (_event, url: unknown) => { if (!safeLink(url)) throw new Error('Unsupported link'); await shell.openExternal(url); },
    fit: (_event, content: unknown, minimum: unknown) => {
      const valid = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100000;
      const least = minimum ?? 0;
      if (!valid(content) || !valid(least)) throw new Error('Invalid height');
      if (collapsed) { collapsedHeight = Math.max(COLLAPSED.least, Math.round(Math.max(content, least))); const shown = window?.getBounds(); if (shown && Math.abs(shown.height - collapsedHeight) > 1) resize(shown.width, collapsedHeight, !state.composerAtTop); return; }
      const height = Math.max(content, least); contentHeight = height > content ? Math.max(MIN_WINDOW.height, Math.round(content)) : undefined;
      const top = fixedTop; fixedTop = undefined; // A height the screen cannot hold is not asked for again: each try would ignore a resize by the user meanwhile.
      if (!manualSize && window && Math.abs(window.getBounds().height - Math.min(height, bounds().height)) > 1) resize(fullSize.width,height,!state.composerAtTop,top);
    },
    collapse: (_event, value: unknown) => { if (typeof value !== 'boolean') throw new Error('Invalid collapse'); if (value === collapsed) return; fixedTop = undefined; if (value && window) { const [width,height] = window.getSize(); fullSize = {width,height}; } collapsed = value; window?.setMinimumSize(280, value ? COLLAPSED.least : 120); resize(fullSize.width,value ? collapsedHeight : fullSize.height,!state.composerAtTop); },
    'cancel-close': () => { if (!exiting) closing = false; },
    'finish-close': async (_event, unsaved: unknown) => {
      if (!closing) throw new Error('Close was not requested.');
      if (!Array.isArray(unsaved) || unsaved.length > SETTINGS_TABS.length || !unsaved.every(id => SETTINGS_TABS.includes(id))) throw new Error('Invalid Settings tabs.');
      if (unsaved.length) {
        const names = unsaved.map(id => id === 'kitty' ? 'Pi' : id[0].toUpperCase() + id.slice(1)).join(', ');
        const result = await dialog.showMessageBox(window!, { type: 'warning', message: 'Discard unsaved Settings changes and quit?',
          detail: `Unsaved changes in ${names} will be lost.`, buttons: ['Cancel', 'Discard and quit'], defaultId: 0, cancelId: 0 });
        if (result.response !== 1) { closing = false; return false; }
      }
      // After a close that fails, the link stays off.
      await stopPhone();
      await tasks; await stateWrites; await backups.idle(); await saveGeometry(); await phoneWrites.catch(() => {});
      exiting = true; window?.destroy(); app.quit(); return true;
    },
  };
  perf.allow(Object.keys(handlers));
  for (const [name, handler] of Object.entries(handlers)) ipcMain.handle(name, async (event,...args) => {
    trusted(event);
    const called = performance.now();
    try { return await handler(event,...args); }
    finally { perf.sample('ipc', performance.now() - called, name); }
  });
  ipcMain.on('perf', (event, records: unknown) => {
    try { trusted(event); } catch { return; }
    const drawn = perf.fromPage(records);
    if (drawn !== undefined) started('listMs', drawn);
  });
  ipcMain.on('use', (event, kind: unknown, name: unknown) => {
    try { trusted(event); } catch { return; }
    const line = useLine(kind, name); if (line) log(line);
  });
  const loaded = window.loadURL(`${origin}/index.html`);
  // Starting them earlier would delay the first list.
  watchers = loaded.then(startWatchers, () => undefined);
  void watchers.finally(() => { watchersSettled = true; });
  await loaded;
  backups.tick();
  setInterval(backups.tick, 15 * 60 * 1000).unref();
  setInterval(() => { void alerts.route(); followChanges(); judge.withdraw(); void judge.tick().catch(error => logFailure('Stopped agents were not judged', error)); }, 5000).unref();
}
app.on('window-all-closed', () => app.quit());
let quitFlushed = false, quitting: Promise<void> | undefined;
const flushOnQuit = () => quitting ??= (watchers ? stopWatchers() : Promise.resolve()).then(async () => {
  logStartup(true); perf.summarize();
  // Don't make a stalled disk prevent quitting.
  let deadline: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([perf.flush(), new Promise(done => { deadline = setTimeout(done, 1000); })]);
  clearTimeout(deadline);
  quitFlushed = true;
});
app.on('will-quit', event => {
  if (quitFlushed) return;
  event.preventDefault();
  void flushOnQuit().then(() => app.quit());
});
app.on('quit', () => failures.close());
process.on('uncaughtException', error => { logFailure('Unexpected Electron failure; check saved state before retrying.', error); void flushOnQuit().then(() => app.exit(1)); });
process.on('unhandledRejection', error => { logFailure('Unexpected Electron operation failure; check saved state before retrying.', error); });
void boot().catch(error => { log(error instanceof Error ? error.message : 'Cannot start Pinote Electron'); void flushOnQuit().then(() => app.exit(1)); });
