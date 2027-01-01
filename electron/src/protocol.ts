import type { FieldType, FieldValue } from '../../pi/field-values.ts';
import type { AgentPermissions } from '../../pi/agent-permissions.ts';
import type { StartCommand } from '../../pi/config-path.js';
import type { LaunchOptions } from '../../backend/src/launch.ts';
import type { ExportNote } from './export.ts';
import type { ClaudeUsage, Usage } from '../../backend/src/usage.ts';
import type { ReasonLength } from '../../backend/src/judge.ts';
import type { JudgeDetails, JudgeEntry } from '../../backend/src/judge-log.ts';
import type { DoneRequest, DoneResult, JudgeRequest, JudgeResult, MergeRequest } from '../../backend/src/judge-task.ts';
import type { MergeResult } from '../../backend/src/pull-request.ts';
import type { CommandHistory } from '../../backend/src/command-history.ts';
import type { SuggestedTask } from '../../backend/src/store.ts';
import type { ChildUsage, FinishedTask, JudgeStep, TaskCosts, TaskRun, TaskVerdict } from '../../pi/extension/local-store.ts';
import type { WorkerUsage } from '../../pi/extension/worker-usage.ts';
import type { PhoneStatus } from './phone-link.ts';
import type { ArchiveSort, ProgressSort, TaskSort } from './task-order.ts';
import type { TaskStatus } from './task-status.ts';
export type { FieldType, FieldValue };
export const PROTOCOL = 1;
export type View = 'active' | 'archive' | 'scheduled';
export type Task = {
  id: number; text: string; state: string; created_at: string; updated_at: string;
  tag: string | null; remind_at: string | null; reminder_due_at: string | null; reminder_event_at?: string | null;
  agent_status: 'assigned' | 'working' | 'needs_input' | 'complete' | null;
  agent_report: string | null; agent_feedback: string | null;
  agent_origin: 'agent' | null; creator_session: string | null; related_task_id: number | null;
  archived_at: string | null; agent_notes: Record<string, FieldValue>; agent_event_id: number; pi_sessions: string[];
};
export type TagFolderStatus = 'exists' | 'new' | 'blocked' | 'unknown';
export type Tag = { name: string; folder: string | null; available?: boolean };
export type { ChildUsage, JudgeDetails, JudgeEntry, JudgeStep, TaskRun, TaskVerdict };
/** A stopped agent that is judged now or next. `since`: when it stopped or, while it is judged, when that began. `id` is its try in the log, once there is one. */
export type JudgeNow = { task: number; run: string; state: 'judging' | 'next' | 'waiting' | 'limit' | 'retry'; stopped: number; since: number; steps: JudgeStep[]; why?: string; until?: number; count?: number; of?: number;
  id?: number; model?: string; thinking?: string; session?: string; /** What the model has said so far. */ thought?: string; answer?: string };
/** What only the main process knows about a task in progress, for its status. Without a Manager, only what has happened since the task was started. */
export type TaskOutlook = { task: number;
  /** Since when its agent works, or when it stopped. */ works?: number; stopped?: number;
  /** A Pi session had a turn on it, or selected it. */ used?: true;
  /** You typed or sent something since the stop. */ touched?: true;
  /** Checks of its PRs run, or Pinote still has to check them. */ checks?: 'running' | 'due';
  /** The alert session reported a fix that no check has confirmed yet. */ fixed?: true;
  /** The judge reads the task after those checks. */ reads?: true;
  /** What the judge or Pinote does next. */ next?: { why: string; until?: number };
  /** Why the current verdict is left to you. */ left?: string;
  /** The judge failed too often. */ gaveUp?: true;
  /** The Manager's agent has reported, and the report waits for the merge of its PRs. */ reported?: true };
export type AgentRun = { started: number; finished: number | null; usage: WorkerUsage | null };
/** `ready` tasks can start: the step before them is done. `failed` ones could not and wait for a manual start. */
export type ChainTask = { id: number; title: string; state: string; status: 'waiting' | 'ready' | 'started' | 'failed'; error?: string };
export type Chain = { id: number; steps: ChainTask[][] };
/** The task completed last before a chain's ready step. `accepted`: with its agent's report; `progress`: it was in progress. */
export type ChainFinished = { id: number; text: string; tag: string | null; updated_at: string; accepted: boolean; progress: boolean };
/** What starting tasks of a chain came to; `problem` ended it early. */
export type ChainStart = { started: number[]; failed: { id: number; error: string }[]; problem?: string };
export type Snapshot = { notes: Task[]; tags: Tag[]; chains?: Chain[]; chainFinished?: Record<number, ChainFinished>; agentRuns?: Record<number, AgentRun>; /** When each task in progress was started last. */ starts?: Record<number, string>; /** When an assigned agent asked its open question. */ questions?: Record<number, number>; taskRuns?: Record<number, TaskRun>; workerTimes?: Record<number, number>; taskChildren?: Record<number, ChildUsage>; generated?: number[]; outdated?: number[]; workerTasks?: number[]; failed?: number[]; unsummarized?: Record<number, number>; /** What the judge suggests for tasks that wait for the user as Agent complete. */ suggested?: Record<number, FollowUp[]>; /** What was created of that, for tasks in the archive that the user accepted. */ followUps?: Record<number, FinishedByAgent['followUps']>; /** Tasks the judge completed that the user has not checked. */ unchecked?: number[]; /** Those tasks, in the archive; in the list, the ones that are Agent complete. */ finishedTasks?: Record<number, FinishedByAgent>; verdicts?: Record<number, TaskVerdict>; lostSessions?: Record<number, string>; liveSessions?: string[]; /** Started tasks a running Pi has open. */ openTasks?: number[]; taskCosts?: Record<number, TaskCosts>; workerCosts?: Record<number, number | null>; config: { maxVisibleNotes: number; markdownPreview: boolean } };
/** A task the judge completed or left to the user as Agent complete, with the tasks its agent created and those of the next chain step started since. */
export type FinishedByAgent = Required<Omit<FinishedTask, 'at' | 'runs'>> & Record<'followUps' | 'next', { id: number; title: string; state: string }[]>;
/** A task the judge suggests to create once the task it is about is done. */
export type FollowUp = Omit<SuggestedTask, 'chosen' | 'created'>;
export type ChangesRequest = Target & { run: string; message: string };
export type Target = { id: number; revision: string };
export type Mutation = { changed: boolean; id?: number; tag?: string; revision?: string; agentEvent?: number; managerWake?: 'started' | 'failed' | 'uncertain' };
// Saved actions include the original tag and configured folder; directory may be a native pick.
type ActionParams = Target & LaunchOptions & {
  tag?: string | null; folder?: string | null; directory: string;
  prompt?: string; command: string[]; handoff: boolean; piLaunch?: boolean;
};
export type ManagerAction = 'status' | 'start' | 'stop' | 'focus';
export type ManagerStatus = { state: 'stopped' | 'starting' | 'running' | 'disconnected'; occupied: number; max_parallel: number; waiting: number };
export type Operations = {
  manager: { params: { action: ManagerAction }; result: ManagerStatus };
  handshake: { params: Record<string, never>; result: { version: string; protocol: number; database: string } };
  snapshot: { params: { view: View }; result: Snapshot };
  /** `tags` adds the text once per tag, all or none; `ids` has these tasks. `link` chains them in that order. */
  add: { params: { text: string; assign?: boolean } & ({ tag: string | null } | { tags: string[]; link?: boolean }); result: Mutation & { ids?: number[] } };
  pr_review: { params: Target & { database: string; merged: string[] }; result: Mutation & { changed: true; id: number; revision: string } };
  agent_action: { params: Target & { action: 'assign' | 'unassign' | 'requeue' | 'reply' | 'changes' | 'force_done' | 'accept' | 'undo_accept'; message?: string; closePi?: true }; result: Mutation & { changed: true; id: number; revision: string } };
  duplicate: { params: Target; result: Mutation & { id: number } };
  // Copies a task a running Pi in Kitty has selected, with only the named fields. Only the main process sends it.
  duplicate_open: { params: Target & { keepFields: string[] }; result: Mutation & { id: number; revision?: string } };
  /** Brings the Kitty tab of the running Pi that has the task selected to the front. */
  focus_kitty: { params: { id: number }; result: { found: boolean } };
  /** Opens the Pi session for watcher alerts, or brings its pane to the front. Only the main process sends it. */
  alert_session: { params: { action: 'start' | 'focus'; pid?: number; session?: string; launchModel?: string; launchThinking?: string; tabTitle?: string }; result: { found: boolean } };
  edit: { params: Target & { text: string; autosave?: boolean }; result: Mutation };
  checkpoint: { params: Target; result: Mutation };
  transition: { params: Target & { action: 'start' | 'reset' | 'done' | 'rm' | 'restore'; state: string; /** Only with `done`: Pi sessions that have the task close. */ closePi?: true }; result: Mutation & { /** Follow-ups of the judge, created with it. */ created?: number[] } };
  tag: { params: Target & { tag: string | null }; result: Mutation };
  agent: { params: Target & { autosave?: boolean; fields: Record<string, FieldValue | null> }; result: Mutation };
  schedule: { params: Target & { when: string }; result: Mutation };
  create_tag: { params: { name: string; folder: string | null; folderIfNew?: string | null; id?: number; revision?: string }; result: Mutation };
  rename_tag: { params: { name: string; newName: string }; result: Mutation };
  /** Every task with the tag, and those Delete tag can archive. */
  tag_usage: { params: { name: string }; result: { tasks: number; open: number } };
  delete_tag: { params: { name: string; archive?: boolean }; result: Mutation };
  tag_folder: { params: { name: string; folder: string | null }; result: Mutation };
  completions: { params: { ids: number[] }; result: number[] };
  /** Every slash command run, newest first. */
  command_history: { params: Record<string, never>; result: CommandHistory };
  /** Every try to judge a task, newest first. */
  judge_log: { params: Record<string, never>; result: JudgeEntry[] };
  judge_try: { params: { try: number; /** Also what it is told and says about other tasks. The main process adds this for backends that know it. */ tasks?: true }; result: JudgeDetails };
  /** Only the main process sends it: its first run can take a minute. */
  claude_usage: { params: { minutes?: number }; result: ClaudeUsage };
  codex_usage: { params: { minutes?: number }; result: Usage };
  // When the user last added a task with this tag and each template's title; null for never.
  template_uses: { params: { tag: string; texts: string[] }; result: (string | null)[] };
  // Runs an action's command in a Kitty tab. Only the main process sends it.
  // `ownStartCommand` marks a start command set on the task itself: it runs whatever Pi's Start priority is.
  kitty: { params: ActionParams & { tabTitle?: string; live?: string; startCommand?: StartCommand; ownStartCommand?: true; resume?: string; /** Leaves the focus where it is. */ background?: true }; result: Mutation };
  // Creates a chain, or replaces the steps of the named one.
  save_chain: { params: { steps: number[][]; chain?: number; expected?: string }; result: { changed: true; chain: number } };
  remove_chain: { params: { chain: number; expected?: string }; result: Mutation };
  // Starts one ready task of these in its tag's folder; unchanged when none is left. Only the main process sends it.
  chain_start: { params: LaunchOptions & { background?: true; ids: number[]; database: string; later: { id: number; created: string; event: string | null }[]; command: string[]; handoff: boolean;
    prompt?: string; startCommand?: StartCommand; piLaunch?: boolean; tabTitle?: string; tags?: string[];
    /** Tasks with launch options of their own or, for `tag`, of that tag: the ones they start with, in place of the shared ones, and the start prompt of those without a start command. */
    own?: (LaunchOptions & { id: number; created: string; tag?: string | null; startCommand?: StartCommand; ownStartCommand?: true; piLaunch?: boolean })[]; ownPrompt?: string }; result: Mutation & { error?: string } };
  // Expands a background custom action's command for the main process to run; not exposed to renderers.
  action_command: { params: ActionParams; result: Mutation & { command: string[]; directory: string; launch?: string } };
  image_add: { params: { data: string }; result: { changed: boolean; hash: string; mime: string; width: number; height: number } };
  // A stored image or attached Markdown file. Read by the main process, for pinote-app://ui/images/<hash> among others; not exposed to renderers.
  image: { params: { hash: string }; result: { found: true; mime: string; data: string } | { found: false } };
  image_prune: { params: { keep: string[] }; result: { changed: boolean; removed: string[] } };
  // The main process imports a whole batch or none. A retry has no new report.
  phone_transfer: { params: { batch: string; tasks: unknown[]; images?: Record<string, string | null> }; result: { report: PhoneReport | null; missing?: string[] } };
  // Read by the main process for Settings → Data; not exposed to renderers.
  stats: { params: Record<string, never>; result: BackendStats };
  // Asks a model for up to a minute, so the main process runs it beside the task queue.
  judge: { params: JudgeRequest; result: JudgeResult };
  /** Merges a pull request the judge approved. Like that, only the main process sends it. */
  judge_merge: { params: MergeRequest; result: MergeResult & { changed: boolean } };
  judge_done: { params: DoneRequest; result: DoneResult };
  /** Whether the user has checked a task the judge completed. */
  judge_check: { params: { id: number; run: string; checked: boolean }; result: Mutation };
  /** Whether a follow-up the judge suggested is created with the completion of its task. */
  judge_tick: { params: { id: number; run: string; suggestion: number; ticked: boolean }; result: Mutation };
  /** Reopens such a task with the user's text for its Pi session. Only the main process sends it. */
  request_changes: { params: ChangesRequest & LaunchOptions & { command: string[]; piLaunch?: boolean; tabTitle?: string }; result: Mutation & { id: number; session: 'open' | 'closed' | 'gone'; /** The session opened again. */ resumed?: string } };
  summarize: { params: { id: number; model: string; launchThinking?: LaunchOptions['launchThinking'] }; result: { changed: boolean } };
};
export type BackendStats = { database: { path: string; bytes: number; modified: string }; log: { path: string; bytes: number | null };
  tasks: { active: number; in_progress: number; scheduled: number; done: number; removed: number }; images: { count: number; bytes: number };
  /** Attached Markdown files; absent before backend 0.98.0. */
  files?: { count: number; bytes: number }; events: number };
/** Settings → Data: the backend's counts, plus the shared settings file and the home directory to abbreviate paths with. */
export type DataStats = BackendStats & { settings: { path: string; bytes: number | null }; home: string };
type PhoneEntry = { id: number; text: string };
export type PhoneReport = { tags: string[]; added: PhoneEntry[] };
export const DATA_FILES = ['database', 'settings', 'log'] as const;
export type DataFile = typeof DATA_FILES[number];
export type Operation = keyof Operations;
/** A timing measured by the page, for perf.log. `time` is when it ended. */
export type PerfRecord = { event: 'first-list' | 'refresh' | 'draw' | 'longtask' | 'input'; time: number; name?: string; fields: Record<string, number | boolean | undefined> };
export type Result<T> = { protocol: 1; ok: true; result: T; warning?: string } | { protocol: 1; ok: false; error: { code: 'invalid' | 'conflict' | 'busy' | 'internal' | 'unknown'; message: string; /** What Kitty said of a start it did not confirm, '' for nothing. Of a summary: why its model did not answer. */ reason?: string } };
/** Locks Pinote after a start that may not have happened: names the task, and why as far as known. */
export function unconfirmedStart(id: number, task: { title: string; tag: string | null } | undefined, { message, reason }: { message: string; reason?: string }): string {
  const title = Array.from(task?.title ?? ''), name = `#${id}${task ? ` “${title.length > 80 ? title.slice(0, 79).join('').trimEnd() + '…' : title.join('')}”${task.tag ? ` in ${task.tag}` : ''}` : ''}`;
  return `${name} may not have started. ${reason === undefined ? message : `Kitty did not confirm its tab${reason && `: ${reason.replace(/\.$/, '')}`}. Look for the tab before you start it again.`}`.slice(0, 4096);
}
/** The task such a warning names. Read from the text, which is all that is saved: older builds refuse a state file with a key they do not know. */
export const unconfirmedTask = (warning: string): number | undefined => Number(/^#(\d+)(?: “.*)? may not have started\. /.exec(warning)?.[1]) || undefined;
// The default menu order: edit, run and copy actions, then Archive.
export const TASK_ACTION_IDS = ['edit','tag','schedule','pin','start','done','kitty','focus','launch','link','resume','delegate','copy','duplicate','export','preview','archive'] as const;
export type BuiltinTaskActionId = typeof TASK_ACTION_IDS[number] | 'unmark';
/** A user-defined task action. `command` is an argument list run without a shell in the task folder: in a Kitty tab like
 * Start in Kitty, or in the background. `start` marks the task in progress first; `handoff` passes PINOTE_LAUNCH_TASK,
 * with `prompt` as Pi's draft in place of the Kitty start prompt. `tags` limits it to tasks with one of those tags. */
export type CustomAction = { id: string; name: string; icon: string; command: string[]; mode: 'kitty' | 'background'; start: boolean; handoff: boolean; prompt?: string; tags?: string[] };
export type CustomActionId = `custom:${string}`;
export type TaskActionId = BuiltinTaskActionId | CustomActionId;
/** Start in Kitty as shipped: Pi with the launch overrides. A saved action with this identifier, which no other action can have, takes its place
 * wherever `kitty` is placed. */
export const KITTY_ACTION: CustomAction = { id: 'start-in-kitty', name: 'Start in Kitty…', icon: 'kitty', command: ['pi'], mode: 'kitty', start: true, handoff: true };
export const customActionId = (action: Pick<CustomAction, 'id'>): TaskActionId => action.id === KITTY_ACTION.id ? 'kitty' : `custom:${action.id}`;
/** `command` bounds all arguments together, so the confirmation shows every one in full. */
export const CUSTOM_ACTION_LIMITS = { count: 32, name: 64, arguments: 64, command: 2000, tags: 32 } as const;
/** Shipped icons not from Lucide, as `icons/<name>.svg`. Media rules in the triple-plus SVGs adjust the drawings at small sizes. */
const OWN_ICONS = ['kitty','kitty-logo','terminal-window','chip-sparkle','neural-net','bubble-sparkle','model-badge','pi-child',
  'north-star','open-book','geometric-a','geometric-o','ringed-planet','record','shooting-star','crown',
  'paper-plane','paired-notes','pyramid','diamond','crescent','sun','twin-peaks','arch',
  'double-rise','waveform','medal','bearing','pen-nib','leaf','petals','beacon',
  'hex-core','constellation','infinity','lambda','omega','radiance','quatrefoil','radio-mast',
  'headphones','cut-star','cut-octagon','sailboat','feather',
  'letters-as','letters-op','letter-a-arrow','letter-o-arrow','letter-a-plus','letter-o-plus','alpha','asterisk',
  'pilcrow','galaxy','bass-clef','ufo','grand-piano','astronaut','classical-column','comet',
  'round-flask','tent','gem-ring','octopus','acorn','oak-tree','orange-slice','barbell',
  'boosted-rocket','boosted-plane','summit-flag',
  'letter-a-triple-plus-grid','letter-o-triple-plus-grid','letter-a-triple-plus-corner','letter-o-triple-plus-corner',
  'letter-a-triple-plus-edge','letter-o-triple-plus-edge','letter-a-triple-plus-halo','letter-o-triple-plus-halo',
  'letter-a-triple-plus-rising','letter-o-triple-plus-rising','letter-a-triple-plus-tile','letter-o-triple-plus-tile',
  'letter-a-triple-plus-row','letter-o-triple-plus-row','letter-a-triple-plus-column','letter-o-triple-plus-column',
  'letter-a-triple-plus-frame','letter-o-triple-plus-frame','letter-a-triple-plus-panel','letter-o-triple-plus-panel',
  'letter-a-triple-plus-varsity','letter-o-triple-plus-varsity','letter-a-triple-plus-energy-label','letter-o-triple-plus-energy-label',
  'letter-a-triple-plus-stack','letter-o-triple-plus-stack','letter-a-triple-plus-header','letter-o-triple-plus-header',
  'letter-a-triple-plus-orbit','letter-o-triple-plus-orbit','letter-a-triple-plus-rounded-corner','letter-o-triple-plus-rounded-corner',
  'letter-a-triple-plus-baseline','letter-o-triple-plus-baseline','letter-a-triple-plus-cluster','letter-o-triple-plus-cluster',
  'letter-a-triple-plus-crown','letter-o-triple-plus-crown','letter-a-triple-plus-stepped','letter-o-triple-plus-stepped',
  'letter-a-triple-plus-pulse','letter-o-triple-plus-pulse','letter-a-triple-plus-inline','letter-o-triple-plus-inline'];
/** Shipped icons: Lucide's as `icons/lucide-<name>.svg`, the others as `icons/<name>.svg`. An icon may instead name a file copied into the app data. */
export const CUSTOM_ACTION_ICONS = ['kitty','kitty-logo','terminal-window','cat','play','terminal','square-terminal','code','bug','hammer','wrench','rocket','git-branch','git-pull-request','git-commit-horizontal','git-merge','folder-open','file-text','file-code','link','external-link','globe','search','eye','send','mail','message-square','bell','clock','calendar','timer','flag','star','bookmark','pin','zap','sparkles','bot','cpu','database','server','cloud-upload','download','upload','refresh-cw','package','clipboard-list','list-checks','shield-check','key-round','lightbulb','flask-conical',
  'brain','brain-circuit','brain-cog','bot-message-square','microchip','wand-sparkles','atom','network','orbit','workflow','layers','boxes','sliders-horizontal',
  'chip-sparkle','neural-net','bubble-sparkle','model-badge','pi-child',
  'north-star','open-book','geometric-a','geometric-o','ringed-planet','record','shooting-star','crown',
  'paper-plane','paired-notes','pyramid','diamond','crescent','sun','twin-peaks','arch',
  'double-rise','waveform','medal','bearing','pen-nib','leaf','petals','beacon',
  'hex-core','constellation','infinity','lambda','omega','radiance','quatrefoil','radio-mast',
  'headphones','cut-star','cut-octagon','sailboat','feather',
  'letters-as','letters-op','letter-a-arrow','letter-o-arrow','letter-a-plus','letter-o-plus','alpha','asterisk',
  'pilcrow','galaxy','bass-clef','telescope','scroll','satellite-dish','guitar','ufo',
  'grand-piano','astronaut','classical-column','comet','round-flask','tent','gem-ring','anchor',
  'octopus','acorn','oak-tree','apple','orange-slice','biceps-flexed','barbell','flame',
  'boosted-rocket','boosted-plane','summit-flag','trophy',
  'letter-a-triple-plus-grid','letter-o-triple-plus-grid','letter-a-triple-plus-corner','letter-o-triple-plus-corner',
  'letter-a-triple-plus-edge','letter-o-triple-plus-edge','letter-a-triple-plus-halo','letter-o-triple-plus-halo',
  'letter-a-triple-plus-rising','letter-o-triple-plus-rising','letter-a-triple-plus-tile','letter-o-triple-plus-tile',
  'letter-a-triple-plus-row','letter-o-triple-plus-row','letter-a-triple-plus-column','letter-o-triple-plus-column',
  'letter-a-triple-plus-frame','letter-o-triple-plus-frame','letter-a-triple-plus-panel','letter-o-triple-plus-panel',
  'letter-a-triple-plus-varsity','letter-o-triple-plus-varsity','letter-a-triple-plus-energy-label','letter-o-triple-plus-energy-label',
  'letter-a-triple-plus-stack','letter-o-triple-plus-stack','letter-a-triple-plus-header','letter-o-triple-plus-header',
  'letter-a-triple-plus-orbit','letter-o-triple-plus-orbit','letter-a-triple-plus-rounded-corner','letter-o-triple-plus-rounded-corner',
  'letter-a-triple-plus-baseline','letter-o-triple-plus-baseline','letter-a-triple-plus-cluster','letter-o-triple-plus-cluster',
  'letter-a-triple-plus-crown','letter-o-triple-plus-crown','letter-a-triple-plus-stepped','letter-o-triple-plus-stepped',
  'letter-a-triple-plus-pulse','letter-o-triple-plus-pulse','letter-a-triple-plus-inline','letter-o-triple-plus-inline'] as const;
export const customIconFile = (icon: string) => /^[0-9a-f]{64}\.(svg|png)$/.test(icon);
export const validActionIcon = (icon: string) => (CUSTOM_ACTION_ICONS as readonly string[]).includes(icon) || customIconFile(icon);
export const customIconUrl = (icon: string) => customIconFile(icon) ? `action-icons/${icon}` : `icons/${OWN_ICONS.includes(icon) ? '' : 'lucide-'}${icon}.svg`;
/** Icons chosen in Settings → Editor and Settings → Actions in place of the shipped ones, by the slot each one is shown in, such as `action-start`. */
export type IconChoices = Record<string, string>;
/** The toolbar's slots belong to the Editor tab, all others to the Actions tab. */
export const toolbarIconSlot = (slot: string) => slot.startsWith('toolbar-');
/** Whether a field's icon shows in the task list until chosen: PRs shows a count there, which needs its icon. */
export const rowIconDefault = (field: { name: string }) => field.name === 'PRs';
/** A field's icon, where it names a shipped one. */
export const fieldIconUrl = (field: { icon?: string }) => field.icon && (CUSTOM_ACTION_ICONS as readonly string[]).includes(field.icon) ? customIconUrl(field.icon) : undefined;
/** The command a text area holds: one argument per line, kept as written; empty lines are skipped. */
export const commandLines = (text: string) => text.split('\n').filter(Boolean);
/** A line written like a shell command, as its arguments: split at spaces, except inside a placeholder. */
export const splitArguments = (line: string) => line.match(/(?:\{(?:(?:id|tag|title|text|folder|state)\|[^{}]*|field:[^{}]+)\}|\S)+/g) ?? [];
/** A command on one line, as the confirmation and the preview show it: an argument that is not plain is quoted, and
 * a character a task value brought that would reorder or hide the text is written as its escape. */
export const shownCommand = (command: readonly string[]) => command.map(part => /^[\w@%+=:,./-]+$/.test(part) ? part
  : JSON.stringify(part).replace(/[\p{Cf}\p{Zl}\p{Zp}]/gu, character => `\\u${character.codePointAt(0)!.toString(16).padStart(4, '0')}`)).join(' ');
/** Whether a task with this tag gets the action. */
export const actionForTag = (action: Pick<CustomAction, 'tags'>, tag: string | null) => !action.tags || tag !== null && action.tags.includes(tag);
/** Field names a command or prompt reads with {field:Name}: those without a default, which come out empty when unset. */
export const commandFields = (command: readonly string[]) => [...new Set(command.flatMap(part => Array.from(part.matchAll(/\{field:(\|[^{}]*|[^{}|]+)\}/g), match => match[1])))];
/** Why a custom action list cannot be saved, or nothing. */
export function customActionProblem(actions: readonly CustomAction[]): string | undefined {
  const { count, name: nameLimit, arguments: argumentLimit, command: commandLimit, tags: tagLimit } = CUSTOM_ACTION_LIMITS;
  if (actions.length > count) return `At most ${count} custom actions can be saved.`;
  const ids = new Set<string>();
  for (const { id, name, icon, command, mode, start, handoff, prompt, tags } of actions) {
    if (typeof id !== 'string' || !/^[a-z0-9]{1,16}$/.test(id) && id !== KITTY_ACTION.id || ids.has(id)) return 'A custom action has an invalid identifier.';
    ids.add(id);
    if (typeof name !== 'string' || !name.trim()) return 'A custom action needs a name.';
    // Shown in the confirmation of the command: nothing may reorder or hide what is displayed there.
    if (name !== name.trim() || /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(name) || Array.from(name).length > nameLimit) return `An action name takes at most ${nameLimit} characters on one line.`;
    if (typeof icon !== 'string' || !validActionIcon(icon)) return `Action “${name}” needs an icon.`;
    if (!Array.isArray(command) || !command.length) return `Action “${name}” needs a command.`;
    if (command.length > argumentLimit) return `A command takes at most ${argumentLimit} arguments.`;
    if (![...command].every(part => typeof part === 'string' && part && !/[^\P{Cc}\t]|[\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(part))) return `Each argument of “${name}” is one non-empty line without control or invisible formatting characters.`;
    if (command.join('').length > commandLimit) return `The command of “${name}” takes at most ${commandLimit} characters.`;
    if (!['kitty', 'background'].includes(mode) || typeof start !== 'boolean' || typeof handoff !== 'boolean') return `Action “${name}” has invalid options.`;
    if (prompt !== undefined && (typeof prompt !== 'string' || !prompt || !validKittyStartPrompt(prompt))) return `The draft prompt of “${name}” takes at most 4000 characters without control characters (except tabs/newlines).`;
    if (tags !== undefined && (!Array.isArray(tags) || !tags.length || tags.length > tagLimit || new Set(tags).size !== tags.length || ![...tags].every(tag => typeof tag === 'string' && tag && tag.length <= 256))) return `Action “${name}” takes at most ${tagLimit} different tags.`;
  }
  return undefined;
}
/** A background custom action that could not start or did not exit with status 0; `output` is the end of its error output. */
export type ActionFailure = { summary: string; output: string };
// Both layout editors identify fields by name, independently of their label or icon.
export type LayoutFieldId = `field:${string}`;
export const layoutFieldId = (name: string): LayoutFieldId => `field:${name}`;
export const isLayoutField = (id: string): id is LayoutFieldId => id.startsWith('field:');
// Allow inactive slots as well as the 64 saved fields and presets.
export const MAX_LAYOUT_FIELDS = 128;
export const ROW_STYLES = ['text', 'both', 'icon'] as const;
export type TaskRowStyle = typeof ROW_STYLES[number];
/** Styles of what task and Archive rows show, until chosen. Buttons are icons, and fields follow their definitions. */
const DEFAULT_STYLES: Record<string, TaskRowStyle> = { 'task-tag': 'both', progress: 'text', 'task-id': 'text', 'more-lines': 'text', slash: 'both', status: 'both',
  'archived-at': 'text', summary: 'both', 'work-time': 'both', cost: 'text', children: 'both' };
export const defaultStyle = (id: string): TaskRowStyle => DEFAULT_STYLES[id] ?? 'icon';
/** What an Archive row can show: on its title line, and below it where the task has it. Saved fields go below. */
export const ARCHIVE_TITLE_ITEMS = ['archive-state', 'task-id', 'task-text', 'more-lines', 'task-tag', 'archived-at', 'details', 'duplicate'] as const;
export const ARCHIVE_DETAIL_ITEMS = ['summary', 'work-time', 'cost', 'children'] as const;
export type ArchiveItemId = typeof ARCHIVE_TITLE_ITEMS[number] | typeof ARCHIVE_DETAIL_ITEMS[number] | LayoutFieldId;
export type ArchiveLayout = { title: ArchiveItemId[]; below: ArchiveItemId[]; hidden: ArchiveItemId[]; styles?: Partial<Record<ArchiveItemId, TaskRowStyle>> };
export const defaultArchiveLayout = (): ArchiveLayout => ({ title: [...ARCHIVE_TITLE_ITEMS], below: [...ARCHIVE_DETAIL_ITEMS], hidden: ['task-id', 'more-lines', 'work-time', 'cost', 'children'] });
/** Items added since the layout was saved join it hidden, as do new fields, but not what was always shown. Fields without a definition keep their place. */
export function normalizeArchiveLayout(value: ArchiveLayout = defaultArchiveLayout(), fields: LayoutFieldId[] = []): ArchiveLayout {
  const { title, hidden, styles, ...saved } = structuredClone(value);
  // Fields without a definition stay only while there is room, or the layout could no longer be saved.
  const kept = new Set(fields), below = saved.below.filter(id => !isLayoutField(id) || kept.has(id) || kept.size < MAX_LAYOUT_FIELDS && !!kept.add(id));
  const missing = [...ARCHIVE_TITLE_ITEMS.filter(id => !title.includes(id)), ...[...ARCHIVE_DETAIL_ITEMS, ...fields].filter(id => !below.includes(id))];
  for (const id of missing) { ((ARCHIVE_TITLE_ITEMS as readonly string[]).includes(id) ? title : below).push(id); if (!['task-text', 'details', 'duplicate'].includes(id)) hidden.push(id); }
  const placed = (id: string) => !isLayoutField(id) || below.includes(id), kinds = Object.fromEntries(Object.entries(styles ?? {}).filter(([id]) => placed(id)));
  return { title, below, hidden: [...new Set(hidden)].filter(placed), ...(Object.keys(kinds).length && { styles: kinds }) };
}
/** What a task row shows besides its action buttons and fields. Each keeps its place in every state, also hidden or where
 * that state cannot show it. `progress` is the number of started tasks with the tag, `slash` the command on the last line. */
export const ROW_ITEMS = ['preset', 'task-id', 'task-tag', 'progress', 'task-text', 'status', 'slash', 'origin', 'more-lines', 'judge', 'actions'] as const;
/** Items of saved layouts that Status has replaced. */
export const OLD_ROW_ITEMS = ['run-state', 'agent-status'] as const;
/** Why a started task waits for the user. It has a line of its own below the title, so no place in `row`, and no style. */
export const ROW_REASON = 'reason';
export type RowItemId = typeof ROW_ITEMS[number] | typeof ROW_REASON | LayoutFieldId;
export const isRowItem = (id: string): id is RowItemId => isLayoutField(id) || id === ROW_REASON || (ROW_ITEMS as readonly string[]).includes(id);
export type TaskRowElementId = TaskActionId | RowItemId;
export const TASK_ACTION_STATES = ['active','assigned','in_progress','marked'] as const;
export type TaskActionState = typeof TASK_ACTION_STATES[number];
/** Shows a row icon only while its action is active, or only while it is not. */
export type TaskRowCondition = 'active' | 'inactive';
/** `row` holds every row item but the reason, and the actions shown as buttons. `shown` has the items switched on or off against their default. */
export type TaskActionPreferences = { order: TaskActionId[]; hidden: TaskActionId[]; row: TaskRowElementId[]; when?: Partial<Record<TaskActionId, TaskRowCondition>>; shown?: Partial<Record<RowItemId, boolean>>; styles?: Partial<Record<TaskRowElementId, TaskRowStyle>> };
export type TaskActionSettings = Record<TaskActionState, TaskActionPreferences>;
/** How layouts said what to show before each item had a place and a style of its own. */
type OldRowFlags = { hideAgentOrigin?: boolean; hideSlashCommand?: boolean; slashCommand?: 'name' | 'icon'; hideBodyCount?: boolean; hideRunState?: boolean; launchIcon?: boolean; judgeIcon?: boolean };
/** Whether a row item shows until chosen: a field follows `listed`, its Show in task list. */
const defaultShown = (id: RowItemId, listed: boolean) => isLayoutField(id) ? listed : id !== 'preset' && id !== 'task-id';
export const showsRowItem = (preferences: Pick<TaskActionPreferences, 'shown'>, id: RowItemId, listed = false) => preferences.shown?.[id] ?? defaultShown(id, listed);
export function showRowItem(preferences: TaskActionPreferences, id: RowItemId, show: boolean, listed = false): void {
  const shown = { ...preferences.shown }; delete shown[id];
  if (show !== defaultShown(id, listed)) shown[id] = show;
  if (Object.keys(shown).length) preferences.shown = shown; else delete preferences.shown;
}
/** Whether rows in `state` can have the item. The others keep its place. */
export const rowItemIn = (state: TaskActionState, id: RowItemId) => id === 'preset' || id === 'judge' ? state === 'active' || state === 'in_progress' : id === ROW_REASON ? state === 'in_progress' : id === 'status' ? state !== 'active' : id !== 'origin' || state !== 'assigned';
export type LegacyTaskActionId = Exclude<BuiltinTaskActionId, 'preview' | 'export' | 'duplicate' | 'delegate' | 'resume' | 'link' | 'launch' | 'focus' | 'pin'>;
export type LegacyTaskActionPreferences = { order: LegacyTaskActionId[]; hidden: LegacyTaskActionId[]; primary: LegacyTaskActionId };
export type LegacyPerStateTaskActionSettings = Record<Exclude<TaskActionState, 'assigned'>, LegacyTaskActionPreferences>;
export type LegacyTaskActionSettings = { order: Exclude<LegacyTaskActionId, 'unmark'>[]; hidden: Exclude<LegacyTaskActionId, 'unmark'>[]; primary: Exclude<LegacyTaskActionId, 'unmark'> };
type SavedPerStateActions = Omit<Record<TaskActionState, TaskActionPreferences & OldRowFlags>, 'assigned'> & { assigned?: TaskActionPreferences & OldRowFlags };
type SavedTaskActions = SavedPerStateActions | LegacyPerStateTaskActionSettings | LegacyTaskActionSettings;
export const taskActionIds = (state: TaskActionState): BuiltinTaskActionId[] => state === 'marked' ? ['unmark', ...TASK_ACTION_IDS] : [...TASK_ACTION_IDS];
/** The menu order before actions were grouped. A layout still saved in it takes the grouped one. */
const UNGROUPED_ORDER = ['kitty','focus','launch','link','resume','copy','duplicate','export','start','delegate','done','archive','edit','schedule','tag','preview'];
export type TaskActionGroup = 'edit' | 'run' | 'copy' | 'custom' | 'archive';
const ACTION_GROUPS: Partial<Record<TaskActionId, TaskActionGroup>> = { edit: 'edit', tag: 'edit', schedule: 'edit', pin: 'edit', unmark: 'edit', copy: 'copy', duplicate: 'copy', export: 'copy', preview: 'copy', archive: 'archive' };
export const taskActionGroup = (id: TaskActionId): TaskActionGroup => ACTION_GROUPS[id] ?? (id.startsWith('custom:') ? 'custom' : 'run');
const defaultTaskRow = (primary: TaskActionId): TaskRowElementId[] => [primary, ...ROW_ITEMS.filter(id => id !== 'judge' && id !== 'actions'), 'preview', 'pin', 'judge', 'actions'];
/** The row of layouts that only named a first button. */
const oldTaskRow = (primary: TaskActionId): TaskRowElementId[] => [primary, 'task-tag', 'task-text', 'preview', 'actions'];
/** Pin to top marks pinned rows only, until the user chooses otherwise. */
const defaultConditions = (): TaskActionPreferences['when'] => ({ pin: 'active' });
/** Assigned keeps the Start slot for Apply to all, but never shows it in the row. */
const PRIMARY_ACTIONS = { active: 'start', assigned: 'start', in_progress: 'done', marked: 'unmark' } as const;
export const defaultTaskActions = (): TaskActionSettings => ({
  active: { order: taskActionIds('active'), hidden: [], row: defaultTaskRow(PRIMARY_ACTIONS.active), when: defaultConditions() },
  assigned: { order: taskActionIds('assigned'), hidden: [], row: defaultTaskRow(PRIMARY_ACTIONS.assigned), when: defaultConditions() },
  in_progress: { order: taskActionIds('in_progress'), hidden: [], row: defaultTaskRow(PRIMARY_ACTIONS.in_progress), when: defaultConditions() },
  marked: { order: taskActionIds('marked'), hidden: [], row: defaultTaskRow(PRIMARY_ACTIONS.marked), when: defaultConditions() },
});
export const findCustomAction = (id: string, actions?: readonly CustomAction[]) =>
  actions?.find(action => customActionId(action) === id) ?? (id === 'kitty' ? KITTY_ACTION : undefined);
export function unavailableForAgent(status: NonNullable<Task['agent_status']>, id: TaskRowElementId, actions?: readonly CustomAction[]): boolean {
  const custom = findCustomAction(id, actions);
  return id === 'start' && status === 'assigned' || ['duplicate', 'archive', 'schedule', 'launch'].includes(id) || id === 'edit' && status === 'complete'
    || !!(custom?.start || custom?.handoff);
}
// Force complete is always in the menu, never a configurable row action.
export function unavailableInAssignedLayout(id: TaskRowElementId, actions?: readonly CustomAction[]): boolean {
  return id === 'done' || unavailableForAgent('assigned', id, actions);
}
/** Gives the other states the row and menu of `from`, in normalized `settings`. Each state keeps the actions only it has,
 * and its own primary button where `from` shows its own: Start there is Complete on an in-progress task, and the two
 * change places when `from` shows both. */
export function applyTaskActions(settings: TaskActionSettings, from: TaskActionState, custom?: readonly CustomAction[]): void {
  const source = settings[from], shared = (id: string) => (source.order as string[]).includes(id);
  // Queued tasks have no primary button. Copy only what the tab can show, keeping other actions in their target slots.
  function copyAssigned<T extends TaskRowElementId>(items: T[], target: T[]): T[] {
    const keep = (id: T) => id === 'unmark' || unavailableInAssignedLayout(id, custom);
    const result = items.filter(id => !keep(id));
    target.forEach((id, index) => { if (keep(id)) result.splice(index, 0, id); });
    return result;
  }
  for (const state of TASK_ACTION_STATES) {
    if (state === from) continue;
    const target = settings[state], valid = (id: string) => !shared(id) || (target.order as string[]).includes(id);
    // Conditions of actions the Assigned tab cannot show stay as they were.
    const own = (id: string) => from === 'assigned' && unavailableInAssignedLayout(id as TaskActionId, custom);
    const when = Object.fromEntries([...Object.entries(source.when ?? {}).filter(([id]) => !own(id) && valid(id)), ...Object.entries(target.when ?? {}).filter(([id]) => own(id))]);
    // Shown items and styles are copied where both states have the item. Each first button keeps its own style.
    const keeps = (id: string) => isRowItem(id) ? !rowItemIn(from, id) || !rowItemIn(state, id) : id === PRIMARY_ACTIONS[from] || id === PRIMARY_ACTIONS[state] || own(id) || !shared(id) || !valid(id);
    const merged = <T>(copied: Record<string, T> = {}, kept: Record<string, T> = {}) => Object.fromEntries([...Object.entries(copied).filter(([id]) => !keeps(id)), ...Object.entries(kept).filter(([id]) => keeps(id))]);
    const shown = merged(source.shown, target.shown), styles = merged(source.styles, target.styles);
    const appearance = { ...(Object.keys(when).length && { when }), ...(Object.keys(shown).length && { shown }), ...(Object.keys(styles).length && { styles }) };
    if (from === 'assigned') {
      settings[state] = { order: copyAssigned(source.order, target.order), hidden: copyAssigned(source.hidden, target.hidden),
        row: copyAssigned(source.row, target.row), ...appearance };
      continue;
    }
    const both = source.row.includes(PRIMARY_ACTIONS[from]) && source.row.includes(PRIMARY_ACTIONS[state]);
    const row = source.row.map(id => id === PRIMARY_ACTIONS[from] ? PRIMARY_ACTIONS[state] : both && id === PRIMARY_ACTIONS[state] ? PRIMARY_ACTIONS[from] : id).filter(valid);
    // An action only this state has stays in its row, where it was.
    for (const id of target.order) if (!shared(id) && target.row.includes(id) && !row.includes(id)) row.splice(Math.min(target.row.indexOf(id), row.length), 0, id);
    const order = source.order.filter(valid);
    for (const [index, id] of target.order.entries()) if (!shared(id)) order.splice(Math.min(index, order.length), 0, id);
    settings[state] = { order,
      hidden: [...source.hidden.filter(valid), ...target.hidden.filter(id => !shared(id))], row, ...appearance };
  }
}
/** Gives each row item `row` lacks a place. In a layout from before every item had one, that is where the row showed it,
 * and its old settings become `shown` and `styles`. */
function placeRowItems(saved: TaskRowElementId[], state: TaskActionState, isAction: (id: string) => boolean, old: OldRowFlags & Pick<TaskActionPreferences, 'shown' | 'styles'>): Pick<Required<TaskActionPreferences>, 'shown' | 'styles'> {
  const row = saved as (TaskRowElementId | typeof OLD_ROW_ITEMS[number])[], before = [...row], merged = row.includes('status'), shown: Partial<Record<RowItemId, boolean>> = {}, styles: Partial<Record<RowItemId, TaskRowStyle>> = {};
  const add = (id: RowItemId, at: number) => { if (!row.includes(id)) row.splice(at, 0, id); };
  // Older layouts lack an indicator added since: it joins right after the title, before any fields.
  const title = row.indexOf('task-text') + 1;
  row.splice(title, 0, ...([...merged ? [] : OLD_ROW_ITEMS, 'more-lines'] as const).filter(id => !row.includes(id)));
  // The command came after the title, but after whose turn it is where that came next.
  let next = title;
  while (row[next] === 'more-lines' && old.hideBodyCount || row[next] === 'agent-status' && old.hideAgentOrigin) next++;
  add('slash', row[next] === 'run-state' && !old.hideRunState ? next + 1 : title);
  add('origin', row.indexOf(merged ? 'status' : 'agent-status') + 1);
  add('progress', row.indexOf('task-tag') + 1);
  // The preset shared the first of these buttons. In a row without one it did not show.
  const host = row.findIndex(id => id === 'kitty' || state === 'in_progress' && id === 'done');
  add('preset', (host < 0 ? row.findIndex(isAction) : host) + 1);
  add('task-id', row.indexOf('task-tag'));
  add('actions', row.length);
  add('judge', row.at(-1) === 'actions' ? row.length - 1 : row.length);
  if (!before.includes('judge')) {
    if (before.includes('task-id')) shown['task-id'] = true;
    if (!before.includes('actions')) shown.actions = false;
    if (old.launchIcon && host >= 0) shown.preset = true;
    if (old.hideAgentOrigin) shown.origin = false;
    if (old.hideBodyCount) shown['more-lines'] = false;
    if (old.hideSlashCommand) shown.slash = false;
    if (old.slashCommand === 'icon') styles.slash = 'icon';
  }
  if (!merged) {
    // Status stands where the first of those it replaces showed, in its style. It starts shown, as alerts and closed sessions always were.
    const had: Record<string, boolean | undefined> = { 'run-state': !old.hideRunState, ...old.shown }, olds = row.filter(id => id === 'agent-status' || id === 'run-state' && (state === 'in_progress' || state === 'active'));
    const from = olds.find(id => had[id] !== false) ?? olds[0], style = (old.styles as Record<string, TaskRowStyle | undefined> | undefined)?.[from];
    row[row.indexOf(from)] = 'status'; if (style) styles.status = style;
    row.splice(0, row.length, ...row.filter(id => !(OLD_ROW_ITEMS as readonly string[]).includes(id)));
  }
  return { shown, styles };
}
/** Custom actions follow the saved ones in each menu, before a last Archive, until placed; those since deleted are left out.
 * Older layouts could hold an icon style for a field that has since lost its icon and showed as text: `iconless` ones stay text. */
export function normalizeTaskActions(value?: SavedTaskActions, custom: readonly CustomAction[] = [], fields: LayoutFieldId[] = [], iconless: LayoutFieldId[] = []): TaskActionSettings {
  const ids = custom.map(customActionId), known = <T extends string>(list: T[]) => list.filter(id => !id.startsWith('custom:') || (ids as string[]).includes(id));
  const current = (preferences: TaskActionPreferences & OldRowFlags, state: TaskActionState): TaskActionPreferences => {
    const order = known(preferences.order), unpinned = !order.includes('pin');
    // Insert missing built-ins without moving actions already placed.
    if (!order.includes('resume')) order.splice(order.indexOf('kitty') + 1, 0, 'resume');
    if (!order.includes('link')) order.splice(order.indexOf('kitty') + 1, 0, 'link');
    if (!order.includes('launch')) order.splice(order.indexOf('kitty') + 1, 0, 'launch');
    if (!order.includes('focus')) order.splice(order.indexOf('kitty') + 1, 0, 'focus');
    const missing = (['duplicate', 'export'] as const).filter(id => !order.includes(id));
    order.splice(order.indexOf('copy') + 1, 0, ...missing);
    if (!order.includes('delegate')) order.splice(order.indexOf('start') + 1, 0, 'delegate');
    // New fields join the last visible field, initially just after the title. Keep disabled
    // fields in their saved slots, including when the definitions are temporarily unreadable.
    const keep = new Set(fields);
    const row = known(preferences.row).filter(id => {
      if (!isLayoutField(id) || keep.has(id)) return true;
      if (keep.size >= MAX_LAYOUT_FIELDS) return false;
      keep.add(id); return true;
    });
    // Layouts saved before pinning get it as shipped.
    const conditions = { ...preferences.when };
    if (unpinned) {
      if (!row.includes('pin')) row.splice(row.includes('actions') ? row.indexOf('actions') : row.length, 0, 'pin');
      Object.assign(conditions, defaultConditions());
    }
    const old = !row.includes('judge'), placed = placeRowItems(row, state, id => (order as string[]).includes(id), preferences);
    let at = row.indexOf('task-text') + 1;
    while (['status', 'slash', 'origin', 'more-lines'].includes(row[at])) at++;
    row.forEach((id, index) => { if (isLayoutField(id) && fields.includes(id)) at = index + 1; });
    row.splice(at, 0, ...fields.filter(id => !row.includes(id)));
    const builtin = order.filter(id => !id.startsWith('custom:')), marked = builtin.includes('unmark');
    if (builtin.filter(id => id !== 'unmark').join() === UNGROUPED_ORDER.join() && (!marked || builtin.at(-2) === 'unmark') && order.slice(0, builtin.length).join() === builtin.join())
      order.splice(0, order.length, ...taskActionIds(marked ? 'marked' : 'active').slice(0, -1), ...order.slice(builtin.length), 'archive');
    order.splice(order.at(-1) === 'archive' ? -1 : order.length, 0, ...ids.filter(id => !order.includes(id)));
    if (!order.includes('pin')) order.splice(order.indexOf('schedule') + 1, 0, 'pin');
    const when = Object.fromEntries(known(Object.keys(conditions) as TaskActionId[]).map(id => [id, conditions[id]]));
    const has = (id: string) => id === ROW_REASON || id !== 'task-text' && (isRowItem(id) ? row.includes(id) : (order as string[]).includes(id));
    const shown = Object.fromEntries(Object.entries({ ...placed.shown, ...preferences.shown }).filter(([id, show]) => has(id) && isRowItem(id) && (isLayoutField(id) || show !== defaultShown(id, false))));
    const styles = Object.fromEntries(Object.entries({ ...placed.styles, ...preferences.styles }).filter(([id]) => has(id) && !(old && (iconless as string[]).includes(id))));
    return { order, hidden: known(preferences.hidden), row, ...(Object.keys(when).length && { when }), ...(Object.keys(shown).length && { shown }), ...(Object.keys(styles).length && { styles }) };
  };
  // Queued tasks used the active layout before they had their own tab. Normalize it twice so edits stay independent.
  const all = ({ active, assigned = active, in_progress, marked }: SavedPerStateActions): TaskActionSettings =>
    ({ active: current(active, 'active'), assigned: current(assigned, 'assigned'), in_progress: current(in_progress, 'in_progress'), marked: current(marked, 'marked') });
  if (!value) return all(defaultTaskActions());
  if ('order' in value) return all({
    active: { order: [...value.order, 'preview'], hidden: [...value.hidden], row: oldTaskRow(value.primary) },
    in_progress: { order: [...value.order, 'preview'], hidden: [...value.hidden], row: oldTaskRow(value.primary === 'start' ? 'done' : value.primary) },
    marked: { order: [...value.order, 'unmark', 'preview'], hidden: [...value.hidden], row: oldTaskRow('unmark') },
  });
  const clone = <T extends TaskActionPreferences>(preferences: T | LegacyTaskActionPreferences): T | TaskActionPreferences => 'row' in preferences ? preferences : {
    order: [...preferences.order, 'preview'], hidden: preferences.hidden, row: oldTaskRow(preferences.primary),
  };
  return all({ active: clone(value.active), assigned: 'assigned' in value ? value.assigned : undefined, in_progress: clone(value.in_progress), marked: clone(value.marked) });
}
export const BULK_ACTIONS = ['link', 'edit', 'later', 'done', 'archive', 'phone'] as const;
export type BulkActionId = typeof BULK_ACTIONS[number];
export type BulkActions = { order: BulkActionId[]; hidden: BulkActionId[]; styles?: Partial<Record<BulkActionId, TaskRowStyle>> };
export const bulkStyle = ({ styles }: Pick<BulkActions, 'styles'>, id: BulkActionId): TaskRowStyle => styles?.[id] ?? (id === 'link' ? 'both' : 'icon');
export const defaultBulkActions = (): BulkActions => ({ order: [...BULK_ACTIONS], hidden: ['done', 'archive'] });

/** Launch values and next-task actions can stand in the new-task editor's top right corner, as these do by default. */
export const LAUNCH_ITEMS = ['startCommand', 'launchModel', 'launchThinking', 'launchJudge'] as const;
export type LaunchItemId = typeof LAUNCH_ITEMS[number];
// The items of that corner and of the toolbar under the editor. `space` pushes the toolbar items after it to the right edge.
export const TOOLBAR_ITEMS = [...LAUNCH_ITEMS, 'tag', 'template', 'assign', 'addStart', 'launch', 'recentTags', 'space', 'manager', 'usage', 'filter', 'menu', 'settings', 'phone', 'collapse', 'move', 'scheduled', 'archive', 'drafts', 'find', 'later', 'commands', 'rowItems', 'judgeLog'] as const;
/** Saved toolbars may still hold the removed field pickers. */
export const MAX_NEXT_ACTIONS = 32, MAX_TOOLBAR_ITEMS = TOOLBAR_ITEMS.length + MAX_LAYOUT_FIELDS + MAX_NEXT_ACTIONS;
export type ToolbarItemId = typeof TOOLBAR_ITEMS[number];
/** Shown always: Settings is where the toolbar is changed back. */
export const TOOLBAR_REQUIRED: readonly ToolbarItemId[] = ['space', 'settings'];
/** Items with a style selector. */
export const TOOLBAR_LABELLED: readonly ToolbarItemId[] = ['tag', 'template', 'startCommand', 'launchModel', 'launchThinking', 'launchJudge', 'filter'];
export type NextActionId = `next:${string}`;
/** A launch preset. Like task overrides, an omitted field inherits, null explicitly skips it. */
export type NextAction = TaskLaunch & { id: NextActionId; name?: string; icon: string; /** Adding a task with it also starts the task. */ startInKitty?: true };
export type ToolbarId = ToolbarItemId | NextActionId;
export const isNextAction = (id: string): id is NextActionId => id.startsWith('next:');
/** `corner` holds the items in the editor's corner, which come first in `order`. `starts` and `adds` hold the items shown only while Enter starts the new task, or only while it just adds it. */
export type ToolbarSettings<Id = ToolbarId> = { order: Id[]; corner: Id[]; hidden: Id[]; compact: Id[]; starts?: Id[]; adds?: Id[]; next?: NextAction[] };
export type ToolbarShow = 'always' | 'starts' | 'adds' | 'hidden';
// Older layouts also place the removed field pickers, one by one or as `fields`.
type SavedToolbar = Omit<ToolbarSettings<ToolbarId | LayoutFieldId | 'fields'>, 'corner'> & { corner?: ToolbarId[] };
export const defaultToolbar = (): ToolbarSettings => ({ order: [...TOOLBAR_ITEMS], corner: [...LAUNCH_ITEMS], hidden: [...TOOLBAR_ITEMS.slice(TOOLBAR_ITEMS.indexOf('settings') + 1)], compact: ['template'] });
// The default before Launch options.
const PREVIOUS_TOOLBAR: Omit<ToolbarSettings, 'corner'> = { order: ['tag', 'template', 'assign', 'manager', 'startCommand', 'launchModel', 'launchThinking', 'addStart', 'space', 'phone', 'filter', 'collapse', 'move', 'menu', 'settings', 'scheduled', 'archive', 'drafts', 'find', 'later', 'commands'],
  hidden: ['scheduled', 'archive', 'drafts', 'find', 'later', 'commands'], compact: [] };
/** Where a new toolbar preset goes: after the cat and the presets already there. */
export function presetSlot(order: ToolbarId[]): number {
  let at = order.indexOf('addStart') + 1;
  while (at < order.length && isNextAction(order[at])) at++;
  return at;
}
export function normalizeToolbar(value: SavedToolbar = defaultToolbar()): ToolbarSettings {
  const next = (value.next ?? []).map(action => ({ ...action }));
  const current = (id: string): id is ToolbarId => (TOOLBAR_ITEMS as readonly string[]).includes(id) || next.some(action => action.id === id);
  const order = value.order.filter(current), hidden = new Set(value.hidden.filter(current)), compact = value.compact.filter(current);
  // Built-ins added since this layout was saved follow the saved ones, shown or hidden as when they were added.
  const { order: previous, hidden: hiddenBefore } = PREVIOUS_TOOLBAR;
  for (const [index, id] of previous.entries()) if (!order.includes(id)) {
    // Keep the manager, launch controls and phone switch beside their predecessor, even on a reordered toolbar.
    if (['manager', 'startCommand', 'launchModel', 'launchThinking', 'addStart', 'phone'].includes(id))
      order.splice(order.indexOf(previous[index - 1]) + 1, 0, id);
    else order.push(id);
    if (hiddenBefore.includes(id)) hidden.add(id);
  }
  // Usage follows the manager.
  const withUsage = [...order]; if (!order.includes('usage')) withUsage.splice(order.indexOf('manager') + 1, 0, 'usage');
  // A saved copy of the previous default is not a custom toolbar.
  if (order.join() === previous.join() && !compact.length &&
    hidden.size === hiddenBefore.length && hiddenBefore.every(id => hidden.has(id))) return defaultToolbar();
  // Added later: hidden until chosen in Settings.
  for (const id of ['rowItems', 'judgeLog'] as const) if (!withUsage.includes(id)) { withUsage.push(id); hidden.add(id); }
  const starts = (value.starts ?? []).filter(current), adds = (value.adds ?? []).filter(current);
  // The Launch options arrow used to stand after the cat and its presets, shown whenever the cat was.
  if (!withUsage.includes('launch')) {
    withUsage.splice(presetSlot(withUsage), 0, 'launch');
    if (hidden.has('addStart')) hidden.add('launch');
    for (const list of [starts, adds]) if (list.includes('addStart')) list.push('launch');
  }
  // Judge stands where thinking does.
  const placed: ToolbarId[] = [...value.corner ?? LAUNCH_ITEMS.filter(id => id !== 'launchJudge' && (!value.order.includes(id) || value.hidden.includes(id)))];
  if (!withUsage.includes('launchJudge')) {
    withUsage.splice(withUsage.indexOf('launchThinking') + 1, 0, 'launchJudge');
    for (const list of [starts, adds, placed]) if (list.includes('launchThinking') && !list.includes('launchJudge')) list.push('launchJudge');
    if (hidden.has('launchThinking')) hidden.add('launchJudge');
  }
  // Recent tags use the free space, also in layouts saved without them.
  if (!withUsage.includes('recentTags')) withUsage.splice(withUsage.indexOf('space'), 0, 'recentTags');
  // Before the corner had items of its own it showed every launch value; the ones also shown in the toolbar stay there.
  if (!value.corner) for (const id of placed) hidden.delete(id);
  const corner = withUsage.filter(id => placed.includes(id));
  return { order: [...corner, ...withUsage.filter(id => !corner.includes(id))], corner, hidden: [...hidden], compact, ...(starts.length && { starts }), ...(adds.length && { adds }), ...(next.length && { next }) };
}
export const toolbarShow = (layout: ToolbarSettings, id: ToolbarId): ToolbarShow =>
  layout.hidden.includes(id) ? 'hidden' : layout.starts?.includes(id) ? 'starts' : layout.adds?.includes(id) ? 'adds' : 'always';
export function setToolbarShow(layout: ToolbarSettings, id: ToolbarId, show: ToolbarShow): void {
  layout.hidden = layout.hidden.filter(other => other !== id);
  for (const key of ['starts', 'adds'] as const) {
    const rest = layout[key]?.filter(other => other !== id);
    if (rest?.length) layout[key] = rest; else delete layout[key];
  }
  if (show !== 'always') (layout[show] ??= []).push(id);
}
/** Adds the action at `at` in the order, or at the end of the corner. */
export function addNextAction(layout: ToolbarSettings, action: NextAction, compact = true, show: ToolbarShow = 'always', { at, corner } = { at: layout.corner.length, corner: true }): void {
  layout.order.splice(at, 0, action.id);
  if (corner) layout.corner.push(action.id);
  (layout.next ??= []).push(action);
  if (compact) layout.compact.push(action.id);
  setToolbarShow(layout, action.id, show);
}
export function removeNextAction(layout: ToolbarSettings, id: NextActionId): void {
  setToolbarShow(layout, id, 'always');
  layout.order = layout.order.filter(other => other !== id); layout.corner = layout.corner.filter(other => other !== id); layout.compact = layout.compact.filter(other => other !== id);
  layout.next = layout.next?.filter(action => action.id !== id);
  if (!layout.next?.length) delete layout.next;
}
/** The default layout. Next-task actions keep their settings and order, at the end of the corner. */
export function resetToolbar(layout: ToolbarSettings): ToolbarSettings {
  const reset = defaultToolbar();
  for (const id of layout.order.filter(isNextAction)) {
    const action = layout.next?.find(entry => entry.id === id);
    if (action) addNextAction(reset, action, layout.compact.includes(id), toolbarShow(layout, id));
  }
  return reset;
}
// fields holds unsaved agent field values by name; an empty value or list removes the field.
export type EditDraft = { text: string; revision: string; pendingTag?: string | null; pendingTagFolder?: string | null; pendingTagFolderIfNew?: string; pendingLaunch?: TaskLaunch; pendingLaunchTargets?: LaunchTargets; fields?: Record<string, FieldValue> };
/** `about` is a checksum of the question or report it was written for. */
/** `about`: the report it answers, or CHANGES for a completed task. */
export const CHANGES = -1;
export type ReplyDraft = { action: 'reply' | 'changes'; text: string; about: number };
export const SETTINGS_TABS = ['tags', 'templates', 'fields', 'actions', 'editor', 'window', 'data', 'kitty', 'watchers', 'phone'] as const;
export type SettingsTab = typeof SETTINGS_TABS[number];
export type LaunchSelection = LaunchOptions & { kittyStartCommand?: StartCommand; launchJudge?: true };
type LaunchHistoryEntry = LaunchOptions & { kittyStartCommand?: string };
/** Each propagated pick is independent of later edits to the source task. No value means Use default; `fill` keeps a choice the later task has when saving. */
export type LaunchTargets = { [K in keyof TaskLaunch]?: { tasks: Record<string, string>; value?: TaskLaunch[K]; fill?: true } };
/** A task's own launch options: a missing one follows the global option, null means none for this task. */
export type TaskLaunch = { [K in keyof LaunchSelection]?: LaunchSelection[K] | null };
/** A tag's launch options, the defaults of its tasks: a missing one follows the global option, null means none. */
type TagLaunch = Pick<TaskLaunch, 'launchModel' | 'launchThinking'>;
export const TAG_LAUNCH_KEYS = ['launchModel', 'launchThinking'] as const satisfies (keyof TagLaunch)[];
export const tagLaunch = (saved: Pick<UIState, 'tagLaunch'>, tag: string | null | undefined): TagLaunch =>
  tag && saved.tagLaunch && Object.hasOwn(saved.tagLaunch, tag) ? saved.tagLaunch[tag] : {};
/** What turns Judge on for a task: its own choice, or else Default. A tag cannot set it, and without a judge model it is off. */
export function judgeSource({ judgeModel, launchJudge, taskLaunch }: Pick<UIState, 'judgeModel' | 'launchJudge' | 'taskLaunch'>, task: Pick<Task, 'id' | 'created_at'>): 'own' | 'default' | undefined {
  if (!judgeModel) return;
  const own = taskLaunch?.[task.id], choice = own?.created === task.created_at ? own.options.launchJudge : undefined;
  return choice === undefined ? launchJudge && 'default' : choice ? 'own' : undefined;
}
/** Tasks assigned to an agent are never judged, nor those that ask for an answer on a line of their own or in front of the title. */
export const judgeable = ({ text, agent_status }: { text: string; agent_status?: Task['agent_status'] }) => !agent_status && !/^[ \t>#*_-]*READ[ -]ONLY\b/m.test(text);
export const TASK_LAUNCH_LIMIT = 5000;
/** Tags one add can take, as in the backend. */
export const MAX_ADD_TAGS = 32;
export const LAUNCH_HISTORY_LIMIT = 100;
export const PROMPT_HISTORY_LIMIT = 100;
export type ModelChoice = { model: string; thinking?: LaunchOptions['launchThinking'] };
export type UIState = LaunchSelection & {
  /** Successful command starts. Older versions also stored models here. */
  launchHistory?: LaunchHistoryEntry[];
  /** Shared by all Pi model pickers, latest selection first. */
  modelHistory?: ModelChoice[];
  pinnedPreset?: NextActionId;
  summaryThinking?: LaunchOptions['launchThinking'];
  /** Judges whether agents that stopped are finished, for tasks with Judge on. */
  judgeModel?: string; judgeThinking?: LaunchOptions['launchThinking'];
  /** When Pinote was allowed to merge what the judge approves, in milliseconds. Earlier verdicts merge nothing. */
  judgeMergesSince?: number;
  /** Finished tasks are Done. Without this they are Agent complete until the user accepts them. */
  judgeMarksDone?: boolean;
  /** What else Pinote may do about a verdict. Without these it is only shown. Completing a task may start the next step of its chain. */
  judgeStartsNext?: boolean;
  /** The follow-ups it suggests become a chain, in its order, when they are created. */
  judgeLinksFollowUps?: boolean;
  /** When Pinote was allowed to send back agents that can go on, in milliseconds. Earlier verdicts send nobody back. The rest is about that: resuming its closed Pi session, letting it save follow-up tasks without asking,
   * and how often without a message from the user. */
  judgeSendsSince?: number; judgeResumes?: boolean; judgeSends?: number;
  /** What to do before that with a session whose prompt cache expired, by the alert session's `cacheMinutes`, and which has at least `judgeExpiredTokens`. It is compacted first without this. */
  judgeExpired?: ExpiredCache; judgeExpiredTokens?: number;
  /** How long the judge's reasons are; up to three sentences without this. */
  judgeReason?: ReasonLength;
  /** Accept & mark Done also closes the Pi that has the task. */
  acceptClosesPi?: boolean;
  /** Slash commands saved in tasks, latest first. */
  promptHistory?: string[];
  /** What each launch picker held before it was last cleared. */
  clearedLaunch?: LaunchSelection;
  /** Launch options set on a task, by task. They win over the global ones above. */
  taskLaunch?: Record<string, { created: string; options: TaskLaunch }>;
  /** Launch options set on a tag, by its name. They win over the global ones and give way to the task's own. */
  tagLaunch?: Record<string, TagLaunch>;
  draft: string; filters: string[] | null; read: Record<string, number>;
  /** Desktop-only: a new schedule, completion or removal ends an earlier deferral. */
  later?: Record<string, { created: string; event: string | null }>;
  /** Desktop-only: the creation time of each task pinned to the top. */
  pins?: Record<string, string>;
  /** A list only while several tags are selected. */
  creationTag?: string | string[] | null;
  /** The tasks added for several tags are linked in a chain. */
  creationLinked?: boolean;
  collapsed?: boolean; composerStartAsMarkdown?: boolean; composerAtTop?: boolean; tasksAboveList?: boolean; taskSort?: TaskSort; /** Of the tasks in progress; as `taskSort` without it. */ progressSort?: ProgressSort; archiveSort?: ArchiveSort; groupByTag?: boolean; slashOnLastLine?: boolean; autosave?: boolean; enterStarts?: boolean; phoneOnce?: boolean; kittyTabTitle?: string; kittyStartPrompt?: string; kittyDuplicateOpen?: boolean; taskSummaries?: boolean; summaryModel?: string; alertSession?: AlertSession; tagBaseFolder?: string; exportFolder?: string; settingsTab?: SettingsTab; /** What the user has seen of Settings, or had from the start: see new-settings.ts. */ seenSettings?: string[]; scroll?: { ordinary: number; pinned: number };
  templates?: Template[];
  edits: Record<string, EditDraft>; warning: string;
  /** Unsent answers and change requests, by task. */
  replies?: Record<string, ReplyDraft>; taskActions?: SavedTaskActions;
  toolbar?: SavedToolbar;
  /** Row items: the last item switched, and the rows each hidden item was in. */
  rowToggles?: { last?: string; was: Record<string, Partial<Record<TaskActionState, TaskRowElementId[]>>> };
  bulkActions?: BulkActions;
  icons?: IconChoices;
  /** What each status is called, how it looks and when it shows; the defaults until changed. */
  statuses?: TaskStatus[];
  /** What the Archive's rows show; the default until changed. */
  archiveLayout?: ArchiveLayout;
  /** Changed only through `saveCustomActions`; a saved state keeps the list the main process holds. */
  customActions?: CustomAction[];
};
/** Prefills the new-task input; kept in list (creation) order. */
export type Template = { name: string; text: string };
/** Template text is bounded like task text (the backend's 32768 characters). */
export const TEMPLATE_LIMITS = { count: 100, name: 64, text: 32768 } as const;
/** Why a template list cannot be saved, or nothing. Names are trimmed, single-line and unique ignoring case. */
export function templateProblem(templates: readonly Template[]): string | undefined {
  if (templates.length > TEMPLATE_LIMITS.count) return `At most ${TEMPLATE_LIMITS.count} templates can be saved.`;
  const names = new Set<string>();
  for (const { name, text } of templates) {
    if (!name.trim()) return 'A template needs a name.';
    if (name !== name.trim() || /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(name) || Array.from(name).length > TEMPLATE_LIMITS.name) return `A template name takes at most ${TEMPLATE_LIMITS.name} characters on one line.`;
    // Lower, upper, lower approximates case folding: “Straße”, “STRASSE” and “STRAẞE” are one name.
    const key = name.normalize('NFC').toLowerCase().toUpperCase().toLowerCase();
    if (names.has(key)) return `A template named “${name}” already exists.`;
    names.add(key);
    if (!text.trim()) return `Template “${name}” needs text.`;
    if (Array.from(text).length > TEMPLATE_LIMITS.text) return `Template text takes at most ${TEMPLATE_LIMITS.text} characters.`;
  }
  return undefined;
}
/** The model that writes summaries, once they are turned on. */
export const summaryModel = (state: UIState): string | undefined => state.taskSummaries ? state.summaryModel : undefined;
/** Set when state.json cannot be read: Pinote stays read-only until it is repaired, so this cannot be acknowledged. */
export const UNREADABLE_STATE = 'Electron state/drafts cannot be read safely. This window is read-only; close it and repair or back up electron/state.json before retrying.';
export const initialState = (): UIState => ({ draft: '', filters: null, read: {}, edits: {}, warning: '', toolbar: defaultToolbar() });
export type RendererOperation = Exclude<Operation, 'handshake' | 'claude_usage' | 'codex_usage' | 'image' | 'stats' | 'action_command' | 'kitty' | 'duplicate_open' | 'phone_transfer' | 'manager' | 'pr_review' | 'summarize' | 'judge' | 'judge_merge' | 'judge_done' | 'request_changes'>;
export type BackendApi = { [K in RendererOperation]: (params: Operations[K]['params']) => Promise<Result<Operations[K]['result']>> };
export type MenuPoint = { x: number; y: number };
/** `unchecked`: how many tasks finished by the agent wait for a check. */
export type MenuRequest = MenuPoint & { kind: 'app'; unchecked?: number };
export type MenuAction = 'select' | 'find' | 'filter' | 'collapse' | 'phoneOn' | 'phoneOff' | 'archive' | 'commands' | 'judgeLog' | 'usage' | 'later' | 'drafts' | 'close';
export const TASK_EVENTS = ['created', 'edited', 'tagged', 'started', 'completed', 'removed', 'restored', 'scheduled'] as const;
export const FIELD_EVENTS = ['added', 'changed', 'removed'] as const;
export const APP_EVENTS = ['startup'] as const;
/** Seconds: one invocation's time limit, and the least time between the starts of two invocations. */
export const WATCHER_LIMITS = { timeoutSeconds: { min: 1, max: 600 }, cooldownSeconds: { min: 0, max: 86400 } } as const;
export type WatcherValue = string | number | boolean | Record<string, string>[];
export type WatcherParam = { key: string; label: string; type: 'string' | 'number' | 'boolean' | 'select' | 'directory' | 'list';
  options?: string[]; columns?: { key: string; label: string }[]; required?: boolean; help?: string;
  /** The value is one shared setting: every watcher declaring the same key shows and saves the same value. */
  configKey?: string };
export type WatcherEntry = { path: string; enabled: boolean; appEvents: string[]; taskEvents: string[]; fieldEvents: string[]; fields: string[];
  timeoutSeconds: number; cooldownSeconds: number; params: Record<string, WatcherValue> };
/** A script with its effective settings; `spec` is what its parameter file declares. */
export type Watcher = WatcherEntry & { id: string; name: string; bundled: boolean; spec: WatcherParam[]; description?: string; problem?: string };
export type WatcherSettings = { raw: string | null; watchers: Watcher[]; fieldNames: string[] };
/** What Pi does after you complete its selected task: stay, exit, or exit and close its Kitty pane. */
export const TASK_COMPLETION_ACTIONS = ['keep-open', 'close-pi', 'close-pane'] as const;
export type TaskCompletionAction = typeof TASK_COMPLETION_ACTIONS[number];
export const TASK_CONTEXT_UPDATES = ['append-only', 'latest-only'] as const;
export type TaskContextUpdates = typeof TASK_CONTEXT_UPDATES[number];
/** When a launch starts a turn instead of inserting a draft. */
export const AUTOSTART_MODES = ['always', 'title-ends-with', 'text-ends-with', 'title-or-text-ends-with', 'any-line-ends-with', 'never'] as const;
export type AutostartMode = typeof AUTOSTART_MODES[number];
/** What may start Pi on Start in Kitty; the saved order puts the highest priority first. */
export const START_SOURCES = ['start-command', 'last-line-command', 'autostart'] as const;
export type StartSource = typeof START_SOURCES[number];
export const validStartPriority = (value: unknown): value is StartSource[] => Array.isArray(value) && value.length === START_SOURCES.length && START_SOURCES.every(source => value.includes(source));
/** 'waiting': all released, not yet received. 'released': at least one is. 'open': a running Pi holds the task. */
export type WatcherAlert = { taskId: number; ids: string[]; messages: string[]; waiting: boolean; released: boolean; open: boolean;
  /** The task's own agent is in a turn. Such an alert is listed only while the alert session has it. */
  agentBusy: boolean;
  /** The alert session has it, or the task's own agent ('own') until a check tells whether it is fixed. 'needs_you': it asked the question in `note`; 'unsolved': it stopped, for the reason in `note`. */
  session?: { state: 'queued' | 'working' | 'needs_you' | 'unsolved' | 'own'; position?: number; note?: string; /** 'own': its own agent did not fix it; 'limit': sent too often today. */ why?: 'own' | 'limit' };
  /** Since when the alert session has it in this state. */
  since?: number;
  /** Pinote sends it to an agent by itself, also one that its own agent does not take. */
  sends?: true;
  /** The alert session had it: it was closed, it never started, or the user took the alert out of its queue. */
  returned?: 'closed' | 'missing' | 'removed' | 'earlier';
  /** Numbers of the PRs that must be merged before 'send all' sends these conflicts. */
  waitsFor?: string[];
  /** Why 'Judge decides' does not send it yet. */
  waits?: string };
/** The one Pi session for watcher alerts. `auto`, once it has a model: true, it gets every alert without a click; 'judge', the alert session or the task's own agent does, for tasks with Judge on.
 * The task's own agent gets one while its session has fewer than `ownTokens` and was used in the last `cacheMinutes`. `tries`: how often a task is sent in a day without a click. */
export type AlertSession = { auto?: boolean | 'judge'; model?: string; thinking?: string; tabTitle?: string; ownTokens?: number; cacheMinutes?: number; tries?: number };
export const ALERT_DEFAULTS = { ownTokens: 200_000, cacheMinutes: 60, tries: 3 };
/** The judge, and what the user lets Pinote do about its verdicts. These are only saved together. */
export const JUDGE_ACTS = ['judgeModel', 'judgeThinking', 'judgeMergesSince', 'judgeMarksDone', 'judgeStartsNext', 'judgeLinksFollowUps', 'judgeSendsSince', 'judgeResumes', 'judgeSends', 'judgeExpired', 'judgeExpiredTokens', 'judgeReason'] as const;
export const JUDGE_SENDS = { default: 3, min: 1, max: 100 };
/** Without one of these, a large session is compacted before its agent goes on. 'ask': the task needs the user. 'send': it goes on as it is. */
export const EXPIRED_CACHE = ['ask', 'send'] as const;
export type ExpiredCache = typeof EXPIRED_CACHE[number];
export const EXPIRED_TOKENS = { default: 100_000, min: 1000, max: 10_000_000 };
export const ALERT_LIMITS = { ownTokens: [1000, 10_000_000], cacheMinutes: [1, 1440], tries: [1, 100] } as const;
/** One rule: text Pi saves into a task whose title has one of the endings, before giving it to the agent. */
export type TaskAdditions = { endings: string[]; prepend: string; append: string };
/** Kitty settings shared with Pi in pi-note.json. */
export type KittyShared = {
  oneTaskPerTab: boolean; onTaskComplete: TaskCompletionAction; taskContextUpdates: TaskContextUpdates;
  autostart: AutostartMode; autostartSuffix: string[]; autostartWithoutPrompt: boolean; autostartPrompt: string;
  commandOnStart: boolean; commandPrefix: string; startPriority: StartSource[]; watcherPrompt: string; taskAdditions: TaskAdditions[];
  agentPermissions: AgentPermissions;
};
export type KittySettings = KittyShared & { raw: string | null; watcherPromptDefault: string };
export function validKittyEndings(value: unknown): value is string[] {
  if (!Array.isArray(value) || !value.length || value.length > 100) return false;
  for (const ending of value) {
    if (typeof ending !== 'string' || ending.length > 200 || [...ending].length > 100 || !/^\S(.*\S)?$/.test(ending)) return false;
  }
  return true;
}
export const MAX_TASK_ADDITIONS = 20;
export const taskAdditionsFit = (rules: { prepend: string; append: string }[]) => rules.reduce((sum, { prepend, append }) => sum + Array.from(prepend.trim()).length + Array.from(append.trim()).length, 0) <= 8000;
export const validTaskAdditions = (value: unknown): value is TaskAdditions[] => Array.isArray(value) && value.length <= MAX_TASK_ADDITIONS && value.every(validTaskAddition) && taskAdditionsFit(value);
function validTaskAddition(value: unknown): boolean {
  const { endings, prepend, append } = (value ?? {}) as Record<string, unknown>;
  return validKittyEndings(endings) && typeof prepend === 'string' && !prepend.trim().includes('\n') && validKittyStartPrompt(prepend) && typeof append === 'string' && validKittyStartPrompt(append);
}
export const validKittyCommandPrefix = (value: string) => /^[\p{P}\p{S}]{1,10}$/u.test(value);
/** Start in Kitty's tab name when none is saved; the backend expands the placeholders. */
export const DEFAULT_KITTY_TAB_TITLE = '{tag}{title:30}';
/** The alert session's Kitty tab when no name is saved (the backend's default). */
export const DEFAULT_ALERT_TAB_TITLE = 'Pinote alerts';
export const validKittyTabTitle = (value: string) => !!value.trim() && Array.from(value).length <= 256 && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value);
/** Start in Kitty's draft for Pi's empty editor when none is saved (the backend's default); empty disables it. */
export const DEFAULT_KITTY_START_PROMPT = 'is task clear?';
export const validKittyStartPrompt = (value: string) => Array.from(value).length <= 4000 && !/[\x00-\x08\x0b-\x1f\x7f-\x9f\p{Bidi_Control}\uD800-\uDFFF]/u.test(value);
export { validTagBaseFolder, savedTagName, tagFolderPath } from '../../backend/src/electron-state.ts';
/** Fixed start-up geometry in desktop coordinates; an omitted part restores the last one. */
export type WindowStartup = { position?: { x: number; y: number }; size?: { width: number; height: number } };
/** Where a clicked image opens: Pinote's image window, inside the window showing it, or the system image viewer. */
export const IMAGE_VIEWS = ['window', 'overlay', 'system'] as const;
export type ImageView = typeof IMAGE_VIEWS[number];
/** Where pinned tasks go when the list leaves empty space: right above the other tasks, or at the top of the window. */
export const PIN_PLACES = ['above', 'top'] as const;
export type PinPlace = typeof PIN_PLACES[number];
/** When the selected limit shows at the top of the window. The first is the default. */
export const LIMIT_STRIPS = ['red', 'always', 'never'] as const;
export type LimitStrip = typeof LIMIT_STRIPS[number];
/** What it can show besides the used share. */
export const LIMIT_PARTS = ['pace', 'safe', 'forecast', 'agents', 'models'] as const;
export type LimitPart = typeof LIMIT_PARTS[number];
/** Its parts, how many models it names, and the minutes that pace, agents and models count back. */
export type LimitContent = { show: LimitPart[]; models: number; minutes: number };
export const DEFAULT_LIMIT_CONTENT: LimitContent = { show: [...LIMIT_PARTS], models: 2, minutes: 30 };
export const LIMIT_RANGES = { models: [1, 5], minutes: [5, 300] } as const;
const within = (value: unknown, [min, max]: readonly [number, number]) => Number.isSafeInteger(value) && value as number >= min && value as number <= max;
export const validLimitMinutes = (value: unknown) => within(value, LIMIT_RANGES.minutes);
/** The content with its parts in order, or null when it is invalid. */
export function limitContent(value: unknown): LimitContent | null {
  const { show, models, minutes } = (value ?? {}) as Partial<LimitContent>;
  if (!Array.isArray(show) || !show.every(part => LIMIT_PARTS.includes(part)) || !within(models, LIMIT_RANGES.models) || !validLimitMinutes(minutes)) return null;
  return { show: LIMIT_PARTS.filter(part => show.includes(part)), models: models!, minutes: minutes! };
}
export type WindowSettings = { startup: WindowStartup; imageView: ImageView; pinPlace: PinPlace; limitStrip: LimitStrip; limitContent: LimitContent; current: { x: number; y: number; width: number; height: number } };
/** A handoff field definition from pi-note.json with its effective values; `saved` is false for a preset the file does not define yet. */
export type FieldDefinition = { name: string; label: string; type: FieldType; link: boolean; format: string; instructions: string; width?: number; saved: boolean;
  taskList?: boolean; taskListIcon?: boolean; taskListSmall?: boolean;
  /** A shipped icon shown beside the field name. */
  icon?: string };
/** `fieldIcons` shows a field's icon instead of its label in Pi's footer; `fieldsOnNewLine` puts the fields below the title. */
export type FooterSettings = { titleWidth: number; fieldWidth: number; maxFields: number; fieldIcons?: boolean; fieldsOnNewLine?: boolean; bar: string[] | null; fields: FieldDefinition[]; fieldsDefined: boolean };
/** Fields settings shared with Pi in pi-note.json. */
export type FieldSettings = { raw: string | null; footer: FooterSettings };
/** What Pi's parser accepts for a saved footer. */
export type FooterInput = Omit<FooterSettings, 'fields' | 'bar' | 'fieldsDefined'> & { bar?: string[]; fields?: Omit<FieldDefinition, 'saved'>[] };
/** How a field is shown: its type and icon, for list entries the definition's format and whether URLs are links. */
export type FieldDisplay = Pick<FieldDefinition, 'name' | 'type' | 'link' | 'format' | 'icon'>;
/** A listed task's linked PRs: the text of its PR fields, and the state of each PR that was checked, by URL. */
export type TaskPRs = { id: number; agent_notes: Record<string, string> };
export type TaskPRStates = { id: number; states: Record<string, string> };
export type ReviewPR = { url: string; state?: string; color: 'success' | 'warning' | 'error' | 'muted' | 'accent' | 'text'; diff?: { additions: number; deletions: number } };
export type BackupPolicy = Omit<import('../../backend/src/backups.ts').BackupSettings, 'folder'>;
export type BackupAction = 'stats' | 'choose' | 'reset' | 'open' | 'save' | 'create' | 'review' | 'cleanup';
export type BackupInfo = {
  settings: BackupPolicy & { folder: string | null }; folder: string; error?: string;
  /** Null when the folder cannot be read. */
  entries: import('../../backend/src/backups.ts').Snapshot[] | null;
  remove?: string[];
};

/** A slash command and its template's `argument-hint`, empty without one. */
export type PiPrompt = { name: string; hint: string };

export type PinoteApi = BackendApi & {
  manager(params: Operations['manager']['params']): Promise<Result<ManagerStatus>>;
  piPromptNames(): Promise<string[]>;
  piPrompts(): Promise<PiPrompt[]>;
  usage(provider: 'Claude' | 'Codex'): Promise<Result<ClaudeUsage | Usage>>;
  promptHistory(): Promise<string[]>;
  /** Records commands just saved in a task, in text order. */
  rememberPrompts(names: string[]): Promise<void>;
  piModels(): Promise<string[] | null>;
  summarize(id: number): Promise<Result<Operations['summarize']['result']>>;
  launchHistory(): Promise<LaunchHistoryEntry[]>;
  /** Every field definition, or none when pi-note.json cannot be read. */
  agentFields(): Promise<FieldDefinition[]>;
  fieldSettings(): Promise<FieldSettings>; saveFieldSettings(footer: FooterInput, raw: string | null): Promise<string>;
  /** Saved watcher display data matching the current PRs text. */
  reviewPRs(id: number, prs: string): Promise<ReviewPR[]>;
  /** Saved PR watcher states for the task list; none until the watchers have started. */
  prStates(tasks: TaskPRs[]): Promise<TaskPRStates[]>;
  /** Watcher alerts of started tasks that no agent has received. */
  watcherAlerts(): Promise<WatcherAlert[]>;
  /** Releases the alerts shown on the task to its agent. */
  wakeAgent(id: number, alerts: string[]): Promise<void>;
  /** Hands the alerts to the alert session, which opens in Kitty when it is closed. */
  /** `all`: not chosen for this alert alone, so a conflict that overlaps with one sent before waits for its merge. */
  sendAlerts(alerts: { taskId: number; ids: string[] }[], all?: boolean): Promise<void>;
  unqueueAlert(id: number): Promise<void>;
  /** Brings the alert session to the front, or reopens it. */
  openAlertSession(): Promise<void>;
  popupMenu(request: MenuRequest): Promise<MenuAction | null>;
  /** Differs after another process changed the databases; undefined when that cannot be told. */
  dataVersion(): Promise<string | undefined>;
  loadState(): Promise<UIState>; saveState(state: UIState): Promise<void>; acknowledgeWarning(): Promise<boolean>;
  watcherSettings(): Promise<WatcherSettings>; chooseWatcher(): Promise<Watcher | null>;
  /** The saves of the file shared with Pi resolve to its written text; a watcher save declined in its confirmation, to false. */
  saveWatchers(watchers: WatcherEntry[], raw: string | null): Promise<string | false>;
  kittySettings(): Promise<KittySettings>; saveKittySettings(settings: KittyShared, raw: string | null): Promise<string>;
  windowSettings(): Promise<WindowSettings>; saveWindowSettings(startup: WindowStartup, imageView: ImageView, pinPlace: PinPlace, limitStrip: LimitStrip, limitContent: LimitContent): Promise<void>;
  phoneLink(): Promise<PhoneStatus>;
  setLiveTasks(enabled: boolean): Promise<PhoneStatus>;
  /** Resolves once the phone has the tasks, with the number of attached files left out, or to null when delivery is not confirmed. */
  sendToPhone(tasks: unknown[]): Promise<{ omittedFiles: number } | null>;
  cancelPhoneSend(): Promise<void>;
  /** Turns the phone link on or off; `renew` replaces the pairing code. Resolves to the resulting status. */
  setPhoneLink(enabled: boolean, renew: boolean): Promise<PhoneStatus>;
  backups(action: BackupAction, policy?: BackupPolicy): Promise<BackupInfo>;
  dataStats(): Promise<DataStats>; showDataFile(which: DataFile): Promise<void>;
  tagFolderStatus(tag: string | null, path: string): Promise<TagFolderStatus>;
  /** Logs which new or changed settings were seen, or were not shown until Settings closed. */
  logSettings(ids: string[], shown: boolean): Promise<void>;
  chooseFolder(): Promise<string | null>; copy(text: string): Promise<void>;
  /** Replaces the custom actions. A new or changed command is confirmed in a native dialog first; false when declined. */
  saveCustomActions(actions: CustomAction[]): Promise<boolean>;
  /** Asks for an SVG or PNG file and copies it into the app data; resolves to its icon name, or null when cancelled. */
  chooseActionIcon(): Promise<string | null>;
  /** Settles where a custom action will run for a task: its tag's folder, or one asked for in a native dialog when the
   * tag has none. False when that was cancelled. */
  actionFolder(task: number): Promise<boolean>;
  /** Before Start in Kitty: copies the task if Pi already has it open (Settings → Pi) and settles the copy's folder.
   * An unchanged result has the task's own ID. */
  duplicateOpen(target: Target): Promise<Result<Operations['duplicate_open']['result']>>;
  /** Runs a saved action or resumes a recorded Pi session in the folder `actionFolder` settled.
   * A Kitty launch answers like `kitty`; a background run resolves when the command ends. */
  /** 'wake' also releases these watcher alerts to the resumed session. */
  runAction(action: string | { session: string; wake?: string[] }, target: Target): Promise<Result<Mutation> | ActionFailure>;
  /** What a command would run for a task, placeholders filled, and where: nothing runs. `directory` is null when the
   * task's tag has no folder, which a run asks for; a command that names {folder} is then not known either. */
  previewAction(command: string[], target: Target, startInKitty?: boolean): Promise<{ command: string[] | null; directory: string | null }>;
  /** Asks where to save the note as Markdown and writes it; resolves to the written file, or null when cancelled. */
  exportNote(note: ExportNote): Promise<string | null>;
  openLink(url: string): Promise<void>;
  /** Opens a stored image; true means this window should show it itself. */
  viewImage(hash: string): Promise<boolean>;
  /** The text of an attached Markdown file; rejects when it is missing. */
  readAttachment(hash: string): Promise<string>;
  collapse(collapsed: boolean): Promise<void>; fit(height: number, minimum?: number): Promise<void>;
  /** A transfer from the paired phone has been saved, or, with a `warning`, may have been: the window then enters recovery. */
  /** Something the main process has to tell, outside any request. */
  onNotice(callback: (text: string) => void): void;
  /** The stopped agents that are judged now or next. */
  judgeNow(): Promise<JudgeNow[]>;
  /** Nothing while the watchers start, as what comes next is not known yet. */
  taskOutlook(): Promise<TaskOutlook[] | null>;
  /** What is judged right now as it goes on; nothing when the log has to be read again. */
  onJudge(callback: (live: JudgeNow | null) => void): void;
  onPhoneReceived(callback: (report: PhoneReport | null, warning: string) => void): void;
  /** Starts these tasks of a chain, if they are ready, each in its own Kitty tab. */
  startChain(ids: number[]): Promise<Result<ChainStart>>;
  requestChanges(request: ChangesRequest): Promise<Result<Operations['request_changes']['result']>>;
  /** The phone link was switched on or off, also by its idle time. */
  onPhoneStatus(callback: (status: PhoneStatus) => void): void;
  perf(records: PerfRecord[]): void;
  onCloseRequested(callback: () => void): void; finishClose(unsaved: SettingsTab[]): Promise<boolean>; cancelClose(): Promise<void>;
};
declare global { interface Window { pinote: PinoteApi } }
