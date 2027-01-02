import { MarkdownEditor } from './markdown-editor';
import { addPerf, sendPerf, timeDraw, watchPage } from './perf-page';
import { base64, convertImage } from './image-convert';
import { compactTitle, imageHashes, imageRef } from './image-refs';
import { ago, judgeStrip, span } from './judge-strip';
import { undo, undoDepth } from '@codemirror/commands';
import { matchingTag } from './tag-match';
import { freshSettings, markSetting, settingInSight, type FreshSetting, type ListedSetting, type SettingPlace } from './new-settings';
import { taskHover } from './task-hover';
import { addedCommands } from './prompt-history';
import { MAX_STATE_PAYLOAD_BYTES } from '../../backend/src/electron-state';
import { THINKING_LEVELS } from '../../backend/src/launch';
import type { JudgeDetails, JudgeEntry, OpenQuestion, JudgeNow, JudgeStep, ModelChoice, FinishedByAgent, FollowUp, Task, Tag, Chain, ChainFinished, ChainStart, ChainTask, TagFolderStatus, ChildUsage, TaskRun, Snapshot, UIState, LaunchSelection, LaunchTargets, TaskLaunch, Operations, RendererOperation, Result, MenuPoint, MenuRequest, MenuAction, TaskVerdict } from './protocol';
import { ALERT_DEFAULTS, ALERT_LIMITS, BULK_ACTIONS, EXPIRED_TOKENS, type ExpiredCache, JUDGE_ACTS, JUDGE_SENDS, rowIconDefault, CHANGES, toolbarIconSlot, OLDER_PI, judgeable, judgeSource, MAX_ADD_TAGS, LAUNCH_HISTORY_LIMIT, LAUNCH_ITEMS, UNREADABLE_STATE, ROW_STYLES, ROW_REASON, rowItemIn, showsRowItem, showRowItem, isRowItem, defaultStyle, bulkStyle, defaultArchiveLayout, normalizeArchiveLayout, TASK_LAUNCH_LIMIT, TAG_LAUNCH_KEYS, tagLaunch, actionForTag, applyTaskActions, commandFields, commandLines, shownCommand, splitArguments, CUSTOM_ACTION_ICONS, KITTY_ACTION, CUSTOM_ACTION_LIMITS, customActionId, customActionProblem, customIconFile, customIconUrl, findCustomAction, defaultBulkActions, defaultTaskActions, fieldIconUrl, initialState, summaryModel, unconfirmedTask, normalizeTaskActions, normalizeToolbar, presetSlot, isLayoutField, layoutFieldId, taskActionGroup, TASK_ACTION_STATES, TOOLBAR_LABELLED, TOOLBAR_REQUIRED, MAX_NEXT_ACTIONS, addNextAction, isNextAction, removeNextAction, resetToolbar, setToolbarShow, toolbarShow } from './protocol';
import type { IconChoices, LaunchItemId, ArchiveItemId, ArchiveLayout, BulkActionId, BulkActions, BuiltinTaskActionId, CustomAction, Mutation, PhoneReport, SettingsTab, TaskActionId, TaskActionState, TaskActionPreferences, TaskRowElementId, RowItemId, TaskRowCondition, TaskRowStyle, Template, LayoutFieldId, ToolbarItemId, ToolbarSettings, NextAction, NextActionId, ToolbarId, ToolbarShow } from './protocol';
import type { PhoneStatus } from './phone-link';
import type { Uses } from './use-log';
import { el, fieldChips, fillFile, fillPreview, reportLines, updateReviewPRs, withFieldIcon } from './preview-content';
import { findFolded, folded } from './search-text';
import { moveAlike, moveBeside, strays } from './action-order';
import { agentTime, PROGRESS_SORTS, sortArchive, sortTasks, TASK_SORTS, type ArchiveSort, type ProgressSort, type TaskSort } from './task-order';
import { clickOpens, defaultStatuses, newStatus, opensFor, savedStatuses, SITUATION_IDS, SITUATIONS, situationOf, STATUS_CLICKS, STATUS_COLORS, STATUS_LIMITS, statusClick, statusFor, statusInk, statusKey, statusProblem, statusText, taskStatuses, type Opens, type Situated, type Situation, type StatusFacts, type TaskStatus } from './task-status';
import { openImagesOnClick } from './image-open';
import { mergeBar, mergeFooter, mergeKitty, mergeWatchers, plain } from './settings-merge';
import { reminderDelay, reminderLabel, reminderPresets, shortAge, shortSpan } from './reminder-times';
import type { AutostartMode, AlertSession, UsageProvider, UsageSettings, TaskOutlook, WatcherAlert, StartSource, KittyShared, FieldDefinition, FieldDisplay, FieldSettings, FieldType, FieldValue, FooterInput, FooterSettings, ImageView, KittySettings, LimitContent, LimitPart, LimitStrip, PinPlace, TaskCompletionAction, TaskContextUpdates, WindowSettings, WindowStartup, Watcher, WatcherEntry, WatcherParam, WatcherSettings, WatcherValue } from './protocol';
import { APP_EVENTS, DEFAULT_ALERT_TAB_TITLE, DEFAULT_KITTY_START_PROMPT, DEFAULT_KITTY_TAB_TITLE, FIELD_EVENTS, LIMIT_RANGES, TASK_EVENTS, WATCHER_LIMITS, savedTagName, tagFolderPath, templateProblem, validKittyCommandPrefix, validKittyEndings, MAX_TASK_ADDITIONS, taskAdditionsFit, validKittyStartPrompt, validKittyTabTitle } from './protocol';
import { usageDashboard } from './usage.ts';
import type { CommandHistory, CommandRun } from '../../backend/src/command-history.ts';
import { sentBack } from '../../pi/extension/judge.ts';
import type { ReasonLength } from '../../backend/src/judge.ts';
import { launchDescription } from '../../pi/extension/task-images.ts';
import { fieldItems, fieldText, formatPlaceholders, isListType } from '../../pi/field-values.ts';
import { watcherPullRequests } from '../../pi/pull-requests.js';
/** Set by build.mjs from settings-list.mjs. */
declare const SETTINGS_LIST: readonly ListedSetting[];
const api = window.pinote;
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const kept = $('kept'), ordinary = $('ordinary'), pinned = $('pinned'), checklist = $('checklist');
const composerEditor = new MarkdownEditor($('draft-host'), '', 'Add a task…', true, () => {
  if (closing || !stateLoaded) return;
  state.draft = composerEditor.value; if (!untouchedDraft(state.draft)) composerAdded.replaceChildren(); fitWindow(); saveSoon();
}, () => { void track(addTask()); }, slashOnLastLine, file => storeImage(file), () => commandUses(newTaskTags()));
const composer = composerEditor.dom; composer.id = 'draft';
// Images are pruned when deleted from the composer once it loses focus; undo works until then.
composer.addEventListener('blur', () => { if (composerEditor.releaseImages()) void pruneImages(); });
$('draft-host').addEventListener('load', () => fitWindow(), true);
const composerHint = el('span', undefined, 'composer-hint'); composerHint.setAttribute('aria-hidden', 'true'); $('draft-host').append(composerHint);
// Says what Enter did while a page covers the list the task went to, until something is typed.
const composerAdded = el('span', undefined, 'composer-added'); composerAdded.setAttribute('role', 'status'); $('draft-host').append(composerAdded);
const composerLock = el('div', undefined, 'composer-lock'); composerLock.hidden = true; $('draft-host').before(composerLock);
// Says what the filter hides; the tag filter never hides tasks in progress.
const filterBar = el('div', undefined, 'filter-bar'), filterText = el('span'); filterBar.hidden = true;
const toolbar = $('toolbar'), notice = $('notice'), popupRoot = $('popups');
new ResizeObserver(() => { document.documentElement.style.setProperty('--notice-height', `${notice.hidden ? 0 : notice.getBoundingClientRect().height + 6}px`); placeMenus(); }).observe(notice);
let state: UIState = initialState();
let active: Snapshot | null = null;
let statusFilter = 'all';
/** The next-task action that is on, until the next task is added. */
let nextAction: NextActionId | undefined;
/** Judge or the cat set to Next only. Like the next action, one add uses them up and a restart forgets them. */
let judgeNext = false, startNext = false;
type Step = 'off' | 'next' | 'on';
/** What a click on Judge, the cat or a preset changes it to. */
const afterStep = { off: 'next', next: 'on', on: 'off' } as const;
const stepTips = { off: ['Off', 'Click for the next task only'], next: ['Next task only', 'Click to keep on'], on: ['On', 'Click to turn off'] } as const;
const stepWords = { off: 'Off', next: 'Next only', on: 'On' } as const;
/** Why Judge does nothing although a task or the toolbar has it on. */
const judgeBarred = () => !state.judgeModel ? ' · no judge model' : state.judgeOff ? ' · off in Settings' : '';
/** The tooltip of what needs the judge, while Settings have it off for all tasks. */
const NEEDS_JUDGE = 'Turn Judge back on in Settings → Pi → Judge to use this';
const judgeIsOff = () => !!state.judgeModel && !!state.judgeOff;
const judgeStep = (): Step => judgeIsOff() ? 'off' : state.launchJudge ? 'on' : judgeNext ? 'next' : 'off';
const startStep = (): Step => state.enterStarts ? 'on' : startNext ? 'next' : 'off';
const presetStep = (id: NextActionId): Step => nextAction === id ? 'next' : state.pinnedPreset === id ? 'on' : 'off';
/** Colours a button by its step: see style.css. */
function pressStep(b: HTMLButtonElement, step: Step): void { b.dataset.step = step; b.setAttribute('aria-pressed', step === 'next' ? 'mixed' : String(step === 'on')); }
/** The tags picked for new tasks, in that order: each gets a task of its own. Empty is No tag. */
const creationTags = (): string[] => [state.creationTag ?? []].flat();
const newTaskTags = (): (string | null)[] => state.creationTag ? creationTags() : [null];
function pickCreationTags(tags: string[]): void {
  state.creationTag = tags.length > 1 ? tags : tags[0] ?? null;
  if (tags.length < 2) delete state.creationLinked;
  saveSoon(); renderToolbar();
}
/** Several tags go back to the first one, which then clears to No tag. */
function clearCreationTags(): void { const tags = creationTags(); pickCreationTags(tags.length > 1 ? [tags[0]!] : []); }
// Field definitions shared with Pi, as last read: the editor and previews use their types and formats.
let fieldDefinitions: FieldDefinition[] = [], fieldRevision = 0;
let rowFields = new Map<LayoutFieldId, FieldDefinition>();
/** Draws the open Actions tab again. The fields named in `followed` drop its unsaved choices of where they show. */
let refreshTaskRow: ((followed?: LayoutFieldId[]) => void) | undefined;
/** How a task's fields are shown. */
const fieldDisplays = (): FieldDisplay[] => fieldDefinitions.map(({ name, type, link, format, icon }) => ({ name, type, link, format, ...(icon ? { icon } : {}) }));
async function loadFieldDefinitions(): Promise<FieldDefinition[]> {
  // An unreadable settings file gives none, a readable one always lists the presets: the last definitions read stay.
  const read = await api.agentFields().catch(() => []);
  if (read.length && JSON.stringify(read) !== JSON.stringify(fieldDefinitions)) {
    fieldDefinitions = read; fieldRevision++;
    rowFields = new Map(read.map(field => [layoutFieldId(field.name), { ...field, taskListIcon: field.taskListIcon ?? rowIconDefault(field),
      ...(field.name === 'PRs' && !fieldIconUrl(field) ? { icon: 'git-pull-request' } : {}) }]));
    refreshTaskRow?.();
    rowKeys.clear();
  }
  if (active) { await readPRStates(active.notes); renderTasks(); }
  return fieldDefinitions;
}
void loadFieldDefinitions();
// Definitions change outside this window (Pi, an editor): returning to it reads them again.
window.addEventListener('focus', () => void api.agentFields().then(read => {
  // Only a change redraws: a redraw closes open task actions.
  if (read.length && JSON.stringify(read) !== JSON.stringify(fieldDefinitions)) void loadFieldDefinitions();
}, () => undefined));
let readonly = false, closing = false, collapsed = false, baseline = false, stateLoaded = false;
let polling: Promise<void> | undefined;
let watcherAlerts = new Map<number, WatcherAlert>();
/** What comes next for the tasks in progress. Unknown until the watchers have started. */
let outlooks: Map<number, TaskOutlook> | undefined;
/** The checked PRs of the listed tasks: each one's state by URL. Read only while the list shows them. */
let prStates = new Map<number, Record<string, string>>();
// Alerts that need the user or are being handled: one line, shown only while there are any.
const alertBar = el('div', undefined, 'alert-bar'); alertBar.hidden = true; alertBar.setAttribute('role', 'group'); alertBar.setAttribute('aria-label', 'Watcher alerts');
let alertBarKey = '';
// While closing, finish requested Settings saves and pending autosaves before checking for unsaved tabs.
let settingsForClose: { drain: () => Promise<void>; unsaved: Set<SettingsTab> } | undefined;
let drainingSettings = false;
const stopped = () => closing && !drainingSettings;
let persistTimer: ReturnType<typeof setTimeout> | undefined;
let persistChain: Promise<void> = Promise.resolve();
let draftSaveFailed = false;
const pending = new Set<Promise<unknown>>();
const marked = new Map<number, string>();
const rowNodes = new Map<number, HTMLElement>();
const rowKeys = new Map<number, string>();
const exiting = new Set<number>();
let scrollToId: number | undefined;
let scrollReady = false;
const editFlushers = new Set<() => Promise<void>>();
const closedEdits = new Map<number, Promise<void>>();
let editEpoch = 0, readEpoch = 0; // readEpoch: the edit epoch of the last snapshot shown.
// Top: editor and toolbar, pinned and in-progress tasks, then the rest. The window then keeps its top edge when its height changes.
function placeComposer(): void {
  const top = state.composerAtTop === true, app = $('app');
  if (app.classList.contains('composer-top') === top) return;
  app.classList.toggle('composer-top', top);
  if (top) { bulkBar.before($('composer')); checklist.prepend(filterBar, kept, pinned); } else { checklist.after($('composer')); checklist.append(pinned); }
  placeAlertBar(); restoreScroll(); placeDock();
}
/** Watcher alerts stand in the judge strip while that is beside the list. Otherwise they have a line of their own: below the list, or above it with the editor on top. */
const alertsInStrip = () => alertBar.parentElement === $('judge-strip');
function placeAlertBar(): void {
  const top = state.composerAtTop === true, before = !top && judgeStripShown() ? lastPart.previousElementSibling : top ? filterBar : pinned;
  if (before === alertBar || before!.nextElementSibling === alertBar) return;
  const focused = alertBar.contains(document.activeElement) ? document.activeElement as HTMLElement : undefined;
  before!.after(alertBar); focused?.focus({ preventScroll: true });
}
function applyWindowSettings({ pinPlace }: WindowSettings): void { $('app').classList.toggle('pins-top', pinPlace === 'top'); }
function restoreScroll(): void {
  ordinary.scrollTop = state.scroll?.ordinary ?? 0;
  pinned.scrollTop = state.scroll?.pinned ?? 0;
}
for (const list of [ordinary, pinned]) list.addEventListener('scroll', () => {
  if (!scrollReady || collapsed || closing) return;
  const next = { ordinary: ordinary.scrollTop, pinned: pinned.scrollTop };
  if (next.ordinary === (state.scroll?.ordinary ?? 0) && next.pinned === (state.scroll?.pinned ?? 0)) return;
  state.scroll = next; saveSoon();
});
const busyTasks = new Set<number>();
let pointerInside = false;
/** Tasks added with Start in Kitty: they show with the started ones until that start has ended. */
const starting = new Set<number>();
/** The task leaving its held place in this draw, because its start failed. */
let released: number | undefined;
/** From here the task shows where its state puts it, even while the pointer holds the rows in place. */
function endStart(id: number): void {
  if (!starting.delete(id)) return;
  const task = active?.notes.find(task => task.id === id), failed = task && !isProgress(task);
  if (failed) released = scrollToId = id;
  try { renderTasks(); } finally { released = undefined; }
  // The filter hides it again; a notice about the failed start says more.
  if (failed && !visible(task)) { renderToolbar(); if (notice.hidden && !closing) showSaved(id); }
}
const icons = {
  add: 'list-add', edit: 'document-edit', save: 'document-save', copy: 'edit-copy', duplicate: 'task-duplicate', export: 'document-export',
  reset: 'document-revert', start: 'media-playback-start', done: 'task-complete', failed: 'task-failed', more: 'more',
  remove: 'archive', trash: 'edit-delete', folder: 'folder', tag: 'tag',
  filter: 'view-filter', clear: 'view-filter-clear', all: 'edit-select-all',
  preview: 'task-view', unread: 'task-view-unread', reveal: 'view-reveal', menu: 'open-menu', settings: 'settings',
  close: 'window-close', warning: 'notice-warning', information: 'notice-information', schedule: 'preferences-system-notifications', find: 'edit-find',
  archived_done: 'archive-done', archived_failed: 'archive-failed', archived_deleted: 'archive-deleted', show_details: 'archive-more', hide_details: 'archive-less', summary: 'archive-summary',
  list: 'view-list', collapse: 'view-collapse', expand: 'view-expand', move: 'move', grip: 'drag-handle', undo: 'edit-undo', back: 'go-previous', template: 'template', refresh: 'view-refresh', space: 'toolbar-space',
} as const;
type Icon = keyof typeof icons;
function track<T>(promise: Promise<T>): Promise<T> {
  pending.add(promise);
  void promise.then(() => pending.delete(promise), () => pending.delete(promise));
  return promise;
}
/** Tells the pinned and in-progress groups how much height the rest of the list needs. */
function shareHeight(): void {
  if (!kept.childElementCount && !docked()) return;
  const [keptRows, others, progress] = [kept, ordinary, pinned].map(list => {
    const first = list.firstElementChild as HTMLElement | null, last = list.lastElementChild as HTMLElement | null;
    return first && last ? last.offsetTop + last.offsetHeight - first.offsetTop + 5 : 0;
  });
  const rest = others + (filterBar.offsetHeight ? filterBar.offsetHeight + 4 : 0);
  kept.style.setProperty('--rest', `${rest + progress}px`); pinned.style.setProperty('--rest', `${rest + keptRows}px`);
}
function fitWindow(): void {
  if (!active) return;
  shareHeight();
  const shownNotice = notice.hidden ? 0 : notice.offsetHeight + 5;
  // Collapsed: the composer and toolbar inside the window's padding and border; a dialog gets the height it had before.
  const laterOpen = layers.some(l => l.kind === 'later' || l.kind === 'schedule'), paged = pageOpen();
  // A page needs its room beside the composer.
  const beside = paged ? $('composer').offsetHeight + 5 : 0;
  if (collapsed) { void api.fit($('composer').offsetHeight + shownNotice + 12, laterOpen || paged ? 320 + beside : layers.length ? 132 : undefined).catch(e => console.error(message(e))); return; }
  // A row waiting with Undo keeps its place after its task has left the list.
  const waiting = [...new Set([...undoable.keys(), ...finishedRows.keys()])].filter(id => !active!.notes.some(t => t.id === id)).length;
  const rows = (shown: (task: Task) => boolean) => Math.min(active!.notes.filter(shown).length + waiting, Math.max(2, active!.config.maxVisibleNotes)) * 34;
  // A search keeps the height of the unsearched list, so the window does not jump with every key.
  const list = Math.max(finding ? rows(task => listed(task) && !chainWaiting(task)) : 0, rows(visible) + (ordinary.querySelector<HTMLElement>('.empty')?.offsetHeight ?? 0));
  const height = list + (filterBar.hidden ? 0 : 34) + (alertBar.hidden || alertsInStrip() ? 0 : 36) + (kept.childElementCount ? 5 : 0) + $('composer').offsetHeight + (bulkBar.hidden ? 0 : bulkBar.offsetHeight + 5) + shownNotice + (usage.strip.hidden ? 0 : 39) + 20 + Array.from(document.querySelectorAll<HTMLElement>('.task-actions, .chain-line'), node => node.offsetHeight).reduce((sum, value) => sum + value, 0);
  const minimum = layers.some(l => l.kind === 'settings' || l.kind === 'review' || l.kind === 'bulk' || l.kind === 'chain' || l.kind === 'file' || l.kind === 'archive') ? 560 + beside
    : laterOpen || paged ? 320 + beside : undefined;
  void api.fit(height, minimum).catch(e => console.error(message(e)));
}
type NoticeKind = 'warning' | 'information';
const noticeIcon = el('img', undefined, 'notice-icon');
function setNoticeKind(kind: NoticeKind): void {
  notice.dataset.kind = kind; noticeIcon.src = `icons/${icons[kind]}-symbolic.svg`; noticeIcon.alt = kind === 'warning' ? 'Warning' : 'Information';
}
/** Adds a button before the last one, which dismisses the notice or unlocks Pinote. */
function addNoticeAction(action: HTMLButtonElement): void { notice.lastElementChild!.before(action); }
function report(message: string, kind: NoticeKind = 'warning'): void {
  setNoticeKind(readonly && state.warning ? 'warning' : kind);
  notice.replaceChildren(noticeIcon, el('span', message));
  notice.hidden = false;
  const locked = readonly && !!state.warning;
  notice.classList.toggle('locked', locked);
  if (locked) {
    if (message !== state.warning) notice.append(el('span', state.warning));
    if (state.warning !== UNREADABLE_STATE) {
      const unlock = labelled(button('done', 'I checked, unlock Pinote', async () => {
        if (await api.acknowledgeWarning()) { readonly = false; state.warning = ''; composerEditor.readOnly = false; showLock(); notice.hidden = true; updateEditors(); renderTasks(); renderToolbar(); }
      }), 'I checked, unlock Pinote');
      const actions = el('div', undefined, 'notice-actions'), id = unconfirmedTask(state.warning);
      if (id) actions.append(labelled(button(actionChoices.focus.icon, 'Go to Kitty tab', () => goToKitty(id)), 'Go to Kitty tab'));
      actions.append(unlock); notice.append(actions);
    }
  } else notice.append(button('close', 'Dismiss notice', dismissNotice));
  fitWindow();
}
/** Hides an open notice, except the recovery warning, which waits for its own button. */
function dismissNotice(): boolean {
  if (notice.hidden || readonly && state.warning) return false;
  dismissLaterNotice?.();
  notice.hidden = true; fitWindow();
  return true;
}
// Notices about a failed or missing refresh, which the next successful one makes obsolete.
let refreshNotice: ChildNode | null = null;
const shownRefreshErrors = new Set<string>();
function reportUntilRefreshed(message: string): void { report(message); refreshNotice = notice.querySelector('span')!.firstChild; }
/** Polling repeats a lasting error, so each one is shown once until a refresh succeeds. */
function reportRefreshError(message: string): void {
  if (shownRefreshErrors.has(message)) return;
  shownRefreshErrors.add(message); reportUntilRefreshed(message);
}
function clearRefreshNotice(): void {
  shownRefreshErrors.clear();
  const text = refreshNotice?.parentElement;
  if (!text?.isConnected) { refreshNotice = null; return; }
  // Undo is on this notice for a few seconds: a later refresh clears it.
  if (notice.querySelectorAll('button').length > 1) return;
  refreshNotice!.remove(); refreshNotice = null;
  // Other messages may have joined it.
  if (text.textContent) return;
  if (readonly && state.warning) report(state.warning); else notice.hidden = true;
}
/** Marks the new-task field as locked and says why. */
function showLock(): void {
  const reason = !readonly ? '' : state.warning && state.warning !== UNREADABLE_STATE ? 'Locked: check the warning above, then unlock' : 'Locked: saved drafts could not be read';
  composerLock.textContent = reason; composerLock.hidden = !reason; $('composer').classList.toggle('locked', readonly);
  composer.title = reason;
  if (reason) composer.setAttribute('aria-description', reason); else composer.removeAttribute('aria-description');
}
function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
/** A main-process error without Electron's IPC prefix. */
function ipcMessage(error: unknown): string { return message(error).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''); }
function recoveryWarning(text: string, preserveDrafts = false): void {
  readonly = true; state.warning = text; composerEditor.readOnly = true; showLock(); updateEditors(); report(text); renderTasks(); renderToolbar();
  if (preserveDrafts) void track(persist({ recovery: true })).catch(() => undefined);
}
/** An application icon, or a custom action's own. */
type IconSource = Icon | { src: string; slot?: string };
const iconUrl = (icon: IconSource) => typeof icon === 'string' ? `icons/${icons[icon]}-symbolic.svg` : icon.src;
/** An icon the user can change in Settings: `slot` names it in `state.icons`. */
type SlotIcon = { src: string; slot: string };
const slotted = (slot: string, icon: IconSource): SlotIcon => ({ src: iconUrl(icon), slot });
/** Shows `icon`, or what the user chose for its slot. The choice is a CSS variable, so a change needs no new image. */
function showIcon(image: HTMLImageElement, icon: IconSource): void {
  image.src = iconUrl(icon);
  if (typeof icon === 'string' || !icon.slot) { delete image.dataset.icon; return; }
  image.dataset.icon = icon.slot; image.style.setProperty('--icon', `var(--icon-${icon.slot})`);
}
function iconImage(icon: IconSource): HTMLImageElement { const image = el('img'); image.alt = ''; showIcon(image, icon); return image; }
/** Applies chosen icons to everything in `node`. With `owns`, they also hide the saved choices of those slots. */
function applyIcons(node: HTMLElement, icons: IconChoices = {}, owns?: (slot: string) => boolean): void {
  for (const name of Array.from(node.style)) if (name.startsWith('--icon-')) node.style.removeProperty(name);
  if (owns) for (const slot of Object.keys(state.icons ?? {})) if (owns(slot)) node.style.setProperty(`--icon-${slot}`, 'initial');
  for (const [slot, icon] of Object.entries(icons)) node.style.setProperty(`--icon-${slot}`, `url("${customIconUrl(icon)}")`);
}
/** The icons a Settings tab changes, as a draft shown only inside its `panel` until saved. */
function iconDraft(panel: HTMLElement, owns: (slot: string) => boolean, locked: () => boolean, changed: () => void) {
  const saved = (own = true) => Object.fromEntries(Object.entries(state.icons ?? {}).filter(([slot]) => owns(slot) === own)), keyOf = (icons: IconChoices) => JSON.stringify(Object.entries(icons).sort());
  let icons = saved();
  const show = () => applyIcons(panel, icons, owns);
  const set = (slot: string, icon?: string) => { if (locked()) return; if (icon) icons[slot] = icon; else delete icons[slot]; show(); changed(); };
  /** The button that changes an icon, or the plain image where there is nothing to change. */
  const control = (icon: IconSource, label: string): HTMLElement => typeof icon === 'string' || !icon.slot ? iconImage(icon)
    : iconButton(icon, label, () => chooseActionIcon(icons[icon.slot!] ?? '', chosen => set(icon.slot!, chosen), true, { src: icon.src, take: () => set(icon.slot!) }), locked());
  return { control, key: () => keyOf(icons), savedKey: () => keyOf(saved()),
    /** Back to the shipped icons of the slots `among` takes. */
    reset: (among: (slot: string) => boolean = () => true) => { for (const slot of Object.keys(icons)) if (among(slot)) delete icons[slot]; show(); },
    discard: () => { icons = saved(); show(); },
    /** Every tab's choices with this draft's, for `state.icons`. */
    merged: (): IconChoices | undefined => { const all = { ...saved(false), ...icons }; return Object.keys(all).length ? all : undefined; } };
}
function iconButton(icon: IconSource, label: string, choose: () => unknown, disabled: boolean): HTMLButtonElement {
  const b = button(icon, `Change icon: ${label.replace(/…$/, '')}`, choose, disabled); b.className = 'icon-change'; return b;
}
function setSavedIcons(icons?: IconChoices): void { if (icons) state.icons = icons; else delete state.icons; applyIcons(document.documentElement, icons); }
function button(icon: IconSource | null, label: string, action: (event: MouseEvent) => unknown, disabled = false): HTMLButtonElement {
  const b = el('button'); b.type = 'button'; b.title = label; b.setAttribute('aria-label', label);
  if (icon) {
    const image = iconImage(icon); image.setAttribute('aria-hidden', 'true');
    b.append(image);
  }
  b.disabled = disabled;
  b.addEventListener('click', event => {
    if (stopped()) return;
    try {
      const result = action(event);
      if (result && typeof (result as Promise<unknown>).then === 'function') {
        void track(Promise.resolve(result)).catch(e => report(message(e)));
      }
    } catch (e) { report(message(e)); }
  });
  return b;
}
function showTag(control: HTMLButtonElement, label: HTMLElement, name: string | null): void {
  put(label, { textContent: name || 'No tag' }); control.classList.toggle('no-tag', !name);
}
const tagIcon = slotted('row-tag', 'tag'), taskIdIcon = slotted('row-task-id', { src: 'icons/lucide-hash.svg' }), countIcon = slotted('row-more-lines', 'list'), progressIcon = slotted('row-progress', { src: 'icons/task-started-symbolic.svg' });
function tagBadge(name: string, style: TaskRowStyle = 'both', icon = tagIcon): HTMLElement {
  const badge = el('span', undefined, 'badge'); badge.title = name;
  if (style !== 'text') {
    const image = iconImage(icon); image.setAttribute('aria-hidden', 'true');
    badge.append(image);
  }
  if (style !== 'icon') badge.append(el('span', name));
  else iconOnly(badge);
  return badge;
}
/** A task's tag. Clicking it opens the tag picker. */
function taskTagButton(task: Task, name: string, style?: TaskRowStyle): HTMLButtonElement {
  const badge = button(null, `Change tag: ${name}`, () => { api.logUse('action', 'tag'); tagsMenu('task', task); }, actionBlocked(task, 'tag'));
  const label = tagBadge(name, style);
  badge.classList.add(...label.classList); badge.setAttribute('aria-haspopup', 'dialog');
  badge.append(...label.childNodes);
  return badge;
}
function textButton(text: string, action: () => unknown): HTMLButtonElement {
  const b = button('save', text, action); b.replaceChildren(document.createTextNode(text)); return b;
}
type Thinking = ModelChoice['thinking'];
type ModelPick = ModelChoice & { selected: boolean };
/** Only an explicit model pick moves it to the front. Changing Thinking updates it in place. */
function modelHistory(picks: ModelPick[] = [], base = state.modelHistory): ModelChoice[] {
  const history = [...base ?? []];
  for (const { model, thinking, selected } of picks) {
    const index = history.findIndex(item => item.model === model);
    if (index >= 0) history.splice(index, 1);
    history.splice(selected ? 0 : index < 0 ? history.length : index, 0, { model, thinking });
  }
  return history.slice(0, LAUNCH_HISTORY_LIMIT);
}
// A launch picker can change the history again while a settings save is in flight.
const savingPicks = new Set<ModelPick[]>();
let statePending = false;
function saveSoon(): void {
  if (readonly || closing) return;
  clearTimeout(persistTimer); statePending = true;
  persistTimer = setTimeout(() => { void persist().catch(() => undefined); }, 180);
}
type StateChanges = {
  recovery?: boolean;
  templates?: Template[];
  laterChange?: { tasks: Task[]; hide: boolean };
  phoneOnce?: boolean;
  /** Starts agent turns, so a failed save must not let it through with another write. */
  resumeContinues?: boolean;
  /** The judge, and what Pinote may do about its verdicts. */
  judgeActs?: JudgeActs;
  alerts?: AlertSession;
  picks?: ModelPick[];
};
/** All of them: what is undefined is not allowed. */
type JudgeActs = { [key in typeof JUDGE_ACTS[number]]: UIState[key] };
function persist({ recovery, templates, laterChange, phoneOnce, resumeContinues, judgeActs, alerts, picks }: StateChanges = {}): Promise<void> {
  clearTimeout(persistTimer); statePending = false;
  if ((readonly && !recovery) || !stateLoaded) return Promise.resolve();
  const copy: UIState = JSON.parse(JSON.stringify({ ...state, draft: savedDraft(), collapsed }));
  // Only publish Settings and preset selections after Save. Other writes read
  // committed lists when they run, not when they were requested.
  const changes = picks?.slice();
  const laterPicks: ModelPick[] = [];
  if (changes?.length) savingPicks.add(laterPicks);
  const work = persistChain.then(async () => {
    const list = templates ?? state.templates;
    if (list) copy.templates = JSON.parse(JSON.stringify(list)); else delete copy.templates;
    const later = { ...state.later };
    if (laterChange) for (const task of laterChange.tasks) {
      if (laterChange.hide) later[task.id] = { created: task.created_at, event: laterEvent(task) };
      else delete later[task.id];
    }
    if (Object.keys(later).length) copy.later = later; else delete copy.later;
    copy.phoneOnce = phoneOnce ?? state.phoneOnce;
    if (copy.phoneOnce === undefined) delete copy.phoneOnce;
    if (resumeContinues ?? state.resumeContinues) copy.resumeContinues = true; else delete copy.resumeContinues;
    for (const key of JUDGE_ACTS) { Object.assign(copy, { [key]: (judgeActs ?? state)[key] }); if (copy[key] === undefined) delete copy[key]; }
    const session = alerts ? { ...state.alertSession, ...alerts } : state.alertSession;
    if (session) copy.alertSession = JSON.parse(JSON.stringify(session)); else delete copy.alertSession;
    if (changes?.length) copy.modelHistory = modelHistory(changes);
    else copy.modelHistory = state.modelHistory;
    if (!copy.modelHistory) delete copy.modelHistory;
    try { await api.saveState(copy); } finally { savingPicks.delete(laterPicks); }
    if (changes?.length) { state.modelHistory = modelHistory(laterPicks, copy.modelHistory); picks!.splice(0, changes.length); }
    if (phoneOnce !== undefined) state.phoneOnce = phoneOnce;
    if (resumeContinues !== undefined) state.resumeContinues = copy.resumeContinues;
    if (judgeActs) Object.assign(state, judgeActs);
    if (alerts) state.alertSession = copy.alertSession;
    if (laterChange) state.later = copy.later;
    if (templates) state.templates = templates;
  });
  persistChain = work.then(() => { draftSaveFailed = false; }, e => { draftSaveFailed = true; report(`Draft cache could not be saved: ${message(e)}. Keep this window open or copy your draft.`); });
  return work;
}
// Images open editors, drafts or task text still use. Undo history counts as use while an editor is open.
const liveEditors = new Set<MarkdownEditor>([composerEditor]);
let imageAdds = 0, pruneQueued = false, pruning = false, closeRequested = false;
// Accepted images are converted one at a time: each decodes a full-size bitmap.
let imageTurn: Promise<void> = Promise.resolve();
async function storeImage(file: File): Promise<string | null> {
  if (readonly || closing || closeRequested || !active) { report('Images cannot be added while saving is paused or Pinote is closing.'); return null; }
  imageAdds++;
  const previous = imageTurn; let next!: () => void; imageTurn = new Promise(resolve => { next = resolve; });
  try {
    await previous;
    const result = await call('image_add', { data: await base64(await convertImage(file)) });
    return result ? imageRef(result.hash) : null;
  } catch (e) { report(`Image not added: ${message(e)}`); return null; }
  // The caller inserts the reference before a queued prune runs.
  finally { next(); imageAdds--; if (!imageAdds && pruneQueued) setTimeout(pruneImages); }
}
async function pruneImages(): Promise<void> {
  if (readonly || closing || !active) return;
  if (imageAdds || pruning) { pruneQueued = true; return; }
  pruneQueued = false; pruning = true;
  try {
    // Save the drafts that dropped a reference first; until then the saved draft keeps its images.
    if (statePending || draftSaveFailed) { try { await persist(); } catch { return; } }
    // Wait for every queued save, including ones queued meanwhile.
    for (let tail = persistChain; ; tail = persistChain) { await tail; if (tail === persistChain) break; }
    if (draftSaveFailed || readonly || closing) return;
    if (imageAdds || statePending) { pruneQueued = true; return; }
    const keep = new Set(imageHashes(savedDraft()));
    for (const editor of liveEditors) for (const hash of editor.imageHashes) keep.add(hash);
    for (const draft of Object.values(state.edits)) for (const hash of imageHashes(draft.text)) keep.add(hash);
    for (const template of state.templates ?? []) for (const hash of imageHashes(template.text)) keep.add(hash);
    // Not a journaled task write: a failure only leaves unused images until the next prune, so main logs it without a notice.
    const result = await track(api.image_prune({ keep: [...keep] }));
    if (!result.ok) console.error(`Unused images were not deleted: ${result.error.code}`);
  } catch (e) { console.error(`Unused images were not deleted: ${message(e)}`); }
  finally { pruning = false; if (pruneQueued) void pruneImages(); }
}
// The refresh loop repeats its reads every second, so only lasting contention needs a notice.
const BUSY_POLLS = 5;
let busyPolls = 0;
function call<K extends RendererOperation>(name: K, params: Operations[K]['params'], drainEdit = false, polled = false): Promise<Operations[K]['result'] | null> {
  const sent = submit(name !== 'snapshot' && name !== 'completions' && name !== 'template_uses' && name !== 'tag_usage' && name !== 'command_history' && name !== 'judge_log' && name !== 'judge_try' && name !== 'focus_kitty', () => (api[name] as (p: Operations[K]['params']) => Promise<Result<Operations[K]['result']>>)(params), drainEdit, polled);
  if (name === 'edit') return sent;
  const { id, revision } = params as { id?: number; revision?: string };
  return sent.then(result => {
    const saved = result as { id?: number; revision?: string } | null, draft = state.edits[String(id)];
    if (draft && saved?.revision && saved.id === id && draft.revision === revision) {
      draft.revision = saved.revision; saveSoon();
      if (name === 'tag' || name === 'create_tag') dropPending(id!, 'pendingTag', 'pendingTagFolder', 'pendingTagFolderIfNew');
    }
    return result;
  });
}
/** A choice made since replaces the one in a kept draft. A draft with nothing else left goes. */
function dropPending(id: number, ...keys: ('pendingTag' | 'pendingTagFolder' | 'pendingTagFolderIfNew')[]): void {
  const draft = state.edits[String(id)]; if (!draft) return;
  for (const key of keys) delete draft[key];
  if (Object.keys(draft).every(key => key === 'text' || key === 'revision') && draft.text === active?.notes.find(t => t.id === id)?.text) delete state.edits[String(id)];
}
async function submit<T>(write: boolean, send: () => Promise<Result<T>>, drainEdit = false, polled = false): Promise<T | null> {
  if (write && (readonly || (closing && !drainEdit))) { report('Nothing was saved: Pinote is locked or closing. Copy your text to keep it.'); return null; }
  if (write && !active) { reportUntilRefreshed('Tasks are still loading, so nothing was saved. Try again in a moment.'); return null; }
  // Flush the submitted text before dispatch; debounce alone cannot protect fast failures.
  if (write) {
    try { await persist(); } catch { report('Drafts could not be saved; the operation was not submitted. Keep this window open or copy your text.'); return null; }
    // Closing drains accepted callbacks, but recovery must stop writes not yet dispatched.
    if (readonly) return null;
  }
  try {
    const result = await track(send());
    if (!result.ok) {
      if (polled && result.error.code === 'busy' && ++busyPolls < BUSY_POLLS) return null;
      (polled ? reportRefreshError : report)(`${result.error.code}: ${result.error.message}${result.error.code === 'unknown' ? ' Outcome unknown; inspect current tasks before explicitly retrying. Nothing will be replayed automatically.' : ''}`);
      if (result.error.code === 'unknown') recoveryWarning(result.error.message, true);
      return null;
    }
    if (polled) busyPolls = 0;
    if (result.warning) recoveryWarning(result.warning, true);
    return result.result;
  } catch (e) {
    if (write) recoveryWarning(`Outcome unknown; inspect tasks before retrying. ${message(e)}`, true);
    else (polled ? reportRefreshError : report)(`Refresh failed: ${message(e)}`);
    return null;
  }
}
function target(task: Task) { return { id: task.id, revision: task.updated_at }; }
function isProgress(task: Pick<Task, 'state'>): boolean { return task.state === 'in_progress'; }
function matches(task: Pick<Task, 'tag'>): boolean { return state.filters === null || state.filters.includes(task.tag ?? ''); }
function unread(task: Task): boolean { return task.agent_event_id > (state.read[String(task.id)] ?? 0); }
// Scheduling, completion or removal (even if restored between polls) ends a
// deferral; edits, tag changes and live field updates don't. Older, external
// bridges only expose a due time when a reminder fires.
function laterEvent(task: Task): string | null {
  return task.reminder_event_at === undefined ? task.reminder_due_at : task.reminder_event_at;
}
function inLater(task: Task): boolean {
  const entry = state.later?.[task.id];
  return task.state !== 'scheduled' && !!entry && entry.created === task.created_at && entry.event === laterEvent(task);
}
const isPinned = (task: Task) => state.pins?.[task.id] === task.created_at;
/** A chain is pinned as a whole, so its completed task follows the others. */
const chainPinned = (id: number) => chainOf(id)?.steps.flat().some(step => active!.notes.some(task => task.id === step.id && isPinned(task))) ?? false;
function checklistTagCounts() {
  const counts = new Map<string, { count: number; progress: number }>();
  for (const task of active?.notes ?? []) {
    if (inLater(task)) continue;
    const name = task.tag ?? '';
    const totals = counts.get(name) ?? { count: 0, progress: 0 };
    totals.count++;
    if (isProgress(task)) totals.progress++;
    counts.set(name, totals);
  }
  return counts;
}
const matchesStatus = (task: Task) => statusFilter === 'all' || statusOf(task)?.status.id === statusFilter;
function listed(task: Task): boolean { return matchesStatus(task) && !inLater(task) && (isProgress(task) || starting.has(task.id) || matches(task)); }
// A search asks for each task several times per key. A refresh brings new objects; an edit in place drops its entry.
const searchTexts = new WeakMap<Pick<Task, 'text' | 'tag'>, string>();
function found(task: Pick<Task, 'text' | 'tag'>): boolean {
  if (!findQuery) return true;
  let text = searchTexts.get(task);
  if (text === undefined) searchTexts.set(task, text = folded(task.text) + '\n' + folded(task.tag ?? ''));
  return text.includes(findQuery);
}
function visible(task: Task): boolean { return listed(task) && found(task) && !tucked(task); }
const chainOf = (id: number): Chain | undefined => active?.chains?.find(chain => chain.steps.some(step => step.some(task => task.id === id)));
/** The first step with a task left to complete. One with all of those started is passed once the next such step can start or did: the judge need not wait until you accept a task. */
const currentStep = (chain: Chain) => {
  const open = chain.steps.flatMap((step, at) => { const left = step.filter(task => task.state !== 'done'); return left.length ? [{ at, left }] : []; });
  return open.find(({ left }, index) => !open[index + 1]?.left.some(task => task.status !== 'waiting') || left.some(task => task.state !== 'in_progress'))?.at ?? -1;
};
// Rebuild once per checklist render, not once per row or window measurement.
const waitingIds = new Set<number>();
/** The tasks each chain can start now, and the completed task whose row waits with them until then. */
const startable = new Map<number, ChainTask[]>(), finishedRows = new Map<number, ChainFinished>();
const isFinished = (task: Task | ChainFinished): task is ChainFinished => 'accepted' in task;
function indexWaiting(snapshot: Snapshot): void {
  waitingIds.clear(); startable.clear(); finishedRows.clear();
  if (!snapshot.chains?.length) return;
  const listedIds = new Set(snapshot.notes.filter(listed).map(task => task.id));
  for (const chain of snapshot.chains) {
    const current = currentStep(chain);
    if (current < 0) continue;
    const step = chain.steps[current], ready = step.filter(({ id, status }) => status === 'ready' && snapshot.notes.some(task => task.id === id && task.state === 'active' && !task.agent_status && !inLater(task)));
    if (ready.length) startable.set(chain.id, ready);
    const others = step.some(task => !ready.includes(task) && listedIds.has(task.id)), finished = snapshot.chainFinished?.[chain.id];
    const begun = step.some(({ state, status }) => state !== 'done' && (status === 'started' || status === 'failed'));
    const kept = finished && ready.length && !begun && statusFilter === 'all';
    if (kept) finishedRows.set(finished.id, finished);
    if (kept || others) for (const task of ready) waitingIds.add(task.id);
    // Without a visible current task, the line cannot stand in for the waiting ones.
    else if (!ready.some(task => listedIds.has(task.id))) continue;
    for (const step of chain.steps.slice(current + 1)) for (const task of step) {
      if (task.status === 'waiting') waitingIds.add(task.id);
    }
  }
}
function chainWaiting(task: Task): boolean { return !isProgress(task) && waitingIds.has(task.id); }
/** Find also shows waiting tasks. */
function tucked(task: Task): boolean { return !findQuery && chainWaiting(task); }
const everyTag = () => ['', ...(active?.tags.map(t => t.name) ?? [])];
const allTags = (tags: string[] | null) => !tags || everyTag().every(tag => tags.includes(tag));
/** The tags left out, when fewer than the ones shown. */
function exceptTags(): string[] {
  const shown = state.filters, out = shown ? everyTag().filter(tag => !shown.includes(tag)) : [];
  return shown && out.length < shown.length ? out : [];
}
function filterName(): string {
  const names = (tags: string[]) => tags.map(tag => tag || 'No tag').join(', '), except = exceptTags();
  const tags = state.filters === null ? '' : except.length ? names(except) : names(state.filters) || 'In progress only';
  return [tags, statusFilter === 'all' ? '' : filterOptions()[statusFilter]].filter(Boolean).join(' · ');
}
/** Draws the usual order, even while the pointer holds the rows in place. */
function settleTasks(): void {
  const held = pointerInside;
  pointerInside = false;
  try { renderTasks(); } finally { pointerInside = held; }
}
/** Draws a changed filter or search. */
function refilter(): void { settleTasks(); renderToolbar(); }
/** Shows the tasks with these tags; null shows all. */
function filterTags(tags: string[] | null): void {
  state.filters = allTags(tags) ? null : tags;
  saveSoon(); refilter();
}
function clearFilters(): void { statusFilter = 'all'; selectAll(); }
function selectAll(): void { filterTags(null); }
function showSaved(id?: number, created?: Pick<Task, 'text' | 'tag'>): void {
  scrollToId = id;
  // A refresh already in flight may not yet include a newly created task.
  const task = active?.notes.find(t => t.id === id);
  const saved = task ?? created;
  if (!saved) return;
  if (!found(saved)) closeFind(false);
  if (task && tucked(task)) { report('The saved task waits in its chain. Expand the chain line to see it.', 'information'); return; }
  if (task ? !visible(task) : !matches(saved)) {
    const status = task && !matchesStatus(task);
    report(status ? 'Saved task is hidden by the status filter.' : 'Saved task is hidden by the tag filter.', 'information');
    notice.querySelector('span')!.dataset.hiddenTask = String(id);
    addNoticeAction(button('reveal', status ? 'Show task (clear filters)' : 'Show task (select all tags)', () => { scrollToId = id; clearFilters(); if (!readonly || !state.warning) notice.hidden = true; }));
  }
}
function slashOnLastLine(): boolean { return state.slashOnLastLine === true; }
function newComposerDraft(): string { return state.composerStartAsMarkdown ? '# ' : ''; }
/** Settings → Editor → Autosave, on unless turned off: Settings tabs and task editors save as you edit. */
const autosave = () => state.autosave !== false;
function setComposerDraft(text: string): void {
  state.draft = text; composerEditor.setText(text);
  composerEditor.view.dispatch({ selection: { anchor: text.length } });
  fitWindow(); saveSoon();
}
/** Texts taken out of the composer whose add is not confirmed yet, or failed while others were under way. Saved drafts keep them. */
let pendingAdds: { readonly text: string; action?: NextActionId; judge: boolean; starts: boolean; launches: TaskLaunch[]; failed?: boolean }[] = [];
/** The end of the wait of each add for its pictures, so tasks keep their order. */
let addTurn: Promise<unknown> = Promise.resolve();
/** A text can be blank while its picture is stored, or once that failed. */
const joinDrafts = (texts: string[]) => texts.filter(text => !untouchedDraft(text)).join('\n\n');
const savedDraft = () => pendingAdds.length ? joinDrafts([...pendingAdds.map(add => add.text), state.draft]) : state.draft;
const untouchedDraft = (text: string) => !text || text === newComposerDraft();
/** Nothing to add: no text, or only the `#` a new Markdown draft starts with. */
function blankDraft(text: string): boolean { return !text.trim() || (state.composerStartAsMarkdown === true && /^#\s*$/.test(text)); }
/** Once no add is under way, puts the texts that were not added back into the composer, in order and above anything typed since. */
function restoreDrafts(): void {
  if (!pendingAdds.length || pendingAdds.some(add => !add.failed)) return;
  const text = joinDrafts(pendingAdds.map(add => add.text));
  // What was turned on since stays on.
  nextAction ??= pendingAdds.find(add => add.action && add.action !== state.pinnedPreset)?.action;
  judgeNext ||= !state.launchJudge && pendingAdds.some(add => add.judge);
  startNext ||= !state.enterStarts && pendingAdds.some(add => add.starts);
  pendingAdds = [];
  if (!text) { saveSoon(); return; }
  if (untouchedDraft(composerEditor.value) && !composerEditor.imagesPending) { setComposerDraft(text); return; }
  composerEditor.prepend(`${text}\n\n`);
  state.draft = composerEditor.value; fitWindow(); saveSoon();
}
/** Puts the commands this save added first in the `/` suggestions. */
function rememberCommands(before: string, after: string): void {
  const names = addedCommands(before, after);
  if (names.length) void api.rememberPrompts(names).catch(() => {});
}
/** The last lost image the user has been told about. */
let toldLostImage = 0;
const LOST_IMAGE = 'Not added: a picture could not be stored. Paste it again, or press Enter to add the task without it.';
/** Adds the draft as a task, one per picked tag; then runs Start in Kitty on each while Enter starts tasks. */
async function addTask(): Promise<void> {
  // Everything is taken when Enter is pressed. What is typed or picked while a pasted picture is still being stored is for the task after it.
  const start = enterStarts(), action = nextAction, judge = judgeStep() === 'next', starts = startStep() === 'next', used = usedNextAction();
  if (blankDraft(composerEditor.value) && !composerEditor.imagesPending || readonly || closing) return;
  // Pressed again after this notice, Enter adds the text alone. A picture still being stored may be the lost one, pasted again.
  const told = toldLostImage, lostImage = (lost: number) => { if (lost <= told) return false; toldLostImage = Math.max(toldLostImage, lost); report(LOST_IMAGE); return true; };
  if (!composerEditor.imagesPending && lostImage(composerEditor.lostImage)) return;
  const linked = !!state.creationLinked;
  const picked = creationTags(), tags = newTaskTags(), own = nextOptions(used, judge);
  const launch = Object.keys(own).length ? own : undefined, launches = launch ? tags.map(() => launch) : [];
  if (launch) {
    // Reserve room for overlapping adds, including those waiting for their first snapshot.
    const reserved = { ...state.taskLaunch };
    const awaiting = [...launchCopies.values(), ...pendingAdds.flatMap(add => add.failed ? [] : add.launches), ...launches];
    // Bound the serialized size before we have task IDs or creation times.
    for (const [i, options] of awaiting.entries()) reserved[-Number.MAX_SAFE_INTEGER + i] = { created: '2000-01-01T00:00:00.000000+00:00', options };
    if (Object.keys(reserved).length > TASK_LAUNCH_LIMIT) { report(`Not added: at most ${TASK_LAUNCH_LIMIT} tasks can have their own launch options. Turn off ${[used && Object.keys(presetOptions(used)).length ? nextActionName(used) : '', judge ? 'Judge' : ''].filter(Boolean).join(' and ')} to add it.`); return; }
    if (!launchFits({ ...state, taskLaunch: reserved })) return;
  }
  // The composer is free for the next task at once; the text stays in the saved draft until the add is confirmed.
  const taken = composerEditor.take(), pending: typeof pendingAdds[number] = { get text() { return taken.text; }, action, judge, starts, launches };
  pendingAdds.push(pending); startNext = false; if (judge) judgeNext = false; nextAction = undefined;
  setComposerDraft(newComposerDraft()); renderToolbar();
  // Its pictures go into the text taken. Until they have, the toolbar is for the next task.
  await (addTurn = Promise.all([addTurn, taken.settled]).then(() => {}));
  const text = taken.text; adding++; renderToolbar();
  let result: Operations['add']['result'] | null = null;
  const added: Task[] = [], failures: string[] = [];
  let current: number[] = [];
  try {
    try {
      // Not added, the text goes back above anything typed since.
      if (lostImage(taken.lostImage)) return;
      if (blankDraft(text) || readonly || closing) return;
      result = await call('add', { text, ...(picked.length > 1 ? { tags: picked, ...(linked && { link: true }) } : { tag: tags[0] }) });
    } finally {
      if (result) pendingAdds = pendingAdds.filter(add => add !== pending);
      else pending.failed = true;
      restoreDrafts();
    }
    if (!result) return;
    saveSoon();
    rememberCommands('', text);
    // Later linked tasks wait in the chain, neither shown nor started yet.
    const ids = result.ids ?? [result.id!]; current = linked ? ids.slice(0, 1) : ids;
    // Each task takes these as its own launch options once a read shows it, before it starts.
    if (launch) for (const id of ids) launchCopies.set(id, launch);
    // From what was sent: the list may not hold the tasks yet when a refresh was already under way.
    if (!tags.every(tag => found({ text, tag }))) closeFind(false);
    if (pageOpen() && untouchedDraft(composerEditor.value)) composerAdded.textContent = ids.length > 1 ? `Added ${ids.length} tasks` : `Added #${ids[0]}`;
    if (composerEditor.releaseImages()) void pruneImages();
    // Commit success is independent of the following read/cache operations.
    scrollToId = current.at(-1);
    if (start) for (const id of current) starting.add(id);
    await refreshAfterWrite();
    // Closing skips that refresh, and a failed one leaves the tasks' launch options waiting: read once more for them.
    if (launch && ids.some(id => launchCopies.has(id))) placeLaunchCopies((await call('snapshot', { view: 'active' }))?.notes);
    for (const id of current) showSaved(id);
    if (start) for (const [i, id] of current.entries()) {
      const task = active?.notes.find(task => task.id === id);
      // Never launch what another client changed meanwhile.
      if (!task || task.text.trim() !== text.trim() || task.tag !== tags[i]) failures.push(`Task ${id} was added but not started: it is missing or changed. Check it in the list.`);
      else if (launch && !state.taskLaunch?.[id]) failures.push(`Task ${id} was added but not started: its launch options could not be saved.`);
      else added.push(task);
    }
  } finally {
    for (const id of current) if (!added.some(task => task.id === id)) endStart(id);
    adding--; renderToolbar();
    if (composing() && !closing && ![toolbar, draftOptions, ...layers.map(page => page.panel)].some(part => part.contains(document.activeElement))) composerEditor.view.focus();
  }
  // In turn, so the first can open the Kitty window the others join.
  for (const task of added) {
    if (closing) { for (const { id } of added) endStart(id); return; }
    const prior = notice.querySelector('span'), locked = readonly;
    const ran = await runCustomAction(task, customAction('kitty')!).catch(error => report(message(error)));
    endStart(task.id);
    // Copies share a title, so one notice names each that did not start.
    if (ran || picked.length < 2) continue;
    // An unknown outcome locks Pinote with a warning that names the task, which the final notice keeps.
    if (readonly && !locked) continue;
    const shown = notice.querySelector('span');
    failures.push(`Task ${task.id} was added but not started in Kitty${shown && shown !== prior ? `: ${shown.textContent}` : '.'}`);
  }
  if (failures.length) report(failures.join('\n'));
}
let adding = 0;
let nativeMenuOpen = false;
let finding = false, findQuery = '';
let taskActions: { task: Pick<Task, 'id' | 'text'>; source: HTMLElement; syncOverflow: () => void } | undefined;
$('composer').addEventListener('submit', e => { e.preventDefault(); void track(addTask()); });

// Each layer owns its callbacks. Escape removes only the topmost layer.
type LayerKind = Uses['page'] | 'edit' | 'phone-report' | '';
type Layer = { overlay: HTMLElement; panel: HTMLElement; close: () => void; update?: (unchanged?: boolean) => void; place?: () => void; taskId?: number; kind?: LayerKind; focused?: HTMLElement; settled?: () => Promise<void> };
const layers: Layer[] = [];
/** The task page opened from the list, not from another page. While `height` is set it sits above the list, which stays usable; otherwise it covers the list. */
let dock: { page: Layer; id: number; edit: () => void; stay: () => void; size: HTMLButtonElement; height?: number; full?: boolean; replaced?: boolean; next?: (height?: number) => void } | undefined;
/** The free space above the first row a task needs, the gap below it, and the share of the window it may take, so the list has room to grow. */
const DOCK_LEAST = 360, DOCK_GAP = 8, DOCK_MOST = .6;
const docked = () => dock?.height !== undefined;
const inDock = (item: Layer) => docked() && item.overlay === dock!.page.overlay;
/** Whether something other than a task above the list is open. */
const covered = () => layers.some(item => !inDock(item));
/** The kinds that cover the list but not the new-task editor, which stays usable. Other layers are dialogs and menus: they are answered first. */
const PAGES = ['review', 'edit', 'file', 'settings', 'archive', 'later', 'usage', 'commands', 'judge-log'];
const isPage = (item: Layer) => PAGES.includes(item.kind ?? '');
const pageOpen = () => layers.some(item => isPage(item) && !inDock(item));
/** Whether the new-task editor can be used: no dialog or menu is open. */
const composing = () => { const top = layers.at(-1); return !top || isPage(top); };
/** After a layer opens or closes: only the top page takes part, beside the new-task editor. */
function stackPages(): void {
  for (const [index, { overlay }] of layers.entries()) overlay.inert = layers.slice(index + 1).some(above => isPage(above) && above.overlay !== overlay);
  $('app').classList.toggle('paged', pageOpen());
  if (!pageOpen()) composerAdded.replaceChildren();
}
/** Closes `item`, waiting for a save that keeps it open. False when it stays: the save failed, or it asks about unsaved changes. */
async function closeLayer(item: Layer): Promise<boolean> {
  item.close();
  if (layers.at(-1) === item) await item.settled?.();
  return !layers.includes(item);
}
/** Closes what is open above `page`, or everything. False when something stays. */
async function uncover(page?: Layer): Promise<boolean> {
  for (const item of layers.slice(page ? layers.indexOf(page) + 1 : 0).reverse())
    if (item.overlay !== page?.overlay && layers.includes(item) && !await closeLayer(item)) return false;
  return true;
}
/** Returns to the list, below a task that is above it. */
const showList = () => uncover(docked() ? dock!.page : undefined);
async function showPage(page: Layer): Promise<void> { if (await uncover(page) && layers.at(-1) === page) { logPage(page.kind); page.panel.focus(); } }
/** Set while the app opens a layer without being asked. */
let opensItself = false;
/** Editing is logged as an action, and the phone's report opens by itself. */
function logPage(kind?: LayerKind): void { if (!opensItself && kind && kind !== 'edit' && kind !== 'phone-report') api.logUse('page', kind); }
const backLabel = () => layers.length > 1 ? 'Back' : 'Back to tasks';
/** Whether the user is in the new-task editor, or in the list below `page`, which then must not take or return the focus. */
const awayFrom = (page: Layer) => inDock(page) ? document.activeElement !== document.body && !page.panel.contains(document.activeElement) : isPage(page) && $('composer').contains(document.activeElement);
/** Puts the open task above the list, or over the list when it is chosen or needed. `height` keeps the place of the task it replaces. */
function placeDock(height?: number): void {
  const app = $('app');
  // Measured as if no task was open.
  app.classList.remove('docked');
  if (!dock) { rowsBelow.clear(); return; }
  const { page: { overlay, panel }, size } = dock, wasDocked = docked();
  let room = height !== undefined;
  if (!room && state.tasksAboveList && !state.composerAtTop && !collapsed) {
    const tops = Array.from(checklist.querySelectorAll('.task-row, .chain-line, .empty'), row => row.getBoundingClientRect()).filter(box => box.height).map(box => box.top);
    // The filter bar moves down with the list, and a notice takes its height from the task.
    const free = Math.min(innerHeight, ...tops) - (filterBar.offsetHeight ? filterBar.offsetHeight + 4 : 0);
    room = Math.round(free) >= DOCK_LEAST + (notice.hidden ? 0 : notice.offsetHeight + 6);
    document.documentElement.style.setProperty('--started', `${Math.ceil(pinned.getBoundingClientRect().height)}px`);
    if (room) height = Math.min(Math.floor(free), Math.max(DOCK_LEAST, Math.round(innerHeight * DOCK_MOST))) - DOCK_GAP;
  }
  // Once over the list it stays there until the button brings it back.
  if (!room || dock.full) { height = undefined; dock.full = true; }
  dock.height = height;
  overlay.classList.toggle('docked', docked()); app.classList.toggle('docked', docked());
  if (docked()) { document.documentElement.style.setProperty('--dock', `${height}px`); shareHeight(); holdRows(true); }
  else if (wasDocked && layers.at(-1)!.overlay === overlay && !panel.contains(document.activeElement) && !$('composer').contains(document.activeElement)) panel.focus();
  const label = docked() ? 'Cover the list' : 'Show above the list';
  size.hidden = !room; size.title = label; size.setAttribute('aria-label', label); size.querySelector('img')!.src = `icons/lucide-${docked() ? 'maximize' : 'minimize'}-2.svg`;
  stackPages(); renderSelected();
}
window.addEventListener('resize', () => placeDock());
// Below an open task the rows stay in place: they keep their distance to the editor when the list gets shorter or higher, and tasks added elsewhere wait out of sight.
const rowsBelow = new Map<HTMLElement, { end: number; range: number }>();
function holdRows(always = false): void {
  if (!docked()) return;
  for (const list of [ordinary, pinned]) {
    const range = list.scrollHeight - list.clientHeight, held = rowsBelow.get(list);
    if (held && (always || held.range !== range)) list.scrollTop = range - held.end;
    rowsBelow.set(list, { end: range - list.scrollTop, range });
  }
}
/** Call before the rows change; the result puts the one under the pointer, or else the first in sight, back where it was. */
function keepRows(): () => void {
  if (!docked()) return () => {};
  const places = [ordinary, pinned].map(list => {
    const view = list.getBoundingClientRect();
    return Array.from(list.querySelectorAll<HTMLElement>('.task-row'), row => ({ id: Number(row.dataset.id), at: row.getBoundingClientRect(), hovered: row.matches(':hover') })).filter(({ at }) => at.bottom > view.top && at.top < view.bottom).sort((a, b) => Number(b.hovered) - Number(a.hovered));
  });
  return () => {
    [ordinary, pinned].forEach((list, index) => {
      const place = places[index].find(({ id }) => rowNodes.get(id)?.parentElement === list);
      if (place) list.scrollTop += rowNodes.get(place.id)!.getBoundingClientRect().top - place.at.top;
    });
    rowsBelow.clear(); holdRows();
  };
}
for (const list of [ordinary, pinned]) { list.addEventListener('scroll', () => holdRows()); new ResizeObserver(() => holdRows()).observe(list); }
/** Menus that open beside the control or row they belong to, unless another layer is open. */
const MENUS = ['tags', 'templates', 'launch', 'launch-picker', 'schedule', 'alert'];
/** Keeps a menu above or below `opener`, where there is more room. With less than 200px it stays in the middle. */
function menuPlacer(overlay: HTMLElement, opener: HTMLElement): () => void {
  const { id, chain } = opener.dataset, ofRow = opener.matches('.task-row, .chain-line');
  let at = opener.getBoundingClientRect();
  return () => {
    // A refresh can move or replace the row. When the opener is gone, the menu stays where it was.
    const from = opener.isConnected ? opener : rowNodes.get(Number(id)) ?? chainLines.get(Number(chain))?.node;
    if (from?.getClientRects().length) at = from.getBoundingClientRect();
    // The visible part of the opener, 4px between it and the menu, and 7px to the edge of the window or a notice above.
    const top = Math.min(at.top, innerHeight), bottom = Math.max(at.bottom, 0);
    const above = top - 11 - (notice.hidden ? 0 : notice.getBoundingClientRect().bottom), below = innerHeight - bottom - 11;
    const up = above > below, room = Math.floor(Math.max(above, below)), beside = room >= 200;
    overlay.classList.toggle('beside', beside); overlay.classList.toggle('above', beside && up); overlay.classList.toggle('of-row', beside && ofRow);
    for (const [name, value] of [['room', room], ['left', at.left], ['edge', (up ? innerHeight - top : bottom) + 4]] as const) overlay.style.setProperty(`--${name}`, `${value}px`);
  };
}
function placeMenus(): void { for (const item of layers) item.place?.(); }
window.addEventListener('resize', placeMenus);
const tabStops = (root: HTMLElement) => Array.from(root.querySelectorAll<HTMLElement>('button:not(:disabled):not([tabindex="-1"]), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href], [tabindex="0"]')).filter(node => node.checkVisibility({ visibilityProperty: true }) && !node.closest('[inert]'));
$('composer').addEventListener('keydown', e => {
  const page = layers.at(-1); if (e.key !== 'Tab' || e.defaultPrevented || !page || !isPage(page) || inDock(page)) return;
  const stops = tabStops($('composer')), end = stops.at(e.shiftKey ? 0 : -1); if (document.activeElement !== end) return;
  e.preventDefault(); (tabStops(page.panel).at(e.shiftKey ? -1 : 0) ?? page.panel).focus();
});
function layer(title: string, kind: LayerKind = '', taskId?: number): Layer {
  closeTaskActions(); logPage(kind);
  const prior = document.activeElement as HTMLElement | null;
  const overlay = el('div', undefined, 'overlay');
  const panel = el('section', undefined, 'panel'); panel.setAttribute('role', 'dialog'); panel.setAttribute('aria-label', title); panel.tabIndex = -1;
  const header = el('header'); header.append(el('h2', title));
  const item: Layer = { overlay, panel, kind, taskId, close: () => {
    const index = layers.indexOf(item); if (index < 0) return;
    for (const child of layers.slice(index + 1).reverse()) child.close();
    layers.splice(index, 1); overlay.remove();
    // A poll or the confirmed action may have replaced the control that opened a child dialog.
    const parent = layers.at(-1);
    const stay = awayFrom(item); stackPages();
    if (item === dock?.page) { const { next, replaced, height } = dock; dock = undefined; if (!replaced) placeDock(); if (next) queueMicrotask(() => next(height)); }
    // A question before a replaced task closes was answered with Cancel.
    else if (dock?.next) queueMicrotask(() => { if (dock && layers.every(l => l.overlay === dock!.page.overlay)) { dock.replaced = dock.next = undefined; dock.stay(); } });
    if (!stay) {
      if (prior?.isConnected) prior.focus();
      // A hidden opener takes no focus, but the action may already have moved it on.
      const lost = prior !== document.body && document.activeElement === document.body;
      if (!prior?.isConnected || lost) { if (parent) parent.panel.focus(); else composer.focus(); }
    }
    renderSelected();
    if (collapsed || kind === 'review' || kind === 'settings' || kind === 'bulk' || kind === 'chain' || kind === 'file' || kind === 'archive' || kind === 'commands' || kind === 'judge-log' || kind === 'usage' || kind === 'later' || kind === 'schedule') fitWindow();
    if (kind === 'usage') usage.sync();
  } };
  header.append(button('close', `Close ${title}`, () => item.close())); panel.append(header); overlay.append(panel); (kind === 'review' && !layers.length ? $('dock') : popupRoot).append(overlay); layers.push(item);
  if (isPage(item)) overlay.classList.add('page'); else panel.setAttribute('aria-modal', 'true');
  stackPages();
  overlay.addEventListener('pointerdown', e => { if (e.target === overlay) item.close(); });
  panel.addEventListener('keydown', e => {
    if (e.key !== 'Tab' || e.defaultPrevented || inDock(item)) return;
    const stops = tabStops(panel), at = document.activeElement;
    // The new-task editor follows a page, unless the window is too short for both.
    const editor = isPage(item) ? tabStops($('composer')) : [], next = editor.length ? editor : stops;
    if (e.shiftKey && (at === stops[0] || at === panel)) { e.preventDefault(); next.at(-1)?.focus(); }
    else if (!e.shiftKey && at === stops.at(-1)) { e.preventDefault(); next[0]?.focus(); }
  });
  // Without a control, such as from the new-task editor, there is nothing to open beside.
  const below = layers.slice(0, -1);
  const opener = below.every(isPage) && !below.some(page => page.panel.contains(prior)) && MENUS.includes(kind) ? prior?.closest<HTMLElement>('.task-row, .chain-line') ?? prior?.closest('button') : undefined;
  if (opener?.getClientRects().length) { item.place = menuPlacer(overlay, opener); item.place(); }
  panel.addEventListener('focusin', e => { item.focused = e.target as HTMLElement; });
  panel.focus(); renderSelected(); if (collapsed) fitWindow(); return item;
}
const openLink = (url: string) => { void api.openLink(url).catch(e => report(message(e))); };
/** Shows an attached Markdown file, read-only. */
const openFile = (hash: string, name: string) => {
  void api.readAttachment(hash).then(text => {
    if (closing || layers.at(-1)?.kind === 'file') return; // A second click while the first was loading.
    const file = layer(name, 'file'), body = el('div', undefined, 'preview file-content');
    file.overlay.classList.add('file-page'); body.tabIndex = 0; fillFile(body, text, openLink);
    file.panel.append(body); body.focus(); fitWindow();
  }).catch(e => report(ipcMessage(e)));
};
function renderSelected(): void {
  for (const [id, row] of rowNodes) {
    row.classList.toggle('selected', taskActions?.task.id === id || layers.some(l => l.taskId === id && !inDock(l)));
    if (docked() && dock!.id === id) row.setAttribute('aria-current', 'true'); else row.removeAttribute('aria-current');
  }
}
function field(label: string, value = ''): { wrapper: HTMLLabelElement; input: HTMLInputElement } {
  const wrapper = el('label', label), input = el('input'); input.value = value; wrapper.append(input); return { wrapper, input };
}
function controls(panel: HTMLElement): HTMLElement { const bar = el('div', undefined, 'controls'); panel.append(bar); return bar; }
// Settings share these parts: a section under one heading, rows with the label on the left, and one control per job.
function settingSection(title: string, ...content: HTMLElement[]): HTMLElement {
  const section = el('section', undefined, 'settings-section'); section.setAttribute('aria-label', title);
  section.append(el('h3', title, 'settings-heading'), ...content); return section;
}
let settingIds = 0;
/** Names a tab of Settings after what it holds: a problem, and settings the user has not seen. */
function nameTab(tab: HTMLButtonElement, name: string, problem: string, fresh: number): void {
  const title = [name, problem, fresh && `${fresh} new or changed`].filter(Boolean).join(', ');
  if (tab.title === title && tab.getAttribute('aria-label') === title) return;
  tab.title = title; tab.setAttribute('aria-label', title);
  tab.querySelector('.check-count')?.remove(); if (fresh) tab.append(uncheckedPill(fresh));
}
/** Tabs that show one of `sections` at a time, each named by its section. `show` opens one by name, `mark` puts a dot on those holding a wrong value,
 * `count` shows how many settings of each are not seen. */
function sectionTabs(title: string, name: string, icons: IconSource[], sections: HTMLElement[], opened: (section: string) => void) {
  const bar = el('div', undefined, 'section-tabs'); bar.setAttribute('role', 'tablist'); bar.setAttribute('aria-label', title);
  const names = sections.map(section => section.getAttribute('aria-label')!);
  const show = (section: string) => {
    const chosen = Math.max(0, names.indexOf(section));
    tabs.forEach((tab, index) => { tab.setAttribute('aria-selected', String(index === chosen)); tab.tabIndex = index === chosen ? 0 : -1; sections[index].hidden = index !== chosen; });
    if (bar.parentElement) bar.parentElement.scrollTop = 0;
    opened(names[chosen]);
  };
  const tabs = names.map((text, index) => {
    const tab = labelled(button(icons[index], text, () => show(text)), text); tab.id = `${name}-tab-${index}`; tab.setAttribute('role', 'tab');
    sections[index].id = `${name}-section-${index}`; sections[index].setAttribute('role', 'tabpanel'); tab.setAttribute('aria-controls', sections[index].id);
    tab.addEventListener('keydown', event => {
      const count = names.length, next = event.key === 'Home' ? 0 : event.key === 'End' ? count - 1
        : event.key === 'ArrowRight' ? (index + 1) % count : event.key === 'ArrowLeft' ? (index + count - 1) % count : undefined;
      if (next === undefined) return;
      event.preventDefault(); show(names[next]); tabs[next].focus();
    });
    bar.append(tab); return tab;
  });
  let wrong: HTMLElement[] = [], fresh = (_section: string) => 0;
  const label = () => tabs.forEach((tab, index) => {
    const marked = wrong.some(control => sections[index].contains(control));
    tab.classList.toggle('wrong', marked); nameTab(tab, names[index], marked ? 'wrong value' : '', fresh(names[index]));
  });
  return { bar, show, mark: (controls: HTMLElement[]) => { wrong = controls; label(); }, count: (unseen: typeof fresh) => { fresh = unseen; label(); } };
}
/** The label names `control`; text after it is a hint. */
function settingRow(label: string, control: HTMLElement, ...rest: (HTMLElement | string)[]): HTMLElement {
  const row = el('div', undefined, 'setting-row'), name = el('label', label), box = el('div');
  control.id ||= `setting-${++settingIds}`; name.htmlFor = control.id;
  box.append(control, ...rest.map(node => typeof node === 'string' ? el('p', node, 'tag-hint') : node)); row.append(name, box); return row;
}
function settingCheckbox(checked = false, style: 'check' | 'switch' = 'check'): HTMLInputElement {
  const input = el('input'); input.type = 'checkbox'; input.className = style; input.checked = checked; return input;
}
/** A single on/off choice. */
function settingSwitch(checked = false): HTMLInputElement {
  return settingCheckbox(checked, 'switch');
}
/** Two or three short choices, of which one is taken. */
function segmented<T extends string>(title: string, name: string, choices: readonly (readonly [T, string])[]) {
  const box = el('div', undefined, 'segmented'); box.setAttribute('role', 'radiogroup'); box.setAttribute('aria-label', title);
  const inputs = choices.map(([value, text]) => {
    const input = el('input'), label = el('label'); input.type = 'radio'; input.name = name; input.value = value;
    label.append(input, el('span', text)); box.append(label); return input;
  });
  return { box, inputs, chosen: () => inputs.find(input => input.checked)?.value as T | undefined };
}
/** A path with its buttons inside one box. */
function pathField(text: HTMLElement, ...buttons: HTMLElement[]): HTMLElement {
  const box = el('div', undefined, 'path-field'); box.append(text, ...buttons); return box;
}
const TASK_PLACEHOLDERS = ['{id}', '{tag}', '{title}', '{text}', '{folder}', '{state}', '{field:Name}', '{field:Name|text}'];
/** Placeholders `target` takes: a click inserts one at the cursor. */
function placeholderChips(target: HTMLInputElement | HTMLTextAreaElement, names: string[]): HTMLElement {
  const box = el('div', undefined, 'placeholder-chips');
  for (const name of names) {
    const chip = textButton(name, () => {
      if (target.disabled || target.readOnly) return;
      target.focus(); target.setRangeText(name, target.selectionStart ?? target.value.length, target.selectionEnd ?? target.value.length, 'end');
      target.dispatchEvent(new Event('input', { bubbles: true }));
    });
    chip.title = `Insert ${name}`; chip.setAttribute('aria-label', chip.title); box.append(chip);
  }
  return box;
}
/** An icon button that also shows `text`. */
function labelled(control: HTMLButtonElement, text: string): HTMLButtonElement { control.append(el('span', text)); control.classList.add('labelled'); return control; }
/** Shows a spinner on the control until its action settles; clicks meanwhile do nothing. It stays enabled, so it keeps focus. */
async function whileBusy(control: HTMLButtonElement, action: () => unknown): Promise<void> {
  if (control.getAttribute('aria-busy') === 'true') return;
  control.setAttribute('aria-busy', 'true'); control.classList.add('running');
  try { await action(); } finally { control.removeAttribute('aria-busy'); control.classList.remove('running'); }
}
/** Marks tasks as being saved, in their rows and preview, or as settled. */
function setBusy(ids: number[], busy: boolean): void {
  for (const id of ids) if (busy) busyTasks.add(id); else busyTasks.delete(id);
  renderTasks();
  for (const item of [...layers]) if (item.kind === 'review' && ids.includes(item.taskId!)) item.update?.();
}
/** Sets only what differs: writing the same value again still costs a layout. */
function put<T extends object>(node: T, values: Partial<T>): void {
  for (const key in values) if (node[key] !== values[key]) node[key] = values[key]!;
}
/** The same for a control's tooltip and accessible name. */
function putLabel(control: HTMLElement, label: string): void {
  if (control.title !== label) control.title = label;
  if (control.getAttribute('aria-label') !== label) control.setAttribute('aria-label', label);
}
/** Cancel, then the named action: red when it destroys something. */
function dialogButtons(panel: HTMLElement, cancel: () => void, label: string, action: () => unknown, danger = false, icon: IconSource = danger ? 'trash' : 'done'): void {
  const bar = controls(panel), confirm = labelled(button(icon, label, () => whileBusy(confirm, action)), label), dismiss = textButton('Cancel', cancel);
  bar.classList.add('dialog-buttons'); dismiss.classList.add('labelled'); confirm.classList.add(danger ? 'danger' : 'primary');
  bar.append(dismiss, confirm);
}
/** `option` adds an unchecked checkbox; the action gets whether it was checked. */
function confirmAction(title: string, description: string | (string | Node)[], confirm: string, action: (option: boolean) => Promise<void>, { danger = false, option }: { danger?: boolean; option?: string } = {}): void {
  const modal = layer(title), toggle = el('input'), text = el('p');
  text.append(...[description].flat()); modal.panel.append(text);
  if (option) { toggle.type = 'checkbox'; const label = el('label', undefined, 'setting-toggle'); label.append(toggle, el('span', option)); modal.panel.append(label); }
  dialogButtons(modal.panel, modal.close, confirm, async () => { await action(toggle.checked); modal.close(); }, danger);
}
// Keep controls mounted: polling must not steal keyboard focus or break dialog focus return.
const tagControl = button('tag', 'New-task tag', () => tagsMenu('creation'));
tagControl.className = 'creation-tag';
const tagLabel = el('span'); tagControl.append(tagLabel, el('span', '▾', 'tag-chevron'));
tagControl.addEventListener('contextmenu', e => { e.preventDefault(); clearCreationTags(); });
// The tags last used, one click away in the toolbar's free space.
const recentTags = el('div', undefined, 'recent-tags'); recentTags.setAttribute('role', 'group'); recentTags.setAttribute('aria-label', 'Recent tags');
recentTags.addEventListener('pointerleave', () => drawRecentTags(false));
recentTags.addEventListener('focusout', () => queueMicrotask(drawRecentTags));
/** In the tag picker's order, without the picked tags. While in use they keep their places, so a click never meets another tag. */
function drawRecentTags(hovered = recentTags.matches(':hover')): void {
  const names = [...(active?.tags.map(tag => tag.name) ?? [])].reverse(), picked = creationTags();
  const shown = () => Array.from(recentTags.children) as HTMLButtonElement[], drawn = shown().map(b => b.dataset.tag!);
  const held = (hovered || recentTags.contains(document.activeElement)) && drawn.length && drawn.every(name => names.includes(name));
  const next = held ? drawn : names.filter(name => !picked.includes(name)).slice(0, 5);
  if (next.join('\n') !== drawn.join('\n')) {
    recentTags.replaceChildren(...next.map(name => {
      const b = button(null, `Tag new tasks with ${name}`, () => { pickCreationTags([name]); composer.focus(); });
      b.dataset.tag = name; b.append(el('span', name)); return b;
    }));
    recentTags.style.maxWidth = ''; fitRecentTags(recentTags);
  }
  for (const b of shown()) b.setAttribute('aria-pressed', String(picked.includes(b.dataset.tag!)));
}
/** Shows the tags that fit whole. The strip is as wide as all of them where there is room, and never takes it from other items. */
function fitRecentTags(strip: HTMLElement): void {
  if (!strip.isConnected) return;
  const buttons = Array.from(strip.children) as HTMLElement[];
  for (const b of buttons) b.hidden = false;
  const left = strip.getBoundingClientRect().left, edges = buttons.map(b => b.getBoundingClientRect());
  strip.style.maxWidth = `${Math.ceil((edges.at(-1)?.right ?? left) - left)}px`;
  const room = left + strip.getBoundingClientRect().width;
  let skipped = 0;
  for (const [i, b] of buttons.entries()) {
    b.hidden = edges[i].right - skipped > room + .5;
    if (b.hidden) skipped += (edges[i + 1]?.left ?? 0) - edges[i].left;
  }
}
const recentTagsFit = new ResizeObserver(entries => { for (const { target } of entries) fitRecentTags(target as HTMLElement); });
recentTagsFit.observe(recentTags);
// An action, not a state: its label never changes.
const templateControl = button('template', 'Insert template', () => templatesMenu());
templateControl.className = 'template-control'; templateControl.setAttribute('aria-haspopup', 'dialog');
templateControl.append(el('span', 'Template'), el('span', '▾', 'tag-chevron'));
// Set while Settings → Editor is open: its toolbar preview copies the pickers.
let refreshToolbarPreview: (() => void) | undefined;
/** Settings → Pi has the same switch as the cat. */
let refreshEnterSwitch: (() => void) | undefined;
const launchPickers = {
  startCommand: launchPicker('kittyStartCommand', 'Start command', 'slash-command', 'personal prompts',
    'Commands start without arguments. Choosing one leaves Model and Thinking unchanged.'),
  launchModel: launchPicker('launchModel', 'Launch model', 'lucide-cpu', 'Pi models',
    'Most recently selected first. Choosing a model restores its last thinking level.'),
  launchThinking: launchPicker('launchThinking', 'Launch thinking', 'lucide-brain', 'thinking levels',
    'Model default keeps the model’s level. Off disables thinking when supported.'),
  launchJudge: launchPicker('launchJudge', 'Judge', 'lucide-gavel', '', ''),
};
const launchIcon = { src: 'icons/launch-options.svg' };
// Beside a task's first button, unless a preset's own icon is.
const ownLaunchIcon = slotted('launch-own', launchIcon), tagLaunchIcon = slotted('launch-tag', { src: 'icons/tag-play.svg' });
// The editor's top right corner: next-task actions, and launch values, where each run of them is one of these buttons.
const draftOptions = el('div', undefined, 'draft-options');
const optionsTip = el('div', undefined, 'options-tip'); optionsTip.setAttribute('aria-hidden', 'true');
const launchScope = el('span', undefined, 'launch-scope');
const summaryButtons = LAUNCH_ITEMS.map(() => {
  const summary = button(null, 'Launch options', () => launchMenu());
  summary.className = 'summary'; summary.removeAttribute('title'); summary.setAttribute('aria-haspopup', 'dialog');
  for (const event of ['pointerenter', 'focus']) summary.addEventListener(event, () => draftOptions.classList.remove('dismissed'));
  return summary;
});
const addStartIcon = slotted('toolbar-addStart', { src: customIconUrl('kitty') }), enterIcon = { src: 'icons/lucide-corner-down-left.svg' };
/** Why the next task cannot be started in Kitty as it is added, or an empty string. */
const startBlocked = () => {
  const blocked = newTaskTags().filter(tag => !actionForTag(customAction('kitty')!, tag));
  return blocked.length ? `Start in Kitty is not available for ${creationTags().length > 1 ? blocked.join(', ') : 'this tag'}` : '';
};
const canToggleStarts = () => !readonly && !adding && !closing && !startBlocked();
function setStarts(step: Step): void {
  if (!canToggleStarts()) return;
  startNext = step === 'next';
  if (step !== 'next' && !!state.enterStarts !== (step === 'on')) { state.enterStarts = step === 'on'; saveSoon(); refreshEnterSwitch?.(); }
  renderToolbar();
}
const cycleStarts = () => setStarts(afterStep[startStep()]);
const addStartControl = button(addStartIcon, 'Enter adds and starts in Kitty', event => { cycleStarts(); if (event.detail && composing()) composer.focus(); });
const launchDrop = button(null, 'Launch options · Default and presets', () => launchMenu());
launchDrop.className = 'launch-drop'; launchDrop.setAttribute('aria-haspopup', 'dialog'); launchDrop.textContent = '▾';
launchDrop.addEventListener('contextmenu', e => { e.preventDefault(); launchDrop.click(); });
addStartControl.id = 'add-start';
/** The cat or the preset in use makes Enter start the task. It only adds while starting is blocked. */
const enterStarts = () => (startStep() !== 'off' || !!usedNextAction()?.startInKitty) && !startBlocked();
addStartControl.addEventListener('contextmenu', e => {
  e.preventDefault();
  if (!closing) launchMenu();
});
// The blank strip beside the summary is editor padding, outside CodeMirror's content.
const editorBox = composerEditor.view.dom;
function placeDraftCaret(e: MouseEvent): void {
  const view = composerEditor.view, y = Math.max(e.clientY, view.scrollDOM.getBoundingClientRect().top + 1);
  view.dispatch({ selection: { anchor: view.posAtCoords({ x: e.clientX, y }, false) } });
}
editorBox.addEventListener('mousedown', e => {
  if (e.target !== editorBox || e.button !== 0) return;
  e.preventDefault(); placeDraftCaret(e); composer.focus();
});
// On text, a double click still selects the word.
editorBox.addEventListener('dblclick', e => {
  if (e.button !== 0 || !canToggleStarts()) return;
  if (e.target !== editorBox) {
    if (!composer.contains(e.target as Node) || !composerEditor.isBlankAt(e)) return;
    // Beside text the editor selected the nearest word; typing must not replace it.
    placeDraftCaret(e);
  }
  setStarts(startStep() === 'on' ? 'off' : 'on'); if (composing()) composer.focus();
});
// Switches the phone link like Settings → Phone. The main process reports every change, also when the idle time ends it.
let phoneEnabled = false, phoneProblem = '', phoneSwitching = false;
const phoneIcon = { src: customIconUrl('smartphone') };
const phoneControl = button(phoneIcon, 'Allow phone connection', () => switchPhone(!phoneEnabled));
async function switchPhone(on: boolean): Promise<void> {
  if (phoneSwitching || readonly && on) return;
  phoneSwitching = true;
  try { const status = await api.setPhoneLink(on, false); if (status.problem) report(status.problem); }
  catch (error) { report(ipcMessage(error)); }
  finally { phoneSwitching = false; }
}
phoneControl.id = 'phone-connection';
function showPhoneStatus(status: PhoneStatus): void { phoneEnabled = status.enabled; phoneProblem = status.problem ?? ''; renderToolbar(); }
api.onPhoneStatus(showPhoneStatus);
const usageIcon = { src: 'icons/claude-usage-symbolic.svg' };
const usage = usageDashboard({ request: api.usage, button,
  selector: segmented('Usage provider', 'usage-provider', [['Claude', 'Claude'], ['Codex', 'Codex']] as const), resized: fitWindow, enabled: () => stateLoaded && !closing,
  page: () => {
    const open = layers.find(l => l.kind === 'usage'); if (open) { void showPage(open); return null; }
    const modal = layer('Usage', 'usage'), header = modal.panel.querySelector('header')!; modal.overlay.classList.add('aux-page');
    header.replaceChildren(button('back', backLabel(), () => modal.close()), header.querySelector('h2')!, button('settings', 'Usage settings…', () => openSettings('usage')));
    fitWindow();
    return { panel: modal.panel, isOpen: () => layers.includes(modal) };
  },
  openTask: id => {
    const task = active?.notes.find(note => note.id === id); if (!task) { report('This task is no longer open.'); return; }
    openReview(task, '.task-title');
  } });
notice.after(usage.strip);
const filterControl = button('filter', 'Filter by tag', () => tagsMenu('filter'));
const filterCount = el('span', undefined, 'filter-count'); filterControl.append(filterCount);
{ const image = el('img'); image.src = iconUrl('filter'); image.alt = ''; filterBar.append(image, filterText, labelled(button('clear', 'Show all tasks', clearFilters), 'Show all')); kept.before(filterBar); pinned.after(alertBar); }
async function toggleChecklist(): Promise<void> {
  if (!collapsed && !await uncover()) return;
  const next = !collapsed;
  if (next && !bulkBar.hidden) selectionMode(false);
  if (next) closeFind(false);
  // Set before main answers: a fit sent meanwhile must already use the new state's height.
  const resized = api.collapse(next); collapsed = next; baseline = false; checklist.hidden = next; await resized;
  if (!next) restoreScroll();
  placeToolbar(false); saveSoon(); renderToolbar();
}
const collapseControl = button('collapse', 'Collapse checklist', toggleChecklist);
const moveControl = button('move', 'Drag to move window', () => undefined); moveControl.className = 'move-handle';
const menuControl = button('menu', 'Menu', openMenu); menuControl.setAttribute('aria-haspopup', 'menu');
const resumeAllControl = button({ src: 'icons/lucide-unplug.svg' }, 'Resume closed Pi sessions in Kitty', () => resumeAll()); resumeAllControl.className = 'resume-all'; resumeAllControl.hidden = true;
const rowItemsIcon = { src: 'icons/row-items-symbolic.svg' };
const rowItemsControl = button(rowItemsIcon, 'Row items', () => rowItemsBar ? closeRowItems() : openRowItems()); rowItemsControl.setAttribute('aria-expanded', 'false');
rowItemsControl.addEventListener('contextmenu', async e => { e.preventDefault(); if (readonly || closing || !await showList()) return; const last = lastRowItem(); if (last) void toggleRowItem(last); else void openRowItems(); });
// Settings → Editor chooses which of these the toolbar shows, their order and which drop their text.
const laterIcon = { src: 'icons/lucide-bookmark.svg' }, historyIcon = { src: 'icons/command-history-symbolic.svg' };
const toolbarItems: Record<ToolbarItemId, { icon: IconSource; label: string; node: HTMLElement }> = {
  tag: { icon: 'tag', label: 'New-task tag', node: tagControl }, template: { icon: 'template', label: 'Template', node: templateControl },
  ...launchPickers,
  addStart: { icon: addStartIcon, label: 'Enter adds and starts in Kitty', node: addStartControl },
  launch: { icon: launchIcon, label: 'Launch options', node: launchDrop },
  usage: { icon: usageIcon, label: 'Usage', node: usage.control },
  recentTags: { icon: 'tag', label: 'Recent tags', node: recentTags },
  space: { icon: 'space', label: 'Flexible space', node: el('span', undefined, 'toolbar-space') },
  phone: { icon: phoneIcon, label: 'Allow phone connection', node: phoneControl },
  filter: { icon: 'filter', label: 'Filter', node: filterControl }, collapse: { icon: 'collapse', label: 'Collapse', node: collapseControl },
  move: { icon: 'move', label: 'Move window', node: moveControl }, menu: { icon: 'menu', label: 'Menu', node: menuControl },
  settings: { icon: 'settings', label: 'Settings', node: button('settings', 'Settings', () => openSettings()) },
  later: { icon: laterIcon, label: 'Later', node: button(laterIcon, 'Later', () => auxiliary('later')) },
  scheduled: { icon: 'schedule', label: 'Scheduled reminders', node: button('schedule', 'Scheduled reminders', () => auxiliary('scheduled')) },
  archive: { icon: 'remove', label: 'Archive', node: button('remove', 'Archive', () => searchArchive()) },
  drafts: { icon: 'reset', label: 'Recover edit drafts', node: button('reset', 'Recover edit drafts…', () => recoverDrafts()) },
  commands: { icon: historyIcon, label: 'Command history', node: button(historyIcon, 'Command history', () => commandHistory()) },
  find: { icon: 'find', label: 'Find tasks', node: button('find', 'Find tasks (Ctrl+F)', () => openFind()) },
  judgeLog: { icon: { src: 'icons/lucide-scroll.svg' }, label: 'Judge log', node: button({ src: 'icons/lucide-scroll.svg' }, 'Judge log', () => judgeLog()) },
  rowItems: { icon: rowItemsIcon, label: 'Row items', node: rowItemsControl },
};
// Items that draw something else than an icon, such as the usage gauge, have none to change.
for (const [id, item] of Object.entries(toolbarItems)) {
  const image = item.node.querySelector('img');
  if (image) showIcon(image, item.icon = slotted(`toolbar-${id}`, item.icon));
}
const expandIcon = slotted('toolbar-expand', 'expand');
// Find tasks: a search field takes the place of the new-task items, except the tag in a wide window, and the list shows the tasks holding its text.
const findField = el('div', undefined, 'find-field'), findInput = el('input'), findCount = el('span', undefined, 'find-count');
findField.setAttribute('role', 'search'); findInput.type = 'text'; findInput.placeholder = 'Find in tasks…'; findInput.setAttribute('aria-label', 'Find in tasks');
findCount.setAttribute('role', 'status');
{ const image = el('img'); image.src = iconUrl('find'); image.alt = ''; findField.append(image, findInput, findCount, button('close', 'Close search', () => closeFind())); }
findInput.addEventListener('input', () => { findQuery = folded(findInput.value.trim()); refilter(); });
findInput.addEventListener('keydown', event => {
  if (event.key !== 'ArrowDown' && event.key !== 'Enter') return;
  event.preventDefault(); checklist.querySelector<HTMLElement>('.task-title[tabindex="0"], .task-row.finished [data-row-element="actions"]')?.focus();
});
async function openFind(): Promise<void> {
  if (closing || !await showList()) return;
  if (!bulkBar.hidden) selectionMode(false);
  if (collapsed) await toggleChecklist();
  if (!finding) { finding = true; placeToolbar(); renderToolbar(); }
  findInput.focus(); findInput.select();
}
function closeFind(focus = true): void {
  if (!finding) return;
  finding = false; findQuery = findInput.value = ''; placeToolbar(); refilter();
  if (focus) composer.focus();
}
// Launch presets share the existing toolbar and corner layout.
type EnterMode = 'starts' | 'adds';
const enterMode = (): EnterMode => enterStarts() ? 'starts' : 'adds';
/** The model without its provider and `claude-`. */
const shortModel = (model: string) => model.slice(model.indexOf('/') + 1).replace('claude-', '');
/** What a preset saves on the task. */
const presetOptions = ({ id, name, icon, startInKitty, ...options }: NextAction): TaskLaunch => options;
const nextActionWorks = (action: NextAction) => !!action.startInKitty || Object.keys(presetOptions(action)).length > 0;
const nextActionName = ({ name, kittyStartCommand: command, launchModel: model, launchThinking: thinking, launchJudge: judge, startInKitty }: NextAction) => name ||
  [typeof command === 'string' ? '/' + command : command ? 'Prompt' : command === null ? 'No command' : '',
    model ? shortModel(model) : model === null ? 'Pi default' : '',
    judge ? 'judged' : judge === null ? 'not judged' : '',
    thinking === 'off' ? 'no thinking' : thinking ? model ? thinking : thinking + ' thinking' : thinking === null ? 'Model default' : ''].filter(Boolean).join(' ') || (startInKitty ? 'Start in Kitty' : 'New preset');
const presetById = (id?: NextActionId) => id && state.toolbar?.next?.find(action => action.id === id && nextActionWorks(action));
function cyclePreset(id: NextActionId): void {
  if (readonly || closing) return;
  const step = afterStep[presetStep(id)];
  if (step === 'next') nextAction = id;
  else {
    if (step === 'on') { nextAction = undefined; state.pinnedPreset = id; } else delete state.pinnedPreset;
    saveSoon();
  }
  renderToolbar();
}
// A click can change the corner's width or hide the button. The next click of a fast
// series can then land beside it, but still counts for that button.
{
  let first: HTMLButtonElement | undefined;
  document.addEventListener('click', event => {
    if (event.detail === 1) {
      const b = (event.target as Element).closest('button');
      first = b?.dataset.step && b !== launchDrop && $('composer').contains(b) ? b : undefined;
    }
    if (event.detail < 2 || !first || first.contains(event.target as Node)) return;
    event.preventDefault(); event.stopPropagation();
    if (first.isConnected) first.click();
    composer.focus();
  }, true);
  document.addEventListener('dblclick', event => { if (first) event.stopPropagation(); }, true);
}
function presetButton(action: NextAction, toolbar: boolean): HTMLButtonElement {
  const { id } = action;
  const b = button({ src: customIconUrl(action.icon) }, '', event => {
    if (readonly || closing) return;
    cyclePreset(id);
    if (toolbar && event.detail) composer.focus();
  });
  b.dataset.next = id; b.setAttribute('aria-keyshortcuts', 'Shift+F10');
  b.addEventListener('keydown', event => {
    if (!event.shiftKey || event.key !== 'F10') return;
    event.preventDefault(); editPreset(action);
  });
  b.addEventListener('contextmenu', e => { e.preventDefault(); editPreset(action); });
  return b;
}
// Preserve keyboard focus when the first selection changes the corner.
const presetButtons = new WeakMap<NextAction, HTMLButtonElement>();
function nextActionButton(settings: ToolbarSettings, id: NextActionId, preview?: EnterMode): HTMLButtonElement {
  const action = (preview ? settings.next : state.toolbar?.next)!.find(item => item.id === id)!;
  const existing = presetButtons.get(action);
  if (existing) return existing;
  const b = presetButton(action, true);
  if (!preview) presetButtons.set(action, b);
  b.className = 'next-action'; b.append(el('span', nextActionName(action)));
  showNextAction(b, action);
  return b;
}
function showNextAction(b: HTMLButtonElement, action: NextAction): void {
  const step = presetStep(action.id);
  b.title = [nextActionName(action), ...launchSummary(action), ...action.startInKitty ? ['Start in Kitty: On'] : [],
    ...stepTips[step], ...step === 'off' ? ['Right-click to edit'] : []].join(' · ');
  b.setAttribute('aria-label', b.title); pressStep(b, step);
  b.setAttribute('aria-disabled', String(readonly));
}
// Keep three shortcuts in a narrow window. Each additional compact icon
// takes 28px plus a 2px gap. Leave room for the other toolbar controls.
const shortcutLimit = () => Math.max(3, Math.floor((innerWidth - 400) / 30));
window.addEventListener('resize', () => {
  if (placedItems !== undefined && placedItems !== itemsKey()) placeToolbar(false);
});
/** The items one Enter mode shows in the corner and the toolbar, in order. */
const shownItems = (settings: ToolbarSettings, mode: EnterMode) => settings.order.filter(id => {
  const show = toolbarShow(settings, id);
  return (show === 'always' || show === mode) && (!isNextAction(id) || settings.next!.some(action => action.id === id && nextActionWorks(action)));
});
/** The items the corner shows now: a launch value only while the next task gets one. */
function currentCorner(settings: ToolbarSettings): ToolbarId[] {
  const next = nextLaunch();
  return shownItems(settings, enterMode()).filter(id => settings.corner.includes(id) && (isNextAction(id) || launchPickers[id as LaunchItemId].set(next)));
}
/** The items the toolbar shows now. A collapsed checklist always offers its way back, and presets that do not fit stay reachable in Launch options. */
function currentItems(settings: ToolbarSettings) {
  const shown = shownItems(settings, enterMode());
  const limit = shortcutLimit(), overflow = Math.max(0, shown.filter(id => isNextAction(id) && !settings.corner.includes(id)).length - limit);
  let shortcuts = 0;
  const items = settings.order.filter(id => !settings.corner.includes(id) && (shown.includes(id) || collapsed && id === 'collapse' || overflow && id === 'launch') &&
    !(finding && (['template', 'recentTags', 'space', 'find'].includes(id) || id === 'tag' && innerWidth < 700)) && !(isNextAction(id) && ++shortcuts > limit));
  // Changing Enter mode can change only overflow, not the visible shortcuts.
  return { items, overflow };
}
/** What the next tasks start with in place of Default: a preset, then options of the `tags` it leaves some to. The tags can disagree. */
function nextLaunch(): { options?: TaskLaunch; differs: (key: LaunchKey) => boolean; tags: string[] } {
  const used = usedNextAction(), preset = nextOptions(used, judgeStep() === 'next'), all = newTaskTags();
  const tags = all.filter(tag => tag !== null).filter(tag => Object.keys(tagLaunch(state, tag)).some(key => !(key in preset)));
  return { options: used || judgeStep() === 'next' || tags.length ? { ...tagDefaults(all), ...preset } : undefined, differs: key => !(key in preset) && !!tagDefault(all, key).differs, tags };
}
const usedNextAction = (): NextAction | undefined => presetById(nextAction) || presetById(state.pinnedPreset) || undefined;
/** What the next task saves as its own launch options: the preset's, and Judge when it is on for that task only. */
function nextOptions(used: NextAction | undefined, judge: boolean): TaskLaunch {
  return { ...used && presetOptions(used), ...judge && { launchJudge: true } };
}
/** The corner's buttons, or copies for a preview, which also names the launch values that are not set. */
function cornerNodes(settings: ToolbarSettings, preview?: EnterMode): HTMLElement[] {
  const nodes: HTMLElement[] = [], summaries: HTMLElement[] = [];
  let run: HTMLElement | undefined;
  for (const id of preview ? shownItems(settings, preview).filter(id => settings.corner.includes(id)) : currentCorner(settings)) {
    let node: HTMLElement;
    if (isNextAction(id)) { run = undefined; nodes.push(node = nextActionButton(settings, id, preview)); }
    else {
      if (!run) {
        run = preview ? el('button', undefined, 'summary') : summaryButtons[summaries.length];
        run.replaceChildren(); summaries.push(run); nodes.push(run);
      }
      const picker = launchPickers[id as LaunchItemId];
      run.append(node = preview ? picker.sample() : picker.badge);
    }
    node.classList.toggle('compact', settings.compact.includes(id));
  }
  if (!preview && !summaries.length && usedNextAction()) {
    const summary = summaryButtons[0]; summary.replaceChildren(); summaries.push(summary); nodes.unshift(summary);
  }
  if (!preview && summaries.length) summaries[0].prepend(launchScope);
  summaries.at(-1)?.append(el('span', '▾', 'tag-chevron'));
  if (preview) for (const node of nodes) node.inert = true;
  return nodes;
}
/** The shown toolbar items of `settings` in order: the toolbar's own, or copies for a preview. */
function toolbarNodes(settings: ToolbarSettings, preview?: EnterMode): HTMLElement[] {
  const nodes: HTMLElement[] = [], copy = !!preview;
  const items = preview ? shownItems(settings, preview).filter(id => !settings.corner.includes(id)) : currentItems(settings).items;
  for (const id of items) {
    const node = isNextAction(id) ? nextActionButton(settings, id, preview)
      : copy ? toolbarItems[id].node.cloneNode(true) as HTMLElement : toolbarItems[id].node;
    // A copy must not drag the window, and shows the Enter mode it is for.
    if (copy) { node.classList.remove('move-handle'); node.inert = true; }
    // Settings arranges the gauge also while no provider is on.
    if (copy && id === 'usage') node.hidden = false;
    if (copy && id === 'addStart') { (node as HTMLButtonElement).disabled = false; node.removeAttribute('aria-disabled'); pressStep(node as HTMLButtonElement, preview === 'starts' ? 'on' : 'off'); }
    if (copy && id === 'launch') { node.textContent = '▾'; node.className = 'launch-drop'; showArrow(node, shownItems(settings, preview!)); node.ariaLabel = 'Launch options · Default and presets'; }
    if (copy && id === 'recentTags') recentTagsFit.observe(node);
    node.classList.toggle('compact', settings.compact.includes(id));
    nodes.push(node);
  }
  return nodes;
}
/** A preset in use that is not among the shown items. The arrow to Launch options takes its colour. */
const hiddenPreset = (shown: ToolbarId[], id?: NextActionId) => id && !shown.includes(id) && presetById(id);
function showArrow(arrow: HTMLElement, shown: ToolbarId[]): void { arrow.dataset.step = hiddenPreset(shown, nextAction) ? 'next' : hiddenPreset(shown, state.pinnedPreset) ? 'on' : 'off'; }
let placedItems: string | undefined;
const itemsKey = (settings = normalizeToolbar(state.toolbar)) => JSON.stringify([currentCorner(settings), currentItems(settings), !!usedNextAction()]);
function placeCorner(settings: ToolbarSettings): void {
  const nodes = cornerNodes(settings), scrolled = draftOptions.scrollLeft;
  draftOptions.replaceChildren(...nodes, optionsTip);
  // Removing the last item also lets the dialog return focus to the editor.
  if (!nodes.length) draftOptions.remove(); else if (!draftOptions.isConnected) $('draft-host').append(draftOptions);
  draftOptions.scrollLeft = scrolled;
}
function placeToolbar(fit = true): void {
  const focused = document.activeElement, settings = normalizeToolbar(state.toolbar);
  if (!presetById(nextAction)) nextAction = undefined;
  if (!presetById(state.pinnedPreset)) delete state.pinnedPreset;
  placedItems = itemsKey(settings);
  placeCorner(settings);
  const nodes = toolbarNodes(settings);
  // Shown only when needed, so it is not one of the items Settings arranges.
  if (!resumeAllControl.hidden) nodes.splice(nodes.indexOf(toolbarItems.space.node) + 1, 0, resumeAllControl);
  if (finding) nodes.splice(nodes.indexOf(tagControl) + 1, 0, findField); // First without the tag.
  if (!nodes.includes(rowItemsControl)) closeRowItems(false);
  toolbar.replaceChildren(...nodes); usage.sync();
  if (focused instanceof HTMLElement && (toolbar.contains(focused) || draftOptions.contains(focused))) focused.focus({ preventScroll: true });
  renderNextActions();
  if (fit) fitWindow();
}
function renderNextActions(): void {
  const settings = normalizeToolbar(state.toolbar), used = usedNextAction();
  for (const b of document.querySelectorAll<HTMLButtonElement>(':is(#toolbar, #draft-host) .next-action')) {
    const action = settings.next?.find(action => action.id === b.dataset.next);
    if (action) showNextAction(b, action);
  }
  const { items, overflow } = currentItems(settings), shown = [...items, ...currentCorner(settings)];
  const hiddenOn = hiddenPreset(shown, state.pinnedPreset), hiddenOnce = hiddenPreset(shown, nextAction);
  showArrow(launchDrop, shown);
  launchDrop.textContent = overflow ? `+${overflow} ▾` : '▾';
  launchDrop.title = 'Launch options · Default and presets' + (overflow ? ` · ${overflow} more preset${overflow === 1 ? '' : 's'}` : '') +
    (hiddenOn ? ' · On: ' + nextActionName(hiddenOn) : '') + (hiddenOnce ? ' · Next only: ' + nextActionName(hiddenOnce) : '');
  launchDrop.setAttribute('aria-label', launchDrop.title);
  composerHint.replaceChildren(el('span', `Enter ${enterMode()}${used ? ' · ' + nextActionName(used) : ''}`), el('span', ' · Shift+Enter newline'));
}
function renderToolbar(): void { timeDraw('toolbar', drawToolbar); }
/** How many tasks finished by the agent the user has not checked, on a button. */
function uncheckedPill(count: number): HTMLElement { const pill = el('span', count > 99 ? '99+' : String(count), 'check-count'); pill.setAttribute('aria-hidden', 'true'); return pill; }
function showUnchecked(control: HTMLButtonElement, label: string, count: number, words = 'not checked'): void {
  const title = label + (count ? ` · ${count} ${words}` : '');
  if (control.title === title) return;
  control.title = title; control.setAttribute('aria-label', title);
  control.querySelector('.check-count')?.remove(); if (count) control.append(uncheckedPill(count));
}
const drawUnchecked = () => showUnchecked(toolbarItems.archive.node as HTMLButtonElement, 'Archive', active?.unchecked?.length ?? 0, 'finished by agent, not checked');
function drawToolbar(): void {
  const pickers = Object.values(launchPickers), used = usedNextAction(), next = nextLaunch(), pin = presetById(state.pinnedPreset);
  for (const picker of pickers) picker.render(next);
  const scope = nextAction ? enterStarts() ? 'Next only' : 'Add only · Next' : pin ? enterStarts() ? 'On' : 'Add only · On' : enterStarts() ? 'Default' : 'Add only';
  // Icons say what Enter does; words only name a preset. Redrawn on a change only, as new images show late.
  const scopeIcons = [enterIcon, enterStarts() ? addStartIcon : 'add' as const, ...next.tags.length ? ['tag' as const] : [], ...used ? [{ src: customIconUrl(used.icon) }] : []];
  const scopeWords = used ? [`${nextAction ? 'Next only' : 'On'}: `, nextActionName(used)] : [], scopeKey = JSON.stringify([scopeIcons, scopeWords]);
  if (launchScope.dataset.key !== scopeKey) {
    launchScope.dataset.key = scopeKey;
    launchScope.replaceChildren(...scopeIcons.map(iconImage));
    if (used) launchScope.append(el('span', scopeWords[0]), el('b', scopeWords[1]));
  }
  launchScope.classList.toggle('once', !!used && !!nextAction);
  const details = ['Launch options', scope + (used ? ': ' + nextActionName(used) : '') + (next.tags.length ? ` · ${tagWords(next.tags)}` : ''), enterStarts() ? `Enter adds and starts in Kitty${startStep() === 'next' && !used?.startInKitty ? ', for the next task only' : ''}` : 'Enter only adds',
    ...pickers.map(picker => picker.summary(next))];
  if (used && nextAction) details.push('Then: ' + (pin ? nextActionName(pin) : 'Default'));
  for (const summary of summaryButtons) summary.setAttribute('aria-label', details.join(' · '));
  optionsTip.textContent = details.join('\n');
  drawUnchecked(); drawJudgeStrip();
  const closedCount = closedSessions().length;
  if (resumeAllControl.hidden !== closedCount < 2) { resumeAllControl.hidden = closedCount < 2; placeToolbar(false); }
  resumeAllControl.disabled = readonly || resumingAll;
  resumeAllControl.title = `Resume ${closedCount} closed Pi sessions in Kitty`; resumeAllControl.setAttribute('aria-label', resumeAllControl.title);
  drawRowItems();
  const blocked = startBlocked();
  addStartControl.disabled = readonly || !!adding;
  // Blocked, it still opens Launch options.
  addStartControl.setAttribute('aria-disabled', String(addStartControl.disabled || !!blocked));
  const step = blocked ? 'off' : startStep(), [name, click] = stepTips[step];
  pressStep(addStartControl, step);
  addStartControl.title = (blocked ? `Enter only adds · To start in Kitty: ${blocked}` :
    `Enter adds and starts in Kitty: ${name}${step === 'off' && used?.startInKitty ? `, but ${nextActionName(used)} starts tasks` : ''} · ${click}`) + ' · Right-click for launch options';
  for (const item of layers) if (item.kind === 'launch') item.update?.();
  $('composer').classList.toggle('enter-starts', enterStarts());
  // Items may be shown for one Enter mode only, and launch values only while set.
  if (placedItems !== undefined && placedItems !== itemsKey()) placeToolbar(false); else renderNextActions();
  phoneControl.disabled = readonly && !phoneEnabled;
  phoneControl.setAttribute('aria-pressed', String(phoneEnabled));
  phoneControl.title = `Allow phone connection: ${phoneProblem || (phoneEnabled ? 'On' : 'Off')} · Pair in Settings → Phone`;
  const tags = creationTags(), several = tags.length > 1, linked = !!state.creationLinked;
  showTag(tagControl, tagLabel, several ? `${tags.length} ${linked ? 'linked' : 'tags'}` : tags[0] ?? null);
  const tagName = several ? `New-task tags${linked ? ', linked' : ''}: ${tags.join(linked ? ' → ' : ', ')}` : `New-task tag: ${tags[0] ?? 'No tag'}`;
  drawRecentTags();
  tagControl.setAttribute('aria-label', tagName); tagControl.title = several ? `${tagName}\nRight-click or Escape: only ${tags[0]}` : tagName;
  const hiddenTask = notice.querySelector<HTMLElement>('[data-hidden-task]')?.dataset.hiddenTask;
  if (hiddenTask && !readonly && !active?.notes.some(t => t.id === Number(hiddenTask) && !visible(t))) notice.hidden = true;
  const current = active?.notes.filter(task => !inLater(task) && !tucked(task)) ?? [], count = current.filter(listed).length, hidden = current.length - count;
  filterCount.textContent = hidden ? `${count}/${current.length}` : String(count);
  filterBar.hidden = !hidden;
  if (hidden) {
    const except = exceptTags().length > 0;
    filterText.replaceChildren(except ? 'All except ' : 'Showing ', el('strong', filterName()), ' · ', el('b', except ? `${hidden} hidden` : `${hidden} task${hidden === 1 ? '' : 's'} hidden`));
    filterText.title = filterText.textContent!;
  }
  filterControl.title = `Filter by tag: ${state.filters === null ? 'All' : state.filters.length ? state.filters.map(t => t || 'No tag').join(', ') : 'None'} (${count} of ${current.length} tasks shown, including in-progress)`;
  if (statusFilter !== 'all') filterControl.title += ' · ' + filterOptions()[statusFilter];
  filterControl.setAttribute('aria-label', filterControl.title);
  filterControl.classList.toggle('filter-active', state.filters !== null || statusFilter !== 'all');
  if (finding && active) findCount.textContent = findQuery ? `${active.notes.filter(visible).length + [...finishedRows.values()].filter(found).length} of ${count + finishedRows.size}` : '';
  collapseControl.title = collapsed ? 'Expand checklist' : 'Collapse checklist'; collapseControl.setAttribute('aria-label', collapseControl.title);
  showIcon(collapseControl.querySelector('img')!, collapsed ? expandIcon : toolbarItems.collapse.icon);
  refreshToolbarPreview?.(); fitWindow();
}
function menuPoint(element: HTMLElement): MenuPoint {
  const rect = element.getBoundingClientRect();
  return { x: Math.max(0, Math.round(rect.left)), y: Math.max(0, Math.round(rect.bottom)) };
}
async function chooseMenu(request: MenuRequest, returnTo: HTMLElement): Promise<MenuAction | null> {
  if (nativeMenuOpen || closing) return null;
  closeTaskActions(false);
  nativeMenuOpen = true; returnTo.setAttribute('aria-expanded', 'true');
  try { return await api.popupMenu(request); }
  finally {
    nativeMenuOpen = false; returnTo.setAttribute('aria-expanded', 'false');
    if (!closing) (returnTo.isConnected ? returnTo : composer).focus({ preventScroll: true });
  }
}
async function openMenu(event: MouseEvent): Promise<void> {
  const source = event.currentTarget as HTMLElement;
  const action = await chooseMenu({ kind: 'app', ...menuPoint(source), ...(active?.unchecked && { unchecked: active.unchecked.length }) }, source);
  if (closing) return;
  switch (action) {
    case 'select':
      if (!bulkBar.hidden && !covered() || !await showList()) return;
      if (collapsed) await toggleChecklist();
      if (bulkBar.hidden) selectionMode(true); break;
    case 'find': await openFind(); break;
    case 'filter': tagsMenu('filter'); break;
    case 'collapse': await toggleChecklist(); break;
    // The link may have stopped by itself while the menu was open.
    case 'phoneOn': case 'phoneOff': await switchPhone(action === 'phoneOn'); break;
    case 'later': auxiliary('later'); break;
    case 'archive': void searchArchive(); break;
    case 'commands': commandHistory(); break;
    case 'judgeLog': await judgeLog(); break;
    case 'usage': usage.open(); break;
    case 'drafts': recoverDrafts(); break;
    case 'close': window.close(); break;
  }
}
// One page hosts every settings section. A pane has the layer members its builder uses.
// Tabs sharing pi-note.json pass `saved` the revision they replaced and the one they wrote. `rebase` gives it to
// the other tabs: one holding the replaced revision takes the new one and keeps its draft, any other stays stale.
// Fields and Pi each edit a part of `footer`, so they also pass what they wrote and take the other's part from it.
// `go` shows a section of another tab; a tab that shows one section at a time opens it with `show`.
// `saveWith` registers a tab's Save button (Ctrl+S anywhere on the page clicks the selected tab's). With Autosave on it is
// hidden and clicked after `edited`, unless `manual`; a disabled button (an invalid value) is not clicked. A save covers the
// edits made before it started. Saves run one at a time, so each gets the revision the previous one wrote.
// Every tab ends in one footer: its state on the left, or what the tab reports with `note`, and its buttons on the right.
// `saveWith` puts Save there, after `discard`, which drops the unsaved changes; other buttons join `footer` before them.
// `reload` reads pi-note.json again below the unsaved changes; its button shows while the tab is `stale`.
// `retry` shows Try again for a load that failed, until it is called without one.
type Pane = Pick<Layer, 'panel' | 'close' | 'update'> & { dirty: (value: boolean) => void; busy: (value: boolean) => void;
  saved: (from: string | null, to: string, footer?: FooterSettings) => void; rebase?: (from: string | null, to: string, footer?: FooterSettings) => void;
  go: (tab: SettingsTab, section: string) => void; show?: (section: string) => void; count?: (unseen: (section: string) => number) => void;
  edited: (now?: boolean) => void; saveWith: (save: HTMLButtonElement, manual?: boolean, discard?: HTMLButtonElement, reload?: () => Promise<void>) => void;
  stale: (value: boolean) => void; retry: (load?: () => Promise<void>) => void;
  footer: HTMLElement; note: (text: string, problem?: boolean) => void };
// A builder gets the item to select, or `create` for a new one, only on the tab Settings opened on.
// Three groups: what tasks have, the application, and what it works with. `SETTINGS_GROUPS` names each group's first tab.
const piIcon = { src: 'icons/pi.svg' };
const settingsTabs: [SettingsTab, string, IconSource, (pane: Pane, select?: string, create?: boolean) => void][] = [
  ['tags', 'Tags', 'tag', manageTags], ['templates', 'Templates', 'template', manageTemplates], ['fields', 'Fields', 'list', configureFields], ['actions', 'Actions', { src: customIconUrl('zap') }, configureTaskActions],
  ['editor', 'Editor', 'edit', configureComposer], ['window', 'Window', { src: customIconUrl('app-window') }, configureWindow], ['usage', 'Usage', usageIcon, configureUsage], ['data', 'Data', { src: customIconUrl('database') }, configureData],
  // Saved states name this tab `kitty`, its first label.
  ['kitty', 'Pi', piIcon, configurePi], ['watchers', 'Watchers', 'reveal', configureWatchers], ['phone', 'Phone', { src: customIconUrl('smartphone') }, configurePhone],
];
const SETTINGS_GROUPS: SettingsTab[] = ['editor', 'kitty'];
async function openSettings(section?: SettingsTab, item?: string, create = false): Promise<void> {
  const tab = section ?? state.settingsTab ?? 'tags', existing = layers.find(l => l.kind === 'settings');
  if (existing) {
    // A menu of the new-task editor asks for one item: Settings opens there again, unless a change stays unsaved.
    if (!section) { void showPage(existing); return; }
    if (!await uncover(existing) || !await closeLayer(existing)) return;
  }
  // Settings copies the saved rows, and can change the actions Row items lists.
  if (rowItemsSaving) { void rowItemSave.catch(() => undefined).then(() => openSettings(section, item, create)); return; }
  closeRowItems(false);
  const page = layer('Settings', 'settings'); page.overlay.classList.add('settings-page');
  const sidebar = el('div', undefined, 'settings-tabs');
  sidebar.setAttribute('role', 'tablist'); sidebar.setAttribute('aria-label', 'Settings sections'); sidebar.setAttribute('aria-orientation', 'vertical');
  const title = el('div', undefined, 'settings-title');
  title.append(button('back', 'Back', () => page.close()), el('h2', 'Settings'));
  page.panel.querySelector('header')!.replaceChildren(title, sidebar);
  const panes = new Map<SettingsTab, Pane>(), unsaved = new Set<SettingsTab>(), saving = new Set<SettingsTab>();
  // Autosave: each tab's pending save, its Save button's visibility, and stopping them on leaving.
  const flushers = new Map<SettingsTab, () => void>(), shows: (() => void)[] = [], stops: (() => void)[] = [];
  // Tabs waiting for the save in flight, and what waits for every save to settle.
  const waiting = new Set<SettingsTab>(), settled: (() => void)[] = [], buttons = new Map<SettingsTab, HTMLButtonElement>();
  let focused: HTMLElement | null = null, leaving = false, automatic = autosave(), current = tab;
  // Once a save has settled: the next waiting tab saves, or the page is idle.
  const next = () => {
    if (saving.size) return;
    for (const id of [...waiting]) { waiting.delete(id); flushers.get(id)?.(); if (saving.size) return; }
    for (const done of settled.splice(0)) done();
    if (leaving) page.close();
  };
  const drain = async () => {
    leaving = false; drainingSettings = true;
    try {
      if (autosave()) for (const flush of flushers.values()) flush();
      await new Promise<void>(resolve => { settled.push(resolve); next(); });
    } finally { drainingSettings = false; }
  };
  settingsForClose = { drain, unsaved };
  page.settled = () => new Promise(resolve => { settled.push(resolve); next(); });
  const panels = settingsTabs.map(([id]) => {
    const panel = el('div', undefined, 'settings-pane'); panel.id = `settings-pane-${id}`; panel.hidden = true;
    panel.setAttribute('role', 'tabpanel'); panel.setAttribute('aria-labelledby', `settings-tab-${id}`); return panel;
  });
  page.panel.append(...panels);
  const tabs = settingsTabs.map(([id, text, icon], index) => {
    const b = labelled(button(icon, text, () => select(id)), text); b.id = `settings-tab-${id}`; b.setAttribute('role', 'tab'); b.setAttribute('aria-controls', `settings-pane-${id}`);
    b.classList.toggle('group-start', SETTINGS_GROUPS.includes(id));
    b.addEventListener('keydown', event => {
      const count = settingsTabs.length;
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? count - 1
        : event.key === 'ArrowDown' || event.key === 'ArrowRight' ? (index + 1) % count
        : event.key === 'ArrowUp' || event.key === 'ArrowLeft' ? (index + count - 1) % count : undefined;
      if (next === undefined) return;
      event.preventDefault(); select(settingsTabs[next][0]);
    });
    sidebar.append(b); return b;
  });
  // A shorter window can put the current section below the visible part of the sidebar.
  const reveal = () => sidebar.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  const observer = new ResizeObserver(reveal); observer.observe(sidebar);
  const label = (index: number) => {
    const [id, text] = settingsTabs[index], dirty = unsaved.has(id);
    tabs[index].classList.toggle('unsaved', dirty);
    nameTab(tabs[index], text, dirty ? 'unsaved changes' : '', unseenIn(id));
  };
  // New and changed settings keep their mark until Settings closes. The tabs count those not seen yet.
  const fresh = state.seenSettings ? freshSettings(SETTINGS_LIST, state.seenSettings) : [], unseen = new Set(fresh), places = new Map<FreshSetting, SettingPlace>(), since = new Map<FreshSetting, number>();
  // Until a tab is built, all its settings count.
  const unseenIn = (tab: SettingsTab, section?: string) => fresh.filter(entry => { const place = places.get(entry); return unseen.has(entry) && entry.tab === tab && (place?.counts ?? true) && (!section || place?.section === section); }).length;
  const saw = (entries: FreshSetting[], shown: boolean) => {
    if (!entries.length) return;
    for (const entry of entries) { unseen.delete(entry); since.delete(entry); }
    state.seenSettings = [...state.seenSettings!, ...entries.flatMap(({ seen }) => seen)]; saveSoon(); void api.logSettings(entries.map(({ id }) => id), shown).catch(() => undefined);
    if (!unseen.size) clearInterval(looking);
  };
  const countUnseen = () => settingsTabs.forEach(([id], index) => { label(index); panes.get(id)?.count?.(section => unseenIn(id, section)); });
  const markFresh = () => {
    for (const entry of fresh) if (panes.has(entry.tab)) places.set(entry, markSetting(panels[settingsTabs.findIndex(([id]) => id === entry.tab)], entry));
    countUnseen();
  };
  // Lists draw their rows again, and a choice can show or hide settings.
  const redrawn = new MutationObserver(markFresh);
  // Seen after a second in sight, without a break.
  const looking = fresh.length ? setInterval(() => {
    const now = performance.now(), focused = document.hasFocus(), done: FreshSetting[] = [];
    for (const entry of unseen) {
      const row = places.get(entry)?.row;
      if (!focused || !row || !settingInSight(row)) since.delete(entry);
      else if (!since.has(entry)) since.set(entry, now);
      else if (now - since.get(entry)! >= 1000) done.push(entry);
    }
    if (done.length) { saw(done, true); countUnseen(); }
  }, 250) : undefined;
  // A break can be too short for the timer to notice.
  const restart = (event: Event) => { if (event.type === 'blur' || (event.target as Element).closest('[role="tab"]')) since.clear(); };
  window.addEventListener('blur', restart); for (const type of ['click', 'keydown']) page.panel.addEventListener(type, restart, { capture: true });
  function select(id: SettingsTab): void {
    const index = Math.max(0, settingsTabs.findIndex(([value]) => value === id)), [chosen, , , build] = settingsTabs[index];
    // Settings opens on the last tab by itself.
    if (panes.size ? chosen !== current : section) api.logUse('settings', chosen);
    let pane = panes.get(chosen), built = () => {}; const first = !pane;
    if (!pane) {
      let edits = 0, tried = 0, button: HTMLButtonElement | undefined, drop: HTMLButtonElement | undefined, again: HTMLButtonElement | undefined, manual = false, asked = false;
      let timer: ReturnType<typeof setTimeout> | undefined, noted = '', failed = false;
      const foot = el('div', undefined, 'settings-footer'), state = el('p'), bar = el('div', undefined, 'controls');
      let load: (() => Promise<void>) | undefined;
      const retry = retryButton(async () => {
        if (!load) return;
        retry.disabled = true;
        try { await load(); } finally { retry.disabled = false; }
        // A disabled or hidden button loses the focus.
        const at = document.activeElement;
        if (current === chosen && layers[layers.length - 1] === page && (!at || at === document.body || at === retry)) (retry.hidden ? tabs[index] : retry).focus();
      });
      retry.hidden = true; bar.append(retry);
      state.setAttribute('role', 'status'); foot.append(state, bar);
      // What the tab reports comes first; otherwise how its changes are saved, and whether any wait.
      const status = () => {
        const dirty = unsaved.has(chosen);
        if (drop) drop.disabled = !dirty || saving.has(chosen);
        state.textContent = readonly ? `Read-only: changes cannot be saved.${noted && failed ? ` ${noted}` : ''}`
          : noted || (dirty ? 'Unsaved changes.' : !button ? 'Changes here apply at once.' : autosave() && !manual ? 'Autosave on: all changes saved.' : 'No unsaved changes.');
        state.className = readonly ? 'problem' : noted ? failed ? 'problem' : '' : dirty ? 'problem' : !button ? 'instant' : 'saved';
        if (again) again.disabled = readonly || saving.has(chosen);
      };
      // Edits already tried are not retried: a failed save waits for the next edit, unless a save is `asked` by hand.
      const flush = () => {
        clearTimeout(timer); timer = undefined;
        if (!button || stopped() || !asked && (!autosave() || manual || edits === tried || !unsaved.has(chosen))) return;
        if (saving.size) { waiting.add(chosen); return; }
        asked = false; panels[index].inert = false; button.click();
      };
      const show = () => {
        if (button) button.hidden = autosave() && !manual;
        if (drop) drop.hidden = !!button?.hidden;
        bar.hidden = Array.from(bar.children).every(node => (node as HTMLElement).hidden); status();
      };
      flushers.set(chosen, flush); shows.push(show); stops.push(() => clearTimeout(timer));
      const own: Pane = pane = { panel: panels[index], close: () => undefined, footer: bar,
        note: (text, problem = false) => { noted = text; failed = problem; status(); },
        edited: (now = false) => {
          edits++;
          if (!autosave() || !button || manual) return;
          clearTimeout(timer); timer = setTimeout(flush, now ? 0 : 650);
        },
        stale: value => { if (again && again.hidden === value) { again.hidden = !value; show(); } },
        retry: next => { load = next; if (retry.hidden === !!next) { retry.hidden = !next; show(); } },
        saveWith: (save, always = false, discard, reload) => {
          button = save; drop = discard; manual = always; buttons.set(chosen, save); save.classList.add('primary');
          if (reload) { again = reloadButton(reload); again.hidden = true; bar.append(again); }
          if (discard) bar.append(labelled(discard, 'Discard'));
          bar.append(labelled(save, 'Save')); show();
          // Save and Ctrl+S share the autosave queue. Hold a manual draft from the request, not just
          // from the eventual click: later typing must not become part of a submitted change.
          save.addEventListener('click', event => {
            if (!saving.size || saving.has(chosen)) return;
            event.stopImmediatePropagation(); asked = true; waiting.add(chosen);
            if (!autosave() || manual) {
              if (panels[index].contains(document.activeElement)) tabs[index].focus();
              panels[index].inert = true;
            }
          }, { capture: true });
        },
        saved: (from, to, footer) => { for (const other of panes.values()) if (other !== own) other.rebase?.(from, to, footer); },
        go: (id, section) => {
          select(id); panes.get(id)?.show?.(section);
          const target = panels[settingsTabs.findIndex(([value]) => value === id)].querySelector<HTMLElement>(`section[aria-label="${CSS.escape(section)}"]`);
          if (target) { target.tabIndex = -1; target.focus({ preventScroll: true }); target.scrollIntoView({ block: 'start' }); }
        },
        // A save disables its focused button: focus returns to the page once it settles. A save that worked shows
        // nothing, and a pane reports its own failure; `data-saving` is for the tests.
        busy: value => {
          if (value) { if (!saving.has(chosen)) { focused = document.activeElement as HTMLElement | null; tried = edits; } saving.add(chosen); page.panel.dataset.saving = ''; status(); return; }
          if (!saving.delete(chosen)) return;
          status();
          // Edits made while saving are saved next, once the tab has settled; leaving waits for every save.
          if (autosave() && timer === undefined && edits !== tried) waiting.add(chosen);
          queueMicrotask(next);
          if (layers[layers.length - 1] === page && !page.panel.contains(document.activeElement) && !awayFrom(page))
            (focused?.isConnected && !(focused as HTMLButtonElement).disabled && focused.getClientRects().length ? focused : tabs[index]).focus();
          if (!saving.size) delete page.panel.dataset.saving;
        },
        dirty: value => { if (value === unsaved.has(chosen)) return; if (value) unsaved.add(chosen); else unsaved.delete(chosen); label(index); status(); } };
      panes.set(chosen, pane); built = () => {
        panels[index].append(foot); show();
        if (fresh.some(entry => entry.tab === chosen)) { markFresh(); redrawn.observe(panels[index], { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden'] }); }
      };
    }
    current = chosen;
    tabs.forEach((b, at) => { b.setAttribute('aria-selected', String(at === index)); b.tabIndex = at === index ? 0 : -1; });
    panels.forEach((panel, at) => { panel.hidden = at !== index; });
    // Builders measure their content, so a pane is shown before it is built.
    const opening = first && chosen === tab;
    if (first) { build(pane, opening ? item : undefined, opening && create); built(); } else fitTaskRows();
    // A new item keeps the field its builder focused.
    if (!(opening && (create || item === JUDGE_MODEL || item && isNextAction(item)) && panels[index].contains(document.activeElement))) tabs[index].focus();
    reveal();
    if (state.settingsTab !== chosen) { state.settingsTab = chosen; saveSoon(); }
  }
  // Autosave applies live: turning it on shows no Save button and saves the changes other tabs hold.
  page.update = () => {
    for (const show of shows) show(); // Writes may have been turned off or on.
    if (automatic !== autosave()) { automatic = autosave(); if (automatic) for (const flush of flushers.values()) flush(); }
    for (const pane of panes.values()) pane.update?.();
  };
  // Ctrl+S saves the selected tab wherever the focus is on the page, including the tab strip.
  page.panel.addEventListener('keydown', event => {
    const save = buttons.get(current);
    if (!save || event.defaultPrevented || !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== 's') return;
    event.preventDefault(); save.click();
  });
  const close = page.close, leave = () => {
    observer.disconnect(); redrawn.disconnect(); clearInterval(looking); window.removeEventListener('blur', restart); saw([...unseen].filter(entry => places.get(entry)?.counts === false), false); leaving = false; waiting.clear(); for (const stop of stops) stop(); settingsForClose = undefined; close(); for (const pane of panes.values()) pane.close();
    for (const done of settled.splice(0)) done();
  };
  page.close = () => {
    // With Autosave, pending edits are saved first; only what could not be saved is discarded.
    if (autosave()) for (const flush of flushers.values()) flush();
    // A save in flight settles first: its tab is still marked unsaved.
    // Without Autosave a Save keeps the page open; a change that applies at once, such as a rename, does not.
    if (saving.size) { leaving = autosave() || [...saving].every(id => !buttons.has(id)); return; }
    leaving = false;
    if (!unsaved.size) { leave(); return; }
    const names = settingsTabs.filter(([id]) => unsaved.has(id)).map(([, text]) => text).join(', ');
    confirmAction('Discard changes?', autosave() ? `Changes in ${names} are not saved and will be lost.` : `Unsaved changes in ${names} will be lost.`, 'Discard changes', async () => leave(), { danger: true });
  };
  tabs.forEach((_tab, index) => label(index)); select(tab); fitWindow();
}
function configureComposer(modal: Pane): void {
  const picks: ModelPick[] = [];
  const toggle = settingSwitch(state.composerStartAsMarkdown === true), automatic = settingSwitch(autosave()), atTop = settingSwitch(state.composerAtTop === true);
  const slash = el('select'), savedSlash = () => slashOnLastLine() ? 'last' : 'current';
  slash.append(new Option('Current line', 'current'), new Option('Last line', 'last'));
  slash.value = savedSlash();
  const inputs = [toggle, atTop, automatic, slash];
  const disable = (locked: boolean) => { for (const input of inputs) input.disabled = locked; };
  disable(readonly);
  modal.panel.append(settingSection('Task editing',
    settingRow('Start as Markdown', toggle, 'New drafts start with # and heading formatting. Existing text is kept.'),
    settingRow('Editor at top', atTop, 'The editor and toolbar sit above the tasks, with in-progress tasks right below.'),
    settingRow('Slash behavior', slash, 'In the title, / stays at the cursor. Below it, Last line starts a command at the end, reusing a blank line, empty bullet or empty heading.'),
    settingRow('Autosave', automatic, 'Save settings and task edits as you go. When off, use Save or Ctrl+S. Tags, Data and Phone apply changes immediately either way. Watchers always asks before saving.')));
  const mark = () => modal.dirty(toggle.checked !== (state.composerStartAsMarkdown === true) || atTop.checked !== (state.composerAtTop === true) || automatic.checked !== autosave() || slash.value !== savedSlash() || !!picks.length || icons.key() !== icons.savedKey() || toolbarKey(draft) !== toolbarKey(state.toolbar));
  for (const input of inputs) input.addEventListener('change', () => { mark(); modal.edited(true); });
  // Toolbar: `holding` keeps the draft still while a Save writes it; an autosave writes a copy and leaves it editable.
  let draft = state.toolbar;
  // Hidden and compact items are sets: their order carries no meaning.
  const toolbarKey = (settings?: UIState['toolbar']) => {
    const all = normalizeToolbar(settings);
    return JSON.stringify([all.order, [all.corner, all.hidden, all.compact, all.starts ?? [], all.adds ?? []].map(list => [...list].sort()),
      (all.next ?? []).map(action => [action.id, action]).sort()]);
  };
  let holding = false;
  const icons = iconDraft(modal.panel, toolbarIconSlot, () => readonly || holding, () => { mark(); modal.edited(true); });
  // One preview per Enter mode.
  const modes = el('div', undefined, 'toolbar-modes'), previews = ([['adds', 'Enter adds'], ['starts', 'Enter starts']] as const).map(([mode, name]) => {
    const preview = el('div', undefined, `composer-preview ${mode}`), input = el('div', undefined, 'preview-input'), corner = el('div', undefined, 'draft-options'), bar = el('div', undefined, 'toolbar-preview layout-preview');
    preview.setAttribute('role', 'group'); preview.setAttribute('aria-label', `Input and toolbar while ${name}`); preview.tabIndex = 0;
    input.append('Add a task…', corner); preview.append(input, bar); modes.append(el('span', name, `toolbar-mode-name ${mode}`), preview);
    return [mode, corner, bar] as const;
  });
  const drawPreviews = (layout = normalizeToolbar(draft)) => { for (const [mode, corner, bar] of previews) { corner.replaceChildren(...cornerNodes(layout, mode)); bar.replaceChildren(...toolbarNodes(layout, mode)); } };
  const headings = el('div', undefined, 'action-setting headings'); headings.append(el('span'), el('span', 'Item'), el('span', 'Style'), el('span', 'Show'));
  const list = el('div', undefined, 'toolbar-settings-list'); list.setAttribute('role', 'group'); list.setAttribute('aria-label', 'Input corner and toolbar order');
  const position = el('span', undefined, 'sr-only'); position.setAttribute('aria-live', 'polite');
  const changed = (layout: ToolbarSettings, id?: ToolbarId, control?: string) => {
    draft = layout; draw(id, control); mark(); modal.edited(true);
  };
  const edit = (action?: NextAction) => editPreset(action, { layout: normalizeToolbar(draft), picks, saved: (layout, id) => {
    changed(layout, id, '.action-edit');
    if (!id) create.focus();
  } });
  const labelOf = (id: ToolbarId, layout: ToolbarSettings) => isNextAction(id) ? nextActionName(layout.next!.find(action => action.id === id)!) : toolbarItems[id].label;
  // `control` is the selector of the control that keeps the keyboard in a row once the list is drawn again.
  refreshToolbarPreview = () => drawPreviews();
  /** The row and control holding the keyboard, for `draw` to return it to. */
  const focused = (): [ToolbarId?, string?] => {
    const active = document.activeElement, row = active instanceof HTMLElement ? active.closest<HTMLElement>('.toolbar-settings-list [data-element]') : null;
    return row ? [row.dataset.element as ToolbarId, active!.id ? `#${active!.id}` : ['.style-select', '.show-select', '.action-edit', '.icon-change'].find(selector => active!.matches(selector))] : [];
  };
  function draw(focus?: ToolbarId, control?: string): void {
    const locked = readonly || holding, layout = normalizeToolbar(draft);
    drawPreviews(layout);
    create.disabled = locked || (layout.next?.length ?? 0) >= MAX_NEXT_ACTIONS;
    // One list with a heading at the top of each place. Launch values and next-task actions can stand in either.
    const start = '#corner', edge = '#toolbar', order: (ToolbarId | typeof start | typeof edge)[] = [start, ...layout.corner, edge, ...layout.order.slice(layout.corner.length)];
    const heading = (id: string): id is typeof start | typeof edge => id === start || id === edge;
    const cornerItem = (id: string) => isNextAction(id) || LAUNCH_ITEMS.some(item => item === id);
    orderedList(list, order, id => heading(id) ? '' : labelOf(id, layout), id => {
      const name = el('span', undefined, 'action-name');
      if (heading(id)) return name;
      const label = labelOf(id, layout);
      const preset = isNextAction(id) && layout.next!.find(action => action.id === id)!;
      name.append(preset ? iconButton({ src: customIconUrl(preset.icon) }, label, () => chooseActionIcon(preset.icon, icon => {
        layout.next = layout.next!.map(action => action === preset ? { ...preset, icon } : action); changed(layout, id, '.icon-change');
      }), locked) : icons.control(toolbarItems[id as ToolbarItemId].icon, label), el('span', label));
      if (id === 'collapse') name.append(icons.control(expandIcon, 'Expand'));
      return name;
    }, () => readonly || holding, id => {
      if (heading(id)) return;
      const inCorner = layout.corner.includes(id), corner = order.slice(1, order.indexOf(edge)) as ToolbarId[], bar = order.slice(order.indexOf(edge) + 1) as ToolbarId[];
      layout.corner = corner; layout.order = [...corner, ...bar]; changed(layout, id);
      const now = corner.includes(id), place = now ? corner : bar;
      position.textContent = `${labelOf(id, layout)}, ${now === inCorner ? '' : `moved to the ${now ? 'input corner' : 'toolbar'}, `}position ${place.indexOf(id) + 1} of ${place.length}`;
    }, (row, id) => {
      if (heading(id)) {
        row.className = 'layout-group'; row.replaceChildren(el('h4', id === start ? 'Input corner' : 'Toolbar'));
        if (id === edge) return;
        row.append(el('span', 'Top right of the input. Launch values show only while set; hidden ones still apply.'));
        if (!layout.corner.length) row.append(el('p', 'Empty. Drag a launch value or preset here.', 'corner-empty'));
        return;
      }
      const label = labelOf(id, layout);
      if (cornerItem(id)) { const grip = row.querySelector('.action-drag')!; grip.setAttribute('aria-description', `${grip.getAttribute('aria-description')} It can also move between the input corner and the toolbar.`); }
      if (isNextAction(id) || TOOLBAR_LABELLED.includes(id)) {
        const style = el('select', undefined, 'style-select'); style.title = `${label} style`; style.setAttribute('aria-label', style.title); style.disabled = locked;
        const full = id === 'filter' ? 'Icon + count' : 'Icon + name';
        style.append(new Option(full, 'full'), new Option('Icon only', 'compact'));
        style.value = layout.compact.includes(id) ? 'compact' : 'full';
        style.addEventListener('change', () => { layout.compact = style.value === 'compact' ? [...layout.compact, id] : layout.compact.filter(value => value !== id); changed(layout, id, '.style-select'); });
        row.append(style);
      }
      if (!isNextAction(id) && TOOLBAR_REQUIRED.includes(id)) { row.append(el('span', 'Required', 'required-element')); return; }
      const show = el('select', undefined, `show-select show-${toolbarShow(layout, id)}`); show.disabled = locked;
      show.title = `When to show ${label}`; show.setAttribute('aria-label', show.title);
      show.append(new Option('Always', 'always'), new Option('Enter starts', 'starts'), new Option('Enter adds', 'adds'), new Option('Hidden', 'hidden'));
      show.value = toolbarShow(layout, id);
      show.addEventListener('change', () => { setToolbarShow(layout, id, show.value as ToolbarShow); changed(layout, id, '.show-select'); });
      row.append(show);
      if (isNextAction(id)) {
        const action = layout.next!.find(item => item.id === id)!;
        const pencil = button('edit', `Edit ${label}`, () => edit(action), locked);
        pencil.className = 'action-edit'; row.querySelector('.action-name')!.append(pencil);
      }
    }, (id, to) => cornerItem(id) ? Math.max(1, to) : to > order.indexOf(edge) ? to : undefined);
    reset.disabled = locked;
    if (focus && control) list.querySelector<HTMLElement>(`[data-element="${CSS.escape(focus)}"] ${control}`)?.focus({ preventScroll: true }); else focusHandle(list, focus);
  }
  const create = labelled(button('add', 'New preset', () => edit()), 'New preset');
  const createLine = el('div', undefined, 'controls action-create');
  createLine.append(create, el('span', 'Override the command, model or thinking level for the next task only, or for every new task.', 'settings-hint'));
  const reset = button('reset', 'Restore default layout…', () => confirmAction('Reset layout',
    'Items return to their default place, order, icon, style and Show setting. Presets keep their settings and move to the end of the input corner.', 'Reset layout',
    async () => { if (readonly || holding) return; icons.reset(); changed(resetToolbar(normalizeToolbar(draft))); }, { danger: true }), readonly);
  const toolbar = settingSection('Input corner and toolbar', modes, createLine, headings, list, position,
    el('p', 'Show: Always, only while Enter starts tasks (green editor), only while it just adds them (blue), or Hidden. Drag or use ↑ / ↓: top to bottom is left to right. Launch values and presets can move between the input corner and the toolbar. In the toolbar, items after Flexible space sit at the right edge. Drag that space in the toolbar to move the window. Collapse and phone connection are in Menu too. Later, Scheduled reminders, Archive, Command history, Usage and Recover edit drafts stay in Menu too. A hidden tag picker keeps its value for new tasks.', 'tag-hint'));
  toolbar.firstElementChild!.append(reset); modal.panel.append(toolbar);
  draw();
  // A changed start is ready to type into once the page closes.
  let saving = false, applied = false;
  modal.close = () => { refreshToolbarPreview = undefined; if (applied && !closing && !covered()) composerEditor.view.focus(); };
  const save = button('save', 'Save new task editor settings', async () => {
    if (readonly || stopped() || saving || !stateLoaded) return;
    // With Autosave the controls stay enabled: a change made meanwhile is saved next.
    const quiet = autosave();
    const at = focused();
    saving = true; save.disabled = true; if (!quiet) { holding = true; disable(true); draw(); } modal.busy(true);
    const previous = [state.composerStartAsMarkdown, state.autosave, state.composerAtTop, state.toolbar, state.slashOnLastLine, state.pinnedPreset] as const, previousIcons = state.icons;
    // Only a changed value is written.
    if (toggle.checked !== (previous[0] === true)) state.composerStartAsMarkdown = toggle.checked;
    if (atTop.checked !== (previous[2] === true)) state.composerAtTop = atTop.checked;
    if (slash.value !== savedSlash()) state.slashOnLastLine = slash.value === 'last';
    if (automatic.checked !== autosave()) state.autosave = automatic.checked ? undefined : false;
    if (toolbarKey(draft) !== toolbarKey(previous[3])) state.toolbar = structuredClone(draft);
    if (icons.key() !== icons.savedKey()) setSavedIcons(icons.merged());
    if (!presetById(state.pinnedPreset)) delete state.pinnedPreset;
    try {
      await persist({ picks });
      if (!composerEditor.value || (previous[0] && composerEditor.value === '# ')) setComposerDraft(newComposerDraft());
      placeComposer(); placeToolbar(); renderToolbar(); renderTasks(); applied = true; mark();
    } catch (error) { [state.composerStartAsMarkdown, state.autosave, state.composerAtTop, state.toolbar, state.slashOnLastLine, state.pinnedPreset] = previous; setSavedIcons(previousIcons); throw error; }
    finally {
      saving = false; save.disabled = readonly; disable(readonly); modal.busy(false);
      if (holding) { holding = false; if (modal.panel.isConnected) draw(...at); }
      // Open editors and the other tabs follow Autosave at once.
      if (previous[1] !== state.autosave) for (const open of layers) if (open.kind === 'edit' || open.kind === 'settings') open.update?.();
    }
  }, readonly);
  modal.saveWith(save, false, button('undo', 'Discard unsaved new task editor changes', () => {
    if (readonly || saving) return;
    toggle.checked = state.composerStartAsMarkdown === true; atTop.checked = state.composerAtTop === true; automatic.checked = autosave();
    slash.value = savedSlash(); draft = state.toolbar; icons.discard(); picks.length = 0; draw(); mark();
  }));
}
// The section Settings → Pi last showed, until Pinote quits.
let piSection = 'Start in Kitty';
const JUDGE_MODEL = 'judge-model';
function openJudgeSettings(): void {
  if (closing) return;
  for (const open of layers.filter(item => item.kind === 'launch')) open.close();
  piSection = 'Judge'; void track(openSettings('kitty', JUDGE_MODEL));
}
function configurePi(modal: Pane, select?: string): void {
  // Start in Kitty: Electron-only working state.
  const name = el('input'), prompt = el('textarea'), autoPrompt = el('textarea'), alertPrompt = el('textarea'), alertTab = el('input');
  name.spellcheck = alertTab.spellcheck = prompt.spellcheck = autoPrompt.spellcheck = alertPrompt.spellcheck = false; prompt.rows = autoPrompt.rows = 2; alertPrompt.rows = 6;
  // Agent tasks: Electron-only state too, which the CLI reads.
  let summary: string | undefined;
  const picks: ModelPick[] = [];
  const summaries = settingSwitch(), summaryName = el('span', undefined, 'launch-value'), summaryLevel = thinkingSelect('Thinking: ', 'Default (low)');
  summaryLevel.setAttribute('aria-label', 'Summary thinking');
  let alertChoice: string | undefined;
  const alertModes = segmented<'mark' | 'session' | 'judge'>('Watcher alerts', 'alert-mode', [['mark', 'Only mark'], ['session', 'Alert session'], ['judge', 'Judge decides']]), alertName = el('span', undefined, 'launch-value'), alertLevel = thinkingSelect('Thinking: '), alertHint = el('p', undefined, 'tag-hint'); alertLevel.setAttribute('aria-label', 'Alert session thinking');
  const showAlertChoice = () => { alertName.textContent = alertChoice ?? 'Choose a model'; alertRow.title = alertRow.ariaLabel = 'Alert session model: ' + (alertChoice ?? 'not chosen'); alertLevel.hidden = !alertChoice;
  };
  /** Limits of 'Judge decides' and, for the tries, of 'Alert session' too. */
  const alertLimit = (key: keyof typeof ALERT_DEFAULTS, name: string, unit = 1) => { const [min, max] = ALERT_LIMITS[key], input = el('input'); input.type = 'number'; input.step = '1'; input.min = String(min / unit); input.max = String(max / unit); input.required = true; input.setAttribute('aria-label', name);
    return { key, input, read: () => input.valueAsNumber * unit, show: () => { input.value = String((state.alertSession?.[key] ?? ALERT_DEFAULTS[key]) / unit); }, problem: () => !input.checkValidity() && `${name} takes a whole number from ${min / unit} to ${max / unit}.` }; };
  const ownLimit = alertLimit('ownTokens', 'Own agent up to', 1000), cacheLimit = alertLimit('cacheMinutes', 'Cache lifetime'), triesLimit = alertLimit('tries', 'Tries a day'), alertLimits = [ownLimit, cacheLimit, triesLimit];
  const ownRow = settingRow('Own agent up to', ownLimit.input, 'In thousands of tokens. The task’s own agent gets an alert only while its session is smaller. A large session costs more per request, even from the cache.'),
    cacheRow = settingRow('Cache lifetime', cacheLimit.input, 'In minutes. A session unused for longer no longer counts as cached: the next request would pay for the whole conversation again. Expired cache goes by it, and so does Judge decides for Watcher alerts, under Agent tasks. Pi’s cache warming counts as use.'),
    triesRow = settingRow('Tries a day', triesLimit.input, 'How often alerts of one task are sent in a day without you, to both agents together. After that they wait for you.');
  const usesExpired = () => sendsBack.checked && judgeExpired.chosen() !== 'send';
  const showAlertMode = () => {
    const mode = alertModes.chosen(), money = ' This costs money.';
    alertHint.textContent = !alertChoice ? 'Choose a model for the alert session first. Until then, alerts are only marked.'
      : mode === 'session' ? `Every alert of a task in progress, also those waiting now, runs on ${alertModelName(alertChoice)} without asking you.${money} If you close its Kitty tab, its alerts wait for you, and the next new alert opens it again.`
      : mode === 'judge' ? (judge && !judgeOff ? `For tasks with Judge on: wakes the task’s own agent while its session is small and its prompt cache still counts (Cache lifetime, under Judge), which costs less than starting over. Otherwise the alert session gets the alert. Rules decide, not a model.${money} Alerts of other tasks are only marked.` : `${judge ? 'Judge is off' : 'Needs a judge model'}, under Judge. Until then, alerts are only marked.`)
      : 'New alerts wait until you choose an agent; queued ones still run. Judge decides needs a judge model too, under Judge.';
    ownRow.hidden = mode !== 'judge'; cacheRow.hidden = ownRow.hidden && !usesExpired(); triesRow.hidden = mode === 'mark' || !mode;
    // Don't leave a wrong number out of sight.
    for (const [limit, row] of [[ownLimit, ownRow], [cacheLimit, cacheRow], [triesLimit, triesRow]] as const) if ((row.hidden || row === cacheRow && !judge || row !== triesRow && judgeOff) && limit.problem()) limit.show();
  };
  const alertRow = button({ src: 'icons/lucide-cpu.svg' }, 'Alert session model', () =>
    settingsModel('Alert session', alertChoice, alertLevel, picks, picked => { alertChoice = picked; showAlertChoice(); update(); modal.edited(true); }));
  alertRow.className = 'launch-row'; alertRow.setAttribute('aria-haspopup', 'dialog'); alertRow.append(alertName, el('span', '▾', 'tag-chevron'));
  let judge: string | undefined, judgeOff = false;
  const judgeOn = settingSwitch();
  const judgeName = el('span', undefined, 'launch-value'), judgeLevel = thinkingSelect('Thinking: ', 'Default (low)'); judgeLevel.setAttribute('aria-label', 'Judge thinking');
  const showJudge = () => { judgeOn.checked = !!judge && !judgeOff; judgeName.textContent = judge ?? 'None'; judgeRow.title = judgeRow.ariaLabel = 'Judge model: ' + judgeName.textContent; judgeLevel.hidden = !judge; };
  const judgeRow = button({ src: 'icons/lucide-cpu.svg' }, 'Judge model', () =>
    settingsModel('Judge', judge, judgeLevel, picks, picked => { judge = picked; showJudge(); update(); modal.edited(true); }));
  judgeRow.className = 'launch-row'; judgeRow.setAttribute('aria-haspopup', 'dialog'); judgeRow.append(judgeName, el('span', '▾', 'tag-chevron'));
  const judgeMerges = settingSwitch(), judgeEnds = segmented<'complete' | 'done'>('When judged finished', 'judge-ends', [['complete', 'Agent complete'], ['done', 'Done']]);
  const startsNext = settingSwitch(), startsEarly = settingSwitch(), linksFollowUps = settingSwitch(), sendsBack = settingSwitch(), resumes = settingSwitch(), accepts = settingSwitch(), judgeStatus = settingSwitch(), judgeSwitches = [judgeStatus, startsNext, startsEarly, linksFollowUps, sendsBack, resumes, accepts], judgeSends = el('input'); judgeSends.type = 'number'; judgeSends.step = '1'; judgeSends.min = String(JUDGE_SENDS.min); judgeSends.max = String(JUDGE_SENDS.max); judgeSends.required = true; judgeSends.setAttribute('aria-label', 'Most send-backs');
  const judgeReason = segmented<ReasonLength | 'long'>('Judge reason length', 'judge-reason', [['short', 'Short'], ['medium', 'Medium'], ['long', 'Long']]);
  const showJudgeSends = () => { judgeSends.value = String(state.judgeSends ?? JUDGE_SENDS.default); };
  const judgeExpired = segmented<'compact' | ExpiredCache>('Expired cache', 'judge-expired', [['compact', 'Compact first'], ['ask', 'Ask me'], ['send', 'Continue anyway']]), expiredTokens = el('input');
  expiredTokens.type = 'number'; expiredTokens.step = '1'; expiredTokens.min = String(EXPIRED_TOKENS.min / 1000); expiredTokens.max = String(EXPIRED_TOKENS.max / 1000); expiredTokens.required = true; expiredTokens.setAttribute('aria-label', 'From size');
  const showExpiredTokens = () => { expiredTokens.value = String((state.judgeExpiredTokens ?? EXPIRED_TOKENS.default) / 1000); };
  const startsNextRow = settingRow('Start next chain step', startsNext, 'Once Pinote marks a finished task Done, it starts the tasks of the next step in its chain that have Judge on.'),
    sendRows = [settingRow('Accept suggestions', accepts, 'When the agent asks you something and recommends an answer, Pinote says yes for you, and it goes on. Questions and answers stay on the task’s page. Still yours: creating tasks, running evals, what the agent calls dangerous, and questions without a recommendation. Counts for verdicts from now on. Off: a task with a question needs you.'),
      settingRow('Resume closed session', resumes, 'Opens the task’s closed Pi session in a background Kitty tab to send the agent back. Off: such a task needs you.'),
      settingRow('Most send-backs', judgeSends, 'How often an agent is sent back without a message from you. After that the task needs you.'),
      settingRow('Expired cache', judgeExpired.box, 'For a large session that was unused for longer than Cache lifetime: going on would pay for the whole conversation again. Compact first: Pi summarizes it, which costs less from about 60k tokens but loses detail. Ask me: the task needs you. Continue anyway: it goes on at full price.')],
    expiredRow = settingRow('From size', expiredTokens, 'In thousands of tokens. A smaller session goes on as it is.');
  for (const input of [judgeSends, expiredTokens]) input.addEventListener('input', () => { update(); modal.edited(true); });
  judgeOn.addEventListener('change', () => { judgeOff = !judgeOn.checked; });
  for (const control of [...alertModes.inputs, alertLevel, summaryLevel, summaries, judgeOn, judgeLevel, judgeMerges, ...judgeReason.inputs, ...judgeEnds.inputs, ...judgeExpired.inputs, ...judgeSwitches]) control.addEventListener('change', () => {
    const model = control === alertLevel ? alertChoice : control === summaryLevel ? summary : control === judgeLevel ? judge : undefined;
    if (model) picks.push({ model, thinking: levelOf(control as HTMLSelectElement), selected: false });
    update(); modal.edited(true);
  });
  const alertSaved = () => { const own = state.alertSession ?? {}; return [own.auto === 'judge' ? 'judge' : own.auto ? 'session' : 'mark', own.model, own.thinking || undefined, own.tabTitle, ...alertLimits.map(({ key }) => own[key] ?? ALERT_DEFAULTS[key])] as const; };
  const alertDraft = () => { const title = alertTab.value.trim(); return [alertModes.chosen(), alertChoice, alertLevel.value || undefined, title === DEFAULT_ALERT_TAB_TITLE ? undefined : title, ...alertLimits.map(limit => limit.read())] as const; };
  const alertsChanged = () => JSON.stringify(alertDraft()) !== JSON.stringify(alertSaved());
  const reasonDraft = () => { const length = judgeReason.chosen(); return length === 'long' ? undefined : length; };
  const alertChange = (): AlertSession => {
    const [mode, model, thinking, tabTitle] = alertDraft(), limits = Object.fromEntries(alertLimits.map(({ key, read }) => [key, read() === ALERT_DEFAULTS[key] ? undefined : read()]));
    return { auto: mode === 'judge' ? mode : mode === 'session', model, thinking: thinking as Thinking, tabTitle, ...limits };
  };
  const judgeDraft = (): JudgeActs => {
    const since = (on: boolean, known?: number) => on ? known ?? Date.now() : undefined, [judgeStartsNext, judgeStartsEarly, judgeLinksFollowUps, judgeResumes, judgeAccepts] = [startsNext, startsEarly, linksFollowUps, resumes, accepts].map(({ checked }) => checked || undefined), expired = judgeExpired.chosen(), tokens = expiredTokens.valueAsNumber * 1000;
    return { judgeOff: judgeOff || undefined, judgeModel: judge, judgeThinking: levelOf(judgeLevel), judgeMergesSince: since(judgeMerges.checked, state.judgeMergesSince), judgeMarksDone: judgeEnds.chosen() === 'done' || undefined, judgeStartsNext, judgeStartsEarly, judgeLinksFollowUps, judgeSendsSince: since(sendsBack.checked, state.judgeSendsSince), judgeResumes, judgeAccepts, judgeReason: reasonDraft(), judgeStatusHidden: !judgeStatus.checked || undefined,
      judgeSends: judgeSends.valueAsNumber === JUDGE_SENDS.default ? undefined : judgeSends.valueAsNumber,
      judgeExpired: expired === 'compact' ? undefined : expired, judgeExpiredTokens: tokens === EXPIRED_TOKENS.default ? undefined : tokens };
  };
  const judgeActs = () => { const draft = judgeDraft(); return JUDGE_ACTS.some(key => draft[key] !== (state[key] || undefined)); };
  const showSummary = () => {
    summaryName.textContent = summary ?? 'None'; summaryRow.title = summaryRow.ariaLabel = 'Summary model: ' + summaryName.textContent;
    summaryLevel.hidden = !summary;
  };
  const summaryRow = button({ src: 'icons/lucide-cpu.svg' }, 'Summary model', () =>
    settingsModel('Summary', summary, summaryLevel, picks, picked => { summary = picked; showSummary(); update(); modal.edited(true); }));
  summaryRow.className = 'launch-row'; summaryRow.setAttribute('aria-haspopup', 'dialog'); summaryRow.append(summaryName, el('span', '▾', 'tag-chevron'));
  // Pi: shared with Pi settings in pi-note.json.
  const enter = settingSwitch(), duplicate = settingSwitch(), toggle = settingSwitch(), acceptCloses = settingSwitch(), resumeContinues = settingSwitch(), autostart = el('select'), endings = el('textarea');
  endings.spellcheck = false; endings.rows = 2; endings.setAttribute('aria-label', 'Endings');
  const sendPrompt = settingSwitch(true), commandOnStart = settingSwitch(), agentStart = settingSwitch(), agentDone = settingSwitch(), agentRemove = settingSwitch(), commandPrefix = el('input');
  commandPrefix.spellcheck = false; commandPrefix.className = 'short';
  const updates = segmented<TaskContextUpdates>('Context updates', 'kitty-context-updates', [['append-only', 'Append only'], ['latest-only', 'Latest only']]);
  const completion = segmented<TaskCompletionAction>('When a task is completed in Pi', 'kitty-completion', [['keep-open', 'Keep Pi open'], ['close-pi', 'Close Pi'], ['close-pane', 'Close Pi and its pane']]);
  autostart.append(...([['always', 'Always'], ['title-ends-with', 'If the title ends with'], ['text-ends-with', 'If the task ends with'],
    ['title-or-text-ends-with', 'If the title or the task ends with'], ['any-line-ends-with', 'If any line ends with'],
    ['never', 'Never']] as [AutostartMode, string][]).map(([value, text]) => new Option(text, value)));
  // Highest priority first; a move replaces the array, so a save in flight keeps what it sent.
  let priority: StartSource[] = [];
  const sources: Record<StartSource, string> = { 'start-command': 'Start command picker', 'last-line-command': 'Last-line command', autostart: 'Autostart' };
  const priorities = el('div', undefined, 'start-priority'); priorities.setAttribute('role', 'group'); priorities.setAttribute('aria-label', 'Start priority');
  const position = el('span', undefined, 'sr-only'); position.setAttribute('aria-live', 'polite');
  const drawPriority = (focus?: string) => {
    const order = [...priority];
    orderedList(priorities, order, id => sources[id], id => el('span', sources[id], 'action-name'), () => toggle.disabled, (id, to) => {
      priority = order; drawPriority(id); position.textContent = `${sources[id]}, position ${to + 1} of ${order.length}`; update(); modal.edited(true);
    }, () => undefined);
    focusHandle(priorities, focus);
  };
  const usesEndings = () => autostart.value.endsWith('ends-with');
  const lines = (text: string) => text.split('\n').map(line => line.trim()).filter(Boolean), readEndings = () => lines(endings.value);
  // Text by title ending: one card per rule, edited in place.
  type TitleRule = { endings: string; prepend: string; append: string };
  type TitleRuleCard = { rule: TitleRule; endings: HTMLTextAreaElement; prepend: HTMLInputElement; append: HTMLTextAreaElement; trash: HTMLButtonElement; idle: HTMLElement };
  let titleRules: TitleRule[] = [], ruleCards: TitleRuleCard[] = [], removedRule: { rule: TitleRule; index: number } | undefined;
  const blankRule = (rule: TitleRule) => !(rule.endings + rule.prepend + rule.append).trim();
  const ruleList = el('div', undefined, 'title-rules'); ruleList.setAttribute('role', 'group'); ruleList.setAttribute('aria-label', 'Text by title ending');
  const ruleMoved = el('span', undefined, 'sr-only'); ruleMoved.setAttribute('aria-live', 'polite');
  const drawRules = (focus?: number) => {
    const order = titleRules.map((_, index) => String(index));
    const wire = reorderer(order, () => toggle.disabled, (_, to) => {
      titleRules = order.map(index => titleRules[Number(index)]); drawRules();
      const grip = ruleList.children[to].querySelector<HTMLElement>('.action-drag')!; grip.focus({ preventScroll: true }); grip.scrollIntoView({ block: 'nearest' });
      ruleMoved.textContent = `Rule moved to position ${to + 1} of ${order.length}`; modal.edited(true);
    });
    ruleList.replaceChildren();
    ruleCards = titleRules.map((rule, index) => {
      const card = el('div', undefined, 'title-rule'); card.setAttribute('role', 'group'); card.setAttribute('aria-label', `Rule ${index + 1}`);
      const field = <T extends HTMLInputElement | HTMLTextAreaElement>(key: keyof TitleRule, text: string, input: T, placeholder: string): T => {
        const label = el('label', text); input.id = `setting-${++settingIds}`; label.htmlFor = input.id;
        input.value = rule[key]; input.spellcheck = false; input.placeholder = placeholder; if (input instanceof HTMLTextAreaElement) input.rows = 1;
        // The sticky tabs and footer must not cover a field that is focused or grows.
        const reveal = () => input.scrollIntoView({ block: 'nearest' });
        input.addEventListener('focus', reveal);
        input.addEventListener('input', () => { rule[key] = input.value; update(); modal.edited(); reveal(); });
        card.append(label, input); return input;
      };
      const grip = button('grip', `Reorder rule ${index + 1}`, () => undefined); grip.className = 'action-drag'; wire(String(index), `rule ${index + 1}`, card, grip); card.append(grip);
      const endings = field('endings', 'Title ends with', el('textarea'), 'e.g. ?');
      const trash = button('trash', 'Remove rule', () => {
        titleRules.splice(index, 1); if (!blankRule(rule)) removedRule = { rule, index };
        drawRules(); (blankRule(rule) ? addRule : undoRule).focus(); modal.edited(true);
      }); card.append(trash);
      const prepend = field('prepend', 'Prepend to task', el('input'), 'e.g. READ ONLY'), append = field('append', 'Append to task', el('textarea'), 'e.g. Do not edit files.');
      const idle = el('p', 'Does nothing until it has text to prepend or append.', 'tag-hint'); card.append(idle);
      ruleList.append(card); return { rule, endings, prepend, append, trash, idle };
    });
    update(); if (focus !== undefined) ruleCards[focus].endings.focus();
  };
  const addRule = labelled(button('add', 'Add title ending rule', () => { titleRules.push({ endings: '', prepend: '', append: '' }); drawRules(titleRules.length - 1); }), 'Add rule');
  const undoRule = labelled(button('undo', 'Undo: restore the removed rule', () => {
    const { rule, index } = removedRule!, at = Math.min(index, titleRules.length);
    titleRules.splice(at, 0, rule); removedRule = undefined; drawRules(at); modal.edited(true);
  }), 'Undo remove');
  const ruleRow = settingRow('Text by title ending', ruleList, addRule, undoRule, ruleMoved);
  ruleList.before(el('p', 'Adds text to tasks by how their title ends. One ending per line; every matching rule applies, top to bottom. Pi saves the text in the task just before giving it to the agent, unless it is already there. Prepend goes at the start of the first line, Append at the end. Skipped when a slash command starts the task instead of autostart (see Start priority). Older pi-note releases may not support multiple rules.', 'tag-hint'));
  for (const input of [name, prompt, autoPrompt, alertTab, alertPrompt, endings, commandPrefix, ...alertLimits.map(limit => limit.input)]) input.addEventListener('input', () => { update(); modal.edited(); });
  for (const input of [enter, duplicate, acceptCloses, resumeContinues, toggle, autostart, sendPrompt, commandOnStart, agentStart, agentDone, agentRemove, ...completion.inputs, ...updates.inputs]) input.addEventListener('change', () => {
    // Don't leave invalid text out of sight.
    if (settings && !usesEndings() && !validKittyEndings(readEndings())) endings.value = settings.autostartSuffix.join('\n');
    if (settings && !sendPrompt.checked && !validKittyStartPrompt(autoPrompt.value)) autoPrompt.value = settings.autostartPrompt;
    update(); modal.edited(true);
  });
  const endingsHint = el('p', 'Match any ending, one per line (up to 100 characters each). The title is the task\'s first line.', 'tag-hint');
  const autoPromptRow = settingRow('Prompt', autoPrompt, 'Sent as your first message on autostart. No placeholders. Leave empty to draft instead.');
  // Footer layout: `footer` in the same file. Fields edits its field definitions and which fields the bar shows.
  const cells = (max: number, min = 3) => { const input = el('input'); input.type = 'number'; input.step = '1'; input.min = String(min); input.max = String(max); return input; };
  const titleWidth = cells(1000), fieldWidth = cells(1000), maxFields = cells(64, 0), fieldIcons = settingSwitch(), fieldsOnNewLine = settingSwitch(), customBar = settingSwitch();
  let footer: FieldSettings | undefined, bar: string[] | null = null;
  const barRows = el('div', undefined, 'field-bar'); barRows.setAttribute('role', 'group'); barRows.setAttribute('aria-label', 'Bar order');
  const barRow = settingRow('Bar order', barRows, 'Drag to reorder. Each field\'s Visible in Pi adds it here.');
  const drawBar = (focus?: string) => {
    const order = [...bar ?? []], change = (next: string[]) => { bar = next; update(); modal.edited(true); };
    customBar.checked = !!bar; barRow.hidden = !bar;
    orderedList(barRows, order, name => name, name => withFieldIcon(el('span', name, 'action-name'), footer?.footer.fields.find(item => item.name === name)), () => customBar.disabled,
      name => { change(order); drawBar(name); },
      (row, name) => row.append(button('close', `Hide ${name} from the bar`, () => { change(order.filter(other => other !== name)); drawBar(); }, customBar.disabled)));
    focusHandle(barRows, focus);
  };
  customBar.addEventListener('change', () => {
    bar = customBar.checked ? footer!.footer.fields.filter(item => item.saved).map(item => item.name) : null; drawBar(); update(); modal.edited(true);
  });
  for (const input of [titleWidth, fieldWidth, maxFields]) input.addEventListener('input', () => { update(); modal.edited(); });
  for (const input of [fieldIcons, fieldsOnNewLine]) input.addEventListener('change', () => { update(); modal.edited(true); });
  const footerDraft = ({ footer: saved }: FieldSettings): FooterSettings => {
    const whole = (input: HTMLInputElement) => input.value === '' ? NaN : Number(input.value);
    // An option never set stays out of the file.
    const option = (input: HTMLInputElement, value?: boolean) => input.checked || value !== undefined ? input.checked : undefined;
    return { ...saved, titleWidth: whole(titleWidth), fieldWidth: whole(fieldWidth), maxFields: whole(maxFields),
      fieldIcons: option(fieldIcons, saved.fieldIcons), fieldsOnNewLine: option(fieldsOnNewLine, saved.fieldsOnNewLine), bar };
  };
  const footerChanged = () => !!footer && JSON.stringify(footerInput(footerDraft(footer))) !== JSON.stringify(footerInput(footer.footer));
  const summaryNotice = el('p', 'No summaries are made until you choose a summary model.', 'tag-hint warning');
  const sections = [settingSection('Start in Kitty',
    settingRow('Tab name', name, placeholderChips(name, ['{tag}', '{id}', '{title}', '{title:30}']), '{tag} adds "[tag] " for tagged tasks, {id} the task number and {title} its first line; {title:30} keeps the first 30 characters.'),
    settingRow('Draft prompt', prompt, placeholderChips(prompt, TASK_PLACEHOLDERS),
      'Placed in Pi\'s empty editor when not autostarting, but not sent. Leave empty for none. {field:Name|text} uses the text when the field is empty.'),
    settingRow('Enter adds and starts', enter, 'Enter in the new-task editor also runs Start in Kitty. Double-click blank editor space to switch. The cat switches this too, and can turn it on for the next task only.'),
    settingRow('Duplicate open tasks', duplicate, 'If Pi already has the task open in Kitty, start a copy instead. The copy keeps the text, tag and fields only you set, without PRs, worktrees or fields with agent instructions.')),
  settingSection('Autostart',
    settingRow('When', autostart, endings, endingsHint),
    settingRow('Send a prompt', sendPrompt, 'Off: Pi starts with the task context alone.'), autoPromptRow,
    settingRow('Last-line command', commandOnStart, 'Only use with trusted tasks. Pi runs a command starting the last line, ignoring CLI-appended previews, and omits the command from the agent’s task text. Older pi-note releases may run commands from earlier lines or include those previews when matching.'),
    settingRow('Command prefix', commandPrefix, '1 to 10 punctuation symbols, without spaces.'),
    settingRow('Start priority', priorities, position, 'Drag to reorder. When several apply, only the highest runs. A start command set on a task always goes first. Older pi-note releases use the default order.')),
  settingSection('Sessions',
    settingRow('One task per tab', toggle, 'When you select a task in Pi and another pane in its Kitty tab has a different task, the pane moves to a new tab beside it, named after the task. Off renames the shared tab.'),
    settingRow('Context updates', updates.box, 'Append only keeps earlier task details for prompt caching. Latest only removes them and may break the cache. Pi follows the newest update in both modes.'),
    settingRow('When completed', completion.box, 'Closing a pane also ends the shell Pi ran in.'),
    settingRow('Accept closes Pi', acceptCloses, 'Accept & mark Done here also closes the Pi that has the task, and its pane if chosen above. A Pi that is working or has text in its editor stays open.'),
    settingRow('Continue resumed sessions', resumeContinues, 'When you resume closed Pi sessions from a task’s status or the plug in the toolbar, Pi sends continue by itself. Off: it waits in Pi’s editor until you press Enter.')),
  settingSection('Agent tasks',
    settingRow('Alert session', alertRow, alertLevel, 'One separate Pi session in Kitty fixes watcher alerts, such as PR conflicts and failed checks, one at a time. A small, inexpensive model is enough for most. Launch options don’t apply. A change counts from the next alert.'),
    settingRow('Alert tab name', alertTab, 'Name of the alert session’s Kitty tab. A [tag] at the start works as on task tabs. A change counts from the next time the tab opens, which reuses an idle tab of this name.'),
    settingRow('Watcher alerts', alertModes.box, alertHint), ownRow, triesRow,
    settingRow('Alert prompt', alertPrompt, 'Sent with every alert, to the alert session or the task’s own agent. Leave empty for the default.'),
    ruleRow,
    settingRow('Task summaries', summaries, 'Summarize what the agent did when you open a task’s preview or complete it. Needs a summary model.', summaryNotice),
    settingRow('Summary model', summaryRow, summaryLevel, 'A hosted model receives the task’s text, its fields and your conversation with the agent, without tool output. Hosted summaries default to low thinking. Local llama.cpp models must be loaded and always run with thinking off. Models added by Pi extensions work here.')),
  settingSection('Judge',
    settingRow('Judge', judgeOn, 'Turns the judge on or off for all tasks. Off: no task is judged, also one with Judge on, and Pinote does nothing about earlier verdicts. With Watcher alerts on Judge decides, alerts are then only marked. Your choices here and in Launch options stay for when you turn it on again. Needs a judge model.'),
    settingRow('Judge model', judgeRow, judgeLevel, 'Judges an agent that stopped, for tasks with Judge on in Launch options, once their PRs are green. It gets the task, your conversation with the agent, the diffs of open PRs and the titles of open tasks. None: no task is judged.'),
    settingRow('Show judge status', judgeStatus, 'A line above the editor says what the judge is doing, how many tasks wait for it and what it decided last. Click it for the Judge log. Unless the editor is at the top, it has the watcher alerts, too, which otherwise get a line of their own.'),
    settingRow('Reason length', judgeReason.box, 'How much the judge writes to explain a verdict. Short: at most 15 words. Medium: at most 30. Long: up to three sentences. What an agent still has to do is always named in full.'),
    settingRow('Merge approved PRs', judgeMerges, 'Pinote merges the PRs of a task the judge finds finished, one after the other: only the commit the judge read, while it is green, and only into the default branch. Drafts, PRs from forks and those with requested changes are left to you. It never bypasses a rule of the repository. Counts for verdicts from now on. Off: you merge.'),
    settingRow('When finished', judgeEnds.box, 'Once its PRs are merged. Agent complete: the task stays in progress until you accept it. Accepting creates the follow-up tasks you ticked there. Done: Pinote completes it, and creates those the judge finds important. With a report to read, it still waits for you.'), startsNextRow,
    settingRow('Start next before review', startsEarly, 'Once Pinote leaves a finished task to you as Agent complete, it starts the tasks of the next step in its chain that have Judge on, before you accept it. Off: the chain waits for you.'),
    settingRow('Link follow-ups', linksFollowUps, 'When a finished task creates several of the follow-up tasks the judge suggests, they become a chain, in the order the judge wants them done. Counts for verdicts from now on. Off: they are separate tasks.'),
    settingRow('Send agent back', sendsBack, 'When something is left that the agent can do alone, Pinote sends the reason to its Pi session, and it goes on. This costs money. Counts for verdicts from now on. Off: you decide.'), ...sendRows, expiredRow, cacheRow),
  settingSection('Permissions', el('p', 'What agents may do with the pinote command in a Pi session. What you do yourself, in Pi or here, and the judge are not affected.', 'tag-hint'),
    settingRow('Start tasks', agentStart, 'Also selecting them. Agents can always create tasks without starting them.'),
    settingRow('Mark tasks Done', agentDone),
    settingRow('Remove tasks', agentRemove, 'Archives a task: as failed if it is in progress, otherwise as deleted. You can restore it.')),
  settingSection('Footer layout',
    settingRow('Title width', titleWidth), settingRow('Field width', fieldWidth, 'Widths in terminal cells (3–1000).'),
    settingRow('Max fields', maxFields, 'Caps the bottom bar (0–64); empty values stay hidden.'),
    settingRow('Icons instead of labels', fieldIcons, 'Needs the Pinote Icons font in the terminal; a field without an icon keeps its label.'),
    settingRow('Fields on a new line', fieldsOnNewLine, 'Shows the fields below the task title instead of beside it.'),
    settingRow('Custom bar order', customBar, 'Off: all fields in definition order.'), barRow)];
  const { bar: sectionBar, show, mark, count } = sectionTabs('Pi settings', 'pi', [addStartIcon, { src: customIconUrl('play') }, { src: customIconUrl('layers') }, { src: customIconUrl('list-checks') }, { src: 'icons/lucide-gavel.svg' }, { src: 'icons/lucide-shield-check.svg' }, { src: 'icons/lucide-panel-bottom.svg' }], sections, section => { piSection = section; });
  modal.panel.append(sectionBar, ...sections); modal.show = show; modal.count = count; show(piSection);
  let settings: KittySettings | undefined, saving = false, stale = false, failure = '', loadFailure = '';
  const draft = (): KittyShared | undefined => {
    const onTaskComplete = completion.chosen(), taskContextUpdates = updates.chosen();
    return onTaskComplete && taskContextUpdates && { oneTaskPerTab: toggle.checked, onTaskComplete, taskContextUpdates, autostart: autostart.value as AutostartMode,
      autostartSuffix: readEndings(), autostartWithoutPrompt: !sendPrompt.checked, autostartPrompt: autoPrompt.value, watcherPrompt: alertPrompt.value.trim() ? alertPrompt.value : settings?.watcherPromptDefault ?? '',
      commandOnStart: commandOnStart.checked, commandPrefix: commandPrefix.value, startPriority: priority, agentPermissions: { start: agentStart.checked, done: agentDone.checked, remove: agentRemove.checked },
      taskAdditions: titleRules.filter(rule => !blankRule(rule)).map(rule => ({ endings: lines(rule.endings), prepend: rule.prepend.trim(), append: rule.append.trim() })) };
  };
  /** Each wrong value: its control and why it is not saved. */
  const problems = (): [HTMLElement, string][] => {
    const layout = footer && footerLayoutProblems(footerDraft(footer));
    const checks: [HTMLElement, string | false | undefined][] = [
      [name, !validKittyTabTitle(name.value) && 'the tab name needs text on one line, at most 256 characters.'],
      [prompt, !validKittyStartPrompt(prompt.value) && 'the draft prompt takes at most 4000 characters, without control characters.'],
      [alertTab, !validKittyTabTitle(alertTab.value) && 'the alert tab name needs text on one line, at most 256 characters.'],
      ...alertLimits.map(({ input, problem }): [HTMLElement, string | false] => [input, problem()]),
      [judgeSends, !judgeSends.checkValidity() && `Most send-backs takes a whole number from ${JUDGE_SENDS.min} to ${JUDGE_SENDS.max}.`],
      [expiredTokens, !expiredTokens.checkValidity() && `From size takes a whole number from ${EXPIRED_TOKENS.min / 1000} to ${EXPIRED_TOKENS.max / 1000}.`],
      [alertPrompt, !validKittyStartPrompt(alertPrompt.value) && 'the alert prompt takes at most 4000 characters, without control characters.'],
      [autoPrompt, !validKittyStartPrompt(autoPrompt.value) && 'the autostart prompt takes at most 4000 characters, without control characters.'],
      ...ruleCards.flatMap(({ rule, endings, prepend, append }, index): [HTMLElement, string | false][] => [
        [endings, !blankRule(rule) && !validKittyEndings(lines(rule.endings)) && `rule ${index + 1} needs 1 to 100 title endings, each up to 100 characters.`],
        ...[prepend, append].map((input): [HTMLElement, string | false] => [input, !validKittyStartPrompt(input.value) ? 'text to add takes at most 4000 characters, without control characters.'
          : !!commandPrefix.value && input.value.trim().split('\n').at(-1)!.startsWith(commandPrefix.value) && 'Prepend and the last line of Append can’t start with the command prefix.']),
        [append, !taskAdditionsFit(titleRules.slice(0, index + 1)) && 'the texts of all rules take at most 8000 characters together.']]),
      [endings, settings && !validKittyEndings(readEndings()) && 'enter 1 to 100 endings, each up to 100 characters.'],
      [commandPrefix, settings && !validKittyCommandPrefix(commandPrefix.value) && 'the command prefix needs 1 to 10 punctuation symbols, without spaces.'],
      [titleWidth, layout?.titleWidth], [fieldWidth, layout?.fieldWidth], [maxFields, layout?.maxFields], [barRows, layout?.bar]];
    const wrong = checks.flatMap(([control, text]): [HTMLElement, string][] => text ? [[control, `Not saved: ${text}`]] : []);
    for (const [control] of checks) control.setAttribute('aria-invalid', String(wrong.some(([other]) => other === control)));
    return wrong;
  };
  const update = () => {
    // With Autosave, saving never disables what is being edited.
    const held = saving && !autosave();
    toggle.disabled = !settings || held || readonly;
    for (const input of [...completion.inputs, ...updates.inputs, autostart, endings, sendPrompt, autoPrompt, alertPrompt, commandOnStart, agentStart, agentDone, agentRemove, commandPrefix]) input.disabled = toggle.disabled;
    addRule.disabled = undoRule.disabled = toggle.disabled || titleRules.length >= MAX_TASK_ADDITIONS; undoRule.hidden = !removedRule;
    for (const control of ruleList.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLButtonElement>('input, textarea, button')) control.disabled = toggle.disabled;
    for (const handle of ruleList.querySelectorAll<HTMLElement>('.action-drag')) handle.draggable = !toggle.disabled;
    ruleCards.forEach(({ rule, trash, idle }, index) => {
      const names = lines(rule.endings).join(', '); trash.title = trash.ariaLabel = `Remove rule ${index + 1}${names && `: ${names}`}`;
      idle.hidden = !names || !!(rule.prepend + rule.append).trim();
    });
    for (const handle of priorities.querySelectorAll('button')) { handle.disabled = toggle.disabled; handle.draggable = !toggle.disabled; }
    for (const input of [titleWidth, fieldWidth, maxFields, fieldIcons, fieldsOnNewLine, customBar, ...barRows.querySelectorAll('button')]) input.disabled = !footer || held || readonly;
    endings.hidden = endingsHint.hidden = !usesEndings(); autoPromptRow.hidden = !sendPrompt.checked;
    name.disabled = prompt.disabled = enter.disabled = duplicate.disabled = acceptCloses.disabled = resumeContinues.disabled = summaries.disabled = summaryRow.disabled = summaryLevel.disabled = judgeRow.disabled = judgeLevel.disabled = judgeMerges.disabled = alertRow.disabled = alertLevel.disabled = alertTab.disabled = !stateLoaded || held || readonly;
    const off = !!judge && judgeOff; judgeOn.disabled = judgeRow.disabled || !judge;
    for (const input of alertModes.inputs) {
      input.disabled = alertRow.disabled || input.value === 'judge' && off || input.value !== 'mark' && (!alertChoice || input.value === 'judge' && !judge) && !input.checked;
      if (input.value === 'judge') input.parentElement!.title = off ? NEEDS_JUDGE : '';
    }
    for (const { input } of alertLimits) input.disabled = alertRow.disabled;
    judgeRow.disabled ||= off; judgeLevel.disabled ||= off; ownRow.title = off ? NEEDS_JUDGE : '';
    for (const row of judgeOn.closest('section')!.querySelectorAll<HTMLElement>('.setting-row')) if (!row.contains(judgeOn)) row.title = off ? NEEDS_JUDGE : '';
    judgeRow.title = off ? NEEDS_JUDGE : judgeRow.ariaLabel!;
    // A disabled number counts as valid, so a wrong one is put back first.
    showAlertMode(); ownLimit.input.disabled ||= off; judgeMerges.disabled ||= !judge || off; cacheLimit.input.disabled = judgeMerges.disabled; for (const input of [...judgeReason.inputs, ...judgeEnds.inputs, ...judgeExpired.inputs, ...judgeSwitches, judgeSends, expiredTokens]) input.disabled = judgeMerges.disabled;
    startsNextRow.hidden = judgeEnds.chosen() !== 'done'; for (const row of sendRows) row.hidden = !sendsBack.checked; expiredRow.hidden = !usesExpired();
    if ((sendRows[0].hidden || !judge || off) && !judgeSends.validity.valid) showJudgeSends(); // Don't leave a wrong number out of sight.
    if ((expiredRow.hidden || !judge || off) && !expiredTokens.validity.valid) showExpiredTokens();
    summaryNotice.hidden = !summaries.checked || !!summary;
    const wrong = problems(), problem = wrong[0]?.[1]; mark(wrong.map(([control]) => control));
    const failed = [problem || failure || (stale ? STALE : ''), loadFailure].filter(Boolean).join(' ');
    // While stale, Reload and keep my edit reads the file again too.
    modal.stale(stale); modal.retry(loadFailure && !stale ? reload : undefined);
    modal.note(failed || (settings && footer ? '' : 'Loading…'), !!failed);
    save.disabled = !stateLoaded || saving || readonly || !!problem;
    modal.busy(saving);
    modal.dirty(name.value.trim() !== (state.kittyTabTitle ?? DEFAULT_KITTY_TAB_TITLE) || prompt.value !== (state.kittyStartPrompt ?? DEFAULT_KITTY_START_PROMPT) || enter.checked !== !!state.enterStarts || duplicate.checked !== (state.kittyDuplicateOpen === true) || acceptCloses.checked !== !!state.acceptClosesPi || resumeContinues.checked !== !!state.resumeContinues || summaries.checked !== !!state.taskSummaries || summary !== state.summaryModel || levelOf(summaryLevel) !== state.summaryThinking || judgeActs() || !!picks.length || alertsChanged() || changed() || footerChanged());
  };
  const changed = () => {
    const next = draft();
    return !!settings && !!next && (Object.keys(next) as (keyof KittyShared)[]).some(key => JSON.stringify(next[key]) !== JSON.stringify(settings![key]));
  };
  // What is saved: also what Discard returns to.
  // The shared settings load later and leave edits to the Electron-only ones alone.
  const fill = (local = true) => {
    if (local) { name.value = state.kittyTabTitle ?? DEFAULT_KITTY_TAB_TITLE; prompt.value = state.kittyStartPrompt ?? DEFAULT_KITTY_START_PROMPT; enter.checked = !!state.enterStarts; duplicate.checked = state.kittyDuplicateOpen === true; acceptCloses.checked = !!state.acceptClosesPi; resumeContinues.checked = !!state.resumeContinues; summaries.checked = !!state.taskSummaries; picks.length = 0; summary = state.summaryModel; summaryLevel.value = state.summaryThinking ?? ''; showSummary(); judge = state.judgeModel; judgeOff = !!state.judgeOff; judgeLevel.value = state.judgeThinking ?? ''; showJudge(); judgeMerges.checked = state.judgeMergesSince !== undefined; for (const input of judgeEnds.inputs) input.checked = input.value === (state.judgeMarksDone ? 'done' : 'complete'); judgeStatus.checked = !state.judgeStatusHidden; startsNext.checked = !!state.judgeStartsNext; startsEarly.checked = !!state.judgeStartsEarly; linksFollowUps.checked = !!state.judgeLinksFollowUps; sendsBack.checked = state.judgeSendsSince !== undefined; resumes.checked = !!state.judgeResumes; accepts.checked = !!state.judgeAccepts; for (const input of judgeReason.inputs) input.checked = input.value === (state.judgeReason ?? 'long'); showJudgeSends(); for (const input of judgeExpired.inputs) input.checked = input.value === (state.judgeExpired ?? 'compact'); showExpiredTokens(); for (const input of alertModes.inputs) input.checked = input.value === alertSaved()[0]; alertChoice = alertSaved()[1]; for (const limit of alertLimits) limit.show(); alertLevel.value = alertSaved()[2] ?? ''; alertTab.value = alertSaved()[3] ?? DEFAULT_ALERT_TAB_TITLE; showAlertChoice(); }
    if (settings) {
      toggle.checked = settings.oneTaskPerTab; for (const input of completion.inputs) input.checked = input.value === settings.onTaskComplete;
      for (const input of updates.inputs) input.checked = input.value === settings.taskContextUpdates;
      autostart.value = settings.autostart; endings.value = settings.autostartSuffix.join('\n');
      sendPrompt.checked = !settings.autostartWithoutPrompt; autoPrompt.value = settings.autostartPrompt; alertPrompt.value = settings.watcherPrompt; alertPrompt.placeholder = settings.watcherPromptDefault;
      commandOnStart.checked = settings.commandOnStart; agentStart.checked = settings.agentPermissions.start; agentDone.checked = settings.agentPermissions.done; agentRemove.checked = settings.agentPermissions.remove; commandPrefix.value = settings.commandPrefix; priority = settings.startPriority;
      titleRules = settings.taskAdditions.map(rule => ({ ...rule, endings: rule.endings.join('\n') })); removedRule = undefined;
    }
    if (footer) {
      const saved = footer.footer;
      titleWidth.value = String(saved.titleWidth); fieldWidth.value = String(saved.fieldWidth); maxFields.value = String(saved.maxFields);
      fieldIcons.checked = saved.fieldIcons === true; fieldsOnNewLine.checked = saved.fieldsOnNewLine === true; bar = saved.bar;
    }
    update(); drawPriority(); drawBar(); drawRules();
  };
  const load = async () => {
    [settings, footer] = await read(); fill(false);
  };
  // Read apart: an invalid value in one part of the file leaves the other editable.
  const read = async () => {
    const [shared, layout] = await Promise.allSettled([api.kittySettings(), api.fieldSettings()]);
    loadFailure = shared.status === 'rejected' ? `Could not load Pi settings: ${ipcMessage(shared.reason)}`
      : layout.status === 'rejected' ? `Could not load the footer layout: ${ipcMessage(layout.reason)}` : '';
    return [shared.status === 'fulfilled' ? shared.value : undefined, layout.status === 'fulfilled' ? layout.value : undefined] as const;
  };
  const reload = async () => {
    if (saving || readonly && !loadFailure) return;
    saving = true; failure = ''; update();
    const [shared, layout] = await read(), mine = draft(), edited = changed(), layoutEdited = footerChanged();
    // A part that cannot be read stays as it was while it has unsaved changes, and is locked otherwise.
    const nowSettings = shared ?? (edited ? settings : undefined), nowFooter = layout ?? (layoutEdited ? footer : undefined);
    const kept = settings && mine && { ...settings, ...mine }, keptFooter = footer && footerDraft(footer);
    // The controls take the merged values; what counts as saved is the file as just read.
    if (shared) settings = settings && kept ? mergeKitty(settings, kept, shared) : shared; else settings = nowSettings && kept;
    if (layout) footer = { raw: layout.raw, footer: footer && keptFooter ? mergeFooter(footer.footer, keptFooter, structuredClone(layout.footer)) : layout.footer };
    else footer = nowFooter && keptFooter && { raw: nowFooter.raw, footer: keptFooter };
    fill(false); settings = nowSettings; footer = nowFooter; stale = !shared && edited || !layout && layoutEdited;
    saving = false; update(); drawPriority(); drawBar(); modal.edited(true);
  };
  modal.rebase = (from, to, written) => {
    if (settings?.raw === from) settings.raw = to;
    if (footer?.raw !== from) return;
    footer.raw = to; if (!written) return;
    bar = mergeBar(footer.footer, { ...footer.footer, bar }, written); footer.footer = structuredClone(written); drawBar(); update();
  };
  refreshEnterSwitch = () => { enter.checked = !!state.enterStarts; update(); };
  modal.close = () => { refreshEnterSwitch = undefined; };
  const save = button('save', 'Save Pi settings', async () => {
    if (saving || readonly || stopped() || !stateLoaded || problems().length) return;
    saving = true; failure = ''; update();
    const title = name.value.trim(), nextTitle = title === DEFAULT_KITTY_TAB_TITLE ? undefined : title;
    const nextPrompt = prompt.value === DEFAULT_KITTY_START_PROMPT ? undefined : prompt.value, nextDuplicate = duplicate.checked || undefined;
    const nextEnter = enter.checked, nextSummaries = summaries.checked || undefined, nextSummary = summary;
    try {
      // Electron-only working state is saved first, so a failed shared write can be retried alone.
      if (nextTitle !== state.kittyTabTitle || nextPrompt !== state.kittyStartPrompt || nextDuplicate !== state.kittyDuplicateOpen || acceptCloses.checked !== !!state.acceptClosesPi || resumeContinues.checked !== !!state.resumeContinues || nextEnter !== !!state.enterStarts ||
          nextSummaries !== state.taskSummaries || nextSummary !== state.summaryModel || levelOf(summaryLevel) !== state.summaryThinking || judgeActs() || picks.length || alertsChanged()) {
        const previous = { kittyTabTitle: state.kittyTabTitle, kittyStartPrompt: state.kittyStartPrompt, kittyDuplicateOpen: state.kittyDuplicateOpen,
          enterStarts: state.enterStarts, taskSummaries: state.taskSummaries, summaryModel: state.summaryModel, summaryThinking: state.summaryThinking, acceptClosesPi: state.acceptClosesPi };
        state.kittyTabTitle = nextTitle; state.kittyStartPrompt = nextPrompt; state.kittyDuplicateOpen = nextDuplicate; state.enterStarts = nextEnter;
        state.taskSummaries = nextSummaries; state.summaryModel = nextSummary; state.summaryThinking = levelOf(summaryLevel);
        state.acceptClosesPi = acceptCloses.checked || undefined;
        try { await persist({ resumeContinues: resumeContinues.checked, judgeActs: judgeDraft(), alerts: alertsChanged() ? alertChange() : undefined, picks }); if (nextEnter !== !!previous.enterStarts) startNext = false; }
        catch (error) { Object.assign(state, previous); throw error; }
        finally { renderToolbar(); }
      }
      // Only changed values rewrite the file shared with Pi.
      const sent = draft();
      if (settings && sent && !problems().length && changed()) {
        // What was sent is saved, with the revision of that write: a change made elsewhere since then makes the next save
        // stale instead of being overwritten. A choice changed during the save stays and is saved next.
        const from = settings.raw, to = await api.saveKittySettings(sent, from);
        modal.saved(from, to); settings = { ...settings, raw: to, ...sent }; if (footer?.raw === from) footer.raw = to;
      }
      if (footer && footerChanged() && !footerLayoutProblem(footerDraft(footer))) {
        const written = footerDraft(footer), from = footer.raw, to = await api.saveFieldSettings(footerInput(written), from);
        modal.saved(from, to, written); footer = { raw: to, footer: written }; if (settings?.raw === from) settings.raw = to;
      }
      stale = false;
    } catch (error) {
      failure = ipcMessage(error);
      if (settings && await changedElsewhere(api.kittySettings(), settings.raw) || footer && await changedElsewhere(api.fieldSettings(), footer.raw)) { stale = true; failure = ''; }
    }
    finally { saving = false; update(); }
  }, true);
  modal.saveWith(save, false, button('undo', 'Discard unsaved Pi changes', () => { if (saving) return; failure = ''; fill(); if (stale) return reload(); }), reload);
  fill();
  if (select === JUDGE_MODEL) (judgeRow.disabled ? judgeOn : judgeRow).focus();
  void load();
}
function configureWindow(modal: Pane): void {
  let settings: WindowSettings | undefined, saving = false, failure = '';
  // One setting: Remember last, or fixed values that fill from the current window when first chosen.
  const group = (heading: string, title: string, name: string, fields: [label: string, key: string, min: number][], hint: string[] = []) => {
    const choice = segmented(heading, name, [['', 'Remember last'], ['fixed', 'Fixed']]), [remember, fixed] = choice.inputs;
    const values = el('div', undefined, 'window-fields');
    const inputs = fields.map(([text, key, min]) => {
      const input = el('input'); input.type = 'number'; input.step = '1'; input.min = String(min); input.max = '100000'; input.dataset.key = key;
      const label = el('label'); label.append(el('span', text), input); values.append(label); return input;
    });
    const row = settingRow(title, choice.box, values, ...hint);
    // Empty fixed values start from the window's current bounds, not those at opening.
    const fill = (current: WindowSettings['current']) => { if (fixed.checked) for (const input of inputs) if (!input.value) input.value = String(current[input.dataset.key as keyof WindowSettings['current']]); update(); modal.edited(true); };
    for (const input of choice.inputs) input.addEventListener('change', () => {
      update(); modal.edited(true);
      if (fixed.checked && inputs.some(input => !input.value)) void api.windowSettings().then(fresh => fill(fresh.current), () => { if (settings) fill(settings.current); });
    });
    const value = () => fixed.checked ? Object.fromEntries(inputs.map(input => [input.dataset.key!, Number(input.value)])) : undefined;
    const load = (saved?: Record<string, number>) => { remember.checked = !saved; fixed.checked = !!saved; inputs.forEach(input => { input.value = saved ? String(saved[input.dataset.key!]) : ''; }); };
    return { row, values, remember, fixed, inputs, value, load, valid: () => !fixed.checked || inputs.every(input => input.value !== '' && input.checkValidity()) };
  };
  const position = group('Starting position', 'Position', 'window-position', [['X', 'x', -100000], ['Y', 'y', -100000]]);
  const size = group('Starting size', 'Size', 'window-size', [['Width', 'width', 280], ['Height', 'height', 120]],
    ['Kept on screen. Positions are desktop coordinates. Your window manager may still tile or move the window.']);
  const views = segmented<ImageView>('Open images in', 'image-view', [['window', 'Image window'], ['overlay', 'This window'], ['system', 'System viewer']]);
  const places = segmented<PinPlace>('Pinned tasks position', 'pin-place', [['above', 'Above tasks'], ['top', 'Top of window']]);
  for (const input of [...views.inputs, ...places.inputs]) input.addEventListener('change', () => { update(); modal.edited(true); });
  const sortNames: Record<ProgressSort, string> = { turn: 'By status', started: 'Last started first', changed: 'Last changed first', newest: 'Newest first', oldest: 'Oldest first' };
  const order = (text: string, sorts: readonly ProgressSort[]) => {
    const select = el('select'), label = el('label'); select.append(...sorts.map(sort => new Option(sortNames[sort], sort)));
    label.append(el('span', text), select); return { select, label };
  };
  const open = order('Not started', TASK_SORTS), progress = order('In progress', PROGRESS_SORTS), sortBox = el('div', undefined, 'window-fields');
  const lastStarted = progress.select.querySelector<HTMLOptionElement>('[value="started"]')!;
  sortBox.setAttribute('role', 'group'); sortBox.setAttribute('aria-label', 'Sort tasks'); sortBox.append(open.label, progress.label);
  const byTag = settingSwitch(), above = settingSwitch();
  for (const input of [open.select, progress.select, byTag, above]) input.addEventListener('change', () => { update(); modal.edited(true); });
  const orderChanged = () => open.select.value !== (state.taskSort ?? 'oldest') || progress.select.value !== progressSort() || byTag.checked !== (state.groupByTag === true);
  const aboveChanged = () => above.checked !== (state.tasksAboveList === true), listChanged = () => orderChanged() || aboveChanged();
  const fillList = () => { above.checked = state.tasksAboveList === true; fillOrder(); };
  const fillOrder = () => { open.select.value = state.taskSort ?? 'oldest'; progress.select.value = progressSort(); byTag.checked = state.groupByTag === true; };
  // The order is part of the saved state, so it needs no loaded or valid window settings.
  const saveOrder = async () => {
    const previous = [state.taskSort, state.progressSort, state.groupByTag] as const, chosen = open.select.value as TaskSort, started = progress.select.value as ProgressSort;
    // The defaults are not written.
    state.taskSort = chosen === 'oldest' ? undefined : chosen; state.progressSort = started === chosen ? undefined : started; state.groupByTag = byTag.checked || undefined;
    try { await persist(); } catch (error) { [state.taskSort, state.progressSort, state.groupByTag] = previous; throw error; }
    // The new order shows at once, from its first task.
    settleTasks(); for (const list of [kept, ordinary, pinned]) list.scrollTop = 0;
  };
  const saveAbove = async () => {
    const previous = state.tasksAboveList; state.tasksAboveList = above.checked || undefined;
    try { await persist(); } catch (error) { state.tasksAboveList = previous; throw error; }
    placeDock();
  };
  const placeHint = el('p', 'Where pinned tasks go when the list leaves empty space. With Editor at top, they always stay above the other tasks.', 'tag-hint');
  placeHint.id = 'pin-place-hint'; places.box.setAttribute('aria-describedby', placeHint.id);
  const same = (a?: Record<string, number>, b?: Record<string, number>) => a && b ? Object.keys(b).every(key => a[key] === b[key]) : !a && !b;
  const windowChanged = () => !!settings && (!position.valid() || !size.valid() || !same(position.value(), settings.startup.position) || !same(size.value(), settings.startup.size) || views.chosen() !== settings.imageView || places.chosen() !== settings.pinPlace);
  modal.panel.append(
    settingSection('Task list',
      settingRow('Sort tasks', sortBox, 'Pinned tasks are sorted like Not started. By status: in the order of Actions → Status, then the rest. Last changed counts edits, tag changes, starts, due reminders and agent updates.'),
      settingRow('Group by tag', byTag, 'Tags A to Z in every list, each tag sorted as above. Tasks without a tag come last.'),
      settingRow('Pinned tasks', places.box, placeHint),
      settingRow('Open tasks above the list', above, 'With at least 360 px free above the first task, an open task goes there and the list stays usable. Otherwise, and with Editor at top, it covers the list.')),
    settingSection('At startup', position.row, size.row),
    settingSection('Images', settingRow('Open images in', views.box, 'Click a picture in a task, or double-click it in an editor.')));
  const update = () => {
    // With Autosave, saving never disables what is being edited.
    const off = !settings || saving && !autosave() || readonly;
    // Fixed values show only when they apply.
    for (const group of [position, size]) { group.remember.disabled = group.fixed.disabled = off; group.values.hidden = !group.fixed.checked; group.inputs.forEach(input => { input.disabled = off; }); }
    for (const input of [...views.inputs, ...places.inputs]) input.disabled = off;
    for (const input of [open.select, progress.select, byTag, above]) input.disabled = readonly || saving && !autosave();
    lastStarted.disabled = !!active && !active.starts; lastStarted.title = lastStarted.disabled ? 'Needs a newer backend' : '';
    const problem = !settings ? '' : !position.valid() ? 'Not saved: a fixed position needs whole numbers for X and Y.'
      : !size.valid() ? 'Not saved: a fixed size needs a whole-number width of at least 280 and height of at least 120.' : '';
    modal.note(problem || failure || (settings ? '' : 'Loading…'), !!(problem || failure));
    save.disabled = readonly || saving || !listChanged() && (off || !!problem);
    modal.busy(saving);
    modal.dirty(listChanged() || windowChanged());
  };
  // What is saved: also what Discard returns to.
  const fill = () => {
    if (settings) { position.load(settings.startup.position); size.load(settings.startup.size); for (const input of views.inputs) input.checked = input.value === settings.imageView; for (const input of places.inputs) input.checked = input.value === settings.pinPlace; }
    update();
  };
  // After an autosave the inputs are kept: they hold what was saved, or newer edits.
  const load = (keep = false) => api.windowSettings().then(loaded => { settings = loaded; failure = ''; applyWindowSettings(loaded); if (keep) update(); else fill(); },
    error => { failure = `Could not load window settings: ${ipcMessage(error)}`; update(); });
  const save = button('save', 'Save window settings', async () => {
    if (saving || stopped()) return;
    // Inputs edited during an autosave keep their values, even if Autosave is turned off meanwhile.
    saving = true; failure = ''; update(); const quiet = autosave();
    try {
      if (orderChanged()) await saveOrder();
      if (aboveChanged()) await saveAbove();
      // Window settings may have finished loading during the order save.
      if (!settings) { await load(); return; }
      if (!windowChanged() || !position.valid() || !size.valid()) return;
      const startup: WindowStartup = {};
      const fixedPosition = position.value(), fixedSize = size.value();
      if (fixedPosition) startup.position = fixedPosition as WindowStartup['position'];
      if (fixedSize) startup.size = fixedSize as WindowStartup['size'];
      await api.saveWindowSettings(startup, views.chosen()!, places.chosen()!);
      await load(quiet || autosave());
    } catch (error) { failure = ipcMessage(error); }
    finally { saving = false; update(); }
  }, true);
  for (const input of [...position.inputs, ...size.inputs]) input.addEventListener('input', () => { update(); modal.edited(); });
  modal.saveWith(save, false, button('undo', 'Discard unsaved window changes', () => { if (!saving) { failure = ''; fillList(); fill(); } }));
  fillList(); void load();
}
function configureUsage(modal: Pane): void {
  let settings: UsageSettings | undefined, saving = false, failure = '';
  const claude = settingSwitch(), codex = settingSwitch(); claude.value = 'Claude'; codex.value = 'Codex';
  const providers = [claude, codex];
  const strips = segmented<LimitStrip>('Usage limit at the top of the window', 'limit-strip', [['always', 'Always'], ['red', 'When red'], ['never', 'Never']]);
  const parts = ([['pace', 'Pace'], ['safe', 'Safe pace'], ['forecast', 'Forecast and reset'], ['agents', 'Active agents'], ['models', 'Models']] as [LimitPart, string][]).map(([part, text]) => {
    const input = settingCheckbox(), label = el('label', undefined, 'setting-toggle'); input.value = part; label.append(input, el('span', text)); return { input, label };
  });
  const partBox = el('div', undefined, 'watcher-events'); partBox.setAttribute('role', 'group'); partBox.setAttribute('aria-label', 'Usage limit shows'); partBox.append(...parts.map(part => part.label));
  const partInputs = parts.map(part => part.input);
  const amount = (text: string, [min, max]: readonly [number, number]) => {
    const input = el('input'), label = el('label'); input.type = 'number'; input.step = '1'; input.min = String(min); input.max = String(max); input.required = true;
    label.append(el('span', text), input); return { input, label };
  };
  const modelCount = amount('Models named', LIMIT_RANGES.models), minutes = amount('Minutes counted', LIMIT_RANGES.minutes), amounts = [modelCount.input, minutes.input];
  const amountBox = el('div', undefined, 'window-fields'); amountBox.append(modelCount.label, minutes.label);
  const content = (): LimitContent => ({ show: partInputs.filter(input => input.checked).map(input => input.value as LimitPart), models: Number(modelCount.input.value), minutes: Number(minutes.input.value) });
  const contentValid = () => amounts.every(input => input.checkValidity());
  const stripHint = el('p', 'The shortest available limit for the provider selected in Usage. Red: the limit is reached or runs out before its reset.', 'tag-hint');
  stripHint.id = 'limit-strip-hint'; strips.box.setAttribute('aria-describedby', stripHint.id);
  const chosen = (): UsageSettings => ({ usageProviders: providers.filter(input => input.checked).map(input => input.value as UsageProvider), limitStrip: strips.chosen()!, limitContent: content() });
  const changed = () => !!settings && (!contentValid() || JSON.stringify(chosen()) !== JSON.stringify(settings));
  modal.panel.append(
    settingSection('Providers',
      settingRow('Claude', claude, 'Account limits and local activity, from pi-review and the Claude and Pi sessions on this computer.'),
      settingRow('Codex', codex, 'Account limits Codex reports to Pi, and local activity from Pi sessions. With neither on, nothing is read and the toolbar has no gauge.')),
    settingSection('Top of window',
      settingRow('Usage limit', strips.box, stripHint),
      settingRow('Usage limit shows', partBox, amountBox, 'Short-window pace, models and the agents\' shares count these last minutes, also on the Usage page. Active agents are those not idle now. Models, then agents, are left out where they do not fit.')));
  const inputs = [...providers, ...strips.inputs, ...partInputs];
  const update = () => {
    // With Autosave, saving never disables what is being edited.
    const off = !settings || saving && !autosave() || readonly;
    for (const input of [...inputs, ...amounts]) input.disabled = off;
    const problem = !settings || contentValid() ? '' : `Not saved: the usage limit names ${LIMIT_RANGES.models.join(' to ')} models and counts ${LIMIT_RANGES.minutes.join(' to ')} minutes.`;
    modal.note(problem || failure || (settings ? '' : 'Loading…'), !!(problem || failure));
    save.disabled = off || saving || !!problem || !changed();
    modal.busy(saving); modal.dirty(changed());
  };
  const fill = () => {
    if (settings) {
      const { usageProviders, limitStrip, limitContent } = settings;
      for (const input of providers) input.checked = usageProviders.includes(input.value as UsageProvider);
      for (const input of strips.inputs) input.checked = input.value === limitStrip;
      for (const input of partInputs) input.checked = limitContent.show.includes(input.value as LimitPart);
      modelCount.input.value = String(limitContent.models); minutes.input.value = String(limitContent.minutes);
    }
    update();
  };
  const save = button('save', 'Save usage settings', async () => {
    if (saving || stopped() || !changed() || !contentValid()) return;
    // Edits made during an autosave stay in the inputs.
    const next = chosen(); saving = true; failure = ''; update();
    try { await api.saveUsageSettings(next); settings = next; usage.configure(next); }
    catch (error) { failure = ipcMessage(error); }
    finally { saving = false; update(); }
  }, true);
  for (const input of inputs) input.addEventListener('change', () => { update(); modal.edited(true); });
  for (const input of amounts) input.addEventListener('input', () => { update(); modal.edited(); });
  modal.saveWith(save, false, button('undo', 'Discard unsaved usage changes', () => { if (!saving) { failure = ''; fill(); } }));
  update(); void api.usageSettings().then(loaded => { settings = loaded; fill(); }, error => { failure = `Could not load usage settings: ${ipcMessage(error)}`; update(); });
}
// Phone settings take effect without a separate Save step.
function configurePhone(modal: Pane): void {
  const toggle = settingSwitch(), shown = el('span', undefined, 'tag-hint'); toggle.setAttribute('aria-label', 'Allow a paired phone to connect');
  const live = settingSwitch(); live.setAttribute('aria-label', 'Allow live tasks');
  const liveHint = el('span', 'Turn on Allow connection first. ');
  const once = settingSwitch(); once.setAttribute('aria-label', 'Turn off after receiving');
  const code = el('div', undefined, 'phone-code'); code.setAttribute('role', 'img'); code.setAttribute('aria-label', 'Pairing QR code'); code.hidden = true;
  const address = el('span', undefined, 'data-path');
  // The one-transfer choice being saved; `state` keeps the saved one until then.
  let choice: boolean | undefined;
  let status: PhoneStatus | undefined, busy = false, problem = '';
  const apply = async (enabled: boolean, renew: boolean, sharing = false) => {
    if (busy || stopped()) return;
    busy = true; update();
    try {
      status = sharing ? await api.setLiveTasks(enabled) : await api.setPhoneLink(enabled, renew);
      seen = JSON.stringify([status, readonly]);
      problem = renew && !status.enabled ? 'The link turned off. The old code may still work. Turn on Allow connection and try New code again.' : status.problem ?? '';
    } catch (error) { problem = ipcMessage(error); }
    finally { busy = false; update(); }
  };
  const renew = labelled(button('refresh', 'New pairing code', () => confirmAction('Replace pairing code?',
    'This disconnects all paired phones and turns off Live tasks. Scan the new code on each phone to pair it again.',
    'Replace code', () => apply(true, true), { danger: true })), 'New code');
  const row = settingRow('Address', pathField(address)), pairing = settingRow('Pairing code', code, renew, 'Scan the code with Pinote on the phone. A new pairing code disconnects phones paired before.');
  row.classList.add('phone-address');
  const update = () => {
    renew.disabled = !status || busy || readonly; toggle.disabled = renew.disabled && !(status?.enabled && !busy);
    live.disabled = busy || !status?.listening || (readonly && !status.live);
    liveHint.hidden = status?.enabled !== false;
    once.disabled = readonly; once.checked = choice ?? !!state.phoneOnce;
    if (!busy) { toggle.checked = !!status?.enabled; live.checked = !!status?.live; }
    modal.note(problem, true);
    shown.textContent = status?.live ? 'On · stays available until switched off or Pinote quits' : status?.enabled ? `On · switches off after ${state.phoneOnce ? 'receiving tasks or ' : ''}10 minutes without a request from the phone` : 'Off';
    row.hidden = pairing.hidden = !status?.enabled;
    address.textContent = status?.listening ? status.hosts.map(host => `${host}:${status!.port}`).join(', ') || `Port ${status.port}` : 'Not listening';
    code.hidden = !status?.qr;
    if (status?.qr) {
      // A light quiet zone of four modules surrounds the code, as scanners expect.
      const size = status.qr.length + 8, svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'), path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      svg.setAttribute('viewBox', `0 0 ${size} ${size}`); svg.setAttribute('shape-rendering', 'crispEdges');
      path.setAttribute('fill', '#000');
      path.setAttribute('d', status.qr.flatMap((line, y) => [...line].map((module, x) => module === '1' ? `M${x + 4} ${y + 4}h1v1h-1z` : '')).join(''));
      svg.append(path); code.replaceChildren(svg);
    } else code.replaceChildren();
  };
  toggle.addEventListener('change', () => { void track(apply(toggle.checked, false)); });
  live.addEventListener('change', () => { void track(apply(live.checked, false, true)); });
  // One save at a time; a failed one shows the saved choice again.
  once.addEventListener('change', () => { void track((async () => {
    if (choice !== undefined) { update(); return; }
    choice = once.checked; problem = ''; update();
    try { await persist({ phoneOnce: choice }); }
    catch (error) { problem = ipcMessage(error); }
    finally { choice = undefined; update(); }
  })()); });
  const how = el('ul', undefined, 'settings-list');
  const access = el('li', 'Anyone on the local network with the pairing code can send and receive selected tasks and images, and see your tag and personal Pi prompt names (not folders or templates).');
  const liveAccess = el('p', 'Anyone with the pairing code can run Pi with your permissions in configured tag folders, read live output, send prompts and stop active turns. The link stays on without an idle timeout. Turning this off ends sharing, not Pi.', 'tag-hint');
  access.id = 'phone-access'; toggle.setAttribute('aria-describedby', access.id);
  liveAccess.prepend(liveHint);
  liveAccess.id = 'phone-live-access'; live.setAttribute('aria-describedby', liveAccess.id);
  how.append(access,
    el('li', 'Open Pinote on the phone to receive copies. Edits and deletions stay local.'),
    el('li', 'The link starts off. Send to Phone turns it on. The phone stays paired between sessions.'),
    el('li', 'Everything sent is encrypted with the pairing key; nothing is accepted or revealed without it.'));
  modal.panel.append(settingSection('Phone link', settingRow('Allow connection', toggle, shown),
    settingRow('Turn off after receiving', once, 'Each connection takes one transfer from the phone, then switches off. Live tasks keeps it on.'),
    settingRow('Live tasks', live, liveAccess), row, pairing), settingSection('How it works', how));
  // Reread with every refresh while the tab shows: the addresses in the code change with the network.
  let loading = false, seen = '';
  const load = () => {
    if (loading || busy || modal.panel.hidden) return;
    loading = true;
    void api.phoneLink().then(loaded => {
      const next = JSON.stringify([loaded, readonly]);
      if (busy || next === seen) return;
      seen = next; status = loaded; problem = loaded.problem ?? ''; update();
    }, error => { if (!status) { problem = `Could not load the phone link: ${ipcMessage(error)}`; update(); } }).finally(() => { loading = false; });
  };
  modal.update = load; update(); load();
  // Also by itself, until Settings closes: the link switches itself off whether or not the tasks refresh.
  const poll = setInterval(() => { if (modal.panel.isConnected) load(); else clearInterval(poll); }, 2000);
}
const formatBytes = (bytes: number) => {
  const units = ['B', 'kB', 'MB', 'GB']; let value = bytes, unit = 0;
  while (value >= 999.95 && unit < units.length - 1) { value /= 1000; unit++; }
  return unit ? `${value.toFixed(1)} ${units[unit]}` : `${bytes} B`;
};
/** `unsaved` hears whether a count that cannot be saved is on screen. */
function backupControls(unsaved: (value: boolean) => void) {
  const path = el('span', undefined, 'data-path');
  const open = button({ src: customIconUrl('external-link') }, 'Open backup folder', () => run('open'));
  const choose = button('folder', 'Choose backup folder', () => run('choose'));
  const reset = button('reset', 'Reset backup folder', () => run('reset'));
  const storage = el('p', 'Loading…', 'tag-hint');
  const status = el('p', '', 'warning'); status.setAttribute('role', 'status');
  const toggle = () => { const input = settingSwitch(); input.onchange = () => void run('save'); return input; };
  const auto = toggle(), cleanup = toggle();
  const valid = (input: HTMLInputElement) => whole(input.valueAsNumber, 1, 365);
  const count = (name: string) => {
    const input = el('input'); input.type = 'number'; input.min = '1'; input.max = '365'; input.required = true;
    input.setAttribute('aria-label', name); input.oninput = () => say(); input.onchange = () => { if (valid(input)) void run('save'); };
    return input;
  };
  const daily = count('Daily copies'), weekly = count('Weekly copies'), keep = el('div', undefined, 'backup-keep');
  keep.append(el('span', 'keep'), daily, el('span', 'daily'), weekly, el('span', 'weekly'));
  const actions = el('div', undefined, 'controls');
  const create = labelled(button({ src: customIconUrl('hard-drive-download') }, 'Back up now', () => run('create')), 'Back up now'), clean = labelled(button('trash', 'Clean up…', () => run('review')), 'Clean up…');
  create.classList.add('primary'); actions.append(create, clean);
  const refresh = button('refresh', 'Refresh backup statistics', () => run('stats')), UNREAD = 'Backups could not be read.';
  const section = settingSection('Backups', settingRow('Folder', pathField(path, open, choose, reset), storage),
    settingRow('Auto backup', auto, el('span', 'Daily when data changes')), settingRow('Automatic cleanup', cleanup, keep, 'Manual backups are always protected.'),
    settingRow('', actions), status);
  section.firstElementChild!.append(refresh);
  let busy = false, said = '', saved: import('./protocol.ts').BackupPolicy | undefined;
  // A wrong count stays on screen and is explained as it is typed; what is saved keeps the last valid one.
  const say = (text = said) => {
    said = text;
    const wrong = saved ? [daily, weekly].filter(input => !valid(input)) : [];
    for (const input of [daily, weekly]) input.setAttribute('aria-invalid', String(wrong.includes(input)));
    status.textContent = [text, ...wrong.map(input => `Not saved: ${input.ariaLabel} must be a whole number from 1 to 365.`)].filter(Boolean).join(' ');
    unsaved(!!wrong.length);
  };
  const run = async (action: import('./protocol.ts').BackupAction) => {
    if (busy) return;
    busy = true;
    for (const control of section.querySelectorAll('input, button')) control.setAttribute('disabled', '');
    try {
      const policy = { automatic: auto.checked, cleanup: cleanup.checked, daily: saved && !valid(daily) ? saved.daily : daily.valueAsNumber, weekly: saved && !valid(weekly) ? saved.weekly : weekly.valueAsNumber };
      if (action === 'create' && statePending) await persist();
      const info = await api.backups(action, policy);
      const { settings } = info, entries = info.entries ?? [], time = (item: typeof entries[number]) => new Date(item.time).toLocaleString();
      path.textContent = path.title = info.folder;
      auto.checked = settings.automatic; cleanup.checked = settings.cleanup;
      if (!saved || valid(daily)) daily.value = String(settings.daily);
      if (!saved || valid(weekly)) weekly.value = String(settings.weekly);
      saved = settings;
      for (const control of [open, choose, create, clean, auto, cleanup]) control.disabled = readonly;
      reset.disabled = readonly || !settings.folder;
      daily.disabled = weekly.disabled = readonly;
      storage.classList.toggle('warning', !info.entries);
      storage.textContent = !info.entries ? UNREAD : `${entries.length} backup${entries.length === 1 ? '' : 's'} · ${formatBytes(entries.reduce((n, item) => n + item.bytes, 0))}`
        + (entries.length ? ` · latest ${time(entries[0])} · oldest ${time(entries.at(-1)!)}` : '');
      say(info.error ?? '');
      if (info.remove && section.isConnected && !closing) {
        const dialog = layer('Clean up backups'), remove = new Set(info.remove);
        const list = el('div', undefined, 'backup-list');
        let bytes = 0;
        for (const item of entries) {
          const deleting = remove.has(item.name);
          if (deleting) bytes += item.bytes;
          const row = el('p', (deleting ? 'Delete' : item.manual ? 'Manual' : 'Keep  ') + ' · ' + time(item) + ' · ' + formatBytes(item.bytes));
          row.title = item.name; if (deleting) row.className = 'warning';
          list.append(row);
        }
        dialog.panel.append(el('p', `Keep ${settings.daily} daily and ${settings.weekly} weekly. Manual backups are protected.`),
          el('p', remove.size ? `Delete ${remove.size} · Free ${formatBytes(bytes)} · ${entries.length - remove.size} remaining` : 'No backups to delete.'), list);
        const bar = controls(dialog.panel);
        bar.append(textButton(remove.size ? 'Cancel' : 'Close', dialog.close));
        if (remove.size) bar.append(textButton('Delete…', () => { dialog.close(); return run('cleanup'); }));
      }
    } catch (error) {
      if (!saved) { storage.textContent = UNREAD; storage.classList.add('warning'); }
      say(ipcMessage(error));
      if (action !== 'stats') {
        busy = false; await run('stats'); say(ipcMessage(error));
      }
    } finally { busy = false; refresh.disabled = false; }
  };
  void run('stats');
  return section;
}
// Changes on Data are saved immediately; only a backup count that cannot be saved leaves the tab dirty.
function configureData(modal: Pane): void {
  const folder = el('span', undefined, 'data-path');
  let saving = false;
  const setFolder = async (next: string | undefined) => {
    const previous = state.exportFolder; state.exportFolder = next; saving = true; draw();
    try { await persist(); } catch (error) { state.exportFolder = previous; throw error; } finally { saving = false; draw(); }
  };
  const choose = button('folder', 'Choose default export folder', async () => { const chosen = await api.chooseFolder(); if (chosen !== null) await setFolder(chosen); });
  const clear = button('close', 'Clear default export folder', () => setFolder(undefined));
  const draw = () => {
    folder.textContent = state.exportFolder ?? 'Documents folder'; folder.title = state.exportFolder ?? '';
    choose.disabled = readonly || saving || !stateLoaded; clear.disabled = choose.disabled || state.exportFolder === undefined;
  };
  draw(); modal.update = draw;
  const database = settingSection('Database'), files = settingSection('Other files');
  const load = () => { modal.note('Loading…'); return api.dataStats().then(stats => {
    const short = (path: string) => path === stats.home || path.startsWith(`${stats.home}/`) ? `~${path.slice(stats.home.length)}` : path;
    const label = (text: string) => el('span', text, 'data-label'), value = (text: string) => el('span', text, 'data-value');
    const path = (full: string) => { const box = el('span', short(full), 'data-path'); box.title = full; return box; };
    const size = (bytes: number | null) => el('span', bytes === null ? 'missing' : formatBytes(bytes), 'data-size');
    // Lines break only between counts, after a separator.
    const counts = Object.entries({ active: stats.tasks.active, 'in progress': stats.tasks.in_progress, scheduled: stats.tasks.scheduled, done: stats.tasks.done, removed: stats.tasks.removed }), tasks = value('');
    tasks.append(...counts.flatMap(([name, count], index) => [...index ? [' '] : [], el('span', `${count} ${name}${index < counts.length - 1 ? ' ·' : ''}`)]));
    const numbers = el('div', undefined, 'data-grid');
    numbers.append(label('Size'), value(formatBytes(stats.database.bytes)), label('Tasks'), tasks, label('Images'), value(`${stats.images.count} · ${formatBytes(stats.images.bytes)}`),
      ...(stats.files ? [label('Markdown files'), value(`${stats.files.count} · ${formatBytes(stats.files.bytes)}`)] : []),
      label('History'), value(`${stats.events} events`), label('Modified'), value(new Date(stats.database.modified).toLocaleString()));
    database.replaceChildren(database.firstElementChild!, settingRow('File', pathField(path(stats.database.path),
      button('copy', 'Copy database path', () => api.copy(stats.database.path)), button('folder', 'Show database in folder', () => api.showDataFile('database')))), numbers);
    files.replaceChildren(files.firstElementChild!,
      settingRow('Settings', pathField(path(stats.settings.path), size(stats.settings.bytes), button('folder', 'Show settings file in folder', () => api.showDataFile('settings')))),
      settingRow('Log', pathField(path(stats.log.path), size(stats.log.bytes), button('folder', 'Show log in folder', () => api.showDataFile('log')))));
    modal.note('');
  }, error => modal.note(`Could not load data: ${ipcMessage(error)}`, true)); };
  database.firstElementChild!.append(button('refresh', 'Refresh database statistics', load));
  modal.panel.append(settingSection('Export', settingRow('Folder', pathField(folder, choose, clear))), backupControls(modal.dirty), database, files);
  void load();
}
function dueLabel(task: Task): string {
  const date = task.reminder_due_at ?? task.remind_at;
  if (!date) return '';
  const ms = Date.now() - Date.parse(date);
  const hours = Math.floor(Math.abs(ms) / 3600000);
  return `${ms >= 0 ? 'Due' : 'Reminder in'} ${hours ? `${hours} hour${hours === 1 ? '' : 's'}` : 'less than an hour'}${ms >= 0 ? ' ago' : ''} — ${new Date(date).toLocaleString()}`;
}
function iconOnly(label: HTMLElement): void {
  label.classList.add('icon-only');
  label.setAttribute('role', 'img'); label.setAttribute('aria-label', label.title);
}
/** A text with its icon, as `style` shows them. What it leaves out stays in the tooltip, `title`, and so in the accessible name. */
function styledItem<T extends HTMLElement>(node: T, icon: IconSource, text: string, style: TaskRowStyle, title = node.title): T {
  node.title = title;
  if (style !== 'text') node.append(iconImage(icon));
  if (style !== 'icon') node.append(el('span', text, style === 'both' ? 'spare' : undefined)); else iconOnly(node);
  return node;
}
function rowStyle(preferences: { styles?: Partial<Record<string, TaskRowStyle>> }, id: TaskRowElementId | ArchiveItemId, fields = rowFields): TaskRowStyle {
  const field = isLayoutField(id) ? fields.get(id) : undefined;
  return preferences.styles?.[id] ?? (!isLayoutField(id) ? defaultStyle(id) : field && fieldIconUrl(field) && field.taskListIcon ? 'both' : 'text');
}
/** A field without an icon of its own gets one where a row's style asks for it. */
const fieldIcon = (field: { name: string; icon?: string }): { src: string } => ({ src: fieldIconUrl(field) ?? (field.name === 'PRs' ? customIconUrl('git-pull-request') : iconUrl('list')) });
function fieldImage(field: { name: string; icon?: string }): HTMLImageElement {
  const image = iconImage(fieldIcon(field)); image.className = 'field-icon'; image.setAttribute('aria-hidden', 'true'); return image;
}
/** Whether rows with these settings show a row item or an action's button. */
const rowShows = (preferences: TaskActionPreferences, id: TaskRowElementId) => isRowItem(id) ? id === 'task-text' || showsRowItem(preferences, id, isLayoutField(id) && !!rowFields.get(id)?.taskList) : preferences.row.includes(id);
/** Every linked PR once, from PRs and the older PR field. */
const linkedPRs = (task: Task) => [...new Map(['PRs', 'PR'].flatMap(name => watcherPullRequests(fieldText(task.agent_notes[name] ?? ''))).map(pr => [pr.url, pr])).values()];
// The most urgent one colors the row. Without a state, no watcher has checked the PR.
const PR_URGENCY = [['failed', 'error'], ['conflict', 'error'], ['pending', 'warning'], ['draft', 'warning'], ['checking mergeability', 'warning'], [undefined, 'muted'], ['error', 'muted'], ['stale', 'muted'], ['passing', 'success'], ['merged', 'accent']] as const;
/** How many linked PRs pass or are merged. Closed ones do not count. */
function prRowLabel(prs: { name: string; state?: string }[], field: FieldDefinition, style: TaskRowStyle): HTMLElement {
  const open = prs.filter(pr => pr.state !== 'closed'), good = open.filter(pr => pr.state === 'passing' || pr.state === 'merged').length;
  const label = el('span', undefined, 'task-field pr-status');
  label.dataset.color = PR_URGENCY.find(([state]) => open.some(pr => pr.state === state))?.[1] ?? 'muted';
  if (style !== 'text') { const icon = el('span', undefined, 'field-icon'); icon.style.setProperty('--pr-icon', `url(${fieldIcon(field).src})`); label.append(icon); }
  if (style !== 'icon') label.append(open.length ? `${good}/${open.length}` : 'closed');
  const stateText = (state?: string) => !state ? 'Not checked' : state === 'error' ? 'Unavailable' : state[0]!.toUpperCase() + state.slice(1) + (state === 'closed' && open.length ? ', not counted' : '');
  label.title = [open.length ? `PRs: ${good} of ${open.length} passing or merged` : 'PRs: closed', ...prs.map(pr => `${pr.name} ${stateText(pr.state)}`)].join('\n');
  // The color says more than the count.
  label.setAttribute('role', 'img'); label.setAttribute('aria-label', label.title);
  label.classList.toggle('small', field.taskListSmall !== false); label.classList.toggle('icon-only', style === 'icon');
  return label;
}
function taskRowLabel(task: Task, id: LayoutFieldId | 'task-tag', preferences: { styles?: Partial<Record<string, TaskRowStyle>> }, sample = false, fields = rowFields): HTMLElement | undefined {
  const style = rowStyle(preferences, id, fields);
  if (id === 'task-tag') return task.tag ? tagBadge(task.tag, style) : undefined;
  const field = fields.get(id);
  if (!field) return;
  // The Archive shows the links themselves: watchers follow only open tasks.
  if (field.name === 'PRs' && fields === rowFields) {
    const states = prStates.get(task.id), prs = sample ? ['app#12', 'app#13'].map(name => ({ name, state: 'passing' }))
      : linkedPRs(task).map(({ url, number }) => ({ name: `${new URL(url).pathname.split('/').at(-3)}#${number}`, state: states?.[url] }));
    if (prs.length) return prRowLabel(prs, field, style);
  }
  const raw = Object.hasOwn(task.agent_notes, field.name) ? fieldText(task.agent_notes[field.name]) : '';
  if (!sample && !raw.trim()) return;
  const value = sample ? field.name : raw;
  const label = el('span', style === 'icon' ? undefined : value, 'task-field');
  label.title = `${field.name}: ${value}`;
  if (field.taskListSmall !== false) label.classList.add('small');
  if (style !== 'text') label.prepend(fieldImage(field));
  if (style === 'icon') iconOnly(label);
  return label;
}
/** What the judge found finished in a task, which waits for your review. */
function judgedComplete({ id }: Pick<Task, 'id'>): FinishedByAgent | undefined { return active?.finishedTasks?.[id]; }
/** Ticks of suggested follow-ups changed here: until a list read since has them, and by task, whether all of them were saved. */
const tickChoices = new Map<number, { ticked: boolean }>(), tickSaves = new Map<number, Promise<boolean>>();
/** The run behind a verdict the user asked for with Judge off or for a READ ONLY task: Pinote does nothing about it. */
function advisedRun(task: Pick<Task, 'id'>): string | undefined { return judgedComplete(task) ? undefined : active?.advised?.[task.id]; }
/** What the judge suggests to create once such a task is done. */
function followUps(task: Pick<Task, 'id'>): FollowUp[] { return ((judgedComplete(task) || advisedRun(task)) && active?.suggested?.[task.id] || []).map(item => ({ ...item, files: active?.suggestedFiles?.[item.id], ...tickChoices.get(item.id) })); }
/** Completing a started task, with the tasks that creates. */
function doneLabel(task: Pick<Task, 'id'>): string {
  const count = followUps(task).filter(({ ticked }) => ticked).length;
  return (judgedComplete(task) ? 'Accept & mark Done' : 'Complete') + (count ? ` + ${count} task${count === 1 ? '' : 's'}` : '');
}
type ShownStatus = Situated & { status: TaskStatus };
let listedStatuses: { saved?: TaskStatus[]; list: TaskStatus[] } | undefined;
/** The statuses as set in Settings → Actions → Status, in their order there. */
function statusList(): readonly TaskStatus[] {
  if (!listedStatuses || listedStatuses.saved !== state.statuses) listedStatuses = { saved: state.statuses, list: taskStatuses(state.statuses) };
  return listedStatuses.list;
}
/** Who is next on a task: the only mark for that in its row and on its page. */
function statusOf(task: Task): ShownStatus | undefined {
  if (!isProgress(task)) return;
  const run = active?.taskRuns?.[task.id], complete = !!judgedComplete(task);
  const facts: StatusFacts = { complete, advised: !!advisedRun(task), outlook: outlooks?.get(task.id), ...(run?.running.length && { running: Math.min(...run.running) }), finished: run?.finished ?? undefined,
    verdict: active?.verdicts?.[task.id], alert: watcherAlerts.get(task.id), closed: !!active?.lostSessions?.[task.id], open: active?.openTasks?.includes(task.id), asked: openQuestion(task)?.session };
  const found = situationOf(facts); if (!found) return;
  const status = statusFor(found.situation, statusList());
  return { ...found, status, opens: opensFor(found, status, facts) };
}
/** Why a task has its status, in words that follow the status name. */
function statusReason(task: Task, { situation }: Situated): string {
  const alert = watcherAlerts.get(task.id), outlook = outlooks?.get(task.id);
  switch (situation) {
        case 'fix': if (alert!.session?.state === 'working') return 'the alert session and its own agent both work on it, stop one in Kitty'; // Falls through.
    case 'asks': case 'fixing': return alertLook(alert!).text;
    case 'needs-you': return !outlook?.left ? 'the judge leaves it to you' : active?.verdicts?.[task.id]?.verdict === 'needs_user' ? outlook.left : `Pinote does not act on the verdict: ${outlook.left}`;
    case 'closed': return active!.liveSessions?.includes(active!.lostSessions![task.id]) ? 'its Pi session is open without this task' : 'its Pi session is closed';
    case 'stopped': return 'its agent stopped';
    case 'complete': return 'the judge found it finished';
    case 'ci': return (outlook!.checks === 'running' ? 'the checks of its PRs run' : 'its PRs are checked next') + (outlook!.reads ? ', then the judge reads it' : '');
    case 'judging': case 'judge-next': case 'judge': return outlook!.next!.why + (outlook!.next!.until ? `, until ${new Date(outlook!.next!.until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : '');
    case 'fix-queued': return alert ? alertLook(alert).text : 'the alert session reported a fix, and the next check tells if it worked';
    case 'works': return 'its agent works on it';
  }
}
/** The same in a word or two, for {reason} in the text of a status. */
function shortReason(task: Task, { situation }: Situated): string {
  const verdict = active?.verdicts?.[task.id];
  return situation === 'judge' && verdict?.verdict === 'send_back' && !verdict.outdated ? 'send back' : SITUATIONS[situation].reason;
}
/** What a task the judge found finished still needs, if anything. It changes with the state of its PRs. */
function finishedNeeds(task: Task): string | undefined {
  if (advisedRun(task)) return; // Nothing else was asked for.
  const states = prStates.get(task.id), left = outlooks?.get(task.id)?.left, open = linkedPRs(task).filter(({ url }) => states?.[url] !== 'merged');
  if (left !== OLDER_PI && open.length && !open.some(({ url }) => states?.[url] === 'closed')) return `Waits until you merge ${open.map(({ number }) => `#${number}`).join(', ')}`;
  return left && left[0]!.toUpperCase() + left.slice(1);
}
/** Why a task needs the user, for the line below its title. Nothing where there is no more to say than its status does. */
function neededFor(task: Task, found: Situated): string | undefined {
  const { situation } = found, alert = watcherAlerts.get(task.id), outlook = outlooks?.get(task.id), verdict = active?.verdicts?.[task.id], sentence = (text: string) => text[0]!.toUpperCase() + text.slice(1);
  if (!SITUATIONS[situation].yours) return;
  if (situation === 'asks') return [sentence(statusReason(task, found)), alert?.session?.note].filter(Boolean).join(': ');
  if (situation === 'complete') return judgedComplete(task)?.reason;
  if (situation === 'fix' && alert!.session?.state === 'working') return sentence(statusReason(task, found));
  if (alert && situation !== 'needs-you') return alert.messages.join(' · ');
  if (verdict && !verdict.outdated) {
    if (verdict.verdict !== 'finished') return verdict.reason;
    return `Finished. ${finishedNeeds(task) ?? verdict.reason}`;
  }
  return situation === 'closed' ? sentence(statusReason(task, found)) : outlook?.gaveUp && 'The judge failed too often, and gave up';
}
/** Whether the text of a status in the row has the reason already. The line is then hidden, unless a narrow window leaves that text out. */
const saysReason = (status: TaskStatus, preferences: TaskActionPreferences) => !status.hidden && rowShows(preferences, 'status') && rowStyle(preferences, 'status') !== 'icon' && status.text.includes('{reason}');
/** Draws that line, or takes it away. Like the status it changes without a new row, which would close an open action menu. */
function drawReason(row: HTMLElement, task: Task, found: ShownStatus | undefined, preferences: TaskActionPreferences): void {
  const title = row.querySelector<HTMLElement>('.task-title')!, shown = title.querySelector<HTMLElement>('.task-reason');
  const text = found && taskActionState(task) === 'in_progress' && rowShows(preferences, ROW_REASON) && neededFor(task, found)?.replace(/\s+/g, ' ').trim();
  if (!text) { shown?.remove(); return; }
  const line = shown ?? title.appendChild(el('span', undefined, 'task-reason')); line.dataset.rowElement = ROW_REASON; line.classList.toggle('in-status', saysReason(found!.status, preferences));
  if (line.textContent !== text) line.textContent = line.title = text;
}
const opensText: Record<Opens, string> = { page: 'opens the task page', alert: 'opens the alert menu', session: 'goes to the alert session', resume: 'resumes its Pi session in Kitty', kitty: 'goes to its Kitty tab' };
/** The status and its reason, then what else is true of the task. */
function statusTip(task: Task, found: ShownStatus): string {
  const { situation, since, status } = found, alert = watcherAlerts.get(task.id), outlook = outlooks?.get(task.id), judged = judgedComplete(task), suggested = followUps(task), ticked = suggested.filter(({ ticked }) => ticked).length, verdict = active?.verdicts?.[task.id], told = ['asks', 'fix', 'fixing', 'fix-queued'].includes(situation);
  return [`${status.name}${since === undefined ? '' : ` for ${shortSpan(Date.now() - since)}`}: ${statusReason(task, found)}`,
    judged ? `Judge: ${verdictLabels.finished}. ${judged.reason}` : verdict && !verdict.outdated && `Judge: ${verdictLabels[verdict.verdict]}. ${verdict.reason}`,
    suggested.length > 0 && `Suggested follow-ups: ${ticked ? `${ticked} of ${suggested.length} created when you ${judged ? 'accept' : 'complete it'}` : `${suggested.length}, none ticked`}`,
    alert && alert.messages.join('\n') + (told ? '' : ` — ${alertLook(alert).text}`),
    situation !== 'ci' && outlook?.checks === 'running' && 'The checks of its PRs run',
    outlook?.touched && outlook.left === undefined && 'You typed or sent something since its agent stopped',
    outlook?.gaveUp && 'The judge failed too often, and gave up',
    situation !== 'closed' && !judged && active?.lostSessions?.[task.id] && !active.liveSessions?.includes(active.lostSessions[task.id]) && 'Its Pi session is closed'].filter(Boolean).join('\n');
}
/** What the status on the task page opens: only a closed session, as nothing else there does. The page has the rest. */
const pageOpens = (found?: ShownStatus): Opens | undefined => found?.situation === 'closed' ? 'resume' : undefined;
async function openStatus(task: Task, onPage = false): Promise<void> {
  const found = statusOf(task);
  switch (onPage ? pageOpens(found) : found?.opens) {
    case 'page': return openReview(task, '[data-row-element="status"]');
    case 'alert': return alertMenu(task);
    case 'session': return openAlertSession();
    case 'resume': api.logUse('action', 'resume'); return resumeSession(task, openQuestion(task)?.resume ?? active?.lostSessions?.[task.id]);
    case 'kitty': {
      const asked = openQuestion(task), run = asked?.session === 'open' ? asked.run : undefined;
      // A Pi outside Kitty has the task, or it was just closed. The page can take the answer then.
      if (!await (run === undefined ? goToKitty(task.id) : goToAsking(task.id, run)) && !closing && (run !== undefined || statusClick(found!.status) === 'kitty')) openReview(task, '[data-row-element="status"]');
    }
  }
}
/** The icon and colour of a status. */
function dressStatus(node: HTMLElement, { icon, color }: Pick<TaskStatus, 'icon' | 'color'>): void { node.dataset.ink = statusInk(color); node.style.setProperty('--agent-icon', `url("${customIconUrl(icon)}")`); }
function statusBadge(status: TaskStatus, style: TaskRowStyle, run?: () => unknown, disabled = false): HTMLElement {
  const badge = run ? button(null, '', run, disabled) : el('span');
  badge.classList.add('agent-status', 'task-status'); badge.dataset.status = status.id; badge.dataset.look = style; dressStatus(badge, status); if (!run) badge.setAttribute('role', 'img');
  return badge;
}
/** Its text and tooltip move on without a new row, which would close an open action menu. */
function drawStatus(badge: HTMLElement, task: Task, found: ShownStatus, opens: Opens | undefined = found.opens): void {
  const title = statusTip(task, found) + (badge instanceof HTMLButtonElement && opens ? `\nClick: ${opensText[opens]}` : '');
  if (badge.title !== title) { badge.title = title; badge.setAttribute('aria-label', `Task ${task.id}: ${title.replaceAll('\n', '. ')}`); }
  drawStatusText(badge, found, shortReason(task, found));
}
/** A status where you have nothing to do gives up its words to a full row, and one with a time to a narrow window. */
function drawStatusText(badge: HTMLElement, { status, situation, since }: Pick<ShownStatus, 'status' | 'situation' | 'since'>, reason: string): void {
  const style = badge.dataset.look as TaskRowStyle, { before, open, time, close, after } = statusText(style === 'icon' ? { name: '', text: '' } : status, reason, since === undefined ? '' : shortSpan(Date.now() - since));
  const parts = [[before], time ? [open, time, close] : [], [after]].map(part => part.filter(Boolean)), texts = parts.map(part => part.join('')), shape = texts.map(text => text ? 1 : 0).join(''), yours = !!SITUATIONS[situation].yours;
  badge.classList.toggle('text-only', style === 'text' && texts.some(Boolean)); badge.classList.toggle('keeps-words', yours && !time);
  if (badge.dataset.parts !== shape) {
    badge.dataset.parts = shape;
    badge.replaceChildren(...texts.flatMap((text, index) => text ? [el('span', undefined, index === 1 ? 'status-time' : `status-words${style === 'both' && !yours ? ' spare' : ''}`)] : []));
  }
  const nodes = [...badge.children];
  texts.forEach((text, index) => {
    if (!text) return;
    const node = nodes.shift()!; if (node.textContent === text) return;
    if (index === 1) node.replaceChildren(...open ? [el('span', open, 'status-separator')] : [], time, ...close ? [el('span', close, 'status-separator')] : []); else node.textContent = text;
  });
}
/** The status of a sample row: its agent stopped. */
function drawSampleStatus(badge: HTMLElement, list: readonly TaskStatus[]): void {
  const situation: Situation = 'stopped', status = statusFor(situation, list);
  badge.dataset.status = status.id; dressStatus(badge, status); drawStatusText(badge, { status, situation, since: Date.now() - 12 * 60000 }, SITUATIONS[situation].reason);
  badge.title = status.name; badge.setAttribute('aria-label', status.name);
}
/** The robot of a task an agent created. */
function originBadge(task: Task, interactive: boolean, style: TaskRowStyle = 'both'): HTMLElement {
  const label = 'Agent origin', badge = interactive ? button(null, `${label}: task ${task.id}`, () => openReview(task, '[data-row-element="origin"]')) : el('span');
  if (interactive) badge.setAttribute('aria-haspopup', 'dialog');
  else { badge.title = label; badge.setAttribute('role', 'img'); badge.setAttribute('aria-label', label); }
  badge.classList.add('agent-status', 'origin'); badge.classList.toggle('text-only', style === 'text');
  if (style !== 'icon') badge.append(el('span', 'Agent'));
  return badge;
}

const verdictLabels: Record<TaskVerdict['verdict'], string> = { finished: 'Finished', send_back: 'Agent can go on', needs_user: 'Needs you' };
/** What the judge made of the agent's last stop. */
function verdictBadge({ verdict, reason, outdated }: TaskVerdict): HTMLElement {
  const badge = el('span', undefined, 'verdict ' + verdict);
  badge.classList.toggle('outdated', outdated);
  badge.title = `Judge${outdated ? ' (outdated)' : ''}: ${verdictLabels[verdict]}\n${reason}`;
  badge.setAttribute('role', 'img'); badge.setAttribute('aria-label', badge.title.replace('\n', '. '));
  return badge;
}
/** Whether Judge is on for a task, in words. */
function judgeOn(task: Task): string | undefined {
  const source = !marked.has(task.id) && !task.agent_status && judgeable(task) && judgeSource(state, task);
  return source ? `Judge: On${source === 'default' ? ' (default)' : ''}` : undefined;
}
/** A gavel, `off` with a line through it. `ask`: what a click changes, to ask for one check or to take that back. */
type JudgeMark = { look: 'planned' | 'off'; title: string; ask?: boolean };
/** Whether the judge will read what the agent does, or why not. Nothing once it reads it, has yet to, or gave a verdict that counts. */
function judgeMark(task: Task): JudgeMark | undefined {
  if (!state.judgeModel || state.judgeOff || marked.has(task.id) || task.agent_status || judgedComplete(task)) return;
  const run = active?.taskRuns?.[task.id], stopped = isProgress(task) && (outlooks ? outlooks.get(task.id)?.stopped : run?.running.length ? undefined : run?.finished);
  const { asked, gaveUp, missed, held, next } = outlooks?.get(task.id) ?? {}, verdict = active?.verdicts?.[task.id], plan = judgeOn(task), own = state.taskLaunch?.[task.id];
  const never = plan ? undefined : !judgeable(task) ? 'it is READ ONLY' : `Judge is off ${own?.created === task.created_at && own.options.launchJudge === null ? 'for it' : 'by default'}`;
  // Asked for, it is judged also if its agent is interrupted.
  if (!stopped && asked) return { look: 'planned', title: 'Will be judged once its agent stops, as you asked\nClick to cancel', ask: false };
  if (!stopped && plan) return { look: 'planned', title: plan };
  if (stopped && (next?.judge || asked && !gaveUp || !missed && verdict && !verdict.outdated && verdict.at >= stopped)) return;
  // A check that was asked for does not fail for what Judge is set to.
  const why = (asked ? undefined : never) ?? (gaveUp ? 'the judge failed 3 times' : missed && { changed: 'it changed since its verdict', interrupted: 'its agent was interrupted' }[missed]);
  return why ? { look: 'off', title: `${stopped ? 'Not judged' : 'Will not be judged'}: ${why}\nClick to judge it ${!stopped ? 'once its agent stops' : held ? 'once its PRs are green' : 'now'}${never ? ', for its verdict and follow-ups only' : ''}`, ask: true } : undefined;
}
function judgeBadge({ look, title, ask }: JudgeMark, style: TaskRowStyle = 'icon', task?: Task): HTMLElement {
  const badge = el('span', undefined, `verdict ${look}`), asks = task && ask !== undefined, item = asks ? button(null, title, () => judgeOnce(task, ask), readonly) : style === 'icon' ? badge : el('span');
  if (!asks) { item.title = title; item.setAttribute('role', 'img'); }
  item.setAttribute('aria-label', asks ? `Task ${task.id}: ${title.replace('\n', '. ')}` : title);
  if (item === badge) return item;
  item.classList.add('judge-mark', look);
  if (style !== 'text') item.append(badge);
  if (style !== 'icon') item.append(el('span', 'Judge', style === 'both' ? 'spare' : undefined));
  return item;
}
/** Asks for one check of a task, or takes that back. Its Judge setting stays. */
async function judgeOnce(task: Task, on: boolean): Promise<void> {
  api.logUse('action', 'judge-once');
  try { await api.judgeOnce(task.id, on); } catch (error) { report(ipcMessage(error)); return; }
  await readOutlooks(); renderTasks(); updateJudgeStrip();
  layers.find(l => l.kind === 'review' && l.taskId === task.id)?.update?.();
}
/** What the judge said last. `note` follows its verdict: what the task waits for, or that an answer was sent. */
function verdictLine(judged: TaskVerdict, task: number, note?: string): HTMLElement {
  const line = el('p', undefined, 'verdict-line'), { verdict, reason, outdated, model, thinking, usd, at } = judged, badge = verdictBadge(judged), text = el('span');
  badge.removeAttribute('title'); badge.removeAttribute('role'); badge.removeAttribute('aria-label'); badge.setAttribute('aria-hidden', 'true');
  text.append(el('strong', `Judge${outdated ? ' (outdated)' : ''}: ${verdictLabels[verdict]}. `), ...note ? [el('strong', note + '. ')] : [], reason);
  line.title = [model ? `${model} · ${thinking} thinking` : 'From the PR checks, without a model', usd === null ? '' : '$' + usd.toFixed(3), new Date(at).toLocaleString()].filter(Boolean).join(' · ');
  line.append(badge, text, showInJudgeLog({ task, at }));
  return line;
}
/** A watcher alert on the task page, and the way to its menu also while the status is about something else. */
function alertLine(alert: WatcherAlert, task: Task): HTMLElement {
  const line = el('p', undefined, 'verdict-line alerted'), text = el('span'), icon = iconImage({ src: 'icons/bot-alert.svg' }); icon.alt = '';
  text.append(el('strong', `${alert.messages.join('. ')}. `), alertLook(alert).long, ...alert.session?.note ? [' ', el('span', alert.session.note, 'alert-note')] : []);
  const open = button({ src: 'icons/lucide-bot.svg' }, 'Who fixes this alert', () => alertMenu(task)); open.setAttribute('aria-haspopup', 'dialog');
  line.append(icon, text, open); return line;
}

// Show the saved command, not a promise that Pi will run it. A one-line command is already the title.
function slashCommand(task: Task, style: TaskRowStyle): HTMLElement | undefined {
  const text = launchDescription(task.text), at = text.lastIndexOf('\n');
  if (at < 0 || text[at + 1] !== '/' || text.length - at - 1 > 4000) return;
  const line = text.slice(at + 1);
  if (/[\x00-\x08\x0a-\x1f\x7f-\x9f\p{Bidi_Control}\u2028\u2029]/u.test(line)) return;
  const [, name, args = ''] = /^\/([\p{L}\p{N}_-][\p{L}\p{N}\p{M}_.:-]*)(?: (.*))?$/u.exec(line.trimEnd()) ?? [];
  if (!name) return;
  const chip = el('span', undefined, 'command-chip');
  chip.title = line; chip.classList.toggle('text-only', style === 'text');
  if (style === 'icon') { chip.setAttribute('role', 'img'); chip.setAttribute('aria-label', line); }
  else {
    const text = el('span', name);
    if (args.trim()) text.append(el('span', ' ' + args.trim(), 'command-args'));
    chip.append(text);
  }
  return chip;
}
/** A row item that multi-select shows too, where it only informs. `live` ones can be clicked. */
function rowInfo(task: Task, id: TaskRowElementId, preferences: TaskActionPreferences, live: boolean, sample = false): HTMLElement | undefined {
  if (!rowShows(preferences, id)) return;
  const style = rowStyle(preferences, id);
  if (id === 'task-id') {
    const number = sample ? 1234 : task.id, node = styledItem(el('span', undefined, 'task-id'), taskIdIcon, style === 'text' ? `#${number}` : String(number), style, style === 'text' ? '' : `Task #${number}`);
    if (live && !unavailable(task, 'focus')) {
      node.title = style === 'text' ? 'Go to Kitty tab' : `#${number}: Go to Kitty tab`; node.tabIndex = 0;
      node.setAttribute('role', 'button'); node.setAttribute('aria-label', `Task ${task.id}: Go to Kitty tab`);
      node.addEventListener('click', () => void goToKitty(task.id));
      node.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); void goToKitty(task.id); } });
    }
    return node;
  }
  if (id === 'status') {
    if (sample) return statusBadge(statusList()[0], style); // The preview draws it as set in Settings.
    const found = statusOf(task);
    if (!found || found.status.hidden) return;
    const badge = statusBadge(found.status, style, live ? () => openStatus(task) : undefined, found.opens === 'resume' && actionBlocked(task, 'resume'));
    if (live && (found.opens === 'page' || found.opens === 'alert')) badge.setAttribute('aria-haspopup', 'dialog');
    if (live) badge.addEventListener('contextmenu', e => { e.preventDefault(); openTaskActions(task, badge); });
    drawStatus(badge, task, found); return badge;
  }
  if (id === 'origin') return sample || task.agent_origin && !judgedComplete(task) ? originBadge(task, live, style) : undefined;
  if (id === 'slash') return slashCommand(task, style);
  if (id === 'progress') {
    if (!task.tag) return;
    const node = el('span'); node.dataset.style = style; node.hidden = true;
    if (sample) drawProgress(node, task.tag, 2);
    return node;
  }
  if (id === 'task-tag' || isLayoutField(id)) return id === 'task-tag' && task.tag && live ? taskTagButton(task, task.tag, style) : taskRowLabel(task, id, preferences, sample);
}

/** The title with the search marked. When only the text below it matches, the matching line is shown under it. */
function foundTitle(task: Task, search = true): HTMLElement {
  const text = compactTitle(task.text), query = search ? findQuery : '', title = matched(text, query, 'task-title');
  if (!query || findFolded(text, query) || folded(task.tag ?? '').includes(query)) return title;
  const line = task.text.split('\n').slice(1).find(line => folded(line).includes(query));
  if (line) title.append(matched(line.trim(), query, 'task-match'));
  return title;
}
/** A row's button with the text of its style. Beside its icon, the text goes first where the row has no room. */
function withText(b: HTMLButtonElement, text: string, style: TaskRowStyle): HTMLButtonElement {
  if (style === 'icon') return b;
  if (style === 'text') b.querySelector('img')?.remove();
  b.append(el('span', text, style === 'both' ? 'spare' : undefined)); b.classList.add('with-text'); return b;
}
function taskContent(task: Task, preferences: TaskActionPreferences, sample = false): HTMLElement {
  const mark = marked.has(task.id);
  const title = foundTitle(task, !sample);
  title.title = [taskHover(task.text), dueLabel(task)].filter(Boolean).join('\n'); title.tabIndex = sample ? -1 : 0;
  // A click or Enter opens the task.
  const openTask = () => openReview(task, '.task-title');
  if (!sample) {
    title.setAttribute('role', 'button');
    title.setAttribute('aria-haspopup', 'dialog');
    title.addEventListener('contextmenu', e => { e.preventDefault(); openTaskActions(task, title); });
    title.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openTask(); }
      if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) { e.preventDefault(); openTaskActions(task, title); }
    });
    title.addEventListener('click', event => {
      if (nativeMenuOpen || closing) return;
      if (event.ctrlKey || event.metaKey) { selectionMode(true, task.id); return; }
      const selection = window.getSelection()?.toString();
      if (!selection) { openTask(); return; }
      // Dragging selects text. A click inside a selection may collapse it only after this event.
      setTimeout(() => {
        if (window.getSelection()?.toString() === selection) void api.copy(selection).catch(e => report(message(e)));
        else if (title.isConnected && window.getSelection()?.isCollapsed) openTask();
      }, 0);
    });
  }
  const content = el('div', undefined, 'task-content');
  const menuButton = (style: TaskRowStyle = 'icon') => withText(button(actionIcons.actions, `Actions for task ${task.id}`, event => { if (sample) return; if (taskActions?.task.id === task.id) closeTaskActions(); else openTaskActions(task, event.currentTarget as HTMLElement); }), 'Actions', style);
  for (const id of preferences.row) {
    const limited = customAction(id), style = rowStyle(preferences, id);
    if (!sample && limited && !actionForTag(limited, task.tag)) continue;
    let node: HTMLElement;
    if (id === 'task-text') node = title;
    else if (id === 'more-lines') {
      const count = rowShows(preferences, id) && hiddenCharacters(task.text, countIcon, style);
      if (!count) continue;
      node = count;
    }
    else if (id === 'preset') {
      if (!rowShows(preferences, id) || mark) continue;
      const look = sample ? { icon: ownLaunchIcon, label: '', name: 'Opus Max' } : launchLook(task);
      // It stands close to an icon right before it, but not to the count, which comes and goes without a new row.
      // Tasks on Default keep its place there, so titles line up.
      const before = (Array.from(content.children) as HTMLElement[]).findLast(item => item.dataset.rowElement)?.dataset.rowElement as TaskRowElementId | undefined;
      const beside = style === 'icon' && !!before && before !== 'task-text' && before !== 'progress' && rowStyle(preferences, before) === 'icon';
      if (!look) { if (beside) content.append(el('span', undefined, 'preset-gap')); continue; }
      node = withText(button(look.icon, `Task ${task.id}: Launch options · ${look.label}`, event => { if (!sample) return runTaskAction(task, 'launch', event); }, !sample && actionBlocked(task, 'launch')), look.name, style);
      node.setAttribute('aria-haspopup', 'dialog'); node.classList.add('preset'); node.classList.toggle('beside', beside);
    }
    else if (id === 'judge') {
      const plan: JudgeMark | undefined = sample ? { look: 'planned', title: 'Judge: On' } : judgeMark(task);
      if (!rowShows(preferences, id) || !plan) continue;
      node = judgeBadge(plan, style, sample ? undefined : task);
    }
    else if (id === 'actions') {
      if (!rowShows(preferences, id)) {
        const overflow = menuButton(); overflow.dataset.overflowMenu = ''; overflow.hidden = true; content.append(overflow); continue;
      }
      node = menuButton(style);
    }
    else if (isRowItem(id)) {
      const info = rowInfo(task, id, preferences, !sample, sample);
      if (!info) continue;
      node = info;
    }
    else {
      if (!sample && (unavailable(task, id) || !rowConditionMet(task, id, preferences))) continue;
      const action = taskAction(task, id);
      const label = id === 'preview' ? (unread(task) ? 'Unread agent update — click to view.' : 'Open task')
        : `Task ${task.id}: ${action.label}; right-click ${id === 'kitty' ? 'for launch options' : mark ? 'delete' : isProgress(task) ? 'reset' : 'mark for deletion'}`;
      const pinnedCheck = id === 'pin' && (sample ? preferences.when?.pin === 'active' : isPinned(task));
      const b = withText(button(id === 'preview' && unread(task) ? actionIcons.unread : pinnedCheck ? actionIcons.pinned : action.icon, label, event => { if (!sample) return runTaskAction(task, action.id, event); }, !sample && actionBlocked(task, action.id)),
        actionText((sample ? actionChoice(id, taskActionState(task)) : action).label), style);
      b.classList.add('row-action'); b.classList.toggle('pinned-check', pinnedCheck); if (id === 'launch') showOwnLaunch(b, taskLaunch(task)); if (runningActions.has(`${id}:${task.id}`)) b.classList.add('running');
      if (id !== 'preview') {
        b.classList.add('checkbox');
        if (!mark) b.classList.add(isProgress(task) ? 'in-progress-check' : 'empty-check');
        if (id === (isProgress(task) ? 'done' : 'start') && !mark) {
          b.setAttribute('role', 'checkbox'); b.setAttribute('aria-checked', isProgress(task) ? 'mixed' : 'false');
        }
        if (!sample) b.addEventListener('contextmenu', e => {
          e.preventDefault();
          if (id === 'kitty') { void track(kittyLaunchMenu(task)); return; }
          if (readonly || busyTasks.has(task.id)) return;
          api.logUse('action', mark ? 'archive' : isProgress(task) ? 'reset' : 'mark');
          if (mark) void track(transition(task, 'rm'));
          else if (isProgress(task)) void track(transition(task, 'reset'));
          else { marked.set(task.id, task.updated_at); renderTasks(); }
        });
      }
      if (id === 'schedule' && dueLabel(task)) b.title += `\n${dueLabel(task)}`;
      node = b;
    }
    node.dataset.rowElement = id;
    if (sample) node.tabIndex = -1;
    content.append(node);
  }
  return content;
}
/** The rows lined up last, with their moved items. */
const movedItems = new Map<HTMLElement, HTMLElement[]>();
/** What a row shows, as columns know it: a marked task has Cancel deletion mark where the others have Complete. */
const columnId = (node: HTMLElement) => node.matches('.preset-gap') ? 'preset' : node.matches('[data-overflow-menu]') ? 'actions' : node.dataset.rowElement === 'unmark' ? 'done' : node.dataset.rowElement;
/** What at least one started task shows before its title keeps its place in the others, so their titles begin in one column. What none of them shows takes no space. */
function lineUpTitles(): void {
  // A row that leaves keeps its places until it is gone.
  const lined = '.task-row.progress:not(.finished, .undoable, .completed, .leaving) > .task-content';
  for (const [content, nodes] of movedItems) if (content.matches(lined)) { content.classList.remove('lined'); for (const node of nodes) node.style.marginLeft = ''; }
  movedItems.clear();
  const contents = [...checklist.querySelectorAll<HTMLElement>(lined)].filter(content => content.getClientRects().length);
  // The place a preset would have is for the presets of the others.
  if (!contents.some(content => content.querySelector('.preset')?.getClientRects().length)) for (const content of contents) { const gap = content.querySelector<HTMLElement>('.preset-gap'); if (gap) gap.hidden = true; }
  if (contents.length < 2) return;
  for (const content of contents) content.classList.add('lined');
  // Marked tasks have a layout of their own. Where it has the same order, they share the columns too.
  const settings = actionSettings(), front = (state: TaskActionState) => { const { row } = settings[state]; return row.slice(0, row.indexOf('task-text')).filter(id => rowSupports(state, id)).map(id => id === 'unmark' ? 'done' : id); };
  const main = front('in_progress'), orders = new Map<string, TaskRowElementId[]>();
  for (const state of TASK_ACTION_STATES) { const own = front(state); orders.set(state, main.filter(id => own.includes(id)).join() === own.join() ? main : own); }
  type Column = { id: string; node: HTMLElement; left: number; margin: number };
  const rows = contents.map(content => {
    const title = content.querySelector<HTMLElement>(':scope > .task-title')!, start = content.getBoundingClientRect().left, items: Column[] = [];
    for (const node of content.children as HTMLCollectionOf<HTMLElement>) {
      const id = columnId(node);
      if (id && node.getClientRects().length) items.push({ id, node, left: node.getBoundingClientRect().left - start, margin: parseFloat(getComputedStyle(node).marginLeft) });
      if (node === title) break;
    }
    return { content, items, order: orders.get(content.parentElement!.dataset.state!) ?? main };
  });
  // From the left edge of an item to that of the next one.
  const begins = Math.max(...rows.map(({ items }) => items[0].left)), widths = new Map<TaskRowElementId[], Map<string, number>>();
  for (const { items, order } of rows) {
    const known = widths.get(order) ?? new Map<string, number>(); widths.set(order, known);
    items.slice(0, -1).forEach(({ id, left }, index) => known.set(id, Math.max(known.get(id) ?? 0, items[index + 1].left - left)));
  }
  const placeOf = (order: TaskRowElementId[], id: string) => order.slice(0, id === 'task-text' ? order.length : order.indexOf(id as TaskRowElementId)).reduce((sum, before) => sum + (widths.get(order)!.get(before) ?? 0), begins);
  const title = Math.max(...[...widths.keys()].map(order => placeOf(order, 'task-text')));
  for (const { content, items, order } of rows) {
    let moved = 0; const nodes: HTMLElement[] = [];
    for (const { id, node, left, margin } of items) {
      const more = (id === 'task-text' ? title : placeOf(order, id)) - left - moved;
      if (more < .05) continue;
      node.style.marginLeft = `${margin + more}px`; moved += more; nodes.push(node);
    }
    movedItems.set(content, nodes);
  }
}
// Keep required fields visible; overflowing actions remain available even when hidden in the menu.
function fitTaskRows(): void {
  const rows: { content: HTMLElement; row: HTMLElement; overflow: HTMLElement | null; items: HTMLElement[]; goes: HTMLElement[] }[] = [];
  for (const content of document.querySelectorAll<HTMLElement>('.task-content')) {
    if (!content.getClientRects().length) continue;
    const actions = Array.from(content.querySelectorAll<HTMLElement>('.row-action'));
    const labels = Array.from(content.querySelectorAll<HTMLElement>('.task-field'));
    const overflow = content.querySelector<HTMLElement>('[data-overflow-menu]');
    const command = content.querySelector<HTMLElement>('.command-chip');
    if (command) command.hidden = false;
    const args = command?.querySelector<HTMLElement>('.command-args');
    if (args) args.hidden = false;
    const characterCount = content.querySelector<HTMLElement>('.character-count');
    if (characterCount) characterCount.hidden = false;
    const taskId = content.querySelector<HTMLElement>('.task-id');
    if (taskId) taskId.hidden = false;
    const runTime = content.querySelector<HTMLElement>('.task-status:not(.text-only) .status-time');
    if (runTime) runTime.hidden = false;
    const origin = content.querySelector<HTMLElement>('.agent-status.origin');
    if (origin) origin.hidden = false;
    const preset = content.querySelector<HTMLElement>('.preset, .preset-gap'), spare = Array.from(content.querySelectorAll<HTMLElement>('.spare'));
    for (const item of [...actions, ...labels, ...spare, ...preset ? [preset] : []]) item.hidden = false;
    if (overflow) overflow.hidden = true;
    const title = content.querySelector<HTMLElement>('.task-title'); if (title) title.style.minWidth = '';
    const row = content.closest<HTMLElement>('.task-row')!;
    if (labels.length > 1 && !row.classList.contains('layout-preview')) {
      // Short values take only what they need; the rest share the original 32% limit.
      // Reserve the 2px gap and 4px margin between neighbouring labels.
      const widths = labels.filter(label => !label.classList.contains('icon-only')).map(label => label.scrollWidth).sort((a, b) => a - b);
      let remaining = content.clientWidth * .32 - 6 * (widths.length - 1);
      for (const [index, width] of widths.entries()) {
        const limit = remaining / (widths.length - index);
        if (width >= limit || index === widths.length - 1) {
          content.style.setProperty('--field-limit', `${Math.max(0, limit)}px`);
          break;
        }
        remaining -= width;
      }
    }
    // The command's arguments go first, so its name stays longer, then the text beside icons. The preset goes before any button does.
    // The pin of a pinned task tells it apart, so it goes last.
    const pin = actions.find(action => action.classList.contains('pinned-check')), [main, ...others] = actions.filter(action => action !== pin);
    // The count, command and number go before the main button, then the time beside the icon of the status.
    // Many icon-only fields can still crowd out the title and menu after every action moved. Origin, status and tag together still can at minimum width.
    const items = [args, ...spare.reverse(), preset, ...others.reverse(), characterCount, command, taskId, runTime, main, ...labels.reverse(), origin, pin].filter(item => !!item);
    rows.push({ content, row, overflow, items, goes: [...items] });
  }
  lineUpTitles();
  const full = (content: HTMLElement) => content.scrollWidth > content.clientWidth, lined = (one: typeof rows[number]) => movedItems.has(one.content);
  const hide = ({ overflow }: typeof rows[number], item: HTMLElement) => { item.hidden = true; if (overflow && item.classList.contains('row-action')) overflow.hidden = false; };
  const front = ({ content }: typeof rows[number]) => { const shown = [...content.children] as HTMLElement[]; return shown.slice(0, shown.findIndex(node => node.matches('.task-title'))); };
  const placeOf = (one: typeof rows[number], item: HTMLElement) => lined(one) ? front(one).find(node => node.contains(item)) : undefined;
  // Columns that change can fill a row that had room.
  let changed = true;
  /** Hides an item. What stands before the title goes in every row lined up with this one, and its column with it. */
  const drop = (one: typeof rows[number], item: HTMLElement) => {
    const { overflow } = one, opens = overflow?.hidden, place = placeOf(one, item); hide(one, item);
    if (place) {
      const part = item === place ? undefined : ['.command-args', '.status-time', '.spare'].find(part => item.matches(part));
      for (const other of rows) if (other !== one) for (const same of other.items) { const at = placeOf(other, same); if (at && columnId(at) === columnId(place) && (part ? same.matches(part) : same === at)) hide(other, same); }
    }
    // The Actions button that comes with the first hidden action may stand there too.
    else if (!opens || overflow!.hidden || !lined(one) || !front(one).includes(overflow!)) return;
    lineUpTitles(); changed = true;
  };
  while (changed) {
    changed = false;
    for (const one of rows) while (full(one.content)) {
      const item = one.goes.shift();
      if (item) { if (!item.hidden) drop(one, item); continue; }
      // Then what only the others show before their titles.
      const spared = lined(one) ? rows.flatMap(other => other.items.filter(item => item.getClientRects().length && placeOf(other, item)).map(item => [other, item] as const))[0] : undefined;
      if (!spared) break;
      drop(...spared);
    }
  }
  for (const { content, row } of rows) {
    // A row that still has no room shortens its title beyond the usual least width, and only then gives its places up, or its buttons would be cut off.
    if (movedItems.has(content) && full(content)) { content.querySelector<HTMLElement>('.task-title')!.style.minWidth = '12px'; if (full(content)) { content.classList.remove('lined'); for (const node of movedItems.get(content)!) node.style.marginLeft = ''; } }
    // Inset the separator to the task content, regardless of action order.
    const bounds = row.getBoundingClientRect();
    const fields = Array.from(content.querySelectorAll('.task-title, .badge, .tag-progress, .task-status, .command-chip:not([hidden]), .task-id:not([hidden]), .task-field:not([hidden])'), node => node.getBoundingClientRect());
    row.style.setProperty('--separator-left', `${Math.min(...fields.map(r => r.left)) - bounds.left - row.clientLeft}px`);
    row.style.setProperty('--separator-right', `${bounds.right - Math.max(...fields.map(r => r.right)) - row.clientLeft}px`);
    if (content.contains(document.activeElement) && (document.activeElement as HTMLElement).hidden) {
      content.querySelector<HTMLElement>('[data-row-element="actions"], [data-overflow-menu]')?.focus();
    }
  }
  taskActions?.syncOverflow();
  if (rowItemsBar) drawRowItems();
}
/** A bar that wraps drops the text beside its icons before its buttons move to another line. */
function fitBars(): void {
  for (const bar of document.querySelectorAll<HTMLElement>(':is(.bulk-bar, .archive-row > .aux-heading):has(.spare)')) {
    const spare = Array.from(bar.querySelectorAll<HTMLElement>('.spare')), wraps = () => { const end = bar.firstElementChild!.getBoundingClientRect().bottom; return Array.from(bar.children).some(item => item.getBoundingClientRect().top >= end); };
    if (!bar.getClientRects().length) continue;
    for (const text of spare) text.hidden = false;
    for (const text of spare.reverse()) { if (!wraps()) break; text.hidden = true; }
  }
}
window.addEventListener('resize', () => { fitTaskRows(); fitBars(); });
// Selection follows the displayed order (pinned tasks can be above the list,
// and hovering can temporarily freeze the order across refreshes).
const selectedTasks = new Set<number>();
let anchor: number | undefined;
const bulkBar = el('div', undefined, 'bulk-bar'), selectVisible = el('input'), countSelected = el('span');
let bulkBusy = false;
const linkIcon = { src: 'icons/link-play.svg' };
const bulkIcons: Record<BulkActionId, SlotIcon> = {
  link: slotted('bulk-link', linkIcon), edit: slotted('bulk-edit', 'edit'), later: slotted('bulk-later', laterIcon), done: slotted('bulk-done', 'done'),
  archive: slotted('bulk-archive', 'trash'), phone: slotted('bulk-phone', { src: customIconUrl('smartphone') }),
};
const bulkButtons = {
  link: button(bulkIcons.link, 'Link selected tasks', linkSelected),
  edit: button(bulkIcons.edit, 'Edit selected tasks', bulkEdit),
  later: button(bulkIcons.later, 'Move selected tasks to Later', moveSelectedToLater),
  done: button(bulkIcons.done, 'Complete selected tasks', () => transitionSelected('done')),
  archive: button(bulkIcons.archive, 'Delete selected tasks; started ones are marked as failed', () => transitionSelected('rm')),
  // A disconnected phone must not block shutdown: do not track the delivery promise.
  phone: button(bulkIcons.phone, 'Send to Phone', () => { void sendToPhone(); }),
};
for (const id of BULK_ACTIONS) bulkButtons[id].addEventListener('click', () => { if (!stopped()) api.logUse('action', `bulk-${id}`); });
const cancelSelection = button('close', 'Cancel selection', () => selectionMode(false));
const bulkLabel = (id: BulkActionId) => bulkButtons[id].title.replace(' selected tasks', '').replace(/;.*/, '');
function bulkNodes(settings: BulkActions, linking = false, node = (id: BulkActionId) => bulkButtons[id]): HTMLElement[] {
  return [selectVisible, countSelected, ...settings.order.filter(id => !settings.hidden.includes(id) || linking && id === 'link').map(id => {
    const b = node(id), style = bulkStyle(settings, id);
    b.replaceChildren(...style === 'text' ? [] : [iconImage(bulkIcons[id])], ...style === 'icon' ? [] : [el('span', bulkLabel(id), style === 'both' ? 'spare' : undefined)]);
    b.classList.toggle('labelled', style !== 'icon'); return b;
  }), cancelSelection];
}
function transitionSelected(action: 'done' | 'rm'): void {
  if (!active || readonly || !selectedTasks.size) return;
  const tasks = active.notes.filter(task => selectedTasks.has(task.id));
  const verb = action === 'done' ? 'Complete' : 'Delete';
  const modal = layer(`${verb} ${tasks.length} selected task${tasks.length === 1 ? '' : 's'}?`), close = modal.close;
  const status = el('p', `${action === 'rm' ? 'Started ones are marked as failed. All' : 'They'} move to the archive, where you can duplicate them.`);
  modal.panel.append(status);
  if (action === 'done') {
    const more = el('p'), plural = (count: number, name: string) => `${count} ${name}${count === 1 ? '' : 's'}`; status.after(more);
    modal.update = () => {
      const made = tasks.reduce((sum, task) => sum + followUps(task).filter(({ ticked }) => ticked).length, 0), closed = state.acceptClosesPi ? tasks.filter(task => judgedComplete(task)).reduce((sum, { id }) => sum + (active?.openTasks?.filter(open => open === id).length ?? 0), 0) : 0;
      const text = [made && `creates ${plural(made, 'follow-up task')}`, closed && `closes ${plural(closed, 'Pi session')}`].filter(Boolean).join(' and ');
      put(more, { hidden: !text, textContent: text && `This also ${text}.` });
    };
    modal.update();
  }
  modal.close = () => { if (!modal.panel.inert) close(); };
  dialogButtons(modal.panel, close, verb, async () => {
    modal.panel.inert = true;
    try {
      for (const [index, task] of tasks.entries()) {
        status.textContent = `${verb}: ${index + 1} of ${tasks.length}…`;
        if (!await changeState(task, action)) {
          notice.querySelector('span')?.prepend(`Stopped at task ${task.id}. Earlier changes kept. `);
          break;
        }
      }
    } finally { close(); selectionMode(false); await refresh(); }
  }, action === 'rm');
}
async function moveSelectedToLater(): Promise<void> {
  if (!active || readonly || !selectedTasks.size || bulkBusy) return;
  const tasks = active.notes.filter(t => selectedTasks.has(t.id));
  bulkBusy = true; syncSelection();
  try {
    if (!await setLater(tasks, true)) return;
    selectionMode(false);
    laterNotice(tasks);
  } finally { bulkBusy = false; syncSelection(); }
}
function linkSelected(): void {
  if (!active || readonly) return;
  if (selectedTasks.size > 1000) { report('Select at most 1,000 tasks to link.'); return; }
  const tasks = active.notes.filter(task => selectedTasks.has(task.id)), linked = tasks.find(task => chainOf(task.id));
  if (linked) report(`Not linked: “${compactTitle(linked.text)}” (#${linked.id}) is already in another chain. Leave it out, or unlink that chain first.`);
  else if (tasks.length > 1) editChain(tasks);
}
/** The steps of `chain`, or of a new one with `tasks`. Only Save and Unlink all change anything. */
function editChain(tasks: Task[], chain?: Chain): void {
  type Item = { id: number; title: string; state: string };
  const steps: Item[][] = chain ? chain.steps.map(step => step.map(({ id, title, state }) => ({ id, title: compactTitle(title), state })))
    : [...tasks].sort((a, b) => Number(isProgress(b)) - Number(isProgress(a)) || a.id - b.id).map(({ id, text, state }) => [{ id, title: compactTitle(text), state }]);
  const modal = layer(chain ? 'Linked tasks' : `Link ${tasks.length} tasks`, 'chain'), close = modal.close;
  const list = el('div', undefined, 'chain-steps scroll'), hint = el('span', undefined, 'tag-hint'), status = el('span', undefined, 'sr-only');
  status.setAttribute('aria-live', 'polite');
  let saving = false, dragging: Item | undefined;
  modal.close = () => { if (!saving) close(); };
  /** Moves a task into step `to`, or into a new step before it. */
  const move = (item: Item, to: number, fresh = false) => {
    const from = steps.findIndex(step => step.includes(item)), source = steps[from], target = steps[to];
    if (fresh ? source.length === 1 && (to === from || to === from + 1) : to === from) return;
    source.splice(source.indexOf(item), 1);
    if (fresh) steps.splice(to, 0, [item]); else target.push(item);
    if (!source.length) steps.splice(steps.indexOf(source), 1);
    draw();
    const step = steps.findIndex(step => step.includes(item));
    status.textContent = `${item.title}, step ${step + 1} of ${steps.length}`;
    const handle = list.querySelector<HTMLElement>(`[data-chain-task="${item.id}"] .action-drag`);
    handle?.focus({ preventScroll: true }); handle?.scrollIntoView({ block: 'nearest' });
  };
  const accept = (node: HTMLElement, to: number, fresh = false) => {
    node.addEventListener('dragover', event => {
      if (!dragging) return;
      event.preventDefault(); if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
      node.classList.add('drop');
    });
    node.addEventListener('dragleave', event => { if (!node.contains(event.relatedTarget as Node | null)) node.classList.remove('drop'); });
    node.addEventListener('drop', event => {
      if (!dragging) return;
      event.preventDefault(); node.classList.remove('drop');
      const item = dragging; dragging = undefined; move(item, to, fresh);
    });
    return node;
  };
  const gap = (to: number) => accept(el('div', undefined, 'chain-gap'), to, true);
  const taskRow = (item: Item, at: number) => {
    const row = el('div', undefined, `chain-task${item.state === 'in_progress' ? ' now' : ''}`); row.dataset.chainTask = String(item.id);
    const title = el('span', item.title, 'chain-title'); title.title = item.title;
    // A completed task keeps its step.
    if (item.state === 'done') {
      const image = el('img'); image.src = iconUrl('done'); image.alt = 'Done'; row.classList.add('done'); row.append(image, title); return row;
    }
    const handle = button('grip', `Move ${item.title}`, () => undefined); handle.className = 'action-drag';
    handle.title = 'Drag to another step, or between steps for a new one; ↑ / ↓ to move';
    handle.setAttribute('aria-description', 'Drag, or press Arrow Up or Arrow Down to move between steps.');
    // A task sharing its step first gets a step of its own; alone, it joins the next one.
    handle.addEventListener('keydown', event => {
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
      event.preventDefault();
      const down = event.key === 'ArrowDown';
      if (steps[at].length > 1) move(item, down ? at + 1 : at, true);
      else if (steps[down ? at + 1 : at - 1]) move(item, down ? at + 1 : at - 1);
    });
    row.draggable = true; row.append(handle, title);
    row.addEventListener('dragstart', event => {
      if (!event.dataTransfer) { event.preventDefault(); return; }
      dragging = item; event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', item.title);
    });
    row.addEventListener('dragend', () => { dragging = undefined; });
    return row;
  };
  const warning = el('div', undefined, 'tag-hint');
  warning.setAttribute('role', 'alert');
  const stale = (chains: Chain[] = []) => chain
    ? JSON.stringify(chains.find(entry => entry.id === chain.id)) !== JSON.stringify(chain)
    : chains.some(entry => entry.steps.flat().some(member => tasks.some(task => task.id === member.id)));
  const expected = chain && JSON.stringify(chain.steps.map(step => step.map(({ id, state, status }) => [id, state, status])));
  const run = async (write: () => Promise<unknown>) => {
    saving = true; modal.panel.inert = true;
    let saved: unknown;
    try {
      saved = await write();
    } finally { saving = false; modal.panel.inert = false; }
    if (!saved) return;
    close(); if (!chain) selectionMode(false);
    await refreshAfterWrite();
  };
  const unlink = labelled(button({ src: 'icons/lucide-unlink-2.svg' }, 'Unlink all', () => run(() => call('remove_chain', { chain: chain!.id, expected }))), 'Unlink all');
  const save = labelled(button('save', 'Save', () => run(() => call('save_chain', { steps: steps.map(step => step.map(({ id }) => id)), ...(chain && { chain: chain.id, expected }) }))), 'Save');
  save.classList.add('primary');
  const sync = () => {
    const changed = stale(active?.chains);
    // Completing a step only starts its immediate successor, never one beyond a finished step.
    const finished = steps.map(step => step.every(item => item.state === 'done'));
    const gap = finished.some((done, at) => done && at > 0 && !finished[at - 1]);
    warning.textContent = changed ? (chain ? 'This chain changed. Close and reopen it to edit.' : 'A selected task is already in another chain. Close and select other tasks.')
      : gap ? 'Keep finished steps before unfinished steps.' : '';
    warning.hidden = !warning.textContent;
    list.inert = changed;
    save.disabled = readonly || changed || gap || steps.length < 2; unlink.disabled = readonly || changed || !chain;
    hint.textContent = steps.length < 2 ? 'Use at least two steps' : '';
  };
  function draw(): void {
    list.replaceChildren(gap(0), ...steps.flatMap((step, at) => {
      const box = accept(el('section', undefined, 'chain-step'), at), title = `Step ${at + 1} · ${at ? `after all of step ${at}` : 'starts first'}`;
      box.setAttribute('aria-label', title); box.append(el('h3', title), ...step.map(item => taskRow(item, at)));
      return [box, gap(at + 1)];
    }));
    sync();
  }
  const bar = controls(modal.panel); bar.classList.add('dialog-buttons', 'chain-footer'); bar.append(hint, unlink, save);
  bar.before(el('p', 'Drag tasks between steps. Start step 1 yourself, then each next step when the one above is done.', 'tag-hint'), list, warning, status);
  draw(); modal.update = sync; fitWindow();
}
async function sendToPhone(): Promise<void> {
  if (!active || readonly || !selectedTasks.size || bulkBusy) return;
  const copies = active.notes.filter(t => selectedTasks.has(t.id)).map(({ id, text, tag, state }) =>
    ({ id, text, tag, state: state === 'in_progress' ? state : 'open' }));
  bulkBusy = true; syncSelection();
  try {
    const status = await api.setPhoneLink(true, false);
    if (!status.enabled || stopped()) return;
    if (!status.listening || status.problem) { report(status.problem ?? 'Check Settings → Phone.'); return; }
    const waiting = layer('Send to Phone', 'phone-send'), close = waiting.close;
    waiting.panel.append(el('p', 'Open Pinote on your phone to connect.'),
      el('p', 'First time? Close this dialog and scan the code in Settings → Phone, then send again.', 'tag-hint'));
    waiting.close = () => { void api.cancelPhoneSend(); close(); };
    try {
      const sent = await api.sendToPhone(copies);
      if (sent) report(`Sent ${copies.length} task${copies.length === 1 ? '' : 's'} to phone.${sent.omittedFiles ? ` Attached Markdown files are not sent (${sent.omittedFiles}); they stay on this computer.` : ''}`, 'information');
      else report('Delivery not confirmed. Check the phone before sending again.');
    } finally {
      // Receiving copies can open a report on top. Do not dismiss it or its editor.
      if (layers.at(-1) === waiting) close();
      else if (layers.includes(waiting)) {
        layers.splice(layers.indexOf(waiting), 1);
        waiting.overlay.remove();
      }
    }
  } catch (error) { report(ipcMessage(error)); }
  finally { bulkBusy = false; syncSelection(); }
}
selectVisible.type = 'checkbox'; selectVisible.title = 'Select all visible tasks'; selectVisible.setAttribute('aria-label', selectVisible.title);
countSelected.setAttribute('role', 'status');
bulkBar.hidden = true; checklist.before(bulkBar);
function selectionMode(on: boolean, id?: number, linking = false): void {
  // The search stays while its results are selected. A chain needs other tasks too.
  closeTaskActions(false); if (!on || linking) closeFind(false);
  selectedTasks.clear(); anchor = id;
  if (id !== undefined) selectedTasks.add(id);
  if (on) bulkBar.replaceChildren(...bulkNodes(state.bulkActions ?? defaultBulkActions(), linking));
  bulkBar.hidden = !on;
  if (on) closeRowItems(false);
  usage.sync();
  rowKeys.clear(); renderTasks();
  if (on) selectVisible.focus(); else composer.focus();
}
function syncSelection(): void {
  const boxes = checklist.querySelectorAll<HTMLInputElement>('.bulk-task input');
  for (const box of boxes) box.checked = selectedTasks.has(Number(box.value));
  const n = selectedTasks.size;
  selectVisible.checked = n > 0 && n === boxes.length;
  selectVisible.indeterminate = n > 0 && n < boxes.length;
  const search = findInput.value.trim();
  countSelected.replaceChildren(el('span', n + ' selected'), ...(search ? [el('span', `· “${search}”`, 'bulk-search')] : []));
  countSelected.title = search ? `Selecting from tasks matching “${search}”` : '';
  for (const b of Object.values(bulkButtons)) b.disabled = !n || readonly || bulkBusy;
  if (n < 2) bulkButtons.link.disabled = true;
  // A backend before 0.136.0 refuses these for an assigned task, after the others have changed.
  if (active?.notes.some(task => task.agent_status && selectedTasks.has(task.id))) bulkButtons.edit.disabled = bulkButtons.later.disabled = bulkButtons.done.disabled = bulkButtons.archive.disabled = true;
  fitBars();
  if ([...selectedTasks].some(id => busyTasks.has(id))) bulkButtons.later.disabled = true;
}
selectVisible.addEventListener('change', () => {
  anchor = undefined; selectedTasks.clear();
  if (selectVisible.checked) for (const box of checklist.querySelectorAll<HTMLInputElement>('.bulk-task input')) selectedTasks.add(Number(box.value));
  syncSelection();
});
function selectableTask(task: Task, preferences: TaskActionPreferences): HTMLElement {
  const label = el('label', undefined, 'task-content bulk-task'), box = el('input');
  box.type = 'checkbox'; box.value = String(task.id); box.setAttribute('aria-label', 'Select task ' + task.id);
  label.title = 'Shift-click to select a range';
  box.addEventListener('click', e => {
    const ids = Array.from(checklist.querySelectorAll<HTMLInputElement>('.bulk-task input'), b => Number(b.value));
    const start = anchor === undefined ? -1 : ids.indexOf(anchor), end = ids.indexOf(task.id);
    if (e.shiftKey && start >= 0) {
      for (const id of ids.slice(Math.min(start, end), Math.max(start, end) + 1)) selectedTasks.add(id);
    } else {
      if (box.checked) selectedTasks.add(task.id); else selectedTasks.delete(task.id);
      anchor = task.id;
    }
    syncSelection();
  });
  label.append(box);
  for (const id of preferences.row) {
    const item = id === 'task-text' ? foundTitle(task) : isRowItem(id) ? rowInfo(task, id, preferences, false) : undefined;
    if (item) { item.dataset.rowElement = id; label.append(item); }
  }
  return label;
}

function bulkEdit(): void {
  if (readonly || !active || !selectedTasks.size) return;
  const tasks = active.notes.filter(t => selectedTasks.has(t.id));
  const draft = tasks.find(task => state.edits[task.id]);
  if (draft) { report('Resolve the private edit draft for task ' + draft.id + ' before bulk editing.'); return; }
  const title = tasks.length === 1 ? '1 task' : tasks.length + ' tasks';
  const modal = layer('Edit ' + title, 'bulk'), close = modal.close;
  const list = el('div', undefined, 'bulk-fields'), body = el('div', undefined, 'bulk-body scroll');
  const status = el('p', '', 'tag-hint'), addRow = el('div', undefined, 'bulk-add'), name = el('input');
  const definitions = new Map(fieldDefinitions.map(f => [f.name, f]));
  const fields = new Map<string, () => FieldValue | undefined>();
  let saving = false;
  modal.close = () => { if (!saving) close(); };
  function fieldRow(key: string | null, values: string[], type: FieldType, options?: string[]) {
    const label = el('label', undefined, 'setting-toggle'), toggle = el('input');
    const caption = key ?? 'Tag', mixed = values.some(value => value !== values[0]);
    toggle.type = 'checkbox'; toggle.setAttribute('aria-label', 'Change ' + caption);
    label.append(toggle, withFieldIcon(el('span', caption), key ? definitions.get(key) : undefined));
    const input = options ? el('select') : el('textarea');
    input.setAttribute('aria-label', key ? 'Agent field ' + key : 'Tag');
    if (input instanceof HTMLSelectElement) {
      const empty = new Option('#', ''); empty.title = 'No tag'; empty.setAttribute('aria-label', empty.title);
      input.add(empty);
      for (const option of options ?? []) input.add(new Option(option, option));
      if (mixed || !Array.from(input.options).some(o => o.value === values[0])) {
        const placeholder = new Option(mixed ? 'Mixed values' : values[0] + ' (removed)', '', true, true);
        placeholder.disabled = true; input.add(placeholder, 0);
      } else input.value = values[0];
    } else {
      input.rows = type === 'text' ? 1 : 2;
      input.placeholder = mixed ? 'Mixed values' : type === 'text' ? 'Not set' : 'One entry per line';
      if (!mixed) input.value = values[0];
    }
    const changed = () => {
      if (mixed && input instanceof HTMLTextAreaElement) input.placeholder = toggle.checked ? 'Clear on apply' : 'Mixed values';
      update();
    };
    input.addEventListener('input', () => { toggle.checked = true; changed(); });
    toggle.addEventListener('change', () => { if (toggle.checked) input.focus(); changed(); });
    list.append(label, input);
    return () => {
      if (!toggle.checked || (input instanceof HTMLSelectElement && input.selectedOptions[0]?.disabled)) return undefined;
      if (type === 'list' || type === 'unique-list') return fieldItems(input.value, type === 'unique-list');
      return input.value.trim() ? input.value : '';
    };
  }
  const readTag = fieldRow(null, tasks.map(t => t.tag ?? ''), 'text', active.tags.map(t => t.name));
  function addField(key: string): void {
    const values = tasks.map(t => Object.hasOwn(t.agent_notes, key) ? t.agent_notes[key] : '');
    const type = definitions.get(key)?.type;
    fields.set(key, fieldRow(key, values.map(fieldText), type ?? (values.some(Array.isArray) ? 'list' : 'text')));
  }
  for (const key of new Set([...definitions.keys(), ...tasks.flatMap(t => Object.keys(t.agent_notes))])) addField(key);
  const add = button('add', 'Add field', () => {
    const key = savedTagName(name.value);
    if (!key || fields.has(key)) { status.textContent = 'Enter a new field name (1–64 characters).'; name.focus(); return; }
    addField(key); name.value = ''; update(); list.querySelector<HTMLElement>(':scope > :last-child')?.focus();
  });
  name.placeholder = 'New text field name'; name.setAttribute('aria-label', name.placeholder);
  name.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); add.click(); } });
  addRow.append(name, add);
  body.append(el('p', 'Only checked changes apply. Lists replace all entries, one per line.', 'tag-hint'), list, addRow);
  modal.panel.append(body, status);
  const apply = textButton('Apply to ' + title, save);
  apply.className = 'bulk-apply';
  controls(modal.panel).append(textButton('Cancel', modal.close), apply);

  function changes() {
    const tag = readTag();
    const patch = new Map<string, FieldValue | null>();
    for (const [key, read] of fields) {
      const value = read();
      if (value !== undefined) patch.set(key, value.length ? value : null);
    }
    return tasks.map(task => {
      const entries = [...patch].filter(([key, value]) => {
        const old = Object.hasOwn(task.agent_notes, key) ? task.agent_notes[key] : null;
        return JSON.stringify(old) !== JSON.stringify(value);
      });
      return { task, tag: typeof tag !== 'string' || tag === (task.tag ?? '') ? undefined : tag || null, fields: Object.fromEntries(entries) };
    }).filter(change => change.tag !== undefined || Object.keys(change.fields).length);
  }
  function update(): void {
    const n = changes().length;
    status.textContent = n ? 'Tasks changing: ' + n + ' of ' + tasks.length : 'No changes';
    apply.disabled = !n || readonly;
  }
  async function save(): Promise<void> {
    if (saving || readonly) return;
    const plan = changes();
    saving = true; modal.panel.inert = true;
    let done = 0;
    try {
      if (plan.some(change => Object.keys(change.fields).length)) {
        const current = await loadFieldDefinitions();
        if (JSON.stringify(current) !== JSON.stringify([...definitions.values()])) {
          report('Field settings changed. Reopen the bulk editor.'); return;
        }
      }
      for (const { task, tag, fields } of plan) {
        const { id } = task;
        status.textContent = 'Saving ' + (done + 1) + ' of ' + plan.length + '…';
        let revision = task.updated_at;
        if (tag !== undefined) {
          const result = await call('tag', { id, revision, tag }, true);
          if (!result) break;
          if (!result.revision) { report('Tag revision not acknowledged. Check the task before retrying.'); break; }
          revision = result.revision;
        }
        if (Object.keys(fields).length) {
          const result = await call('agent', { id, revision, fields }, true);
          if (!result) break;
          if (!unread(task) && result.agentEvent !== undefined) { state.read[id] = Math.max(state.read[id] ?? 0, result.agentEvent); saveSoon(); }
        }
        done++;
      }
      if (done !== plan.length) notice.querySelector('span')?.prepend('Stopped at task ' + plan[done].task.id + '. Earlier writes kept. ');
    } finally {
      close(); selectionMode(false); await refresh();
    }
  }
  update(); fitWindow();
}

const filterOptions = (): Record<string, string> => ({ all: 'All tasks', ...Object.fromEntries(statusList().map(({ id, name }) => [id, name])) });

function costAmount(usd?: number | null, partial = false, total = false) {
  if (usd == null) return '—';
  if (usd > 0 && usd < 0.001 && !partial) return '<$0.001';
  // A partial subtotal is a lower bound: never round it up.
  return partial ? '≥$' + (Math.floor(usd * 1000) / 1000).toFixed(3) : (total ? '≈$' : '$') + usd.toFixed(3);
}

const duration = (ms: number) => { const seconds = Math.max(0, Math.floor(ms / 1000));
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map(n => String(n).padStart(2, '0')).join(':'); };
/** Agent time on a task, without the time it waited for the user. */
function workTime(run: TaskRun): { text: string; description: string } {
  const time = duration(agentTime(run));
  if (run.running.length || run.finished === null) return { text: time, description: 'Agent working: ' + time };
  const at = new Date(run.finished), today = at.toDateString() === new Date().toDateString();
  return { text: time + ' · finished ' + (today ? at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : at.toLocaleDateString()),
    description: 'Agent worked ' + time + ', finished ' + at.toLocaleString() };
}
/** Tasks being summarized, and the finish time of the runs last tried: only new work or Retry asks again. */
const summarizing = new Set<number>(), summaryTried = new Map<number, number>();
/** Tasks whose summary failed, and why if their model did not answer. */
const summaryFailed = new Map<number, string | undefined>();
let summaryTurn: Promise<unknown> = Promise.resolve();
/** A model that did not answer, and why. It would likely fail the other waiting tasks too, so until `until` only Retry asks it. */
let summaryOutage: { model: string; reason: string; until: number } | undefined;
const SUMMARY_PAUSE = 30 * 60_000;
const currentOutage = () => summaryOutage && summaryOutage.model === summaryModel(state) && Date.now() < summaryOutage.until ? summaryOutage : undefined;
const summaryFailure = (id: number) => { const reason = summaryFailed.has(id) ? summaryFailed.get(id) : currentOutage()?.reason; return `Could not summarize the latest work${reason ? `: ${reason}` : ''}.`; };
async function summarizeTask(id: number, finished: number, retry = false): Promise<void> {
  if (!summaryModel(state) || readonly || closing || summarizing.has(id) || !retry && (currentOutage() || summaryTried.get(id) === finished)) return;
  summaryTried.set(id, finished); summaryFailed.delete(id); summarizing.add(id);
  // One at a time, each with the settings at its turn: turning summaries off also stops the waiting ones.
  const turn = summaryTurn.then(async () => {
    const model = summaryModel(state), skipped = !model || !retry && currentOutage();
    const reply = skipped ? { ok: true as const, result: { changed: false } } : await api.summarize(id).catch(() => undefined);
    if (model && reply && !reply.ok && reply.error.reason) summaryOutage = { model, reason: reply.error.reason, until: Date.now() + SUMMARY_PAUSE };
    else if (reply?.ok && reply.result.changed) summaryOutage = undefined;
    // Skipped, for example as it changed meanwhile: the work may still need its summary later.
    if (reply?.ok && !reply.result.changed) summaryTried.delete(id);
    return reply;
  });
  summaryTurn = turn;
  const reply = await turn;
  summarizing.delete(id);
  if (!reply?.ok) summaryFailed.set(id, reply?.error.reason);
  await refreshAfterWrite();
}
/** Summarizes work that has settled since the last summary, and shows how that goes. */
function summaryStatus(id: number, run: TaskRun | undefined): HTMLElement | undefined {
  const finished = run?.pending && !run.running.length ? run.finished : null;
  if (finished === null || !summaryModel(state)) return;
  void summarizeTask(id, finished);
  if (summarizing.has(id)) return el('p', 'Summarizing…', 'summary-status');
  if (!summaryFailed.has(id) && !currentOutage()) return;
  const line = el('p', summaryFailure(id) + ' ', 'summary-status');
  line.append(button('refresh', 'Retry summary', () => { const done = summarizeTask(id, finished, true); for (const layer of [...layers]) layer.update?.(); return done; }));
  return line;
}

/** How long the agent of a task worked, and what that cost. */
function reviewMetrics() {
  const row = el('div', undefined, 'review-metrics'), clock = el('span', undefined, 'run-time'), spent = el('span', undefined, 'run-cost');
  for (const node of [clock, spent]) { node.setAttribute('role', 'img'); row.append(node); }
  const show = (node: HTMLElement, text: string, description: string) => {
    if (node.title === description) return;
    node.textContent = text; node.title = description; node.setAttribute('aria-label', description);
  };
  function update(run?: TaskRun) {
    row.hidden = !run; if (!run) return;
    const { text, description } = workTime(run);
    show(clock, text, description); clock.className = `run-time ${run.running.length ? 'live' : 'final'}`;
    spent.hidden = run.usd === null;
    if (run.usd !== null) { const cost = costAmount(run.usd, run.partial, true); show(spent, cost, 'Estimated agent cost: ' + cost); }
  }
  return { row, update };
}

/** Where each source line of a rendered block starts on screen. */
function lineTops(block: HTMLElement): number[] {
  const tops = [block.getBoundingClientRect().top];
  if (block.tagName !== 'PRE') return [...tops, ...Array.from(block.querySelectorAll('br'), node => node.getBoundingClientRect().bottom)];
  const text = document.createTreeWalker(block, NodeFilter.SHOW_TEXT).nextNode() as Text | null, range = document.createRange();
  for (let at = text?.data.indexOf('\n') ?? -1; at >= 0 && at + 1 < text!.length; at = text!.data.indexOf('\n', at + 1)) {
    range.setStart(text!, at + 1); range.setEnd(text!, at + 2); tops.push(range.getBoundingClientRect().top);
  }
  return tops;
}
type EditMount = { open: () => boolean; begin: () => Layer; signal: () => AbortSignal; tag: HTMLElement; bar: HTMLElement; place: (editor: MarkdownEditor, warning: HTMLElement, host: HTMLElement, fields: HTMLElement) => void };
/** Edits the task on its page. With a row's Edit icon, leaving returns to the list. */
function editTask(task: Task, trigger: string, afterClose?: () => void): void {
  openReview(task, trigger, { edit: true, afterClose });
}
function openReview(initial: Task, trigger: string, options: { edit?: boolean; afterClose?: () => void; height?: number } = {}): void {
  const id = initial.id;
  closeTaskActions(false);
  let { height } = options;
  // Usage and Command history can list a task whose page is open below them.
  const shown = covered() && layers.find(l => l.kind === 'review' && l.taskId === id); if (shown) { void showPage(shown); return; }
  if (dock && docked() && !covered()) {
    if (dock.id === id) { logPage('review'); if (options.edit) dock.edit(); else dock.page.panel.querySelector<HTMLElement>('.cm-content, .review-report')?.focus({ preventScroll: true }); return; }
    const old = dock; height = old.height; old.replaced = true; old.page.close();
    // Without Autosave it first asks about unsaved changes: this task opens once they are discarded.
    if (dock === old) {
      if (covered()) old.next = height => { const task = active?.notes.find(t => t.id === id); if (task) openReview(task, trigger, { ...options, height }); else placeDock(); };
      else old.replaced = false;
      return;
    }
  }
  const wasUnread = unread(initial);
  // Editing from the row hides the agent fields, so their update stays unread.
  if (wasUnread && !options.edit) { state.read[String(id)] = initial.agent_event_id; saveSoon(); renderTasks(); }
  const page = layer('Task ' + id, 'review', id);
  page.overlay.classList.add('review-page');
  const size = button({ src: 'icons/lucide-maximize-2.svg' }, 'Cover the list', () => { dock!.full = docked(); placeDock(); }); size.hidden = true;
  if (layers.length === 1) { dock = { page, id, size, edit: () => { direct = true; if (editor) editor.view.focus(); else void track(Promise.resolve(startEditing())); }, stay: () => { leaving = false; } }; placeDock(height); }
  const header = page.panel.querySelector('header')!, title = el('h2');
  const move = moveControl.cloneNode(true) as HTMLElement;
  const back = button('back', backLabel(), () => page.close());
  const current = () => active?.notes.find(t => t.id === id);
  const tools = el('div', undefined, 'review-tools');
  let editing: Layer | undefined, draftText: (() => string) | undefined, session = new AbortController(), direct = !!options.edit, leaving = false, edited = false, place = 0, focusField = false;
  const startEditing = (field = false): Promise<void> | undefined => {
    const task = current(); if (!task || editing || editText.disabled) return;
    focusField = field; edited = true;
    return edit(task, () => {
      rendered = ''; if (page.panel.isConnected) page.update?.();
      options.afterClose?.();
      if (!layers.length && document.activeElement === document.body) { const row = rowNodes.get(id); (row?.querySelector<HTMLElement>(trigger) ?? row?.querySelector<HTMLElement>('.task-title'))?.focus({ preventScroll: true }); }
    }, mount);
  };
  /** From the page itself; the actions of a row log their own use. */
  const editHere = (field?: boolean) => { const opened = startEditing(field); if (opened) api.logUse('action', 'edit'); return opened; };
  const editText = button(actionChoices.edit.icon, 'Edit text (Ctrl+E)', () => { if (!editing) return editHere(); direct = leaving = false; editing.close(); });
  const copyNote = button(actionChoices.copy.icon, 'Copy note', async () => { api.logUse('action', 'copy'); const task = current(); if (draftText) await api.copy(draftText()); else if (task) await api.copy(task.text); });
  const toPi = button(actionChoices.focus.icon, actionChoices.focus.label, () => { const task = current(); if (task) return goToKitty(task.id); }); toPi.hidden = true;
  tools.append(toPi, copyNote, editText, size);
  const tagSlot = el('span', undefined, 'tag-slot'), judgeSlot = el('span', undefined, 'judge-slot');
  const name = (control: HTMLButtonElement, label: string) => { control.title = label; control.setAttribute('aria-label', label); };
  page.panel.addEventListener('keydown', e => { leaving = false; if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'e') { e.preventDefault(); void track(Promise.resolve(editHere())); } }, true);
  page.panel.addEventListener('pointerdown', () => { leaving = false; }, true);
  const metrics = reviewMetrics();
  header.replaceChildren(back, el('span', '#' + id), title, tagSlot, judgeSlot, tools, metrics.row, move);
  const content = el('div', undefined, 'review-content preview');
  const reportBody = el('section', undefined, 'review-report'), sidebar = el('aside'), summary = el('div'), progress = el('div'), verdict = el('div'), alertSlot = el('div'), chainSlot = el('div'), taskText = el('div');
  content.append(reportBody, sidebar);
  page.panel.append(content);
  const bar = controls(page.panel), drawControls = (task: Task) => reviewControls(bar, task, reply), reply = reviewReply(id, drawControls);
  // The box stays mounted between the report and the task: a live update must not take its focus.
  const resume = labelled(button('edit', 'Continue editing', () => editHere()), 'Continue editing'), recover = labelled(button('reset', 'Recover draft…', recoverDrafts), 'Recover draft…');
  const strip = el('div', undefined, 'edit-strip'); strip.setAttribute('role', 'status'); strip.hidden = true;
  strip.append(el('span', 'Unsaved changes kept on this computer.'), resume, recover);
  const news = labelled(button('unread', 'Agent fields updated', () => { news.hidden = true; sidebar.querySelector('.agent')?.scrollIntoView({ block: 'start' }); }), 'Agent fields updated'); news.classList.add('fields-news');
  news.hidden = !(wasUnread && !initial.agent_report && !trigger.includes('preview'));
  reportBody.tabIndex = 0; reportBody.setAttribute('role', 'region'); reportBody.setAttribute('aria-label', 'Task ' + id + ' text and details');
  reportBody.addEventListener('keydown', e => { if (e.key !== 'Enter' || e.target !== reportBody || e.repeat || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return; e.preventDefault(); void track(Promise.resolve(editHere())); });
  bar.before(reply.box);
  reportBody.append(chainSlot, strip, news, alertSlot, verdict, progress, summary, taskText);
  const scroller = () => reportBody.scrollHeight > reportBody.clientHeight ? reportBody : content;
  /** The first line of the text in sight. */
  const readingLine = () => {
    const top = scroller().getBoundingClientRect().top; if (scroller().scrollTop < 8) return 0;
    const block = [...taskText.querySelectorAll<HTMLElement>('[data-line]')].find(node => node.getBoundingClientRect().bottom > top + 4 && !node.querySelector('[data-line]'));
    return block ? Number(block.dataset.line) + Math.max(0, lineTops(block).filter(y => y <= top + 4).length - 1) : 0;
  };
  const showLine = (line: number) => { const block = [...taskText.querySelectorAll<HTMLElement>('[data-line]')].filter(node => Number(node.dataset.line) <= line).at(-1);
    if (!line || !block) { scroller().scrollTop = 0; return; }
    const tops = lineTops(block); scroller().scrollTop += tops[Math.min(line - Number(block.dataset.line), tops.length - 1)] - scroller().getBoundingClientRect().top;
  };
  let parts: HTMLElement[] = [], editor: MarkdownEditor | undefined;
  const mount: EditMount = {
    open: () => layers.at(-1) === page, tag: tagSlot, bar, signal: () => session.signal,
    begin: () => {
      place = readingLine(); session = new AbortController();
      const item: Layer = { overlay: page.overlay, panel: page.panel, kind: 'edit', taskId: id, close: () => {
        const index = layers.indexOf(item); if (index < 0) return;
        for (const child of layers.slice(index + 1).reverse()) child.close();
        layers.splice(index, 1); editing = undefined; draftText = undefined; session.abort();
        if (editor) place = editor.view.state.doc.lineAt(editor.view.state.selection.main.head).number - 1;
        editor = undefined;
        for (const part of parts) part.remove(); parts = [];
        page.overlay.classList.remove('editing'); rendered = '';
        showIcon(editText.querySelector('img')!, actionChoices.edit.icon); name(copyNote, 'Copy note');
        if (direct || leaving) { page.close(); return; }
        const stay = awayFrom(page);
        page.update?.(); if (!stay) reportBody.focus({ preventScroll: true }); showLine(place);
      } };
      layers.push(item); editing = item; page.overlay.classList.add('editing');
      showIcon(editText.querySelector('img')!, actionChoices.preview.icon); name(editText, 'Stop editing (Esc)'); name(copyNote, 'Copy draft');
      return item;
    },
    place: (value, warning, host, fields) => {
      editor = value; draftText = () => value.value; parts = [warning, host, fields];
      content.before(warning); taskText.before(host);
      if (sidebar.childElementCount) sidebar.prepend(fields); else host.after(fields);
      const doc = value.view.state.doc; if (place) value.view.dispatch({ selection: { anchor: doc.line(Math.min(place + 1, doc.lines)).from } });
      requestAnimationFrame(() => {
        if (focusField) { fields.querySelector<HTMLElement>('input, textarea')?.focus(); return; }
        const at = place && value.view.coordsAtPos(value.view.state.selection.main.head); if (at) scroller().scrollTop += at.top - scroller().getBoundingClientRect().top - 12;
      });
    },
  };
  // The whole title leads the text; the header repeats it once it has scrolled away.
  const heading = el('h1', undefined, 'review-title');
  reportBody.prepend(heading);
  function fitTitle() {
    const task = taskText.querySelector<HTMLElement>('.review-task'), first = task?.firstElementChild as HTMLElement | null | undefined;
    heading.hidden = !task || !first || !/^H[1-6]$/.test(first.tagName) || !!first.querySelector('img');
    if (!task || !first || heading.hidden) return;
    heading.replaceChildren(...first.childNodes); first.remove(); task.hidden = !task.childElementCount;
  }
  const seen = new IntersectionObserver(([entry]) => header.classList.toggle('title-in-sight', entry.isIntersecting));
  seen.observe(heading);
  const close = page.close;
  page.close = () => {
    if (!page.panel.isConnected) return;
    if (editing) { leaving = true; editing.close(); return; }
    const stay = awayFrom(page);
    seen.disconnect();
    close();
    if (edited && state.edits[id] && !closedEdits.has(id) && !readonly) report('Editor closed with unsaved local changes. Use Menu → Recover edit drafts.');
    if (layers.length || stay) return;
    const row = rowNodes.get(id);
    // The row may have been redrawn, without the control that opened the page.
    if (!row?.contains(document.activeElement)) (row?.querySelector<HTMLElement>(trigger) ?? row?.querySelector<HTMLElement>('.task-title'))?.focus({ preventScroll: true });
    // The filter may hide the row by now.
    if (document.activeElement === document.body) composer.focus();
  };

  let rendered = '', painted = '', request = 0;
  let lastFocus: HTMLElement | null = null; page.panel.addEventListener('focusin', e => { lastFocus = bar.contains(e.target as Node) ? bar : null; });
  page.update = () => {
    const task = current(); put(toPi, { hidden: !active?.openTasks?.includes(id) });
    if (editing) return;
    // The page outlasts filters: a question answered elsewhere must not close it while you type.
    if (!task) {
      if (layers.at(-1) === page) page.close();
      return;
    }
    const markdown = active?.config.markdownPreview !== false;
    // The regular snapshot tick advances the clock without replacing the
    // report, its text selection, scroll position or focused controls.
    const work = active?.taskRuns?.[id];
    metrics.update(work);
    const status = summaryStatus(id, work);
    if (status?.textContent !== (progress.textContent || undefined)) progress.replaceChildren(...(status ? [status] : []));
    const judged = active?.verdicts?.[id], complete = judgedComplete(task), tasks = followUps(task), asked = openQuestion(task), found = statusOf(task), advised = advisedRun(task);
    // While an alert has the task, its line says what is next.
    const note = asked?.sent ? 'Your answer waits until its Pi session takes it, which needs pi-note 0.170.0 or newer' : judged?.verdict === 'finished' && !judged.outdated && found && SITUATIONS[found.situation].yours && !watcherAlerts.has(id) ? finishedNeeds(task) : undefined, known = active?.worthKnowing?.[id];
    const judgedKey = JSON.stringify([judged, complete, advised, note, known, active?.accepted?.[id], tasks.map(({ ticked, ...rest }) => rest)]);
    if (verdict.dataset.key !== judgedKey) { verdict.dataset.key = judgedKey; verdict.replaceChildren(...(complete ? [judgeCard(task, complete, known, openById, tasks)] : judged ? advised && tasks.length ? [adviceCard(judged, id, advised, note, known, tasks)] : [verdictLine(judged, id, note), ...knownCard(known)] : []), ...answersCard(task, active)); }
    for (const box of verdict.querySelectorAll<HTMLInputElement>('.follow-up input')) { box.checked = tasks.some(({ id, ticked }) => ticked && id === Number(box.value)); box.disabled = readonly || busyTasks.has(id); }
    const alert = watcherAlerts.get(id), alertKey = JSON.stringify([alert, alert && alertLook(alert).long]);
    if (alertSlot.dataset.key !== alertKey) { alertSlot.dataset.key = alertKey; alertSlot.replaceChildren(...(alert ? [alertLine(alert, task)] : [])); }
    const chain = active?.chains?.find(({ steps }) => steps.flat().some(task => task.id === id)), chainKey = JSON.stringify(chain);
    if (chainSlot.dataset.key !== chainKey) { chainSlot.dataset.key = chainKey; chainSlot.replaceChildren(...(chain ? [chainPlace(chain, id)] : [])); }
    // Until there is a verdict, the page also has the gavel while the judge has yet to read it.
    const planned = judgeMark(task), on = !judged && judgeOn(task), mark: JudgeMark | undefined = planned?.ask !== undefined ? planned : on ? { look: 'planned', title: on } : undefined, markKey = mark ? JSON.stringify([mark, readonly]) : '';
    if ((judgeSlot.dataset.key ?? '') !== markKey) { const focused = judgeSlot.contains(document.activeElement); judgeSlot.dataset.key = markKey; judgeSlot.replaceChildren(...(mark ? [judgeBadge(mark, 'icon', task)] : [])); if (focused) (judgeSlot.querySelector('button') ?? reportBody).focus({ preventScroll: true }); }
    const kept = !!state.edits[id] && !closedEdits.has(id);
    const key = JSON.stringify([task, markdown, fieldRevision, readonly, kept, closedEdits.has(id), !!complete, asked && [asked.run, asked.sent, asked.resume], actionsVersion()]);
    // Busy controls stay mounted, so a failed action keeps focus on its button.
    bar.setAttribute('aria-busy', String(busyTasks.has(id))); reply.update(task);
    const shown = bar.querySelector('.agent-status'), next = pageStatus(task); if (shown && shown.outerHTML !== next.outerHTML) { const focused = shown === document.activeElement; shown.replaceWith(next); if (focused) next.focus(); }
    if (key !== rendered) {
      rendered = key; painted = '';
      const stay = awayFrom(page);
      const scrolled = [content, reportBody, sidebar].map(node => [node, node.scrollTop] as const);
      title.textContent = title.title = compactTitle(task.text);
      const untagged = button(actionChoices.tag.icon, 'Change tag: No tag', () => { api.logUse('action', 'tag'); tagsMenu('task', task); }, actionBlocked(task, 'tag')); untagged.setAttribute('aria-haspopup', 'dialog');
      tagSlot.replaceChildren(task.tag ? taskTagButton(task, task.tag) : untagged);
      editText.disabled = readonly;
      name(editText, readonly ? 'Edit text: not available while Pinote is read-only' : 'Edit text (Ctrl+E)');
      strip.hidden = !kept; recover.hidden = !kept || !editText.disabled && state.edits[id].revision === task.updated_at; resume.hidden = !recover.hidden;
      fillPreview(summary, task, { markdown, fields: fieldDisplays(),
        openLink, openFile,
        review: { sidebar, task: taskText, copy: (label, value) => button('copy', label, () => api.copy(value)) } });
      const agent = sidebar.querySelector('.agent');
      if (agent) { const heading = el('div', undefined, 'fields-heading'), change = button('edit', 'Edit agent fields', () => editHere(true)); heading.append(el('h3', 'Agent fields')); if (!editText.disabled) heading.append(change); agent.prepend(heading); }
      drawControls(task);
      fitTitle();
      for (const [node, top] of scrolled) node.scrollTop = top;
      if (!stay && layers.at(-1) === page && !page.panel.contains(document.activeElement)) (bar.contains(lastFocus) ? bar.querySelector<HTMLElement>('.primary:enabled') ?? reportBody : reportBody).focus({ preventScroll: true });
    }
    put(tagSlot.querySelector('button')!, { disabled: actionBlocked(task, 'tag') });
    // A tick changes only what completing it says.
    const accept = bar.querySelector<HTMLButtonElement>('.accept'), says = doneLabel(task);
    if (accept && accept.title !== says) { name(accept, says); accept.querySelector('span')!.textContent = says; }
    const launch = bar.querySelector<HTMLButtonElement>('.bar-launch'); if (launch) showOwnLaunch(launch, taskLaunch(task));
    const token = ++request;
    const prs = fieldText(task.agent_notes.PRs ?? '');
    if (!prs) return;
    // Watchers publish independently of task revisions. Ignore replies for a superseded view.
    void api.reviewPRs(id, prs).catch(() => []).then(checks => {
      if (token !== request || !page.panel.isConnected) return;
      const revision = JSON.stringify(checks);
      if (revision !== painted) { updateReviewPRs(content, checks); painted = revision; }
    });
  };
  page.update(); reportBody.focus({ preventScroll: true }); fitWindow();
  if (options.edit) void track(Promise.resolve(startEditing()));
  // Without a report to read first, an unread update is in the fields below the text.
  if (wasUnread && !initial.agent_report && trigger.includes('preview')) sidebar.querySelector('.agent')?.scrollIntoView({ block: 'start' });
  void loadFieldDefinitions().then(() => { if (page.panel.isConnected) page.update?.(); });
}

/** Where a task is in its chain, and the tasks that follow it. */
function chainPlace({ steps }: Chain, id: number): HTMLElement {
  const line = el('p', undefined, 'page-chain'), at = steps.findIndex(step => step.some(task => task.id === id)), next = steps[at + 1] ?? [];
  line.append(chainBar(steps.flat()), `Step ${at + 1} of ${steps.length} · ${next.length ? 'then' : 'the last'}`, ...next.flatMap(({ id, title, state }, index) => {
    const open = textButton(compactTitle(title), () => openById(id, state)); open.className = 'task-link'; open.title = `Open task #${id}`;
    return index ? [', ', open] : [' ', open];
  }));
  return line;
}
/** Opens a task wherever it is by now. */
function openById(id: number, state: string): unknown {
  const task = active?.notes.find(note => note.id === id);
  return task ? openReview(task, '.task-title') : auxiliary(state === 'scheduled' ? 'scheduled' : 'archive', id);
}
/** The same for one whose state is not known: it may wait for its reminder. */
async function openCreated(id: number): Promise<unknown> {
  const scheduled = active?.notes.some(note => note.id === id) ? undefined : await call('snapshot', { view: 'scheduled' });
  return openById(id, scheduled?.notes.some(note => note.id === id) ? 'scheduled' : 'done');
}
/** Sends the user's text to the Pi session of a task the judge found finished, or has a question about. `failure` says why not, beside the text: only an unknown outcome needs the notice. */
async function sendToSession(task: Task, run: string, message: string, asked?: number): Promise<{ result: Operations['request_changes']['result'] | null; failure?: string }> {
  let failure: string | undefined;
  const result = await submit(true, async (): Promise<Result<Operations['request_changes']['result'] | null>> => {
    const answer = await api.requestChanges({ ...target(task), run, message, ...(asked !== undefined && { asked }) });
    if (answer.ok || answer.error.code === 'unknown') return answer;
    failure = answer.error.message; return { protocol: 1, ok: true, result: null };
  });
  if (result?.resumed) resumedAt.set(result.resumed, Date.now());
  return { result, failure };
}
/** The same from the task's page, which closes once it is sent. */
async function replyToSession(task: Task, run: string, message: string, asked?: number): Promise<{ sent: boolean; failure?: string }> {
  if (busyTasks.has(task.id)) return { sent: false };
  const review = layers.find(l => l.kind === 'review' && l.taskId === task.id), restoreFocus = holdRowFocus(task.id);
  setBusy([task.id], true);
  try {
    const { result, failure } = await sendToSession(task, run, message, asked);
    if (!result) return { sent: false, failure };
    review?.close(); await refreshAfterWrite(); showSaved(task.id);
    return { sent: true };
  } finally { setBusy([task.id], false); restoreFocus(); }
}
/** What the judge left to the user and can be answered here: its reason, and the session the answer goes to. */
function openQuestion(task: Pick<Task, 'id'>): OpenQuestion & { reason: string; at: number } | undefined {
  const asked = active?.questions?.[task.id], judged = active?.verdicts?.[task.id];
  return asked && judged?.verdict === 'needs_user' && !judged.outdated ? { ...asked, reason: judged.reason, at: judged.at } : undefined;
}
const answerGoes: Record<OpenQuestion['session'], string> = { open: 'Sends this to its Pi session', closed: 'Resumes its Pi session in Kitty and sends this', gone: 'Starts a new Pi session with this, as its own is gone', busy: 'Its Pi session works on another task now. Send this once that session is free or closed' };
/** Names the verdict that unsent text is about. */
const draftAbout = ({ run, reason }: { run: string; reason: string }) => Array.from(run + reason).reduce((sum, character) => Math.imul(sum, 31) + character.codePointAt(0)! | 0, 0);
/** The changes a finished task needs, or the answer to what the judge left to the user, written under the report. Unsent text stays in the state. */
function reviewReply(id: number, redraw: (task: Task) => void) {
  const box = el('div', undefined, 'review-reply'), text = el('textarea');
  const hint = el('p', undefined, 'tag-hint'), failed = el('p', undefined, 'tag-hint failed'); hint.setAttribute('role', 'status'); failed.setAttribute('role', 'alert'); failed.hidden = true;
  // The saved draft holds twice the text a task takes.
  text.rows = 3; text.maxLength = 65536; text.setAttribute('aria-label', 'Unsent text'); box.hidden = true;
  box.append(text, failed, hint);
  // `opened` is undefined until Request changes, Answer or Cancel is used: a kept draft then shows itself. `answers`: the text is an answer.
  let task: Task, shown = false, answers = false, opened: boolean | undefined, control: HTMLButtonElement | undefined;
  const draft = () => { const kept = state.replies?.[id]; return kept?.action === 'changes' ? kept : undefined; };
  const forget = () => { if (state.replies?.[id]) { delete state.replies[id]; saveSoon(); } };
  // Text for an earlier report stays, but is sent only after an edit.
  let changed = false;
  /** What the text is about. An answer that was sent waits for its session, so there is nothing to answer. */
  const subject = () => { const asked = openQuestion(task); return judgedComplete(task) ?? (asked?.sent ? undefined : asked); };
  const about = () => { const found = subject(); return found ? draftAbout(found) : 0; };
  const blocked = () => {
    const kept = draft();
    return readonly || busyTasks.has(id) || closedEdits.has(id) || !subject() || answers && openQuestion(task)?.session === 'busy' || !text.value.trim() || Array.from(text.value).length > 32768 || !!kept && kept.about !== about();
  };
  const sync = () => {
    text.readOnly = readonly || busyTasks.has(id);
    if (control) control.disabled = blocked();
    const asked = answers ? openQuestion(task) : undefined, note = Array.from(text.value).length > 32768 ? 'Too long: at most 32,768 characters'
      : !subject() ? 'Cannot be sent now, as nothing waits for your text · draft is kept'
      : changed ? `${answers ? 'The question' : 'The report'} changed since you began writing · edit before sending` : `${asked ? answerGoes[asked.session] + ' · ' : ''}${active?.untaken?.includes(id) ? 'Replaces your earlier text, which its session has not taken · ' : ''}${asked?.session === 'busy' ? '' : 'Ctrl+Enter sends · '}draft is kept if you leave`;
    if (hint.textContent !== note) hint.textContent = note;
  };
  function update(next: Task) {
    task = next;
    // Text does not go away with what it is about, for example when its agent goes on, or the task gets a reminder.
    const kept = draft(), found = subject(), show = found ? opened ?? (shown || !!kept) : !!kept;
    if (found) { answers = !judgedComplete(task); const label = answers ? 'Answer' : 'Requested changes'; if (text.getAttribute('aria-label') !== label) text.setAttribute('aria-label', label); }
    if (show !== shown) { shown = show; box.hidden = !show; text.value = show && kept ? kept.text : ''; changed = false; failed.hidden = true; }
    if (found && shown && kept && kept.about !== about()) changed = true;
    sync();
  }
  async function send() {
    const found = subject();
    if (!shown || !found || blocked()) return;
    failed.hidden = true; api.logUse('action', answers ? 'answer' : 'changes');
    const sending = replyToSession(task, found.run, text.value, answers ? openQuestion(task)?.at : undefined); sync();
    const { sent, failure } = await sending;
    if (sent) { forget(); return; }
    if (failure) { failed.textContent = `Not sent: ${failure} Your text is kept.`; failed.hidden = false; }
    sync();
  }
  function toggle(open: boolean) {
    opened = open; update(task); redraw(task);
    // A low window has little room beside the box: what it is about stays in sight.
    if (open) { text.focus(); box.closest('.panel')?.querySelector('.verdict-line:not(.alerted)')?.scrollIntoView({ block: 'nearest' }); }
  }
  text.addEventListener('input', () => {
    if (shown && text.value) { (state.replies ??= {})[id] = { action: 'changes', text: text.value, about: about() }; saveSoon(); } else forget();
    changed = false; failed.hidden = true;
    sync();
  });
  text.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.isComposing || !(event.ctrlKey || event.metaKey)) return;
    event.preventDefault(); void track(send());
  });
  return { box, update, send, toggle, active: () => shown && !!subject(), answers: () => answers, attach: (button: HTMLButtonElement) => { control = button; sync(); } };
}

/** The task's status as its row has it, or else whether it was started. */
function pageStatus(task: Task): HTMLElement {
  const found = statusOf(task);
  if (!found) return el('span', actionStateLabels[isProgress(task) ? 'in_progress' : 'active'], 'agent-status plain');
  const opens = pageOpens(found), badge = statusBadge(found.status, 'both', opens && (() => openStatus(task, true)), actionBlocked(task, 'resume') || closedEdits.has(task.id)); drawStatus(badge, task, found, opens); return badge;
}
function reviewControls(bar: HTMLElement, task: Task, reply: ReturnType<typeof reviewReply>): void {
  bar.replaceChildren(pageStatus(task));
  const add = (icon: IconSource, label: string, run: () => unknown) => {
    const control = labelled(button(icon, label, () => busyTasks.has(task.id) ? undefined : whileBusy(control, run), readonly || closedEdits.has(task.id)), label);
    bar.append(control); return control;
  };
  const asked = openQuestion(task), complete = judgedComplete(task);
  if (reply.active()) {
    add('close', 'Cancel', () => { reply.toggle(false); bar.querySelector<HTMLButtonElement>('.reply')?.focus(); });
    const send = add({ src: customIconUrl('send') }, reply.answers() ? 'Send answer' : 'Send changes', reply.send); send.classList.add('primary'); reply.attach(send);
  } else if (complete) {
    add({ src: customIconUrl('message-square') }, 'Request changes', () => reply.toggle(true)).classList.add('reply');
    add('done', doneLabel(task), () => { api.logUse('action', 'done'); return transition(task, 'done'); }).classList.add('primary', 'accept');
  } else {
    const launch = button(actionChoices.launch.icon, 'Launch options', event => runTaskAction(task, 'launch', event), readonly || closedEdits.has(task.id)); launch.classList.add('bar-launch'); showOwnLaunch(launch, taskLaunch(task)); bar.append(launch);
    // Does what the first start button of its row does.
    const first = actionSettings().active.row.find(id => id === 'start' || id === 'kitty' && actionForTag(customAction(id)!, task.tag));
    const next = isProgress(task) ? 'done' : first === 'kitty' ? first : 'start', { icon, label } = taskAction(task, next);
    if (asked?.resume) add({ src: customIconUrl('clock') }, 'Resume session', () => { api.logUse('action', 'resume'); return resumeSession(task, asked.resume); });
    const main = add(icon, actionText(label), () => { api.logUse('action', next); return next === 'kitty' ? startAction(task, next) : transition(task, next); });
    if (asked && !asked.sent) add({ src: customIconUrl('message-square') }, 'Answer', () => reply.toggle(true)).classList.add('primary', 'reply'); else main.classList.add('primary');
    if (next === 'done') main.classList.add('accept');
  }
}

function makeRow(task: Task, preferences: TaskActionPreferences): HTMLElement {
  const row = el('article', undefined, `task-row${isProgress(task) ? ' progress' : ''}${marked.has(task.id) ? ' marked' : ''}`);
  row.dataset.id = String(task.id); row.dataset.state = taskActionState(task);
  if (busyTasks.has(task.id)) row.setAttribute('aria-busy', 'true');
  row.append(bulkBar.hidden ? taskContent(task, preferences) : selectableTask(task, preferences));
  return row;
}
// A sibling can start or stop without changing this task. Keep its row, focus and open actions.
function updateTagProgress(row: HTMLElement, name: string, progress: number): void {
  const count = row.querySelector<HTMLElement>('[data-row-element="progress"]'), badge = row.querySelector<HTMLElement>('.badge');
  if (count) drawProgress(count, name, progress);
  if (!badge) return;
  const control = badge instanceof HTMLButtonElement;
  const title = (control ? 'Change tag: ' : '') + name + (progress ? `: ${progress} in progress` : '');
  if (badge.getAttribute('aria-label') === title) return;
  badge.title = title;
  if (!control) badge.setAttribute('role', 'img');
  badge.setAttribute('aria-label', title);
}
/** The number of started tasks with the tag, in the place the row keeps for it. */
function drawProgress(node: HTMLElement, name: string, progress: number): void {
  if (Number(node.dataset.count ?? 0) === progress) return;
  node.dataset.count = String(progress); node.hidden = !progress; node.className = progress ? 'tag-progress' : ''; node.replaceChildren();
  if (!progress) return;
  styledItem(node, progressIcon, String(progress), node.dataset.style as TaskRowStyle, `${name}: ${progress} in progress`);
  node.setAttribute('role', 'img'); node.setAttribute('aria-label', node.title);
}

/** A chain as a bar: a part for each task, in the colour of its state. */
function chainBar(tasks: ChainTask[]): HTMLElement {
  const bar = el('span', undefined, 'chain-bar'); bar.classList.toggle('dense', tasks.length > 12);
  bar.append(...tasks.map(({ state }) => el('span', undefined, state === 'done' ? 'done' : state === 'in_progress' ? 'now' : undefined)));
  return bar;
}
// One line under a chain's current tasks stands for the whole chain.
const chainLines = new Map<number, { node: HTMLElement; key: string }>(), openChains = new Set<number>();
function chainLine(chain: Chain): HTMLElement {
  const ready = startable.get(chain.id) ?? [], starting = startingChains.has(chain.id);
  // Tasks added for several tags share a title. Of the completed ones only the last still has its tag here.
  const last = active?.chainFinished?.[chain.id];
  const tags = new Map(chain.steps.flat().map(({ id }) => [id, active?.notes.find(task => task.id === id)?.tag ?? (last?.id === id ? last.tag : null)]));
  const line = chainLines.get(chain.id) ?? { node: el('div'), key: '' }, expanded = openChains.has(chain.id), key = JSON.stringify([chain, [...tags], expanded, ready, starting, readonly]);
  chainLines.set(chain.id, line);
  if (line.key === key) return line.node;
  const { node } = line, focused = node.contains(document.activeElement), startFocused = focused && document.activeElement!.classList.contains('chain-start');
  line.key = key; node.className = `chain-line${ready.length ? ' ready' : ''}`; node.dataset.chain = String(chain.id);
  const all = chain.steps.flat(), current = currentStep(chain), open = chain.steps[current].filter(task => task.state !== 'done').length;
  const doneCount = all.filter(task => task.state === 'done').length, done = `${doneCount} of ${all.length} done`;
  const pending = (task: ChainTask) => task.state !== 'done' && task.state !== 'in_progress' && task.status !== 'started';
  const nextStep = ready.length ? current : current + 1;
  const badge = (id: number) => { const tag = tags.get(id); return tag ? [tagBadge(tag)] : []; };
  const upcoming = ready.length ? ready : (chain.steps[nextStep] ?? []).filter(pending);
  const next = upcoming.map(({ id, title }) => compactTitle(title) + (tags.get(id) ? ` (${tags.get(id)})` : '')).join(', ');
  // Several titles leave no room for tags; the tooltip and the open list have them.
  const tag = upcoming.length === 1 ? badge(upcoming[0].id) : [];
  const titles = upcoming.flatMap(({ title }, index) => [...(index ? [el('span', ', ')] : []), el('strong', compactTitle(title))]);
  const lead = ` · next${!ready.length && open > 1 ? `, after ${open === 2 ? 'both' : 'all'}` : ''}: `;
  const summary = button(null, next ? done + lead + next : done, () => {
    if (expanded) openChains.delete(chain.id); else openChains.add(chain.id);
    renderTasks();
  });
  summary.classList.add('chain-summary'); summary.setAttribute('aria-expanded', String(expanded));
  const bar = chainBar(all), text = el('span', done, 'chain-title');
  const chevron = el('span', expanded ? '▾' : '▸', 'tag-chevron');
  if (ready.length) {
    // The line stays the same when it opens: with the start button growing or moving, a double-click could start tasks.
    // Each title is cut on its own, so a long one does not hide the others.
    text.replaceChildren(...titles); text.classList.toggle('several', upcoming.length > 1);
    const meter = el('span', undefined, 'chain-meter');
    meter.append(bar, el('span', done, 'chain-count'), el('span', `${doneCount}/${all.length}`, 'chain-count-short'), chevron);
    summary.append(...tag, text, meter);
  } else {
    if (next && !expanded) text.append(lead, ...tag, ...titles);
    summary.append(bar, text, chevron);
  }
  node.replaceChildren(summary);
  const name = ready.length === 1 ? 'Start next' : ready.length === 2 ? 'Start both' : `Start all ${ready.length}`;
  const start = ready.length ? button(addStartIcon, `${name} in Kitty: ${next}`, () => startChain(chain, ready), readonly || starting) : undefined;
  if (start) {
    start.classList.add('chain-start'); start.classList.toggle('running', starting); node.prepend(start);
    if (ready.length > 1) start.append(el('span', `×${ready.length}`));
    start.title += ' · Right-click for launch options';
    start.addEventListener('contextmenu', event => { event.preventDefault(); void track(chainLaunchMenu(chain, ready)); });
  }
  if (expanded) {
    const list = el('ul');
    for (const [at, step] of chain.steps.entries()) for (const task of step) {
      const label = task.state === 'done' ? 'done' : ready.includes(task) ? 'next' : at === current || !pending(task) ? 'now' : at === nextStep ? 'next' : 'waiting';
      const item = el('li', undefined, label), image = el('img'), title = el('span', compactTitle(task.title), 'chain-title');
      image.src = iconUrl(label === 'done' ? 'done' : label === 'now' ? 'start' : linkIcon); image.alt = '';
      title.title = task.error ? `${title.textContent}\nNot started: ${task.error}` : title.textContent!;
      item.append(image, ...badge(task.id), title, el('span', label)); list.append(item);
    }
    node.append(list);
  }
  if (focused) (startFocused && start && !start.disabled ? start : summary).focus({ preventScroll: true });
  return node;
}
const startingChains = new Set<number>();
/** Launch options for the tasks that the chain's start button opens. */
async function chainLaunchMenu(chain: Chain, ready: ChainTask[]): Promise<void> {
  if (closing || readonly || startingChains.has(chain.id)) return;
  // A closed editor may still be saving the options picked there.
  await Promise.all(ready.map(task => closedEdits.get(task.id)));
  const tasks = ready.flatMap(({ id }) => active?.notes.find(note => note.id === id) ?? []);
  const saved = (save: () => boolean) => {
    // Nothing is saved for a step that is no longer the one shown.
    const now = startable.get(chain.id) ?? [];
    if (now.length !== ready.length || !ready.every(task => now.some(({ id }) => id === task.id)) || !tasks.every(sameTask)) {
      report('Tasks changed while their launch options were open. Reopen them to use the latest version.');
      return false;
    }
    return save();
  };
  if (tasks.length && !closing) launchMenu(tasks, undefined, { run: async save => { if (saved(save)) await startChain(chain, ready); }, keep: save => { saved(save); } });
}
/** Starts the tasks that are next in the chain, each in its own Kitty tab. */
async function startChain(chain: Chain, ready: ChainTask[]): Promise<void> {
  if (startingChains.has(chain.id)) return;
  api.logUse('action', 'start-chain');
  const held = chainLines.get(chain.id)?.node.contains(document.activeElement);
  const title = (id: number) => compactTitle(ready.find(task => task.id === id)?.title ?? `task #${id}`);
  startingChains.add(chain.id); renderTasks();
  let result: ChainStart | null = null;
  try { result = await submit(true, () => api.startChain(ready.map(task => task.id))); await refreshAfterWrite(); }
  finally { startingChains.delete(chain.id); renderTasks(); }
  if (!result) return;
  const { started, failed } = result;
  // The lock already says what may not have started.
  const problem = result.problem === state.warning ? undefined : result.problem;
  if (result.problem && !problem && !started.length && !failed.length) return;
  const text = [...failed.map(({ id, error }) => `“${title(id)}” was not started: ${error} Start it from its row.`),
    ...(problem ? [problem] : !started.length && !failed.length ? ['Nothing was started: the chain has changed.'] : [])].join('\n');
  if (text) {
    const current = notice.querySelector('span');
    if (notice.hidden || !current || notice.dataset.kind === 'information' && notice.querySelectorAll('button').length < 2) report(text);
    else {
      // Keep earlier failures and any live recovery or Undo controls.
      const launches = current.querySelector('.chain-launches') ?? el('span', undefined, 'chain-launches');
      launches.prepend(text + '\n'); current.prepend(launches); setNoticeKind('warning'); fitWindow();
    }
  }
  // The button has gone: go on in the first task it was for.
  if (!held || document.activeElement !== document.body && !chainLines.get(chain.id)?.node.contains(document.activeElement)) return;
  const row = rowNodes.get(started[0] ?? failed[0]?.id);
  (row?.querySelector<HTMLElement>('[role="checkbox"]') ?? row?.querySelector<HTMLElement>('.task-title'))?.focus({ preventScroll: true });
}
/** The start of a completed task's row: its state, tag and title. */
function doneContent(task: Pick<Task, 'text' | 'tag'>, icon: Icon): HTMLElement {
  const content = el('div', undefined, 'task-content'), mark = el('img', undefined, 'undo-state'), title = el('span', compactTitle(task.text), 'task-title');
  mark.src = iconUrl(icon); mark.alt = ''; title.title = taskHover(task.text);
  content.append(mark, ...(task.tag ? [tagBadge(task.tag)] : []), title);
  return content;
}
function finishedRow(task: ChainFinished): HTMLElement {
  const row = el('article', undefined, 'task-row progress finished'), content = doneContent(task, 'done');
  row.dataset.id = String(task.id); row.setAttribute('aria-label', 'Completed'); row.append(content);
  if (bulkBar.hidden) {
    if (chainPinned(task.id)) {
      const pin = button(actionIcons.pinned, `Task ${task.id}: Unpin from top`, () => { api.logUse('action', 'pin'); togglePin(task); });
      pin.classList.add('row-action', 'checkbox', 'pinned-check'); pin.dataset.rowElement = 'pin'; content.append(pin);
    }
    const more = button(actionIcons.actions, `Actions for task ${task.id}`, () => { if (taskActions?.task.id === task.id) closeTaskActions(); else openFinishedActions(task, more); });
    more.dataset.rowElement = 'actions'; content.append(more);
  }
  return row;
}
function openFinishedActions(task: ChainFinished, source: HTMLElement): void {
  const pinned = chainPinned(task.id);
  const items = [
    button('undo', 'Undo completion', () => undoFinished(task), readonly),
    button(pinned ? actionIcons.unpin : actionChoices.pin.icon, pinned ? 'Unpin from top' : 'Pin to top', () => { api.logUse('action', 'pin'); closeTaskActions(); togglePin(task); }),
    button(actionChoices.link.icon, 'Link tasks…', () => { api.logUse('action', 'link'); closeTaskActions(); const chain = chainOf(task.id); if (chain) editChain([], chain); }, readonly),
    button(actionChoices.copy.icon, 'Copy note', () => { api.logUse('action', 'copy'); closeTaskActions(); return api.copy(task.text); }),
  ];
  for (const item of items) item.dataset.group = 'finished';
  showTaskActions(task, source, items);
}
async function undoFinished(task: ChainFinished): Promise<void> {
  closeTaskActions();
  if (busyTasks.has(task.id)) return;
  api.logUse('action', 'undo');
  const restoreFocus = holdRowFocus(task.id);
  busyTasks.add(task.id);
  try { await restoreArchived({ id: task.id, state: task.progress ? 'in_progress' : 'active' }, task.updated_at, 'done'); }
  finally { busyTasks.delete(task.id); renderTasks(); restoreFocus(); }
}
function progressSort(): ProgressSort { return state.progressSort ?? state.taskSort ?? 'oldest'; }
function renderTasks(): void { timeDraw('tasks', drawTasks); }
function drawTasks(): void {
  if (!active) return;
  indexWaiting(active);
  const tagCounts = checklistTagCounts();
  const opened = taskActions, settings = actionSettings(), version = actionsVersion();
  const statuses = new Map<number, ReturnType<typeof statusOf>>(), shown = (task: Task) => { if (!statuses.has(task.id)) statuses.set(task.id, statusOf(task)); return statuses.get(task.id); };
  const rowKey = (task: Task) => JSON.stringify([task, state.read[String(task.id)], marked.get(task.id), busyTasks.has(task.id), readonly, version, running(task), shown(task)?.situation, shown(task)?.opens, !!judgedComplete(task), followUps(task), taskLaunch(task), rowShows(settings[taskActionState(task)], 'preset') && launchLook(task), judgeMark(task), !!chainOf(task.id), findQuery, isPinned(task), prStates.get(task.id)]);
  const keyOf = (task: Task | ChainFinished) => isFinished(task) ? JSON.stringify([task, readonly, bulkBar.hidden, chainPinned(task.id)]) : rowKey(task);
  const listing: (Task | ChainFinished)[] = active.notes.filter(visible);
  // A completed task keeps its place among the others, which are listed by ID.
  for (const task of finishedRows.values()) if (found(task)) {
    const at = listing.findIndex(other => other.id > task.id);
    listing.splice(at < 0 ? listing.length : at, 0, task);
  }
  let restoreActionFocus: number | undefined;
  if (opened) {
    const task = listing.find(t => t.id === opened.task.id);
    const key = task && keyOf(task);
    if (!task || rowKeys.get(task.id) !== key || exiting.has(task.id)) {
      if (rowNodes.get(opened.task.id)?.contains(document.activeElement)) restoreActionFocus = opened.task.id;
      closeTaskActions(false);
    }
  }
  const wanted = new Set<number>();
  // Capture placement before replacing row content; state and controls still update.
  const placement = new Map<number, { parent: HTMLElement; index: number }>();
  const chainPlacement = new Map<number, { parent: HTMLElement; index: number }>();
  if (pointerInside) for (const parent of [kept, ordinary, pinned]) {
    Array.from(parent.children).forEach((row, index) => {
      if (row instanceof HTMLElement && row.dataset.chain) chainPlacement.set(Number(row.dataset.chain), { parent, index });
      const id = row instanceof HTMLElement && Number(row.dataset.id);
      if (id && id !== released && (parent === pinned || !starting.has(id))) placement.set(id, { parent, index });
    });
  }
  const keptRows: HTMLElement[] = [], ordinaryRows: HTMLElement[] = [], startedRows: HTMLElement[] = [];
  for (const task of sortTasks(listing, state.taskSort, state.groupByTag)) {
    const finished = isFinished(task);
    wanted.add(task.id);
    // It stays: only its time for Undo keeps another row.
    if (finished && !undoable.has(task.id) && exiting.delete(task.id)) rowKeys.delete(task.id);
    // The next task of a chain takes the place of the one before it.
    const chain = chainPlacement.size && !placement.has(task.id) && task.id !== released ? chainOf(task.id) : undefined, place = chain && chainPlacement.get(chain.id);
    if (place) placement.set(task.id, place);
    const key = keyOf(task);
    let row = rowNodes.get(task.id);
    // Keep the exit node until its timer finishes, even if busy clears before refresh.
    if (!row || (!exiting.has(task.id) && rowKeys.get(task.id) !== key)) { const next = finished ? finishedRow(task) : makeRow(task, settings[taskActionState(task)]), held = row?.contains(document.activeElement) ? document.activeElement!.closest<HTMLElement>('[data-row-element]')?.dataset.rowElement ?? 'task-text' : undefined; row?.replaceWith(next); if (held) (next.querySelector<HTMLElement>('[data-row-element="' + held + '"]:not(:disabled)') ?? next.querySelector<HTMLElement>('.task-title'))?.focus({ preventScroll: true }); row = next; rowNodes.set(task.id, row); rowKeys.set(task.id, key); }
    const badge = !finished && !exiting.has(task.id) && row.querySelector<HTMLElement>('.task-status'), found = badge && shown(task);
    if (found) drawStatus(badge, task, found);
    if (!finished && !exiting.has(task.id)) drawReason(row, task, shown(task), settings[taskActionState(task)]);
    if (!finished && task.tag && !exiting.has(task.id)) updateTagProgress(row, task.tag, tagCounts.get(task.tag)?.progress ?? 0);
    const parent = !finished && starting.has(task.id) ? pinned : placement.get(task.id)?.parent ?? (finished ? undoable.has(task.id) && row.parentElement || (chainPinned(task.id) ? kept : pinned) : isPinned(task) ? kept : isProgress(task) ? pinned : ordinary);
    if (parent === kept) keptRows.push(row);
    else if (parent === ordinary) ordinaryRows.push(row);
    else startedRows.push(row);
  }
  const turn = (task: Task | ChainFinished) => { const found = isFinished(task) ? undefined : shown(task); return found && { rank: statusList().indexOf(found.status), since: found.since ?? 0 }; };
  const at = new Map(sortTasks(listing, progressSort(), state.groupByTag, { starts: active.starts, turn }).map(({ id }, index) => [String(id), index]));
  const progressRows = startedRows.sort((a, b) => at.get(a.dataset.id!)! - at.get(b.dataset.id!)!);
  for (const [id, row] of rowNodes) {
    if (!wanted.has(id) && !exiting.has(id)) { row.remove(); rowNodes.delete(id); rowKeys.delete(id); }
  }
  const chains = (active.chains ?? []).filter(chain => currentStep(chain) >= 0).map(chain => ({
    chain, ids: new Set(chain.steps.flat().map(task => task.id)),
    current: new Set([...chain.steps[currentStep(chain)], ...chain.steps.flat().filter(task => finishedRows.has(task.id))].map(task => task.id)),
  }));
  // Tasks of a chain stay together, where its first one is.
  for (const rows of [keptRows, ordinaryRows, progressRows]) for (const { ids } of chains) {
    const own = rows.filter(row => ids.has(Number(row.dataset.id))), at = rows.indexOf(own[0]);
    if (own.length < 2) continue;
    const others = rows.filter(row => !own.includes(row)); rows.splice(0, rows.length, ...others.slice(0, at), ...own, ...others.slice(at));
  }
  // Moving an already-correct node would interrupt selection; insert only on order changes.
  function reconcile(parent: HTMLElement, rows: HTMLElement[]): void {
    let cursor: ChildNode | null = parent.firstChild;
    for (const row of rows) {
      while (cursor instanceof HTMLElement && cursor !== row && exiting.has(Number(cursor.dataset.id))) cursor = cursor.nextSibling;
      if (row === cursor) cursor = cursor.nextSibling;
      // Unlike insertBefore, moveBefore keeps focus; TypeScript's DOM types lack it.
      else if (row.isConnected) {
        (parent as HTMLElement & { moveBefore(node: Node, child: Node | null): void }).moveBefore(row, cursor);
        if (row.dataset.id && row.contains(document.activeElement)) scrollToId ??= Number(row.dataset.id);
      }
      else parent.insertBefore(row, cursor);
    }
  }
  if (pointerInside) for (const [rows, sort] of [[keptRows, state.taskSort], [ordinaryRows, state.taskSort], [progressRows, progressSort()]] as const) {
    const heldAt = (row: HTMLElement) => placement.get(Number(row.dataset.id))?.index ?? Infinity, sorted = [...rows];
    rows.sort((a, b) => heldAt(a) - heldAt(b));
    // A new row goes last; in an order other than oldest first, or while it starts, it joins where it belongs.
    const joins = (sort ?? 'oldest') !== 'oldest' || state.groupByTag;
    sorted.forEach((row, index) => {
      if (heldAt(row) !== Infinity || !joins && !starting.has(Number(row.dataset.id))) return;
      rows.splice(rows.indexOf(row), 1); rows.splice(index ? rows.indexOf(sorted[index - 1]) + 1 : 0, 0, row);
    });
  }
  const lines = new Set<number>();
  const bottomUp = [...keptRows, ...state.composerAtTop ? [...progressRows, ...ordinaryRows] : [...ordinaryRows, ...progressRows]].reverse();
  for (const { chain, ids, current } of chains) {
    const last = bottomUp.find(row => current.has(Number(row.dataset.id))) ?? bottomUp.find(row => ids.has(Number(row.dataset.id)));
    if (!last) continue;
    const list = [keptRows, ordinaryRows, progressRows].find(rows => rows.includes(last))!, line = chainLine(chain);
    line.classList.toggle('progress', last.classList.contains('progress') || finishedRows.has(Number(last.dataset.id)));
    list.splice(list.indexOf(last) + 1, 0, line); lines.add(chain.id);
  }
  for (const [id, { node }] of chainLines) if (!lines.has(id)) { node.remove(); chainLines.delete(id); }
  const settleRows = keepRows();
  reconcile(kept, keptRows); reconcile(ordinary, ordinaryRows); reconcile(pinned, progressRows);
  // The tag filter and Find apply only to the checklist, never to Later.
  const current = ordinaryRows.length ? [] : active.notes.filter(t => !inLater(t) && !tucked(t));
  let empty: HTMLElement | undefined;
  if (!ordinaryRows.length && !Array.from(ordinary.children).some(n => exiting.has(Number((n as HTMLElement).dataset.id))) && (!wanted.size && !exiting.size || current.some(t => !visible(t)))) {
    // A match can still be hidden by the filter.
    const searched = findQuery && !current.some(t => found(t) && !listed(t));
    empty = el('div', searched ? `No ${wanted.size ? 'other ' : ''}tasks match “${findInput.value.trim()}”` : !current.length ? (active.notes.length ? 'No tasks on the checklist' : 'Add your first task') : wanted.size ? 'No other tasks match this filter' : 'No tasks match this filter', 'empty');
    if (findQuery) empty.append(labelled(button('remove', 'Search the archive', searchArchive), 'Search the archive'),
      labelled(button('close', 'Clear search', () => closeFind()), 'Clear search'));
  }
  // The same buttons stay: replacing them would lose the focus, and a click when it happens between press and release.
  const before = ordinary.querySelector(':scope > .empty');
  if (!empty || before?.outerHTML !== empty.outerHTML) { before?.remove(); if (empty) ordinary.append(empty); }
  checklist.classList.toggle('mixed', keptRows.length + ordinaryRows.length > 0);
  pinned.hidden = !progressRows.length && !Array.from(pinned.children).some(n => exiting.has(Number((n as HTMLElement).dataset.id)));
  if (!bulkBar.hidden) {
    for (const id of selectedTasks) if (!wanted.has(id) || finishedRows.has(id)) selectedTasks.delete(id);
    syncSelection();
  }
  renderSelected(); fitWindow(); fitTaskRows(); placeMenus();
  if (restoreActionFocus !== undefined) (rowNodes.get(restoreActionFocus)?.querySelector<HTMLElement>('.task-title') ?? composer).focus({ preventScroll: true });
  settleRows();
  if (scrollToId !== undefined) {
    const row = rowNodes.get(scrollToId);
    if (row && wanted.has(scrollToId)) { row.scrollIntoView({ block: 'nearest' }); holdRows(); scrollToId = undefined; }
  }
}
/** An exiting row plays `style` and goes. */
function leaveRow(id: number, row: HTMLElement, style: 'completed' | 'leaving'): void {
  const gone = () => { if (!exiting.has(id) || rowNodes.get(id) !== row) return; exiting.delete(id); row.remove(); rowNodes.delete(id); rowKeys.delete(id); renderTasks(); };
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) { gone(); return; }
  row.classList.add(style); setTimeout(gone, 410);
}
// A task completed or archived in this window keeps its row for UNDO_MS, with Undo, before the row leaves.
const UNDO_MS = 5000;
const undoable = new Map<number, { undo: () => void; cancel: () => void }>();
type UndoAction = 'done' | 'rm';
function offerUndo(task: Task, action: UndoAction, revision: string): void {
  // Multi-select has asked first, and a hidden list has no row to keep.
  if (exiting.has(task.id) || collapsed || document.hidden || !bulkBar.hidden) { if (action !== 'rm') animateDone(task.id); return; }
  // The filter may hide the row of a task finished from its page.
  const kept = rowNodes.get(task.id), row = kept ?? el('article');
  if (!kept) { row.dataset.id = String(task.id); rowNodes.set(task.id, row); ordinary.append(row); }
  if (taskActions?.task.id === task.id) closeTaskActions();
  exiting.add(task.id);
  const [icon, label, style] = action !== 'rm' ? ['done', 'Completed', ''] as const : isProgress(task) ? ['failed', 'Failed', ' failed'] as const : ['trash', 'Deleted', ' removed'] as const;
  const content = doneContent(task, icon);
  const leave = () => {
    undoable.delete(task.id); syncPins();
    const finished = finishedRows.get(task.id);
    if (!finished || !found(finished)) { leaveRow(task.id, row, 'leaving'); return; }
    // Its chain waits for the user to start what comes next. Focus goes to its actions, never to that start.
    const held = row.contains(document.activeElement);
    renderTasks();
    if (held) rowNodes.get(task.id)?.querySelector<HTMLElement>('[data-row-element="actions"]')?.focus({ preventScroll: true });
  };
  const timer = setTimeout(leave, UNDO_MS);
  const undo = labelled(button('undo', `Undo: restore task ${task.id}`, async () => {
    clearTimeout(timer); undo.disabled = true; api.logUse('action', 'undo');
    // A failure has been reported: the row leaves, and the archive still holds the task.
    if (!await restoreArchived(task, revision, action)) leave();
  }), 'Undo');
  content.append(undo);
  row.className = `task-row undoable${style}`; row.setAttribute('aria-label', label); row.replaceChildren(content);
  if (!kept) row.scrollIntoView({ block: 'nearest' });
  undoable.set(task.id, { undo: () => undo.click(), cancel: () => clearTimeout(timer) });
}
async function restoreArchived(task: Pick<Task, 'id' | 'state'>, revision: string, action: UndoAction): Promise<boolean> {
  // Never undo a later completion that happened between two polls.
  const id = task.id;
  const restored = await call('transition', { id, revision, state: action === 'rm' ? 'removed' : 'done', action: 'restore' });
  if (!restored) return false;
  if (isProgress(task) && restored.revision) await call('transition', { id, revision: restored.revision, state: 'active', action: 'start' });
  await refreshAfterWrite();
  return true;
}
function animateDone(id: number): void {
  const row = rowNodes.get(id);
  if (!row || exiting.has(id) || collapsed || document.hidden || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  if (taskActions?.task.id === id) closeTaskActions();
  exiting.add(id); row.setAttribute('aria-label', 'Completed');
  for (const b of row.querySelectorAll('button')) b.disabled = true;
  const check = row.querySelector('[data-row-element="done"], [data-row-element="start"]'); if (check) { check.setAttribute('aria-checked', 'true'); const image = check.querySelector('img'); if (image) showIcon(image, actionChoices.done.icon); }
  leaveRow(id, row, 'completed');
}
type Transition = 'start' | 'reset' | 'done' | 'rm' | 'restore';
async function changeState(task: Task, action: Transition): Promise<boolean> {
  // What it creates must be what is shown. The failed tick has its own notice.
  if (action === 'done' && await tickSaves.get(task.id) === false) return false;
  // Completing what the judge found finished accepts it.
  const closePi = action === 'done' && !!judgedComplete(task) && state.acceptClosesPi;
  const result = await call('transition', { ...target(task), action, state: task.state, ...(closePi && { closePi }) });
  if (!result) return false;
  if ((action === 'done' || action === 'rm') && result.changed && result.revision) offerUndo(task, action, result.revision);
  marked.delete(task.id);
  if (action === 'start') showStarted(task, result.revision);
  return true;
}
/** Shows a saved start at once; the next snapshot brings the rest. */
function showStarted(task: Task, revision: string | undefined): void {
  const at = active?.notes.findIndex(other => other.id === task.id && other.updated_at === task.updated_at) ?? -1;
  if (at < 0 || !revision) return;
  active!.notes[at] = { ...active!.notes[at], state: 'in_progress', updated_at: revision };
  renderTasks(); renderToolbar();
}
/** Keeps focus in a task's row while its state or tag changes: the returned function brings it back to the redrawn row,
 *  unless focus has moved elsewhere. `force` overrides that. */
function holdRowFocus(id: number, action?: Transition): (force?: boolean) => void {
  const focused = document.activeElement, row = rowNodes.get(id);
  if (!row?.contains(focused)) return () => {};
  const element = focused?.closest<HTMLElement>('[data-row-element]')?.dataset.rowElement ?? '';
  // Start becomes Complete. The started row's own "start" element is Reset progress.
  const same = action === 'start' && element === 'start' ? '[role="checkbox"]' : `[data-row-element="${CSS.escape(element)}"]`;
  return force => {
    if (closing || !force && document.activeElement !== document.body && !rowNodes.get(id)?.contains(document.activeElement)) return;
    const row = rowNodes.get(id);
    // A finished row has only Undo.
    for (const selector of exiting.has(id) ? ['button'] : [same, '.task-title']) {
      row?.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true });
      if (row?.contains(document.activeElement)) { row.scrollIntoView({ block: 'nearest' }); return; }
    }
  };
}
/** After you accept a task: opens the first other one in its chain that waits for you, unless another page or dialog is open. */
function openNextInChain(id: number): void {
  if (layers.length) return;
  const next = chainOf(id)?.steps.flat().map(other => active!.notes.find(note => note.id === other.id)).find(note => {
    const found = note && note.id !== id && statusOf(note);
    return found && SITUATIONS[found.situation].yours;
  });
  if (next) openReview(next, '.task-title');
}
async function transition(task: Task, action: Transition): Promise<void> {
  if (busyTasks.has(task.id)) return;
  const accepts = action === 'done' && !!judgedComplete(task), restoreFocus = holdRowFocus(task.id, action);
  setBusy([task.id], true);
  try {
    if (!await changeState(task, action)) return;
    await refreshAfterWrite();
    if (action === 'restore') showSaved(task.id);
    if (accepts) openNextInChain(task.id);
  } finally { setBusy([task.id], false); restoreFocus(); }
}
function closeTaskActions(restoreFocus = true): void {
  const opened = taskActions;
  if (!opened) return;
  taskActions = undefined;
  const row = rowNodes.get(opened.task.id);
  for (const node of row?.querySelectorAll('.task-actions') ?? []) node.remove(); row?.classList.remove('acting');
  for (const opener of row?.querySelectorAll('[data-row-element="actions"], [data-overflow-menu]') ?? []) opener.removeAttribute('aria-expanded');
  renderSelected(); fitWindow();
  if (restoreFocus && !closing) {
    const source = opened.source.isConnected && !opened.source.hidden ? opened.source : row?.querySelector<HTMLElement>('.task-title') ?? composer;
    source.focus({ preventScroll: true });
  }
}
function openTaskActions(task: Task, source: HTMLElement): void {
  const row = rowNodes.get(task.id);
  if (!row) return;
  const overflow = new Map<HTMLElement, HTMLButtonElement>(), items: HTMLButtonElement[] = [];
  const settings = actionSettings()[taskActionState(task)];
  for (const id of settings.order) {
    const limited = customAction(id);
    if (unavailable(task, id) || limited && !actionForTag(limited, task.tag)) continue;
    const overflowOnly = settings.hidden.includes(id);
    // Start and Preview are left out while the row shows them.
    const inline = (overflowOnly || id === 'start' || id === 'preview') && row.querySelector<HTMLElement>(`.row-action[data-row-element="${id}"]`);
    if (overflowOnly && !inline) continue;
    const action = taskAction(task, id);
    const b = button(action.icon, action.label, event => runTaskAction(task, action.id, event), actionBlocked(task, action.id));
    if (inline) overflow.set(inline, b);
    if (runningActions.has(`${id}:${task.id}`)) b.classList.add('running');
    if (id === 'launch') showOwnLaunch(b, taskLaunch(task));
    if (id === 'kitty') {
      b.setAttribute('aria-description', 'Right-click for launch options');
      b.addEventListener('contextmenu', () => void track(kittyLaunchMenu(task)));
    }
    b.dataset.group = taskActionGroup(id);
    items.push(b);
  }
  showTaskActions(task, source, items, overflow);
}
/** Opens a row's action bar. `overflow` pairs a button in the row with its copy here, shown while the row hides it. */
function showTaskActions(task: Pick<Task, 'id' | 'text'>, source: HTMLElement, items: HTMLButtonElement[], overflow = new Map<HTMLElement, HTMLButtonElement>()): void {
  const row = rowNodes.get(task.id);
  if (!row || closing || nativeMenuOpen || exiting.has(task.id)) return;
  closeTaskActions(false);
  const bar = el('div', undefined, 'task-actions');
  bar.setAttribute('role', 'toolbar'); bar.setAttribute('aria-label', `Actions for task ${task.id}: ${compactTitle(task.text)}`);
  // With its name beside the icon, a button's tooltip has only what the name leaves out.
  for (const b of items) {
    const label = b.getAttribute('aria-label')!, text = actionText(label); labelled(b, text);
    b.title = [label.startsWith(text + '… · ') && label, b.getAttribute('aria-description')].filter(Boolean).join('; ');
  }
  bar.append(...items);
  const closer = labelled(button('close', 'Close task actions', () => closeTaskActions()), 'Close'); bar.append(closer);
  // Dividers need every group in one run: a custom order that mixes them stays plain.
  const groups = Array.from(bar.querySelectorAll<HTMLElement>('[data-group]'), b => b.dataset.group).filter(group => group !== 'custom'), grouped = groups.filter((group, index) => group !== groups[index - 1]).length === new Set(groups).size;
  const buttons = Array.from(bar.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
  for (const b of bar.querySelectorAll('button')) b.tabIndex = -1;
  let enabled = buttons;
  // A live tag count or resize can move an action between the row and the open menu.
  const syncOverflow = () => {
    const current = enabled.find(b => b.tabIndex === 0);
    const focused = current === document.activeElement;
    for (const [inline, b] of overflow) if (b.hidden === inline.hidden) b.hidden = !inline.hidden;
    const others = Array.from(bar.querySelectorAll<HTMLButtonElement>('[data-group]')).filter(b => !b.hidden);
    closer.hidden = others.length > 0;
    others.forEach((b, index) => b.classList.toggle('group-start', grouped && index > 0 && b.dataset.group !== others[index - 1].dataset.group));
    enabled = buttons.filter(b => !b.hidden);
    if (!enabled.length) { closer.hidden = false; enabled = [closer]; }
    if (!current || current.hidden) {
      if (current) current.tabIndex = -1;
      enabled[0].tabIndex = 0;
      if (focused) enabled[0].focus({ preventScroll: true });
    }
  };
  syncOverflow();
  taskActions = { task, source, syncOverflow };
  bar.addEventListener('focusin', e => { for (const b of enabled) b.tabIndex = b === e.target ? 0 : -1; });
  bar.addEventListener('keydown', e => {
    const index = enabled.indexOf(document.activeElement as HTMLButtonElement);
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? enabled.length - 1 : e.key === 'ArrowRight' ? (index + 1) % enabled.length : e.key === 'ArrowLeft' ? (index + enabled.length - 1) % enabled.length : undefined;
    if (next !== undefined) { e.preventDefault(); enabled[next].focus(); }
  });
  bar.addEventListener('contextmenu', e => e.preventDefault());
  // Under the task, which stays readable; its Actions button closes them again.
  for (const opener of row.querySelectorAll('[data-row-element="actions"], [data-overflow-menu]')) opener.setAttribute('aria-expanded', 'true');
  row.classList.add('acting'); row.append(bar); renderSelected(); fitWindow(); enabled[0].focus({ preventScroll: true });
  row.scrollIntoView({ block: 'nearest' });
}
type TaskAction = TaskActionId | 'reset';
// Background actions still running, as "<placement id>:<task id>": their buttons wait for the command to end.
const runningActions = new Set<string>();
const running = (task: Task) => [...runningActions].filter(key => key.endsWith(`:${task.id}`));
const actionSettings = (settings = state.taskActions) => normalizeTaskActions(settings, state.customActions, [...rowFields.keys()], [...rowFields].filter(([, field]) => !fieldIconUrl(field)).map(([id]) => id));
// Row keys carry a number for the action settings in use, not the settings: commands can be long.
let actionsSeen = '', actionsCount = 0;
function actionsVersion(): number {
  const now = JSON.stringify([state.taskActions, state.customActions, state.statuses]);
  if (now !== actionsSeen) { actionsSeen = now; actionsCount++; }
  return actionsCount;
}
/** The custom action placed as `id`; for `kitty`, Start in Kitty as saved or as shipped. */
const customAction = (id: string) => findCustomAction(id, state.customActions);
const actionChoices: Record<Exclude<BuiltinTaskActionId, 'kitty'>, { icon: IconSource; label: string }> = {
  resume: { icon: { src: customIconUrl('clock') }, label: 'Resume in Kitty…' },
  focus: { icon: { src: customIconUrl('square-terminal') }, label: 'Go to Kitty tab' },
  launch: { icon: launchIcon, label: 'Launch options…' }, link: { icon: linkIcon, label: 'Link tasks…' },
  copy: { icon: 'copy', label: 'Copy note' }, duplicate: { icon: 'duplicate', label: 'Duplicate task' },
  export: { icon: 'export', label: 'Export to Markdown…' },
  start: { icon: 'start', label: 'Start' }, done: { icon: 'done', label: 'Complete' },
  archive: { icon: 'trash', label: 'Delete' }, edit: { icon: 'edit', label: 'Edit text…' },
  schedule: { icon: 'schedule', label: 'Later or reminder…' }, pin: { icon: { src: customIconUrl('pin') }, label: 'Pin to top' }, tag: { icon: 'tag', label: 'Change tag…' },
  unmark: { icon: 'reset', label: 'Cancel deletion mark' }, preview: { icon: 'preview', label: 'Open task' },
};
for (const [id, choice] of Object.entries(actionChoices)) choice.icon = slotted(`action-${id}`, choice.icon);
/** Icons an action shows in some states only. CSS shows `started` and `unpin` in a row; their slots are named there too. */
const actionIcons = {
  reset: slotted('action-reset', 'reset'), started: slotted('action-started', { src: 'icons/task-ring-symbolic.svg' }), failed: slotted('action-failed', 'failed'),
  unread: slotted('action-unread', 'unread'), pinned: slotted('action-pinned', { src: 'icons/pin-filled.svg' }), unpin: slotted('action-unpin', { src: 'icons/lucide-pin-off.svg' }), actions: slotted('action-actions', 'more'),
};
/** Row badges, drawn by CSS as masks. */
const badgeIcons = {
  origin: slotted('agent-origin', { src: customIconUrl('bot') }),
  slash: slotted('row-slash', { src: 'icons/slash-command.svg' }), judge: slotted('judge-planned', { src: 'icons/lucide-gavel.svg' }), judgeOff: slotted('judge-off', { src: 'icons/lucide-gavel-off.svg' }), finished: slotted('judge-finished', { src: 'icons/lucide-circle-check-big.svg' }),
  send_back: slotted('judge-send_back', { src: 'icons/lucide-undo-2.svg' }), needs_user: slotted('judge-needs_user', { src: 'icons/lucide-message-circle-question-mark.svg' }),
};
const archiveIcons = {
  tag: slotted('archive-tag', 'tag'), id: slotted('archive-task-id', { src: 'icons/lucide-hash.svg' }), count: slotted('archive-more-lines', 'list'), at: slotted('archive-archived-at', { src: customIconUrl('clock') }), cost: slotted('archive-cost', { src: 'icons/cost.svg' }),
  done: slotted('archive-done', 'archived_done'), failed: slotted('archive-failed', 'archived_failed'), deleted: slotted('archive-deleted', 'archived_deleted'), details: slotted('archive-details', 'show_details'), hide: slotted('archive-hide', 'hide_details'),
  duplicate: slotted('archive-duplicate', 'duplicate'), summary: slotted('archive-summary', 'summary'), time: slotted('archive-time', { src: customIconUrl('timer') }), children: slotted('archive-children', { src: 'icons/pi-child.svg' }),
};
function taskActionState(task: Task): TaskActionState {
  return marked.has(task.id) ? 'marked' : isProgress(task) ? 'in_progress' : 'active';
}
const actionStateLabels: Record<TaskActionState, string> = { active: 'Not started', in_progress: 'In progress', marked: 'Marked for deletion' };
function actionChoice(id: TaskActionId, shown: TaskActionState): { icon: IconSource; label: string } {
  if (id === 'start' && shown === 'in_progress') return { icon: actionIcons.reset, label: 'Reset progress' };
  if (id === 'archive' && shown === 'in_progress') return { icon: actionIcons.failed, label: 'Mark as failed' };
  const custom = customAction(id);
  return custom ? { icon: { src: customIconUrl(custom.icon) }, label: custom.name } : actionChoices[id as Exclude<BuiltinTaskActionId, 'kitty'>];
}
function taskAction(task: Task, id: TaskActionId): { id: TaskAction; icon: IconSource; label: string } {
  if (id === 'pin' && isPinned(task)) return { id, icon: actionIcons.unpin, label: 'Unpin from top' };
  if (id === 'done') return { id, icon: actionChoices.done.icon, label: doneLabel(task) };
  if (id === 'launch') return { id, icon: actionChoices.launch.icon, label: ['Launch options…', ...launchSummary(taskLaunch(task))].join(' · ') };
  return { id: id === 'start' && isProgress(task) ? 'reset' : id, ...actionChoice(id, isProgress(task) ? 'in_progress' : 'active') };
}
/** An action's name as its button shows it: Launch options without those the task has. */
const actionText = (label: string) => label.replace(/^(Launch options)… · .*$|…$/, '$1');
function unavailable(task: Task, id: TaskActionId): boolean {
  if (id === 'resume') return !task.pi_sessions.length;
  return id === 'focus' && !isProgress(task);
}
/** What makes a row icon active, or undefined for an action that is never active. */
function activeMeaning(id: TaskActionId): string | undefined {
  if (id === 'launch') return 'the task has its own launch options';
  if (id === 'preview') return 'the task has an unread agent update';
  if (id === 'schedule') return 'the task has a reminder';
  if (id === 'pin') return 'the task is pinned to the top';
  if (id === 'link') return 'the task is linked to others';
  return customAction(id)?.mode === 'background' ? 'its command is running' : undefined;
}
function actionActive(task: Task, id: TaskActionId): boolean {
  if (id === 'launch') return !!Object.keys(taskLaunch(task)).length;
  if (id === 'preview') return unread(task);
  if (id === 'schedule') return !!(task.reminder_due_at ?? task.remind_at);
  if (id === 'pin') return isPinned(task);
  if (id === 'link') return !!chainOf(task.id);
  return runningActions.has(`${id}:${task.id}`);
}
function rowConditionMet(task: Task, id: TaskActionId, { when }: TaskActionPreferences): boolean {
  return !when?.[id] || !activeMeaning(id) || actionActive(task, id) === (when[id] === 'active');
}
function actionBlocked(task: Task, id: TaskAction): boolean {
  return id !== 'copy' && id !== 'focus' && id !== 'export' && id !== 'edit' && id !== 'preview' && (readonly || busyTasks.has(task.id) || runningActions.has(`${id}:${task.id}`));
}
// Settings lists share one keyboard and pointer interaction: drag a handle, or press the arrow keys on it. `moved` runs
// once an item has changed place. The result wires one item: where it takes a drop, and what is dragged. `across` orders
// the items left to right. `fit` returns the nearest place an item may take, or nothing where it may not go.
function reorderer<T extends string>(order: T[], locked: () => boolean, moved: (id: T, to: number) => void, across = false, fit: (id: T, to: number) => number | undefined = (_id, to) => to): (id: T, label: string, row: HTMLElement, handle: HTMLElement) => void {
  let dragging: T | undefined;
  const rows: HTMLElement[] = [], [back, forward, keys] = across ? ['ArrowLeft', 'ArrowRight', '← / →'] : ['ArrowUp', 'ArrowDown', '↑ / ↓'];
  const clearDrop = () => { for (const row of rows) row.classList.remove('drop-before', 'drop-after'); };
  const before = (row: HTMLElement, event: DragEvent) => { const rect = row.getBoundingClientRect(); return across ? event.clientX < rect.left + rect.width / 2 : event.clientY < rect.top + rect.height / 2; };
  const target = (id: T, over: T, row: HTMLElement, event: DragEvent) => {
    const at = order.indexOf(over) + (before(row, event) ? 0 : 1);
    return fit(id, at > order.indexOf(id) ? at - 1 : at);
  };
  const move = (id: T, to?: number) => {
    const from = order.indexOf(id);
    if (locked() || to === undefined || from === to || to < 0 || to >= order.length) return;
    order.splice(from, 1); order.splice(to, 0, id); moved(id, to);
  };
  return (id, label, row, handle) => {
    rows.push(row); handle.draggable = !locked();
    handle.title = `Drag to reorder ${label}; ${keys} to move`;
    handle.setAttribute('aria-description', `Drag, or press ${across ? 'Arrow Left or Arrow Right' : 'Arrow Up or Arrow Down'} to reorder.`);
    handle.addEventListener('keydown', event => {
      if (event.key !== back && event.key !== forward) return;
      event.preventDefault(); move(id, fit(id, order.indexOf(id) + (event.key === back ? -1 : 1)));
    });
    handle.addEventListener('dragstart', event => {
      if (locked() || !event.dataTransfer) { event.preventDefault(); return; }
      dragging = id; event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', id);
    });
    handle.addEventListener('dragend', () => { dragging = undefined; clearDrop(); });
    row.addEventListener('dragover', event => {
      if (!dragging || locked()) return;
      clearDrop(); if (target(dragging, id, row, event) === undefined) return;
      event.preventDefault(); if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
      row.classList.add(before(row, event) ? 'drop-before' : 'drop-after');
    });
    row.addEventListener('dragleave', event => { if (!row.contains(event.relatedTarget as Node | null)) row.classList.remove('drop-before', 'drop-after'); });
    row.addEventListener('drop', event => {
      if (!dragging || locked()) return;
      event.preventDefault();
      const moved = dragging, to = target(moved, id, row, event);
      dragging = undefined; clearDrop(); move(moved, to);
    });
  };
}
function orderedList<T extends string>(container: HTMLElement, order: T[], label: (id: T) => string, name: (id: T) => HTMLElement, locked: () => boolean, moved: (id: T, to: number) => void, populate: (row: HTMLElement, id: T) => void, fit?: (id: T, to: number) => number | undefined): void {
  const wire = reorderer(order, locked, moved, false, fit);
  container.replaceChildren();
  for (const id of order) {
    const row = el('div', undefined, 'action-setting'); row.dataset.element = id;
    const handle = button('grip', `Reorder ${label(id)}`, () => undefined, locked());
    handle.className = 'action-drag'; wire(id, label(id), row, handle);
    row.append(handle, name(id)); populate(row, id); container.append(row);
  }
}
function focusHandle(container: HTMLElement, id?: string): void {
  if (!id) return;
  const handle = container.querySelector<HTMLButtonElement>(`[data-element="${CSS.escape(id)}"] .action-drag`);
  handle?.focus({ preventScroll: true }); handle?.scrollIntoView({ block: 'nearest' });
}
/** Whether rows and menus in a state can have the item or action. Only in-progress tasks have a tab to go to. */
const rowSupports = (shown: TaskActionState, id: TaskRowElementId) => isRowItem(id) ? rowItemIn(shown, id) && (!isLayoutField(id) || rowFields.has(id)) : id === 'unmark' ? shown === 'marked'
  : id !== 'focus' || shown !== 'active';
const showInRow = (preferences: TaskActionPreferences, id: RowItemId, shown: boolean) => showRowItem(preferences, id, shown, isLayoutField(id) && !!rowFields.get(id)?.taskList);
const placeInRow = (row: TaskRowElementId[], id: TaskRowElementId, shown: boolean) => {
  if (shown === row.includes(id)) return;
  // A new button joins before the judge's mark and the Actions button that end the row.
  let end = row.length; while (row[end - 1] === 'judge' || row[end - 1] === 'actions') end--;
  if (shown) row.splice(end, 0, id); else row.splice(row.indexOf(id), 1);
};
/** The icon and name of a row item in Settings and in the toolbar's Row items. */
function rowItemChoice(id: RowItemId): { icon: IconSource; label: string } {
  if (isLayoutField(id)) return { icon: fieldIcon(rowFields.get(id) ?? { name: id.slice(6) }), label: id.slice(6) };
  const choices: Record<Exclude<RowItemId, LayoutFieldId>, [IconSource, string]> = { preset: [ownLaunchIcon, 'Preset'], 'task-id': [taskIdIcon, 'Task ID'], 'task-tag': [tagIcon, 'Tag'], progress: [progressIcon, 'In-progress count'],
    'task-text': ['edit', 'Task text'], status: [{ src: customIconUrl(statusList()[0].icon) }, 'Status'], slash: [badgeIcons.slash, 'Slash command'], origin: [badgeIcons.origin, 'Agent origin'],
    'more-lines': [countIcon, 'Body character count'], judge: [badgeIcons.judge, 'Judge'], reason: [{ src: customIconUrl('message-circle-question-mark') }, 'Reason'], actions: [actionIcons.actions, 'Actions button'] };
  const [icon, label] = choices[id]; return { icon, label };
}
const styleNames: Record<TaskRowStyle, string> = { text: 'Text only', both: 'Icon + text', icon: 'Icon only' };
function styleSelect(label: string): HTMLSelectElement {
  const select = el('select', undefined, 'style-select'); select.append(...ROW_STYLES.map(style => new Option(styleNames[style], style)));
  select.title = `${label} style`; select.setAttribute('aria-label', select.title); return select;
}
/** Saves a style, unless it is the `usual` one. */
function setStyle(layout: { styles?: Partial<Record<string, TaskRowStyle>> }, id: string, style: TaskRowStyle, usual: TaskRowStyle): void {
  const styles = { ...layout.styles }; delete styles[id];
  if (style !== usual) styles[id] = style;
  if (Object.keys(styles).length) layout.styles = styles; else delete layout.styles;
}
/** A click on the name of a list row switches its checkbox. */
function nameSwitches(row: HTMLElement, input: HTMLInputElement): void {
  const text = row.querySelector('.action-name > span')!, label = el('label', text.textContent!);
  label.htmlFor = input.id = `setting-${++settingIds}`; text.replaceWith(label);
}
function listHeading(...columns: (HTMLElement | string)[]): HTMLElement {
  const heading = el('div', undefined, 'action-setting headings'); heading.append(el('span'), ...columns.map(column => typeof column === 'string' ? el('span', column) : column)); return heading;
}
function previewHeading(name: string, more = ''): HTMLElement {
  const heading = el('p', `${name} · preview`, 'settings-heading'); heading.append(el('span', `Drag or use ← / → to reorder.${more}`, 'settings-hint')); return heading;
}
const actionStateNames: Record<TaskActionState, string> = { ...actionStateLabels, marked: 'Marked' };
/** One page: the row and menu of every state at once or of one, and beside or over them the editor of a custom action. */
function configureTaskActions(modal: Pane, select?: string): void {
  modal.panel.classList.add('action-settings');
  const draft = actionSettings(), bulk = structuredClone(state.bulkActions ?? defaultBulkActions());
  const bulkKey = (settings = defaultBulkActions()) => JSON.stringify([settings.order, [...settings.hidden].sort(), Object.entries(settings.styles ?? {}).sort()]);
  // Hidden actions are a set: their order carries no meaning.
  const key = (settings: typeof state.taskActions) => {
    const all = actionSettings(settings);
    return JSON.stringify(TASK_ACTION_STATES.map(state => {
      const { order, hidden, row, when, shown, styles } = all[state];
      return [order, [...hidden].sort(), row, ...[when, shown, styles].map(values => Object.entries(values ?? {}).sort())];
    }));
  };
  // Any change to the draft is an edit, however it was made. An open editor with changes keeps the tab unsaved.
  const archive = archiveLayout(), archiveKey = (layout = state.archiveLayout) => { const { title, below, hidden, styles } = archiveLayout(layout); return JSON.stringify([title, below, [...hidden].sort(), Object.entries(styles ?? {}).sort()]); };
  const icons = iconDraft(modal.panel, slot => !toolbarIconSlot(slot), () => locked(), () => mark());
  let statuses = taskStatuses(state.statuses);
  const draftKey = () => key(draft) + bulkKey(bulk) + archiveKey(archive) + icons.key() + statusKey(statuses);
  let changed = false, editor: ActionEditor | undefined;
  let edited = draftKey();
  const mark = () => {
    const now = draftKey(); editor?.sync();
    changed = now !== key(state.taskActions) + bulkKey(state.bulkActions) + archiveKey() + icons.savedKey() + statusKey(statusList());
    const wrong = statuses.some(statusProblem);
    save.disabled = readonly || storing || wrong; modal.note(wrong ? 'Nothing is saved until the name and text of every status are right.' : '', wrong); placeTabs[places.indexOf('status')].classList.toggle('wrong', wrong);
    modal.dirty(changed || !!editor?.dirty());
    if (now !== edited) { edited = now; modal.edited(); }
  };
  // `saving` holds the draft still while a Save writes it; an autosave writes a copy and leaves it editable.
  // `every` is All states: an edit reaches each state that supports it, and `selected` is the first.
  let selected: TaskActionState = 'active', every = true, saving = false, storing = false;
  const locked = () => readonly || saving;
  const panel = el('div'); panel.id = 'task-action-state-panel'; panel.setAttribute('role', 'tabpanel');
  const views = ['all', ...TASK_ACTION_STATES] as const, places = ['tasks', 'status', 'archive', 'bulk'] as const;
  type View = typeof views[number] | typeof places[number];
  const viewLabels: Record<View, string> = { ...actionStateLabels, all: 'All states', tasks: 'Tasks', status: 'Status', archive: 'Archive', bulk: 'Multi-select' };
  let multi = false, archived = select === 'archive', ofStatus = false, comparing = false, compact = false;
  function tabButtons<T extends View>(values: readonly T[], pick: (value: T) => void, icons?: IconSource[]): HTMLButtonElement[] {
    const tabs = values.map((value, index) => {
      const tab = button(icons?.[index] ?? null, viewLabels[value], () => pick(value)), text = { ...viewLabels, ...actionStateNames }[value];
      if (icons) labelled(tab, text); else tab.append(text);
      tab.id = `task-action-tab-${value}`; tab.setAttribute('role', 'tab'); tab.setAttribute('aria-controls', panel.id);
      tab.addEventListener('keydown', event => {
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? values.length - 1 : event.key === 'ArrowRight' ? (index + 1) % values.length : event.key === 'ArrowLeft' ? (index + values.length - 1) % values.length : undefined;
        if (next === undefined) return;
        event.preventDefault(); pick(values[next]); tabs[next].focus();
      });
      return tab;
    });
    return tabs;
  }
  function selectState(view: View): void {
    if (saving) return;
    multi = view === 'bulk'; archived = view === 'archive'; ofStatus = view === 'status';
    if (!multi && !archived && !ofStatus) { every = view === 'all' || view === 'tasks'; selected = every ? 'active' : view as TaskActionState; }
    draw();
  }
  const applyAll = button({ src: customIconUrl('list-checks') }, 'Apply to all states…', () => confirmAction('Apply to all states',
    `The other states get the row and menu of “${actionStateLabels[selected]}”. Each keeps its own first button and the actions only it has.`, 'Apply to all states',
    async () => { if (locked()) return; applyTaskActions(draft, selected); selectState('all'); }), readonly);
  // Tasks chosen again keeps the state being edited.
  const placeTabs = tabButtons(places, place => { if (place !== 'tasks' || archived || multi || ofStatus) selectState(place); }, [rowItemsIcon, { src: customIconUrl('flag') }, 'remove', 'all']);
  const tabLine = el('div', undefined, 'section-tabs'); tabLine.append(...placeTabs);
  tabLine.setAttribute('role', 'tablist'); tabLine.setAttribute('aria-label', 'Action settings');
  modal.count = unseen => placeTabs.forEach((tab, index) => nameTab(tab, viewLabels[places[index]], '', unseen(viewLabels[places[index]])));
  // The rows choose what an edit reaches: every state, or the one picked. A narrow or low window has only their tabs,
  // and one row in the panel. The rows hold controls, so the tab list owns the tabs without being around the rows.
  const stateTabs = tabButtons(views, selectState);
  stateTabs.forEach((tab, index) => tab.addEventListener('keydown', event => {
    const next = compact ? undefined : stateTabs[index + (event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : NaN)];
    if (next) { event.preventDefault(); selectState(views[stateTabs.indexOf(next)]); next.focus(); }
  }));
  const scope = el('div', undefined, 'state-rows'), scopeList = el('div', undefined, 'sr-only'), topLine = el('div', undefined, 'state-line top');
  scopeList.setAttribute('role', 'tablist'); scopeList.setAttribute('aria-label', 'Task state'); scopeList.setAttribute('aria-owns', stateTabs.map(tab => tab.id).join(' '));
  const stateLines = TASK_ACTION_STATES.map(state => {
    const line = el('div', undefined, 'state-line');
    line.addEventListener('click', event => { if (!every && state !== selected && !(event.target as Element).closest('[role=tab]')) selectState(state); });
    return line;
  });
  scope.append(scopeList, topLine, ...stateLines);
  const itemHeading = el('span'), menuHeading = el('span'), itemHeadings = listHeading(itemHeading, 'Style', 'Show'), menuHeadings = listHeading(menuHeading, 'Style', 'Row', 'Menu');
  for (const headings of [itemHeadings, menuHeadings]) headings.classList.add('menu-headings');
  const rowItems = el('div', undefined, 'row-items-list'), items = el('div', undefined, 'action-settings-list');
  rowItems.setAttribute('role', 'group'); rowItems.setAttribute('aria-label', 'Row order'); items.setAttribute('role', 'group'); items.setAttribute('aria-label', 'Menu order');
  const create = labelled(button('add', 'New custom action…', () => openEditor(), readonly), 'Custom action');
  const createLine = el('div', undefined, 'controls action-create');
  createLine.append(create);
  const rowHeading = el('p', undefined, 'settings-heading'), wideHeading = previewHeading('Task row', ' Actions that don’t fit move to the menu.');
  const single = el('div', undefined, 'task-layout'), multiple = el('div', undefined, 'bulk-preview');
  const archiveBox = el('div', undefined, 'archive-layout'), statusBox = el('div', undefined, 'status-settings'); panel.append(single, statusBox, multiple, archiveBox);
  single.dataset.section = viewLabels.tasks; multiple.dataset.section = viewLabels.bulk; archiveBox.dataset.section = viewLabels.archive; statusBox.dataset.section = viewLabels.status;
  const compactRows = el('div', undefined, 'compact-rows');
  const compare = button({ src: customIconUrl('layers') }, 'Show other states', () => { comparing = !comparing; drawPreview(); compare.focus({ preventScroll: true }); });
  compare.classList.add('compare-toggle'); compare.append(el('span'));
  single.append(rowHeading, compactRows, itemHeadings, rowItems, menuHeadings, items);
  const status = el('span', undefined, 'sr-only'); status.setAttribute('aria-live', 'polite');
  const page = el('div', undefined, 'action-layout');
  page.append(tabLine, wideHeading, scope, panel, createLine, status);
  modal.panel.append(page);
  const choice = (id: TaskRowElementId, shown = selected) => isRowItem(id) ? rowItemChoice(id) : actionChoice(id, shown);
  const title = (id: TaskRowElementId) => every && id === 'start' ? 'Start / Reset progress' : every && id === 'archive' ? 'Delete / Mark as failed' : choice(id).label;
  /** A name after its icon, and before the icons it has in other cases. Each icon is a button that changes it. */
  const named = (text: string, first: HTMLElement, ...others: [IconSource, string][]) => {
    const label = el('span', undefined, 'action-name'); label.append(first, el('span', text), ...others.map(([icon, name]) => icons.control(icon, name))); return label;
  };
  const otherIcons = (id: TaskRowElementId): [IconSource, string][] => id === 'start' && every ? [[actionIcons.reset, 'Reset progress']] : id === 'archive' && every ? [[actionIcons.failed, 'Mark as failed']]
    : id === 'done' && (every || selected === 'in_progress') ? [[actionIcons.started, 'Started task']]
    : id === 'preview' ? [[actionIcons.unread, 'Unread agent update']] : id === 'pin' ? [[actionIcons.pinned, 'Pinned task'], [actionIcons.unpin, 'Unpin from top']]
    : id === 'preset' ? [[tagLaunchIcon, 'Launch options from the tag']]
    : id === 'judge' ? [[badgeIcons.judgeOff, 'Will not be judged'], [badgeIcons.finished, verdictLabels.finished], [badgeIcons.send_back, verdictLabels.send_back], [badgeIcons.needs_user, verdictLabels.needs_user]] : [];
  /** What the first icon stands for, where others follow it. */
  const firstIcons: Partial<Record<TaskRowElementId, string>> = { preset: 'Own launch options', judge: 'Will be judged' };
  /** The icon of a field is part of its definition. */
  const fieldButton = (field: { name: string; icon?: string }) => { const b = button(fieldIcon(field), `Change icon of ${field.name} in Fields`, () => modal.go('fields', field.name)); b.className = 'icon-change'; return b; };
  /** What a status is called and how it looks has a tab of its own. */
  const statusLink = () => { const b = button({ src: customIconUrl(statuses[0].icon) }, 'Set up statuses in Status', () => { selectState('status'); placeTabs[places.indexOf('status')].focus(); }); b.className = 'icon-change'; return b; };
  const name = (id: TaskRowElementId) => {
    const { icon, label } = choice(id), custom = customAction(id);
    if (isLayoutField(id)) return named(label, fieldButton(rowFields.get(id)!));
    if (id === 'status') return named(label, statusLink());
    // The icon of a custom action is saved with it, in its editor.
    return named(title(id), custom ? iconButton(icon, label, () => openEditor(custom, undefined, undefined, true), locked()) : icons.control(icon, firstIcons[id] ?? label), ...otherIcons(id));
  };
  const position = (id: TaskRowElementId, to: number, of: number) => { mark(); status.textContent = `${title(id)}, position ${to + 1} of ${of}`; };
  const check = (label: string, checked: boolean, changed: (checked: boolean) => void) => {
    const input = settingCheckbox(checked); input.title = label; input.setAttribute('aria-label', label); input.disabled = locked();
    input.addEventListener('change', () => { changed(input.checked); mark(); }); return input;
  };
  // An edit reaches each state in scope that supports the item; the others keep theirs.
  const previewed = (state: TaskActionState, id: TaskRowElementId) => rowSupports(state, id) && rowShows(draft[state], id);
  const targets = (id: TaskRowElementId) => every ? TASK_ACTION_STATES.filter(state => rowSupports(state, id)) : [selected];
  const names = (states: readonly TaskActionState[]) => states.map(state => actionStateNames[state]).join(', ');
  const limits = (id: TaskRowElementId) => {
    const among = targets(id), missing = TASK_ACTION_STATES.filter(state => !among.includes(state));
    return !every || !missing.length ? '' : among.length === 1 ? `For ${names(among)} only` : missing[0] === 'active' ? `For all but ${names(missing)}` : `Not for ${names(missing)}`;
  };
  /** Where a setting is on, or nothing while every state in scope agrees. */
  const split = (id: TaskRowElementId, on: (state: TaskActionState) => boolean) => {
    const among = targets(id), shown = among.filter(on), off = among.filter(state => !on(state));
    return !shown.length || !off.length ? '' : among.length === TASK_ACTION_STATES.length && off.length === 1 ? `On: all but ${names(off)}` : `On: ${names(shown)}`;
  };
  const note = (text: string) => el('span', text, 'scope-note');
  // Redrawing replaces the control just used: the focus goes to the new one.
  const redraw = (label: string) => {
    drawPreview(); drawItems(); drawList();
    panel.querySelector<HTMLElement>(`:is(input, select)[aria-label="${CSS.escape(label)}"]`)?.focus({ preventScroll: true });
  };
  const scoped = (label: string, id: TaskRowElementId, on: (state: TaskActionState) => boolean, set: (state: TaskActionState, shown: boolean) => void) => {
    const among = targets(id), mixed = split(id, on);
    const input = check(label, among.every(on), checked => { for (const state of among) set(state, checked); redraw(label); });
    if (mixed) { input.indeterminate = true; input.title = `${label} · ${mixed} · Click to show in every state`; }
    return input;
  };
  const isInRow = (id: TaskRowElementId) => (state: TaskActionState) => rowShows(draft[state], id);
  const inRow = (id: TaskRowElementId) => scoped(`Show ${title(id)} in row`, id, isInRow(id), (state, shown) => {
    if (isRowItem(id)) showInRow(draft[state], id, shown); else placeInRow(draft[state].row, id, shown);
  });
  /** Shows Mixed while the states in scope differ, and returns which has what. A choice sets this one value in all of them. */
  function scopedSelect(select: HTMLSelectElement, label: string, id: TaskRowElementId, get: (state: TaskActionState) => string, set: (state: TaskActionState, value: string) => void): string {
    const among = targets(id), used = [...select.options].map(option => [option.value, option.text]).filter(([value]) => among.some(state => get(state) === value));
    select.setAttribute('aria-label', label); select.disabled = locked();
    if (used.length > 1) { const mixed = new Option('Mixed', 'mixed'); mixed.disabled = true; select.prepend(mixed); }
    select.value = used.length > 1 ? 'mixed' : get(among[0]);
    select.onchange = () => { for (const state of among) set(state, select.value); redraw(label); mark(); };
    return used.length > 1 ? used.map(([value, text]) => `${text}: ${names(among.filter(state => get(state) === value))}`).join(' · ') : '';
  }
  /** The style list of an item or button, and which state has what while they differ. */
  const styled = (id: TaskRowElementId): [HTMLSelectElement, string] => {
    const label = title(id).replace(/…$/, '') + (isLayoutField(id) ? ' field' : ''), select = styleSelect(label);
    return [select, scopedSelect(select, select.title, id, state => rowStyle(draft[state], id), (state, style) => setStyle(draft[state], id, style as TaskRowStyle, rowStyle({}, id)))];
  };
  /** Says in `heading` which states order the list differently. The result marks the handles of the items that differ. */
  function differing<T extends TaskRowElementId>(heading: HTMLElement, order: T[], own: (state: TaskActionState) => T[]): (row: HTMLElement, id: T) => void {
    const moved = TASK_ACTION_STATES.map(state => ({ state, ids: every ? strays(own(state), order) : [] })).filter(({ ids }) => ids.length);
    if (moved.length) {
      const differ = note(`Order differs in ${names(moved.map(({ state }) => state))}`); differ.classList.add('apart');
      differ.title = 'Marked items stand elsewhere in those states. Hover their handles for the positions.'; heading.append(differ);
    }
    return (row, id) => {
      if (!moved.some(({ ids }) => ids.includes(id))) return;
      const grip = row.querySelector<HTMLButtonElement>('.action-drag')!;
      grip.classList.add('apart'); grip.title += ` · Now ${targets(id).map(state => `${actionStateNames[state]} ${own(state).indexOf(id) + 1}`).join(', ')}`;
    };
  }
  const itemHints: Partial<Record<TaskRowElementId, string>> = {
    preset: 'The icon of the task’s launch preset. A click opens its launch options.', progress: 'How many tasks with the same tag are in progress.', slash: 'The slash command on the last line of the task.', origin: 'A robot on tasks an agent created.',
    'more-lines': 'How many characters are below the title.', status: 'Who is next on a task you started: you, Pinote or an agent. Hover it for the reason. Names, icons and colours are in the Status tab.',
    reason: 'Why a started task waits for you, in a line below its title. It has no place of its own to move. Windows narrower than 560 px leave it out.',
    judge: 'A gavel on tasks the judge will check once their agent stops, crossed out on those it will not: a click then asks for one check. The task page shows it too, and the verdict.',
  };
  /** The row's items in its order, also those not shown. The action buttons between them have their own list, and move in the preview. */
  function drawItems(focus?: TaskRowElementId): void {
    const order = draft[selected].row.filter(id => isRowItem(id) && (!isLayoutField(id) || rowFields.has(id)) && (every || rowSupports(selected, id))), before = [...order];
    itemHeading.replaceChildren('Row items', el('span', ' · drag to reorder', 'menu-hint'));
    const markMoved = differing(itemHeading, order, state => draft[state].row.filter(id => isRowItem(id) && rowSupports(state, id)));
    orderedList(rowItems, order, title, name, locked, (id, to) => {
      moveAll('row', selected, id, before, order, isRowItem); drawPreview(); position(id, to, order.length); drawItems(id);
    }, (row, id) => {
      markMoved(row, id); row.title = itemHints[id] ?? '';
      if (id === 'task-text') { row.append(el('span'), el('span', 'Always', 'settings-hint always-shown')); return; }
      const text = [split(id, isInRow(id)), limits(id)].filter(Boolean).join(' · '), [select, mixed] = styled(id), input = inRow(id);
      nameSwitches(row, input); if (text) row.querySelector('.action-name')!.append(note(text));
      row.append(select, input);
      if (mixed) { row.classList.add('noted'); row.append(note(mixed)); }
    });
    if (every || rowSupports(selected, ROW_REASON)) {
      const line = el('div', undefined, 'action-setting'), input = inRow(ROW_REASON), limit = limits(ROW_REASON); line.dataset.element = ROW_REASON; line.title = itemHints[ROW_REASON]!;
      line.append(el('span'), name(ROW_REASON), el('span'), input); nameSwitches(line, input); if (limit) line.querySelector('.action-name')!.append(note(limit));
      rowItems.querySelector('[data-element="task-text"]')!.after(line);
    }
    focusHandle(rowItems, focus);
  }
  // All states lists the menu of Not started, with the slot it saves for Go to Kitty tab.
  const listed = (id: TaskRowElementId, state: TaskActionState) => rowSupports(state, id) || every && id === 'focus' && state === 'active';
  // Moving an item back, before any other change, restores what each state had and not only the order on show.
  let trail: { key: string; last: string; steps: Map<string, Record<TaskActionState, string[]>> } | undefined;
  /** Moves an item of the list on show, that of state `shown`, in every state in scope. `shows` tells which items that list has in a state. */
  function moveAll(kind: 'row' | 'order', shown: TaskActionState, id: TaskRowElementId, before: TaskRowElementId[], after: TaskRowElementId[], shows: (item: TaskRowElementId, state: TaskActionState) => boolean): void {
    const saved = () => Object.fromEntries(TASK_ACTION_STATES.map(state => [state, [...draft[state][kind]]])) as Record<TaskActionState, string[]>;
    const key = [kind, shown, id, every, before.length].join(), start = saved();
    if (trail?.key !== key || trail.last !== JSON.stringify(start)) trail = { key, last: '', steps: new Map() };
    trail.steps.set(before.join(), start);
    const known = trail.steps.get(after.join());
    // Only Marked has Cancel deletion mark: it goes where the list shows it, as the others' order is not its own.
    if (every && kind === 'order' && id === 'unmark') {
      const rest: TaskActionId[] = draft.marked.order.filter(item => item !== id), at = after.indexOf(id);
      draft.marked.order = known?.marked as TaskActionId[] ?? rest.toSpliced(at ? rest.indexOf(after[at - 1] as TaskActionId) + 1 : 0, 0, id);
    }
    else for (const state of every ? TASK_ACTION_STATES : [shown]) {
      // Only Marked has Cancel deletion mark: for the others nothing passed it.
      const all: TaskRowElementId[] = draft[state][kind], has = (ids: TaskRowElementId[]) => state === 'marked' ? ids : ids.filter(item => item !== 'unmark');
      const own = state === shown ? after.filter(item => all.includes(item)) : moveAlike(all.filter(item => item === id || shows(item, state)), id, has(before), has(after));
      // Items the list leaves out keep their places among the others.
      Object.assign(draft[state], { [kind]: known ? [...known[state]] : moveBeside(all, own, id) });
    }
    trail.last = JSON.stringify(saved());
  }
  /** Makes a preview its row's order control: its items act on nothing, and are dragged or moved with ← / →. */
  function movable<T extends string>(nodes: [T, HTMLElement][], order: T[], label: (id: T) => string, place: string, moved: (id: T, to: number) => void): void {
    const wire = reorderer(order, locked, moved, true);
    for (const [id, item] of locked() ? [] : nodes) {
      item.tabIndex = 0; item.setAttribute('role', 'button'); item.removeAttribute('aria-checked'); wire(id, label(id), item, item);
      item.setAttribute('aria-label', `Reorder ${label(id)} in ${place}`);
    }
  }
  function previewRow(shown: TaskActionState): HTMLElement {
    const node = el('div', undefined, `task-row layout-preview${shown === 'in_progress' ? ' progress' : shown === 'marked' ? ' marked' : ''}`);
    node.dataset.state = shown; node.setAttribute('role', 'group'); node.setAttribute('aria-label', `Row order · ${actionStateLabels[shown]}`); node.inert = locked() || !every && shown !== selected;
    const preferences = draft[shown], row = preferences.row.filter(id => previewed(shown, id)), before = [...row];
    const sample: Task = { id: 0, text: 'Configure the task row\n/review src/main.ts', tag: 'pinote', state: shown === 'in_progress' ? 'in_progress' : 'active', created_at: '', updated_at: '', remind_at: null, reminder_due_at: null, archived_at: null, agent_notes: {}, agent_event_id: 0, pi_sessions: [], agent_origin: null, creator_session: null, related_task_id: null, agent_status: null, agent_report: null, agent_feedback: null };
    const content = taskContent(sample, { ...preferences, row }, true), nodes = Array.from(content.querySelectorAll<HTMLElement>('[data-row-element]'), (item): [TaskRowElementId, HTMLElement] => [item.dataset.rowElement as TaskRowElementId, item]);
    const badge = content.querySelector<HTMLElement>('.task-status'); if (badge) drawSampleStatus(badge, statuses);
    if (shown === 'in_progress' && rowShows(preferences, ROW_REASON)) content.querySelector('.task-title')!.append(el('span', 'PR #12 checks failed', `task-reason${saysReason(statusFor('stopped', statuses), preferences) ? ' in-status' : ''}`));
    movable(nodes, row, id => choice(id, shown).label, 'row', (id, to) => {
      moveAll('row', shown, id, before, row, (item, state) => previewed(state, item)); drawPreview(id, shown); drawItems(); position(id, to, row.length);
    });
    node.append(content); return node;
  }
  function drawPreview(focus?: string, from = selected): void {
    const states = !compact ? TASK_ACTION_STATES : [selected, ...TASK_ACTION_STATES.filter(state => every && comparing && state !== selected)];
    // Drawing takes the state tabs out and back in, which loses the focus.
    const rows = states.map(previewRow), tab = stateTabs.find(tab => tab === document.activeElement);
    topLine.replaceChildren(stateTabs[0]);
    stateLines.forEach((line, index) => {
      line.classList.toggle('dim', !every && TASK_ACTION_STATES[index] !== selected);
      line.replaceChildren(stateTabs[index + 1], ...compact ? [] : [rows[index]]);
    });
    rowHeading.hidden = compactRows.hidden = !compact; wideHeading.hidden = compact || archived || multi || ofStatus;
    rowHeading.replaceChildren(`Task row · ${actionStateNames[selected]}`, ...every ? [compare] : []);
    compare.title = compare.lastElementChild!.textContent = comparing ? 'Hide other states' : 'Show other states'; compare.setAttribute('aria-label', compare.title); compare.setAttribute('aria-expanded', String(comparing));
    compactRows.replaceChildren(...compact ? rows.flatMap((row, index) => index ? [el('p', actionStateLabels[states[index]], 'compare-name'), row] : [row]) : []);
    // One Tab stop per item: a move reaches every state, so the same item in the rows below is a repeat.
    const seen = new Set<string | undefined>();
    if (every) for (const row of rows) for (const item of row.querySelectorAll<HTMLElement>('[data-row-element]')) {
      if (seen.has(item.dataset.rowElement)) item.tabIndex = -1;
      seen.add(item.dataset.rowElement);
    }
    fitTaskRows();
    if (focus) rows[states.indexOf(from)]?.querySelector<HTMLElement>(`[data-row-element="${CSS.escape(focus)}"]`)?.focus({ preventScroll: true }); else tab?.focus({ preventScroll: true });
  }
  function fitRows(): void {
    fitBars();
    const next = page.clientWidth <= 500 || innerHeight <= 765; // The new-task editor takes part of the height.
    if (!page.clientWidth || next === compact) return;
    // The focus stays on the row item that is drawn again.
    const at = page.contains(document.activeElement) ? document.activeElement as HTMLElement : undefined;
    compact = next; page.classList.toggle('compact', compact);
    drawPreview(at?.dataset.rowElement, at?.closest<HTMLElement>('.layout-preview')?.dataset.state as TaskActionState | undefined);
  }
  // Only actions that can be active offer the choice, and only while a row shows them.
  function rowCondition(id: TaskActionId): [HTMLSelectElement, string] | undefined {
    const meaning = activeMeaning(id);
    if (!meaning || !targets(id).some(isInRow(id))) return;
    const select = el('select', undefined, 'row-condition');
    select.append(new Option('Always', ''), new Option('If active', 'active'), new Option('If not active', 'inactive'));
    select.title = `When to show it in the row. Active: ${meaning}.`;
    return [select, scopedSelect(select, `When to show ${title(id)} in row`, id, state => draft[state].when?.[id] ?? '', (state, value) => {
      const preferences = draft[state], when = preferences.when ??= {};
      if (value) when[id] = value as TaskRowCondition; else delete when[id];
      if (!Object.keys(when).length) delete preferences.when;
    })];
  }
  function drawList(focus?: TaskActionId): void {
    const order = draft[selected].order.filter(id => listed(id, selected)), menu = (state: TaskActionState) => draft[state].order.filter(id => rowSupports(state, id));
    // Cancel deletion mark stands where the menu of Marked, the only one with it, has it among these.
    if (every) { const marked = draft.marked.order, at = marked.slice(0, marked.indexOf('unmark')).findLast(id => order.includes(id)); order.splice(at ? order.indexOf(at) + 1 : 0, 0, 'unmark'); }
    const before = [...order];
    menuHeading.replaceChildren('Actions', el('span', ' · drag to reorder the menu', 'menu-hint'));
    const markMoved = differing(menuHeading, order, menu);
    orderedList(items, order, title, name, locked, (id, to) => {
      moveAll('order', selected, id, before, order, (item, state) => listed(item, state)); position(id, to, order.length); drawList(id);
    }, (row, id) => {
      markMoved(row, id);
      const caption = row.querySelector('.action-name')!, isInMenu = (state: TaskActionState) => !draft[state].hidden.includes(id);
      const custom = customAction(id), condition = rowCondition(id), [select, mixed] = styled(id), rowText = split(id, isInRow(id)), menuText = split(id, isInMenu);
      const text = [rowText && (menuText ? `Row: ${rowText}` : rowText), menuText && `Menu: ${menuText}`, limits(id)].filter(Boolean).join(' · ');
      if (text) caption.append(note(text));
      if (custom) { const editing = button('edit', `Edit ${custom.name.replace(/…$/, '')}…`, () => openEditor(custom)); editing.classList.add('action-edit'); caption.append(editing); }
      if (condition) caption.append(condition[0]);
      row.append(select, inRow(id), scoped(`Show ${title(id)} in menu`, id, isInMenu, (state, shown) => {
        const hidden = draft[state].hidden.filter(value => value !== id); draft[state].hidden = shown ? hidden : [...hidden, id];
      }));
      const notes = [condition?.[1], mixed].filter(Boolean).join(' · ');
      if (notes) { row.classList.add('noted'); row.append(note(notes)); }
    });
    focusHandle(items, focus);
  }
  const bulkPreview = el('div', undefined, 'bulk-bar'), bulkList = el('div');
  const sample = el('div'); sample.append(bulkPreview);
  for (const [i, title] of ['Review release notes', 'Update the screenshots', 'Publish the release'].entries()) {
    const row = el('div', undefined, 'task-row'), content = el('div', undefined, 'task-content bulk-task');
    const box = el('input'); box.type = 'checkbox'; box.checked = i < 2;
    row.inert = true; content.append(box, el('span', title)); row.append(content); sample.append(row);
  }
  multiple.append(previewHeading('Selection toolbar'), sample, listHeading('Actions · drag to reorder', 'Style', 'Show'), bulkList);
  const bulkMoved = (id: BulkActionId, to: number, of: number) => { mark(); status.textContent = `${bulkLabel(id)}, position ${to + 1} of ${of}`; };
  function previewBulk(focus?: BulkActionId): void {
    const clones: [BulkActionId, HTMLButtonElement][] = [], order: BulkActionId[] = [];
    const [all, count, ...rest] = bulkNodes(bulk, false, id => { const clone = bulkButtons[id].cloneNode(true) as HTMLButtonElement; clone.disabled = false; clones.push([id, clone]); order.push(id); return clone; });
    const box = all.cloneNode(true) as HTMLInputElement, text = count.cloneNode() as HTMLElement, cancel = rest.pop()!.cloneNode(true) as HTMLElement;
    box.indeterminate = true; text.textContent = '2 selected'; text.removeAttribute('role'); box.inert = cancel.inert = true;
    bulkPreview.replaceChildren(box, text, ...rest, cancel); fitBars();
    movable(clones, order, bulkLabel, 'selection toolbar', (id, to) => { bulk.order = moveBeside(bulk.order, order, id); drawBulk(id, true); bulkMoved(id, to, order.length); });
    if (focus) clones.find(([id]) => id === focus)?.[1].focus({ preventScroll: true });
  }
  function drawBulk(focus?: BulkActionId, inPreview = false): void {
    previewBulk(inPreview ? focus : undefined);
    orderedList(bulkList, bulk.order, bulkLabel, id => named(bulkLabel(id), icons.control(bulkIcons[id], bulkLabel(id))), locked, (id, to) => { drawBulk(id); bulkMoved(id, to, bulk.order.length); }, (row, id) => {
      const select = styleSelect(bulkLabel(id)), input = check(`Show ${bulkLabel(id)} in selection toolbar`, !bulk.hidden.includes(id), shown => {
        bulk.hidden = shown ? bulk.hidden.filter(value => value !== id) : [...bulk.hidden, id]; previewBulk();
      });
      select.value = bulkStyle(bulk, id); select.disabled = locked();
      select.onchange = () => { setStyle(bulk, id, select.value as TaskRowStyle, bulkStyle({}, id)); previewBulk(); mark(); };
      nameSwitches(row, input); row.append(select, input);
    });
    if (!inPreview) focusHandle(bulkList, focus);
  }
  // Pi's settings turn summaries on and off while this page stays open.
  let summariesOff = false;
  function fitSample(): void {
    const sample = archiveBox.querySelector<HTMLElement>('.archive-sample'), sticky = archived && !!sample && !matchMedia('(max-height: 485px)').matches && sample.offsetHeight < panel.clientHeight / 2.5;
    sample?.classList.toggle('sticky', sticky); panel.style.scrollPaddingTop = sticky ? `${sample!.offsetHeight}px` : '';
  }
  /** The Archive's rows: a sample, then the items of the title line and those below it, each list with its own order. */
  function drawArchive(focus?: ArchiveItemId): void {
    const fields = archiveFields();
    const about = (id: ArchiveItemId): { icon: IconSource; label: string } => {
      if (isLayoutField(id)) return { icon: fieldIcon(fields.get(id)!), label: id.slice(6) };
      const choices: Record<Exclude<ArchiveItemId, LayoutFieldId>, [IconSource, string]> = { 'archive-state': [archiveIcons.done, 'Status'], 'task-id': [archiveIcons.id, 'Task ID'], 'task-text': ['edit', 'Task text'], 'more-lines': [archiveIcons.count, 'Body character count'],
        'task-tag': [archiveIcons.tag, 'Tag'], 'archived-at': [archiveIcons.at, 'Archive time'], details: [archiveIcons.details, 'Show details'], duplicate: [archiveIcons.duplicate, 'Duplicate task'],
        summary: [archiveIcons.summary, 'Agent summary'], 'work-time': [archiveIcons.time, 'Agent time'], cost: [archiveIcons.cost, 'Agent cost'], children: [archiveIcons.children, 'Pi Child tasks'] };
      const [icon, label] = choices[id]; return { icon, label };
    };
    const caption = (id: ArchiveItemId) => {
      const { icon, label } = about(id);
      if (isLayoutField(id)) return named(label, fieldButton(fields.get(id)!));
      const others: [IconSource, string][] = id === 'archive-state' ? [[archiveIcons.failed, 'Status: Failed'], [archiveIcons.deleted, 'Status: Deleted']] : id === 'details' ? [[archiveIcons.hide, 'Hide details']] : [];
      return named(label, icons.control(icon, id === 'archive-state' ? 'Status: Completed' : label), ...others);
    };
    const sample = { id: 1234, text: 'Fix the login redirect\n\nKeep the page that was open.', tag: 'Tag', state: 'done', archived_at: new Date().toISOString(), agent_notes: {}, agent_report: 'The login now returns to the page that was open.' } as unknown as Task;
    const preview = el('div', undefined, 'layout-preview archive-preview');
    preview.append(archiveRow(sample, archive, { sample: true, generated: true, children: { count: 2, usd: 0.012, partial: false }, run: { worked: 754000, running: [], finished: Date.now(), usd: 0.184, partial: false, pending: false } }));
    const sticky = el('div', undefined, 'archive-sample'); sticky.append(previewHeading('Archive row'), preview); archiveBox.replaceChildren(sticky);
    const lists = (['title', 'below'] as const).map(zone => {
      const heading = listHeading(zone === 'title' ? 'Title line · drag to reorder' : 'Below the title, when the task has it · drag to reorder', 'Style', 'Show');
      const box = el('div'), order = archive[zone].filter(id => !isLayoutField(id) || fields.has(id)), label = (id: ArchiveItemId) => about(id).label;
      const moved = (id: ArchiveItemId, to: number, among: ArchiveItemId[], draw: () => void) => { archive[zone] = moveBeside(archive[zone], among, id); draw(); mark(); status.textContent = `${label(id)}, position ${to + 1} of ${among.length}`; };
      // Each line of the preview takes its own items only.
      const nodes = Array.from(preview.querySelectorAll<HTMLElement>('[data-item]'), (node): [ArchiveItemId, HTMLElement] => [node.dataset.item as ArchiveItemId, node]).filter(([id]) => order.includes(id)), inPreview = nodes.map(([id]) => id);
      movable(nodes, inPreview, label, 'Archive row', (id, to) => moved(id, to, inPreview, () => { drawArchive(); archiveBox.querySelector<HTMLElement>(`.archive-preview [data-item="${CSS.escape(id)}"]`)?.focus({ preventScroll: true }); }));
      box.setAttribute('role', 'group'); box.setAttribute('aria-label', zone === 'title' ? 'Title line order' : 'Order below the title');
      orderedList(box, order, label, caption, locked, (id, to) => moved(id, to, order, () => drawArchive(id)), (row, id) => {
        if (id === 'task-text') { row.append(el('span'), el('span', 'Always', 'settings-hint always-shown')); return; }
        const select = styleSelect(label(id)), again = (control: string) => { drawArchive(); archiveBox.querySelector<HTMLElement>(`[data-element="${CSS.escape(id)}"] ${control}`)?.focus({ preventScroll: true }); };
        select.value = rowStyle(archive, id, fields); select.disabled = locked();
        select.onchange = () => { setStyle(archive, id, select.value as TaskRowStyle, rowStyle({}, id, fields)); again('select'); mark(); };
        const input = check(`Show ${label(id)} in Archive`, !archive.hidden.includes(id), shown => {
          archive.hidden = shown ? archive.hidden.filter(value => value !== id) : [...archive.hidden, id]; again('input');
        });
        nameSwitches(row, input); row.append(select, input);
      });
      archiveBox.append(heading, box); return box;
    });
    const hint = el('p', 'Saved fields are added and edited in Fields. “Show in task list” there does not affect the Archive.', 'settings-hint'); archiveBox.append(hint); fitBars();
    summariesOff = !summaryModel(state);
    if (summariesOff) lists[1].querySelector('[data-element="summary"]')?.after(el('p', 'Saved summaries are shown. To get new ones for your own tasks, turn on Task summaries in Pi.', 'settings-hint archive-hint'));
    fitSample(); for (const list of lists) focusHandle(list, focus);
  }
  const statusItems = el('div'), statusNotes = el('p', undefined, 'settings-hint'), statusHeading = listHeading('', 'Name', 'Text', 'Colour', 'Click', 'Show', 'Shown for · click one to move it');
  // The whole list counts as one setting for the New mark.
  const statusCaption = el('span', undefined, 'action-name'); statusCaption.append(el('span', 'Icon')); statusHeading.children[1].replaceWith(statusCaption); statusHeading.dataset.element = 'statuses';
  statusNotes.textContent = 'Click what a status shows for to move it to another one. Text takes {name}, {reason} (a word or two, such as CI) and {time}. An empty one takes the punctuation before it along. The list is the order of “By status” in Window, top first. It does not decide which status a task has.';
  const addStatus = labelled(button('add', 'New status', () => {
    const added = newStatus(`own-${crypto.randomUUID().slice(0, 8)}`); statuses.push(added); drawStatuses(added.id, '.status-name'); statusItems.querySelector<HTMLInputElement>(`[data-element="${added.id}"] .status-name`)?.select(); mark();
  }), 'New status'), addLine = el('div', undefined, 'controls action-create'); addLine.append(addStatus);
  const ruleHeading = el('p', 'Which one counts · fixed', 'settings-heading'), rules = el('ol', undefined, 'status-rules');
  const ruleNotes = el('p', 'Pinote takes the first of these that is true, whatever you set above: in another order, a status could be false. Two agents at work on one task are an alert that needs your choice, and only a question comes before that. Once you typed after an agent stopped, what comes by itself no longer counts. Where a click goes is as set under Click.', 'settings-hint');
  statusBox.append(statusHeading, statusItems, addLine, statusNotes, ruleHeading, ruleNotes, rules);
  const drawRules = () => rules.replaceChildren(...SITUATION_IDS.map(id => {
    const line = el('li'), status = statusFor(id, statuses); line.append(el('strong', SITUATIONS[id].label), ` → ${status.name.trim() || 'unnamed'}${status.hidden ? ' (not shown)' : ''}`, el('span', ` · a click ${clickOpens(id, status).map(opens => opensText[opens]).join(' or ')}`, 'settings-hint')); return line;
  }));
  /** Puts a situation into the status the user picks. */
  function moveSituation(id: Situation): void {
    const from = statusFor(id, statuses), menu = layer(`Move “${SITUATIONS[id].label}” to`), list = el('div', undefined, 'status-choices');
    for (const status of statuses) if (status !== from) {
      const look = el('span', undefined, 'status-look'), choice = button(null, status.name, () => {
        if (locked()) return;
        from.on = from.on.filter(one => one !== id); status.on.push(id); menu.close(); drawStatuses(status.id, `[data-situation="${id}"]`); mark(); say(`${SITUATIONS[id].label} moved to ${status.name}`);
      });
      dressStatus(look, status); choice.append(look, el('span', status.name)); list.append(choice);
    }
    menu.panel.append(list); list.querySelector('button')?.focus();
  }
  function deleteStatus(gone: TaskStatus): void {
    const others = statuses.filter(status => status !== gone), known = SITUATION_IDS.filter(id => gone.on.includes(id)), dialog = layer(`Delete “${gone.name}”?`), to = el('select');
    to.append(...others.map(({ id, name }) => new Option(name, id)));
    if (gone.on.length) {
      const label = el('label', 'Show instead'); label.append(to);
      dialog.panel.append(el('p', known.length ? `It shows for: ${known.map(id => SITUATIONS[id].label).join(', ')}.` : 'A newer Pinote shows it for something.'), label);
    } else dialog.panel.append(el('p', 'It shows for nothing.'));
    dialogButtons(dialog.panel, dialog.close, 'Delete status', () => {
      if (locked()) return;
      others.find(({ id }) => id === to.value)!.on.push(...gone.on); statuses = others;
      dialog.close(); drawStatuses(gone.on.length ? to.value : others[0].id); mark(); say(`${gone.name} deleted`);
    }, true);
  }
  const say = (text: string) => { status.textContent = text; };
  /** `focus` names the status whose control, its handle without one, gets the focus. */
  function drawStatuses(focus?: string, control = '.action-drag'): void {
    const order = statuses.map(({ id }) => id), of = (id: string) => statuses.find(status => status.id === id)!;
    orderedList(statusItems, order, id => of(id).name, id => {
      const own = of(id), b = button(null, '', () => chooseActionIcon(own.icon, icon => { if (locked()) return; own.icon = icon; drawStatuses(id, '.icon-change'); mark(); }), locked());
      b.className = 'icon-change status-look'; dressStatus(b, own); return b;
    }, locked, (id, to) => { statuses = order.map(of); drawStatuses(id); mark(); say(`${of(id).name}, position ${to + 1} of ${order.length}`); }, (row, id) => {
      const own = of(id), problem = el('p', undefined, 'warning status-problem'), [handle, icon] = row.children as unknown as HTMLElement[]; row.setAttribute('role', 'group');
      // A new name also renames the controls of its row.
      const relabel = () => {
        row.setAttribute('aria-label', own.name); putLabel(icon, `Change icon: ${own.name}`); putLabel(show, `Show ${own.name} in rows`); putLabel(drop, `Delete ${own.name}…`);
        handle.setAttribute('aria-label', `Reorder ${own.name}`); handle.title = `Drag to reorder ${own.name}; ↑ / ↓ to move`;
      }; problem.setAttribute('role', 'alert');
      const validate = () => { const text = statusProblem(own) ?? ''; if (problem.textContent !== text) problem.textContent = text; problem.hidden = !text;
        row.querySelector('.status-name')!.setAttribute('aria-invalid', String(!own.name.trim())); row.querySelector('.status-text')!.setAttribute('aria-invalid', String(!!text && !!own.name.trim())); };
      const input = (key: 'name' | 'text', label: string) => {
        const box = el('input', undefined, `status-${key}`); box.value = own[key]; box.maxLength = STATUS_LIMITS[key]; box.spellcheck = false; box.disabled = locked(); box.title = label; box.setAttribute('aria-label', label);
        box.addEventListener('input', () => { own[key] = box.value; relabel(); validate(); drawRules(); mark(); }); return box;
      };
      const colour = el('select', undefined, 'status-color'); colour.append(...Object.entries(STATUS_COLORS).map(([value, name]) => new Option(name, value))); colour.value = colour.dataset.ink = statusInk(own.color); colour.disabled = locked(); colour.setAttribute('aria-label', 'Colour');
      colour.addEventListener('change', () => { own.color = colour.value; drawStatuses(id, '.status-color'); mark(); });
      const click = el('select', undefined, 'status-click'); click.append(...Object.entries(STATUS_CLICKS).map(([value, name]) => new Option(name, value))); click.value = statusClick(own); click.disabled = locked(); click.setAttribute('aria-label', 'Click'); click.title = 'Where a click on this status goes';
      click.addEventListener('change', () => { if (click.value) own.click = click.value; else delete own.click; drawRules(); mark(); });
      const show = check('', !own.hidden, shown => { if (shown) delete own.hidden; else own.hidden = true; drawRules(); });
      const chips = el('div', undefined, 'status-chips'), known = SITUATION_IDS.filter(situation => own.on.includes(situation));
      for (const situation of known) { const chip = button(null, `Move ${SITUATIONS[situation].label} to another status`, () => moveSituation(situation), locked() || order.length < 2); chip.dataset.situation = situation; chip.append(SITUATIONS[situation].label); chips.append(chip); }
      if (!known.length) chips.append(el('span', 'Nothing yet: click one of another status to move it here.', 'settings-hint'));
      const drop = button('trash', '', () => deleteStatus(own), locked() || order.length < 2); drop.classList.add('status-delete');
      row.append(input('name', 'Name'), input('text', 'Text'), colour, click, show, chips, drop, problem); relabel(); validate();
    });
    addStatus.disabled = locked() || statuses.length >= STATUS_LIMITS.count; drawRules();
    if (focus) statusItems.querySelector<HTMLElement>(`[data-element="${CSS.escape(focus)}"] ${control}`)?.focus();
  }
  function draw(): void {
    const tops = [modal.panel.scrollTop, panel.scrollTop];
    const task = !multi && !archived && !ofStatus;
    single.hidden = createLine.hidden = scope.hidden = resetAll.hidden = !task; reset.hidden = task && every; applyAll.hidden = !task || every;
    archiveBox.hidden = !archived; multiple.hidden = !multi; statusBox.hidden = !ofStatus; wideHeading.hidden = compact || !task;
    const choose = (tabs: HTMLButtonElement[], chosen: number) => {
      tabs.forEach((tab, index) => { tab.setAttribute('aria-selected', String(index === chosen)); tab.tabIndex = index === chosen ? 0 : -1; tab.disabled = saving; });
      return tabs[chosen].id;
    };
    const place = choose(placeTabs, places.indexOf(archived ? 'archive' : multi ? 'bulk' : ofStatus ? 'status' : 'tasks')), chosen = choose(stateTabs, views.indexOf(every ? 'all' : selected));
    panel.setAttribute('aria-labelledby', task ? `${place} ${chosen}` : place);
    reset.title = archived ? 'Restore default Archive rows…' : ofStatus ? 'Restore default statuses…' : `Restore default actions for ${multi ? 'Multi-select' : actionStateLabels[selected]}…`; reset.setAttribute('aria-label', reset.title);
    for (const control of [applyAll, create, reset, resetAll]) control.disabled = locked();
    if (archived) drawArchive(); else if (multi) drawBulk(); else if (ofStatus) drawStatuses(); else { drawPreview(); drawItems(); drawList(); }
    [modal.panel.scrollTop, panel.scrollTop] = tops; mark();
  }
  // The editor leaves the page once closed; `focus` names the action whose pencil gets the focus back. The focus moves
  // last: a question answered in the editor closes after this and gives the focus to what asked, which is gone.
  const closeEditor = (focus?: TaskActionId) => {
    editor?.panel.remove(); editor = undefined; modal.panel.classList.remove('editing'); mark();
    setTimeout(() => { if (editor) editor.focus(); else if (modal.panel.isConnected && !modal.panel.hidden) (items.querySelector<HTMLElement>(`[data-element="${focus}"] .action-edit`) ?? create).focus({ preventScroll: true }); });
  };
  // `like` is the action a copy is made of: the copy starts in the rows that one is in.
  function openEditor(existing?: CustomAction, copy?: CustomAction, like?: TaskActionId, icon = false): void {
    const open = () => {
      const id = existing ? customActionId(existing) : like;
      editor = customActionEditor(existing, copy, state => !!id && draft[state].row.includes(id), {
        changed: mark, closed: () => closeEditor(id),
        // A saved custom action changes the lists. The rows it is ticked for are saved with it, in the draft and
        // apart from it: the other changes of the draft wait for their own save.
        saved: (placed, rows) => {
          Object.assign(draft, actionSettings(draft));
          const previous = state.taskActions, next = actionSettings();
          if (placed) for (const [state, shown] of rows) { placeInRow(draft[state].row, placed, shown); placeInRow(next[state].row, placed, shown); }
          if (key(next) !== key(previous)) {
            state.taskActions = next;
            void track(persist()).then(renderTasks, error => { state.taskActions = previous; renderTasks(); if (modal.panel.isConnected) mark(); report(`The action is saved, but not the rows it is shown in: ${message(error)}`); });
          }
          draw(); closeEditor(placed);
        },
        duplicate: action => openEditor(undefined, action, id),
      });
      modal.footer.parentElement!.before(editor.panel); modal.panel.classList.add('editing'); editor.focus(); if (icon) editor.chooseIcon();
    };
    if (editor) editor.close(open); else open();
  }
  const reset = button('reset', 'Restore default task actions…', () => {
    const [name, description] = archived ? ['Archive rows', 'The items of the Archive’s rows, their order, icons and styles return to their defaults.']
      : multi ? ['Multi-select', 'The actions of the selection toolbar, their order, icons and styles return to their defaults.']
      : ofStatus ? ['statuses', 'The names, texts, icons, colours and order of the statuses, what each shows for and where a click goes return to their defaults. Statuses you added are deleted.']
      : [actionStateLabels[selected], `The row and menu of “${actionStateLabels[selected]}” tasks return to their defaults. Custom actions stay, in the menu only.`];
    confirmAction(`Reset ${name}`, description, `Reset ${name}`, async () => {
      if (locked()) return;
      if (archived) { icons.reset(slot => slot.startsWith('archive-')); delete archive.styles; Object.assign(archive, archiveLayout(defaultArchiveLayout())); }
      else if (multi) { icons.reset(slot => slot.startsWith('bulk-')); delete bulk.styles; Object.assign(bulk, defaultBulkActions()); }
      else if (ofStatus) statuses = defaultStatuses();
      else draft[selected] = actionSettings(defaultTaskActions())[selected];
      draw();
    }, { danger: true });
  }, readonly);
  const resetAll = button({ src: customIconUrl('refresh-cw') }, 'Restore default actions for all states…', () => confirmAction('Reset all states',
    'The row, menu and icons of every task state return to their defaults. Custom actions stay, in the menus only.', 'Reset all states',
    async () => { if (locked()) return; icons.reset(slot => !/^(archive|bulk)-/.test(slot)); Object.assign(draft, actionSettings(defaultTaskActions())); draw(); }, { danger: true }), readonly);
  const save = button('save', 'Save task actions', async () => {
    if (readonly || stopped() || storing || !stateLoaded || statuses.some(statusProblem)) return;
    const quiet = autosave();
    storing = true; save.disabled = true; if (!quiet) saving = true; modal.busy(true); if (!quiet) draw();
    const previous = state.taskActions, previousBulk = state.bulkActions, previousArchive = state.archiveLayout, previousIcons = state.icons, previousStatuses = state.statuses, restyled = statusKey(statuses) !== statusKey(statusList());
    const setStatuses = (list?: TaskStatus[]) => { if (list) state.statuses = list; else delete state.statuses; };
    if (restyled) setStatuses(savedStatuses(statuses));
    if (archiveKey(archive) !== archiveKey()) state.archiveLayout = structuredClone(archive);
    state.taskActions = structuredClone(draft);
    if (bulkKey(bulk) !== bulkKey(previousBulk)) state.bulkActions = structuredClone(bulk);
    if (icons.key() !== icons.savedKey()) setSavedIcons(icons.merged());
    try {
      await persist(); closeTaskActions(false);
      // The tasks of a deleted status cannot stay filtered by it.
      if (!Object.hasOwn(filterOptions(), statusFilter)) statusFilter = 'all';
      renderTasks(); if (restyled) renderToolbar(); for (const layer of [...layers]) if (layer.kind === 'archive' || restyled && layer.kind === 'review') layer.update?.();
    } catch (error) {
      if (previousArchive) state.archiveLayout = previousArchive; else delete state.archiveLayout;
      state.taskActions = previous; setSavedIcons(previousIcons); if (restyled) setStatuses(previousStatuses);
      if (previousBulk) state.bulkActions = previousBulk; else delete state.bulkActions;
      // A write queued meanwhile holds the failed settings: the restored ones follow it.
      void persist().catch(() => undefined);
      renderTasks(); throw error;
    } finally {
      storing = saving = false; save.disabled = readonly; modal.busy(false);
      if (modal.panel.isConnected) { if (quiet) mark(); else draw(); }
    }
  }, readonly);
  applyAll.classList.add('apply-all');
  modal.footer.append(labelled(applyAll, applyAll.title), labelled(reset, 'Reset…'), labelled(resetAll, 'Reset all…'));
  modal.saveWith(save, false, button('undo', 'Discard unsaved task action changes', () => {
    if (locked()) return;
    icons.discard(); statuses = taskStatuses(state.statuses); Object.assign(draft, actionSettings()); delete bulk.styles; Object.assign(bulk, structuredClone(state.bulkActions ?? defaultBulkActions())); delete archive.styles; Object.assign(archive, archiveLayout()); draw();
    // An open custom action asks before it loses its own changes.
    if (editor?.dirty()) editor.close();
  }));
  // Settings panes stay mounted while Fields saves changes in another tab.
  refreshTaskRow = (followed = []) => {
    for (const state of TASK_ACTION_STATES) for (const id of followed) delete draft[state].shown?.[id];
    Object.assign(draft, actionSettings(changed ? draft : state.taskActions)); const layout = archiveLayout(changed ? archive : state.archiveLayout); delete archive.styles; Object.assign(archive, layout); draw(); };
  modal.close = () => { refreshTaskRow = undefined; };
  modal.update = () => { editor?.sync(); if (archived && !saving && summariesOff === !!summaryModel(state)) drawArchive(); };
  // The sample stays in sight while it leaves room for the settings under it.
  new ResizeObserver(() => fitSample()).observe(panel); new ResizeObserver(fitRows).observe(page); fitRows(); draw(); fitWindow();
}
type ActionEditor = { panel: HTMLElement; dirty: () => boolean; focus: () => void; chooseIcon: () => void; close: (then?: () => void) => void;
  /** Follows the page: the rows the action is in, and the task the preview is for. */
  sync: () => void };
type ActionEditorHost = { changed: () => void; closed: () => void; duplicate: (copy: CustomAction) => void;
  /** `placed` is the saved action, nothing for a deleted one; `rows` is whether it is ticked for each state's row. */
  saved: (placed: TaskActionId | undefined, rows: [TaskActionState, boolean][]) => void };
/** The editor of a new or saved custom action, or of `copy` as a new one. Saving stores the whole list: a new or changed
 * command is confirmed in a native dialog. Only Test run runs a command, and only a saved one. Start in Kitty is edited
 * here too: it is saved as an action of its own identifier, and resetting it removes that. */
function customActionEditor(existing: CustomAction | undefined, copy: CustomAction | undefined, inRow: (state: TaskActionState) => boolean, host: ActionEditorHost): ActionEditor {
  const from = existing ?? copy, title = existing ? `Edit ${existing.name.replace(/…$/, '')}` : 'New custom action';
  const panel = el('section', undefined, 'action-editor'); panel.setAttribute('role', 'region'); panel.setAttribute('aria-label', title);
  const closeButton = button('close', `Close ${title}`, () => close()), header = el('header'); header.append(el('h2', title), closeButton);
  const all = state.customActions ?? [], listed = all.some(other => other.id === existing?.id);
  const name = field('Name', from?.name ?? ''); name.input.maxLength = CUSTOM_ACTION_LIMITS.name; name.input.disabled = readonly;
  let icon = from?.icon ?? 'play', tags = [...(from?.tags ?? [])], busy = false, stored = false;
  const iconName = el('span', undefined, 'settings-hint');
  const drawIcon = () => { pick.querySelector('img')!.src = customIconUrl(icon); iconName.textContent = customIconFile(icon) ? 'Your own image' : icon; };
  const chooseIcon = () => chooseActionIcon(icon, chosen => { icon = chosen; drawIcon(); changed(); });
  const pick = button({ src: customIconUrl(icon) }, 'Choose icon…', chooseIcon, readonly);
  const iconLine = el('div', undefined, 'action-icon-choice'), iconGroup = el('div', undefined, 'field-group');
  iconLine.append(pick, iconName); iconGroup.append(el('span', 'Icon'), iconLine); drawIcon();
  const commandLabel = el('label', 'Command · one argument per line, no shell'), command = el('textarea');
  command.rows = 6; command.spellcheck = false; command.value = from?.command.join('\n') ?? ''; command.disabled = readonly; commandLabel.append(command);
  // A first line written like a shell command would be looked for as one program of that whole name.
  const spaces = el('p', undefined, 'warning action-split'), spacesText = el('span'); spaces.setAttribute('role', 'status');
  const split = textButton('', () => {
    const lines = command.value.split('\n'), at = lines.findIndex(Boolean);
    lines.splice(at, 1, ...splitArguments(lines[at])); command.value = lines.join('\n'); command.focus(); changed();
  });
  split.disabled = readonly; spaces.append(spacesText, split);
  const promptLabel = el('label', 'Draft prompt'), prompt = el('textarea');
  prompt.className = 'action-prompt'; prompt.rows = 2; prompt.spellcheck = false; prompt.value = from?.prompt ?? ''; prompt.disabled = readonly; promptLabel.append(prompt);
  const unknown = el('p', undefined, 'warning'); unknown.setAttribute('role', 'status');
  const check = () => {
    syncAll();
    const lines = commandLines(command.value), parts = splitArguments(lines[0] ?? '');
    spaces.hidden = !lines.length || parts.length === 1 && parts[0] === lines[0];
    spacesText.textContent = parts.length > 1 ? 'Line 1 has spaces: it would run as one program name.' : 'Line 1 starts or ends with spaces: they would be part of the program name.';
    split.textContent = parts.length > 1 ? `Split into ${parts.length} arguments` : 'Remove the spaces'; split.title = split.textContent; split.setAttribute('aria-label', split.title);
    const missing = commandFields([...lines, prompt.value]).filter(field => !fieldDefinitions.some(definition => definition.name === field));
    unknown.textContent = missing.length ? `No field named ${missing.map(field => `“${field}”`).join(', ')}: empty unless a task has a value under that name.` : ''; unknown.hidden = !missing.length;
  };
  // What the command would run for an open task the action is shown on. The main process fills it in; nothing runs.
  const previewHeading = el('span', 'Preview'), previewCommand = el('code'), previewNote = el('span', undefined, 'settings-hint');
  // A task whose tag has a folder comes first: its preview shows where the command runs.
  const sample = () => {
    const shown = (active?.notes ?? []).filter(task => actionForTag({ tags: tags.length ? tags : undefined }, task.tag));
    return shown.find(task => active!.tags.some(tag => tag.name === task.tag && tag.folder && tag.available !== false)) ?? shown[0];
  };
  const savedAction = () => existing && customAction(customActionId(existing));
  // What a preview depends on besides the command: the task as saved, and its tag's folder. `asked` is the preview
  // under way or shown, `previewed` the one shown: a test run is for that task, as shown.
  let asked = '', previewed = '';
  const revision = (task?: Task) => task ? JSON.stringify([task.id, task.updated_at, active?.tags.find(tag => tag.name === task.tag)]) : '';
  const test = button('start', 'Test run', () => { const task = sample(), action = savedAction(); if (task && action && !dirty() && revision(task) === previewed) return runCustomAction(task, { ...action, start: false }).finally(offerTest); });
  const previewBox = el('div', undefined, 'action-preview'), previewText = el('div'), previewGroup = el('div', undefined, 'field-group');
  previewText.append(previewCommand, previewNote); previewBox.append(previewText, test); previewGroup.append(previewHeading, previewBox);
  let previewTimer: ReturnType<typeof setTimeout> | undefined, previews = 0;
  // A test run is for a saved action as saved, and for the task whose preview is shown.
  const offerTest = () => {
    const task = sample(), unsaved = !savedAction() || dirty(), running = !!task && !!existing && (busyTasks.has(task.id) || runningActions.has(`${customActionId(existing)}:${task.id}`));
    test.disabled = readonly || unsaved || running || !previewed || revision(task) !== previewed; test.classList.toggle('running', running);
    test.title = unsaved ? 'Test run: save the action first' : running ? `Test run: running for task #${task.id}` : task ? `Test run: run the saved action for task #${task.id} now, without starting the task` : 'Test run: no task to run it for';
    test.setAttribute('aria-label', test.title);
  };
  const preview = (wait = 250) => {
    clearTimeout(previewTimer);
    const run = ++previews, task = sample(), lines = commandLines(command.value);
    const show = (text: string, note: string) => { if (run === previews) { previewCommand.textContent = text; previewNote.textContent = note; } };
    // Another task's command is not left under this one's name.
    if (revision(task) !== asked) show('', '');
    asked = revision(task); previewed = ''; offerTest();
    previewHeading.textContent = task ? `Preview with task #${task.id}` : 'Preview';
    if (!task) { show('', tags.length ? 'No open task has one of these tags.' : 'No open task to preview with.'); return; }
    if (!lines.length) { show('', 'No command yet.'); return; }
    previewTimer = setTimeout(() => void api.previewAction(lines, target(task), existing?.id === KITTY_ACTION.id).then(
      result => { if (run === previews) { previewed = asked; offerTest(); } show(result.command ? shownCommand(result.command) : '', `${result.command ? '' : '{folder} is known once it runs: '}in ${result.directory ?? 'a folder asked for when it runs'} · ${modes.chosen() === 'kitty' ? 'Kitty tab' : 'background'}${start.input.checked && task.state !== 'in_progress' ? ' · for the task as it is, not started' : ''}`); },
      error => show('', ipcMessage(error))), wait);
  };
  const modes = segmented('Run in', 'action-mode', [['kitty', 'Kitty tab'], ['background', 'Background']]);
  for (const input of modes.inputs) {
    input.checked = input.value === (from?.mode ?? 'kitty'); input.disabled = readonly;
    input.title = input.value === 'kitty' ? 'Run in a new Kitty tab, like Start in Kitty' : 'Run unseen; a failure is shown here';
  }
  const group = (label: string, content: HTMLElement) => { const wrapper = el('div', undefined, 'field-group'); wrapper.setAttribute('role', 'group'); wrapper.setAttribute('aria-label', label); wrapper.append(el('span', label), content); return wrapper; };
  // No tag chosen: the action is shown on every task.
  const tagList = el('div', undefined, 'action-tags'), tagNames = () => JSON.stringify(active?.tags.map(tag => tag.name));
  let offered = '';
  const showTags = (focus = false) => {
    offered = tagNames();
    const add = el('select'); add.title = 'Add a tag'; add.setAttribute('aria-label', add.title); add.disabled = readonly || tags.length >= CUSTOM_ACTION_LIMITS.tags;
    add.append(new Option(tags.length ? '+ tag' : 'All tags · + tag', ''), ...(active?.tags ?? []).filter(tag => !tags.includes(tag.name)).map(tag => new Option(tag.name, tag.name)));
    add.addEventListener('change', () => { tags.push(add.value); showTags(true); changed(); });
    tagList.replaceChildren(...tags.map(tag => {
      const chip = el('span', tag, 'action-tag');
      chip.append(button('close', `Remove tag ${tag}`, () => { tags = tags.filter(other => other !== tag); showTags(true); changed(); }, readonly)); return chip;
    }), add);
    if (focus) add.focus();
  };
  showTags();
  const checkbox = (text: string, checked: boolean) => {
    const input = settingCheckbox(checked); input.disabled = readonly;
    const label = el('label', undefined, 'setting-toggle'); label.append(input, el('span', text)); return { input, label };
  };
  // A checkbox follows the lists until it is changed here; from then on it is a change to save. A copy is in no row
  // yet: ticked like its original, it has those to save.
  const rows = TASK_ACTION_STATES.map(state => {
    const row = { state, placed: () => !!existing && inRow(state), touched: !existing && inRow(state), ...checkbox(actionStateLabels[state], inRow(state)) };
    row.input.addEventListener('input', () => { row.touched = true; }); return row;
  }), rowLine = el('div', undefined, 'action-rows');
  const rowChanges = () => rows.filter(row => row.touched && row.input.checked !== row.placed());
  // One tick for every state; the ones below it still set a single state.
  const allRows = checkbox('All states', false);
  const syncAll = () => {
    const on = rows.filter(row => row.input.checked).length;
    allRows.input.checked = on === rows.length; allRows.input.indeterminate = on > 0 && on < rows.length;
  };
  allRows.input.addEventListener('input', () => { const on = allRows.input.checked; for (const row of rows) { row.input.checked = on; row.input.dispatchEvent(new Event('input', { bubbles: true })); } });
  allRows.label.classList.add('all-rows'); rowLine.append(allRows.label, ...rows.map(row => row.label));
  const start = checkbox('Start the task first', from?.start ?? false), handoff = checkbox('Pass PINOTE_LAUNCH_TASK (for Pi commands)', from?.handoff ?? false);
  const status = el('p', undefined, 'warning'); status.setAttribute('role', 'alert');
  panel.append(header, name.wrapper, iconGroup, commandLabel, spaces,
    placeholderChips(command, [...TASK_PLACEHOLDERS, '{launch:model}', '{launch:thinking}']),
    el('p', 'Each placeholder stays inside its argument. An empty value drops its argument and the flag before it, unless you give a default: {field:Name|text}.', 'settings-hint'),
    previewGroup, group('Run in', modes.box), group('Only for tags', tagList), group('Show in row', rowLine), start.label, handoff.label,
    promptLabel, placeholderChips(prompt, TASK_PLACEHOLDERS),
    el('p', 'Placed in Pi\'s empty editor when not autostarting, but not sent. Leave empty to use Pi → Start in Kitty → Draft prompt.', 'settings-hint'), unknown, status);
  const action = (id: string): CustomAction => ({ id, name: name.input.value.trim(), icon, command: commandLines(command.value), mode: modes.chosen()!, start: start.input.checked, handoff: handoff.input.checked,
    ...(prompt.value ? { prompt: prompt.value } : {}), ...(tags.length ? { tags: [...tags] } : {}) });
  const finish = (placed?: TaskActionId) => { stored = true; clearTimeout(previewTimer); host.saved(placed, rows.map(row => [row.state, row.input.checked])); };
  const store = async (list: CustomAction[], placed?: TaskActionId) => {
    if (readonly || stopped() || busy) return;
    const problem = customActionProblem(list);
    if (problem) { status.textContent = problem; return; }
    busy = true; save.disabled = true; status.textContent = '';
    try {
      // The main process knows no field icons, which a layout of an older version needs to keep its look.
      if (state.taskActions) { state.taskActions = actionSettings(); await persist(); }
      if (!await api.saveCustomActions(list)) { status.textContent = 'Not saved.'; return; }
      if (list.length) state.customActions = list; else delete state.customActions;
      // Like the main process: placements of deleted actions go with them.
      if (state.taskActions) state.taskActions = normalizeTaskActions(state.taskActions, list);
      closeTaskActions(false); renderTasks(); renderToolbar(); finish(placed);
    } catch (error) { status.textContent = ipcMessage(error); }
    finally { busy = false; save.disabled = readonly; }
  };
  const bar = controls(panel);
  const save = button('save', 'Save custom action', () => {
    const saved = action(existing?.id ?? Array.from(crypto.getRandomValues(new Uint8Array(6)), byte => byte.toString(16).padStart(2, '0')).join('')), placed = customActionId(saved);
    // Start in Kitty as shipped is not saved: it stays, or becomes again, the built-in.
    if (JSON.stringify(saved) === JSON.stringify(KITTY_ACTION)) { if (listed) return store(all.filter(other => other.id !== saved.id), placed); finish(placed); return; }
    return store(listed ? all.map(other => other.id === saved.id ? saved : other) : [...all, saved], placed);
  }, readonly);
  // The saved action is copied: changes made here are asked about first, like on leaving.
  if (existing) bar.append(button('copy', `Duplicate ${existing.name.replace(/…$/, '')}…`, () => { const saved = savedAction() ?? existing;
    close(() => host.duplicate({ ...saved, id: '', name: `${Array.from(saved.name.replace(/…$/, '')).slice(0, CUSTOM_ACTION_LIMITS.name - 5).join('')} copy` })); }, readonly));
  if (existing?.id === KITTY_ACTION.id) { if (listed) bar.append(button('reset', 'Reset Start in Kitty to default…', () => confirmAction('Reset Start in Kitty', 'Start in Kitty runs Pi with the task again. Its changes here are lost.', 'Reset action', () => store(all.filter(other => other.id !== existing.id)), { danger: true }), readonly)); }
  else if (existing) bar.append(button('trash', `Delete ${existing.name}…`, () => confirmAction('Delete custom action', `Delete “${existing.name}”? It leaves every row and menu.`, 'Delete action', () => store(all.filter(other => other.id !== existing.id)), { danger: true }), readonly));
  save.classList.add('primary'); bar.append(labelled(save, 'Save'));
  check();
  // Leaving with changes asks first, like the other editors; a save leaves without asking.
  const form = () => JSON.stringify([action(''), rowChanges().map(row => row.state)]), opened = form();
  const dirty = () => !stored && form() !== opened;
  const changed = () => { check(); preview(); host.changed(); };
  const close = (then?: () => void) => {
    const leave = () => { clearTimeout(previewTimer); host.closed(); then?.(); };
    if (dirty()) confirmAction('Discard changes?', `Unsaved changes to “${existing?.name ?? 'New custom action'}” will be lost.`, 'Discard changes', async () => leave(), { danger: true }); else leave();
  };
  panel.addEventListener('input', changed);
  // Escape leaves the editor, not Settings, and Ctrl+S saves the action, not the lists.
  panel.addEventListener('keydown', event => {
    if (event.defaultPrevented || closing || nativeMenuOpen) return;
    const saves = (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 's';
    if (event.key !== 'Escape' && !saves) return;
    event.preventDefault(); event.stopPropagation(); if (saves) save.click(); else close();
  });
  preview(0);
  const sync = () => {
    for (const row of rows) if (!row.touched) row.input.checked = row.placed();
    syncAll();
    if (tagNames() !== offered) showTags();
    if (revision(sample()) !== asked) preview(0); else offerTest();
  };
  return { panel, dirty, close, sync, chooseIcon, focus: () => (readonly ? closeButton : name.input).focus() };
}
/** Field icons are shared with Pi and have no app data: they offer only the shipped icons. */
function chooseActionIcon(current: string, choose: (icon: string) => void, files = true, shipped?: { src: string; take: () => void }): void {
  const modal = layer('Icon'); modal.panel.classList.add('icon-picker');
  const search = el('input'); search.type = 'search'; search.placeholder = `Search ${CUSTOM_ACTION_ICONS.length} icons…`; search.setAttribute('aria-label', 'Search icons');
  const grid = el('div', undefined, 'icon-grid'), none = el('p', 'No icon matches.', 'settings-hint'); none.hidden = true;
  const take = (icon: string) => { modal.close(); choose(icon); };
  const choices: [string, HTMLButtonElement][] = CUSTOM_ACTION_ICONS.map(icon => {
    const b = button({ src: customIconUrl(icon) }, icon.replaceAll('-', ' '), () => take(icon)); b.setAttribute('aria-pressed', String(icon === current));
    grid.append(b); return [icon, b];
  });
  if (shipped) {
    const b = button({ src: shipped.src }, 'Default icon', () => { modal.close(); shipped.take(); }); b.setAttribute('aria-pressed', String(!current));
    grid.prepend(b); choices.unshift(['default-icon', b]);
  }
  search.addEventListener('input', () => {
    const words = search.value.toLowerCase().split(/[\s-]+/).filter(Boolean);
    for (const [icon, b] of choices) b.hidden = !words.every(word => icon.includes(word));
    none.hidden = choices.some(([, b]) => !b.hidden);
  });
  modal.panel.append(search, grid, none);
  if (files) {
    const status = el('p', undefined, 'warning'); status.setAttribute('role', 'alert');
    const file = el('div', undefined, 'controls action-create');
    file.append(button('folder', 'Use an SVG or PNG file…', async () => {
      status.textContent = '';
      try { const icon = await api.chooseActionIcon(); if (icon) take(icon); } catch (error) { status.textContent = ipcMessage(error); }
    }), el('span', 'Use an SVG or PNG file. It is copied into the app data folder.', 'settings-hint'));
    modal.panel.append(file, status);
  }
  search.focus();
}
async function duplicate(task: Task): Promise<boolean> {
  if (busyTasks.has(task.id)) return false;
  busyTasks.add(task.id); renderTasks();
  try {
    const result = await call('duplicate', target(task));
    if (!result) return false;
    copyTaskLaunch(task, result.id); await refreshAfterWrite(); showSaved(result.id, task);
    return true;
  } finally { busyTasks.delete(task.id); renderTasks(); }
}
/** Whether it is there. */
async function focusKitty(id: number): Promise<boolean> {
  if (closing) return false;
  const result = await call('focus_kitty', { id });
  if (result && !result.found) report(`Task #${id} is not open in a running Pi in Kitty.`);
  return !!result?.found;
}
/** From a control other than the Go to Kitty tab action. */
function goToKitty(id: number): Promise<boolean> { api.logUse('action', 'focus'); return focusKitty(id); }
/** To the Pi session with the judge's question after this run, whichever has the task selected. Whether it is there. */
async function goToAsking(id: number, run: string): Promise<boolean> {
  if (closing) return false;
  api.logUse('action', 'focus');
  try { if (await api.openAskingSession(id, run)) return true; report(`The Pi session that asked about task #${id} is not open in Kitty.`); }
  catch (error) { report(ipcMessage(error)); }
  return false;
}
async function runTaskAction(task: Task, action: TaskAction, event: MouseEvent): Promise<void> {
  const source = event.currentTarget as HTMLElement;
  closeTaskActions();
  if (closing) return;
  if (!active?.notes.some(t => t.id === task.id && t.updated_at === task.updated_at)) { report('Task changed while its actions were open. Reopen them to use the latest version.'); return; }
  api.logUse('action', action.startsWith('custom:') ? 'custom' : action as BuiltinTaskActionId | 'reset');
  switch (action) {
    case 'copy': await api.copy(task.text); break;
    case 'duplicate': if (!actionBlocked(task, action)) await duplicate(task); break;
    case 'resume': await resumeSession(task); break;
    case 'focus': await focusKitty(task.id); break;
    // A closed editor may still be saving the options picked there.
    case 'launch': await closedEdits.get(task.id); launchMenu([task]); break;
    case 'link': { const chain = chainOf(task.id); if (chain) editChain([], chain); else selectionMode(true, task.id, true); break; }
    case 'export': await exportNote(task); break;
    case 'preview': openReview(task, `[data-row-element="${source.closest('.task-actions') ? 'actions' : 'preview'}"]`); break;
    case 'unmark': if (!actionBlocked(task, action)) { marked.delete(task.id); renderTasks(); } break;
    case 'reset': case 'start': case 'done': await transition(task, action); break;
    case 'archive': await transition(task, 'rm'); break;
    case 'edit': editTask(task, `[data-row-element="${source.closest('.task-actions') ? 'actions' : 'edit'}"]`); break;
    case 'tag': tagsMenu('task', task); break;
    case 'schedule': schedule(task); break;
    case 'pin': if (!actionBlocked(task, action)) togglePin(task); break;
    default: await startAction(task, action);
  }
}
async function startAction(task: Task, action: TaskActionId): Promise<void> {
  const custom = customAction(action);
  if (custom) await runCustomAction(task, custom, state.kittyDuplicateOpen && custom.id === KITTY_ACTION.id && custom.mode === 'kitty');
}
/** Launch options that start the task in Kitty once confirmed, or are only saved. */
async function kittyLaunchMenu(task: Task): Promise<void> {
  if (closing || actionBlocked(task, 'kitty')) return;
  const restoreFocus = holdRowFocus(task.id);
  // A closed editor may still be saving the options picked there.
  await closedEdits.get(task.id);
  if (closing) return;
  const saved = (save: () => boolean) => {
    const now = sameTask(task);
    if (!now) { report('Task changed while its launch options were open. Reopen them to use the latest version.'); return; }
    if (actionBlocked(now, 'kitty')) { report('Task is busy. Try again in a moment.'); return; }
    return save() ? now : undefined;
  };
  launchMenu([task], undefined, {
    run: async save => { const now = saved(save); if (now) { api.logUse('action', 'kitty'); await startAction(now, 'kitty'); } },
    keep: save => { if (saved(save)) restoreFocus(true); },
  }, customAction('kitty'));
}
/** The latest version of a task, unless it is no longer the one a launch dialog was opened for. Its folder follows the tag. */
function sameTask(task: Task): Task | undefined {
  const now = active?.notes.find(note => note.id === task.id && note.created_at === task.created_at);
  return now && now.text === task.text && now.tag === task.tag && now.state === task.state ? now : undefined;
}
// A resumed Pi takes a moment to select its task. Until then its session still counts as closed, so
// Resume all would open it again.
const resumedAt = new Map<string, number>();
const RESUME_WAIT = 60000;
const resuming = new Set<string>();
let resumingAll = false;
/** Tasks shown whose Pi session closed. A session that held several is listed once, with the task changed last. */
function closedSessions(): { task: Task; session: string }[] {
  const closed = new Map<string, Task>();
  for (const task of active?.notes ?? []) {
    const session = active!.lostSessions?.[task.id];
    if (!session || !visible(task) || judgedComplete(task) || active!.liveSessions?.includes(session) || Date.now() - (resumedAt.get(session) ?? 0) < RESUME_WAIT) continue;
    const other = closed.get(session);
    if (!other || other.updated_at < task.updated_at) closed.set(session, task);
  }
  return [...closed].map(([session, task]) => ({ task, session }));
}
/** Opens `session` in Kitty for the task. Returns why it did not start, if so. */
async function launchSession(task: Task, session: string, wake?: string[]): Promise<string | undefined> {
  // Tasks can share a session: a second launch meanwhile would open two copies.
  if (resuming.has(session)) return 'its session is already being resumed';
  if (readonly) return 'writes are paused';
  if (busyTasks.has(task.id)) return 'another action on it is still running';
  let failure: string | undefined = 'no folder chosen';
  const lost = (snapshot: Snapshot | null) => snapshot?.lostSessions?.[task.id] === session || snapshot?.questions?.[task.id]?.resume === session;
  const live = (snapshot: Snapshot | null) => !!snapshot?.liveSessions?.includes(session);
  const wasLost = lost(active), wasLive = live(active);
  resuming.add(session);
  try {
    await launch(task, false, 'Resume in Kitty', async current => {
      failure = 'drafts could not be saved or writes are paused';
      await submit(true, async () => {
        // A Pi may have opened the session, on this task or another, while the folder was picked or drafts were saved.
        failure = 'its session could not be checked';
        const now = await api.snapshot({ view: 'active' });
        if (!now.ok) return now;
        if (wasLost && !lost(now.result) || !wasLive && live(now.result)) {
          failure = 'its session was opened meanwhile';
          return { protocol: 1, ok: false, error: { code: 'conflict', message: `Task #${task.id} not resumed: ${failure}` } };
        }
        failure = 'outcome unknown';
        const result = await api.runAction({ session, ...(wake ? { wake } : {}) }, target(current)) as Result<Mutation>;
        failure = result.ok ? undefined : result.error.message;
        if (result.ok) resumedAt.set(session, Date.now());
        return result;
      });
    });
  } finally { resuming.delete(session); }
  return failure;
}
/** Resumes every closed session in turn, so the first can open the Kitty window the others join. */
async function resumeAll(): Promise<void> {
  if (resumingAll || readonly) return;
  api.logUse('action', 'resume-all');
  resumingAll = true; renderToolbar();
  const failures: string[] = [];
  try {
    for (const { task: { id }, session } of closedSessions()) {
      if (closing) return;
      if (readonly) break; // The lock names the one that may not have started.
      const task = closedSessions().find(entry => entry.session === session)?.task;
      if (!task) { failures.push(`#${id}: its session no longer shows as closed`); continue; }
      const failure = await launchSession(task, session).catch(message);
      if (failure && !readonly) failures.push(`#${task.id}: ${failure}`);
    }
  } finally { resumingAll = false; renderToolbar(); }
  if (failures.length) report(`Not resumed: ${failures.join('\n')}`);
}
/** Resumes `lost`, or asks which of several sessions to resume. One a running Pi moved to other work needs confirmation. */
async function resumeSession(task: Task, lost?: string, wake?: string[]): Promise<void> {
  if (actionBlocked(task, 'resume') || !lost && !task.pi_sessions.length) return;
  const start = async (session: string) => { await launchSession(task, session, wake); };
  const run = async (session: string) => {
    if (!active?.liveSessions?.includes(session)) return start(session);
    confirmAction('Session still open', `A running Pi still has this session open. Continue there, selecting task ${task.id} if needed. A second copy would write to the same conversation, and reopening it later shows only the last writer's messages; the rest are under /tree.`,
      'Open second copy', () => start(session));
  };
  if (lost || task.pi_sessions.length === 1) return run(lost ?? task.pi_sessions[0]);
  const picker = layer('Resume in Kitty', 'resume', task.id);
  const list = el('div', undefined, 'session-picker scroll');
  picker.panel.append(el('p', 'Most recently linked first. Close times are unknown.', 'settings-hint'), list);
  for (const session of [...task.pi_sessions].reverse()) {
    const choose = button({ src: customIconUrl('play') }, `Resume Pi session ${session}`, () => { picker.close(); return run(session); });
    choose.append(el('span', session));
    list.append(choose);
  }
  list.querySelector('button')?.focus();
}
const alertModel = () => state.alertSession?.model;
const alertThinking = () => state.alertSession?.thinking;
const alertModelName = (name = alertModel()) => name?.split('/').pop() ?? '';
const sendIcon = { src: 'icons/lucide-send.svg' }, kittyIcon = { src: 'icons/lucide-square-terminal.svg' };
/** How a row, its tooltip and its dialog show who has the alert. */
function alertLook(alert: WatcherAlert): { state: string; text: string; long: string } {
  const session = alert.session;
  if (!session && alert.waits) return { state: 'new', text: `waits, as ${alert.waits}`, long: `Waits, as ${alert.waits}. Choose an agent, or go on there.` };
  if (session?.state === 'own') return alert.waiting ? { state: 'own', text: 'the task’s own agent gets it next', long: 'Waits for the task’s own agent, which gets it when it is idle.' }
    : alert.agentBusy ? { state: 'own', text: 'the task’s own agent works on it', long: 'The task’s own agent works on this now.' }
    : { state: 'own', text: 'the task’s own agent had it, the next check tells if it is fixed', long: 'The task’s own agent had this and stopped. The next check tells if it is fixed.' };
  if (!session && alert.waitsFor) { const text = `Waits for PR ${alert.waitsFor.map(number => `#${number}`).join(', ')} to merge`; return { state: 'held', text, long: `${text}. Both change the same places, or Git cannot compare them.` }; }
  if (!session && alert.waiting && alert.open) return { state: 'new', text: 'the task’s own agent gets it when it is idle', long: 'The task’s own agent gets this alert when it is idle.' };
  if (!session && alert.sends) return { state: 'new', text: 'an agent gets it next', long: 'Pinote gives this to an agent within seconds.' };
  if (!session) return { state: 'new', ...alert.returned === 'removed' ? { text: 'you took it out of the queue, choose an agent', long: 'You took this out of the alert session’s queue.' }
    : alert.returned === 'missing' ? { text: 'the alert session did not start, choose an agent', long: 'The alert session did not start. Check its Kitty tab, and update pi-note in Pi.' } : alert.returned === 'earlier' ? { text: 'an agent had it before, choose an agent', long: 'An agent had this alert before, and it is still there.' } : alert.returned ? { text: 'the alert session was closed, choose an agent', long: 'The alert session was closed before it fixed this.' } : { text: 'nobody works on it, choose an agent', long: 'Nobody works on this yet.' } };
  if (session.state === 'queued' && alert.agentBusy) return { state: 'queued', text: 'queued until the task’s own agent is idle', long: 'Queued. Waits until the task’s own agent is idle.' };
  const asking = [...watcherAlerts.values()].find(other => other.session?.state === 'needs_you')?.taskId;
  if (session.state === 'queued' && asking) return { state: 'queued', text: `queued until you answer the alert session about task ${asking}`, long: `Queued. The alert session waits for your answer on task ${asking}.` };
  if (session.state === 'queued') return { state: 'queued', text: `${(session.position ?? 1) > 1 ? `number ${session.position}` : 'next'} in the alert session’s queue`, long: (session.position ?? 1) > 1 ? `Number ${session.position} in the alert session’s queue.` : 'Next in the alert session’s queue.' };
  if (session.state === 'working' && alert.agentBusy) return { state: 'working', text: 'the task’s own agent works at the same time, stop one', long: 'The alert session and the task’s own agent both work on this task now. Stop one of them in Kitty.' };
  if (session.state === 'working') return { state: 'working', text: 'the alert session works on it, watch or stop it in Kitty', long: 'The alert session works on this now.' };
  if (session.state === 'needs_you') return { state: 'needs_you', text: 'the alert session needs your answer', long: 'The alert session needs your answer:' };
  if (session.why === 'own') return { state: 'unsolved', text: 'its own agent did not fix it, choose an agent', long: 'The task’s own agent stopped without a fix.' };
  if (session.why === 'limit') return { state: 'unsolved', text: 'sent to an agent too often today, choose one', long: 'It comes back too often, so it waits for you.' };
  return { state: 'unsolved', text: 'the alert session did not fix it', long: 'The alert session stopped without a fix.' };
}
async function saveAlertSession(change: AlertSession, picks?: ModelPick[]): Promise<void> {
  await persist({ alerts: change, picks });
}
/** Sends the alerts as they were shown, not what a task has by then. */
async function sendAlerts(alerts: WatcherAlert[], all = false): Promise<void> {
  if (!alertModel()) return alertSetup(alerts, all);
  try { await api.sendAlerts(alerts.map(({ taskId, ids }) => ({ taskId, ids })), all); } catch (error) { throw new Error(ipcMessage(error)); }
  await refreshAfterWrite();
}
const openAlertSession = async () => { try { await api.openAlertSession(); } catch (error) { throw new Error(ipcMessage(error)); } await refreshAfterWrite(); };
const levelOf = (control: HTMLSelectElement) => (control.value || undefined) as Thinking;
function thinkingSelect(prefix = '', reset = 'Pi default'): HTMLSelectElement {
  const select = el('select'); select.append(new Option(prefix + reset, ''), ...THINKING_LEVELS.map(level => new Option(prefix + level, level))); return select;
}
/** First use, and later changes: which model the alert session runs. `alerts` are sent once it is chosen; `all`: with 'send all'. */
function alertSetup(alerts: WatcherAlert[], all = false): void {
  const menu = layer('Alert session', 'alert-setup'), value = el('span', undefined, 'launch-value'), thinking = thinkingSelect(), judges = state.alertSession?.auto === 'judge', auto = settingSwitch(state.alertSession?.auto === true);
  let model = alertModel(); thinking.value = alertThinking() ?? '';
  const picks: ModelPick[] = [];
  thinking.addEventListener('change', () => { if (model) picks.push({ model, thinking: levelOf(thinking), selected: false }); });
  const row = button({ src: 'icons/lucide-cpu.svg' }, 'Model', () => settingsModel('Alert session', model, thinking, picks, picked => { model = picked; draw(); }));
  row.className = 'launch-row'; row.setAttribute('aria-haspopup', 'dialog'); row.append(el('span', 'Model'), value, el('span', '▾', 'tag-chevron'));
  const level = el('label', undefined, 'alert-line'), always = el('label', undefined, 'alert-line'); level.append(el('span', 'Thinking'), thinking); always.append(el('span', 'Send all alerts, now and later'), auto);
  const cost = el('p', 'New alerts start this agent without asking you, which costs money. Turn it off in Settings → Pi → Agent tasks.', 'tag-hint');
  menu.panel.append(el('p', `One separate Pi session in Kitty fixes watcher alerts, one at a time.${judges ? '' : ' Your tasks’ own agents are not woken.'}`, 'tag-hint'), row, level, ...judges ? [] : [always, cost]);
  // Those the user took back are sent again only by turning it on.
  const unsent = () => [...watcherAlerts.values()].filter(alert => !alert.session && !alert.waiting && !alert.waitsFor && !(alert.returned && state.alertSession?.auto));
  const asked = (id: number) => alerts.some(alert => alert.taskId === id);
  const targets = () => auto.checked ? [...alerts, ...unsent().filter(alert => !asked(alert.taskId))] : alerts;
  dialogButtons(menu.panel, menu.close, 'Save', async () => {
    const send = targets().filter(({ taskId }) => { const alert = watcherAlerts.get(taskId); return alert && (!alert.session || alert.session.state === 'unsolved' && asked(taskId)); });
    // Turned off at once: a saved change of model sends new alerts while it is on.
    await saveAlertSession({ model, thinking: thinking.value || undefined, ...(!auto.checked && !judges && { auto: false }) }, picks); menu.close(); await sendAlerts(send.filter(alert => asked(alert.taskId)), all); await sendAlerts(send.filter(alert => !asked(alert.taskId)), true); if (!judges) await saveAlertSession({ auto: auto.checked }); await refreshAfterWrite();
    if (document.activeElement === document.body && alerts.length) rowNodes.get(alerts[0].taskId)?.querySelector<HTMLElement>('.task-status')?.focus({ preventScroll: true });
  }, false, 'done');
  const confirm = menu.panel.querySelector<HTMLButtonElement>('.dialog-buttons .primary')!;
  const draw = () => { cost.hidden = !auto.checked; value.textContent = alertModelName(model) || 'Choose a model'; row.classList.toggle('chosen', !!model); row.title = row.ariaLabel = `Alert session model: ${model ?? 'not chosen'}`; confirm.disabled = !model || readonly;
    const count = targets().length, name = count > 1 ? `Send ${auto.checked ? 'all ' : ''}${count} alerts` : 'Send alert';
    confirm.querySelector('span')!.textContent = confirm.title = confirm.ariaLabel = name; confirm.querySelector('img')!.src = iconUrl(sendIcon);
  };
  auto.addEventListener('change', draw); draw(); row.focus();
  if (!model) { opensItself = true; row.click(); opensItself = false; }
}
/** Who should fix this alert: the alert session or the task's own agent. */
function alertMenu(task: Task): void {
  const menu = layer(`Alert on task ${task.id}`, 'alert', task.id), body = el('div', undefined, 'alert-menu'); menu.panel.append(body);
  let key = '';
  const choice = (icon: IconSource, label: string, detail: string, action: () => unknown, disabled = false) => {
    const b = button(icon, `${label}. ${detail}`, async () => { menu.close(); await action(); if (document.activeElement === document.body) (rowNodes.get(task.id)?.querySelector<HTMLElement>('.task-status:not(:disabled)') ?? composer).focus({ preventScroll: true }); }, disabled || readonly), text = el('span', undefined, 'alert-choice-text');
    text.append(el('strong', label), el('span', detail)); b.className = 'launch-row alert-choice'; b.addEventListener('click', event => { if (event.detail > 1) event.stopImmediatePropagation(); }, true); // The second half of a double-click on the row must not choose.
    b.append(text); return b;
  };
  menu.update = () => {
    const alert = watcherAlerts.get(task.id), lost = active?.lostSessions?.[task.id], next = JSON.stringify([alert, alert && alertLook(alert).long, lost, alertModel(), alertThinking()]);
    if (next === key) return; key = next;
    if (!alert || alert.waiting && alert.open && !lost) { body.replaceChildren(el('p', alert ? 'The task’s own agent gets this alert when it is idle.' : 'This alert is gone. The PR changed or an agent took it.')); menu.panel.focus(); return; }
    const look = alertLook(alert), status = el('p', look.long, 'alert-status'); status.dataset.state = look.state;
    const problem = el('p', alert.messages.join('\n'), 'alert-problem'), about = el('p', compactTitle(task.text), 'alert-task');
    const kitty = choice(kittyIcon, look.state === 'needs_you' ? 'Answer in Kitty' : 'Open alert session', 'Goes to its Kitty tab', openAlertSession);
    const runs = [alertModelName(alertModel()), alertThinking() && `thinking ${alertThinking()}`].filter(Boolean).join(' · ');
    const send = choice(sendIcon, look.state === 'unsolved' && !alert.session?.why ? 'Try again in alert session' : 'Send to alert session', runs || 'Choose a cheaper model first', () => sendAlerts([alert]));
    const unqueue = choice({ src: 'icons/lucide-list-x.svg' }, 'Take out of the queue', 'Waits until you choose an agent', async () => { await api.unqueueAlert(task.id); await refreshAfterWrite(); });
    const busy = look.state === 'working', none = !alert.open && !lost && !task.pi_sessions.length;
    const own = choice({ src: 'icons/lucide-bot.svg' }, none ? 'Start the task’s own agent' : 'Wake the task’s own agent',
      busy ? 'Stop the alert session in Kitty first' : none ? 'No session yet. Starts one in Kitty' : alert.open ? 'Its session is open in Kitty' : 'Its session is closed. Resumes it in Kitty', () => wakeAgent(task, lost || undefined), busy || actionBlocked(task, 'resume'));
    const model = labelled(button('settings', 'Change alert session model', () => { menu.close(); alertSetup([alert]); }), 'Change model…');
    body.replaceChildren(about, problem, status, ...alert.session?.note ? [el('blockquote', alert.session.note)] : [],
      ...look.state === 'new' ? [send, own] : look.state === 'held' ? [send, own, unqueue] : look.state === 'own' ? alert.waiting ? [own, send] : [] : look.state === 'unsolved' ? alert.session?.why ? [send, own] : [own, send, kitty] : look.state === 'queued' ? [kitty, own, unqueue] : [kitty, own], ...['new', 'held', 'unsolved'].includes(look.state) && alertModel() ? [model] : []);
    (body.querySelector<HTMLButtonElement>('button:not(:disabled)') ?? menu.panel).focus();
  };
  menu.update();
}
/** One line above the new-task editor while there are alerts: first what waits for the user, otherwise what the alert session has in hand. */
function drawAlertBar(): void {
  const all = [...watcherAlerts.values()], of = (name: string) => all.filter(alert => alert.session?.state === name).map(alert => alert.taskId);
  const held = all.filter(alert => !alert.session && alert.waitsFor).map(alert => alert.taskId), unsent = all.filter(alert => !alert.session && !alert.waiting && !alert.waitsFor), fresh = unsent.map(alert => alert.taskId), asks = of('needs_you'), failed = of('unsolved'), busy = of('working').length, queued = of('queued').length;
  const back = fresh.length > 0 && unsent.every(alert => alert.returned), closed = unsent.every(alert => alert.returned === 'closed'), shown = all.some(alert => alert.session && alert.session.state !== 'own') || fresh.length + held.length > 0;
  const key = JSON.stringify([fresh, held, asks, failed, busy, queued, back, closed, alertModel(), readonly]);
  if (key === alertBarKey) return; alertBarKey = key;
  const hidden = alertBar.hidden; alertBar.hidden = !shown;
  const part = (ids: number[], text: string, kind: string, tip: string) => {
    if (!ids.length) return [];
    const one = ids.length === 1, b = button(null, `${tip}: ${ids.map(id => `task ${id}`).join(', ')} · ${one ? 'Open' : 'Show the next one'}`, () => one ? openAlert(ids[0]) : showAlertRow(ids));
    b.className = 'alert-part'; b.dataset.state = kind; if (one) b.setAttribute('aria-haspopup', 'dialog');
    const long = /^(Task |Session closed · )(.*)$/.exec(text), label = el('span', long ? long[2] : text); if (long) label.prepend(el('span', long[1], 'alert-word')); else label.textContent = text; b.append(label); return [b];
  };
  const summary = el('div', undefined, 'alert-parts'), count = (n: number) => `${n} alert${n === 1 ? '' : 's'}`;
  summary.append(...part(asks, asks.length === 1 ? `Task ${asks[0]} asks you` : `${asks.length} ask you`, 'needs_you', 'The alert session needs your answer'), ...part(failed, `${failed.length} not fixed`, 'unsolved', 'An agent stopped without a fix'),
    ...part(asks.length + failed.length ? [] : fresh, back ? `${closed ? 'Session closed · ' : ''}${fresh.length} not sent` : count(fresh.length), 'new', back ? 'The alert session did not finish these alerts' : 'Nobody works on these alerts'));
  if (busy + queued) {
    // Beside other states a narrow window shows only the number.
    const words = [busy && `${busy} in work`, queued && `${queued} queued`].filter(Boolean).join(' · '), open = button(kittyIcon, `${words} · Open the alert session in Kitty`, openAlertSession); open.className = 'alert-part'; open.dataset.state = 'work';
    open.append(el('span', words, 'alert-long'), el('span', String(busy + queued), 'alert-short')); summary.classList.toggle('shared', asks.length + failed.length + fresh.length > 0); summary.append(open);
  }
  summary.append(...part(held, `${held.length} held`, 'work', 'Waits for another PR to merge'));
  const buttons: HTMLElement[] = [];
  if (asks.length) { const open = labelled(button(kittyIcon, 'Answer the alert session in Kitty', openAlertSession), 'Answer'); open.classList.add('answer'); buttons.push(open); }
  if (fresh.length) {
    const model = alertModelName(), label = `Send ${fresh.length === 1 ? 'the alert' : `all ${fresh.length} alerts`} to the alert session${model ? ` · ${model}` : '. Choose its model first'}`;
    const send = button(sendIcon, label, () => sendAlerts(fresh.flatMap(id => watcherAlerts.get(id) ?? []), true), readonly), text = el('span'), mixed = asks.length + failed.length > 0; send.classList.add('labelled');
    text.append(el('span', 'Send ', 'alert-more'), ...mixed ? [String(fresh.length)] : fresh.length > 1 ? [el('span', 'all', 'alert-more')] : [], el('span', model ? `${fresh.length > 1 || mixed ? ' ' : ''}to ${model.replace(/^claude-/, '')}` : '…', model ? 'alert-more alert-to' : 'alert-more')); send.append(text); buttons.push(send);
  }
  const focused = alertBar.contains(document.activeElement);
  alertBar.classList.toggle('both', buttons.length > 1);
  alertBar.replaceChildren(summary, ...buttons);
  if (focused) (alertBar.hidden ? composer : buttons[0] ?? composer).focus();
  if (hidden !== alertBar.hidden && !alertsInStrip()) fitWindow();
  fitJudgeStrip(); fitAlertBar();
}
/** What does not fit is out of sight for the keyboard too. */
function fitAlertBar(): void { const parts = alertBar.querySelector<HTMLElement>('.alert-parts'); if (parts) for (const part of parts.children) (part as HTMLElement).inert = (part as HTMLElement).offsetTop >= parts.offsetTop + parts.offsetHeight; }
new ResizeObserver(fitAlertBar).observe(alertBar);
function openAlert(id: number): void {
  const task = active?.notes.find(note => note.id === id); if (task) alertMenu(task);
}
function openAlertSettings(): void {
  piSection = 'Agent tasks';
  document.querySelector<HTMLElement>('#settings-tab-kitty')?.click(); document.querySelector<HTMLElement>('#pi-tab-3')?.click();
}
let alertShown = 0;
/** Brings the next task with such an alert into view and focuses its status, or its title where that is hidden. */
function showAlertRow(ids: number[]): void {
  const id = ids[(ids.indexOf(alertShown) + 1) % ids.length], row = rowNodes.get(id), node = row?.querySelector<HTMLElement>('.task-status') ?? row?.querySelector<HTMLElement>('.task-title'); alertShown = id;
  if (!node) { report(`Task ${id} is hidden by the filter.`, 'information'); return; }
  node.scrollIntoView({ block: 'center' }); node.focus({ preventScroll: true });
}
/** Hands the task's watcher alerts to its agent: the running Pi, or the resumed session when Pi was closed. */
async function wakeAgent(task: Task, lost?: string): Promise<void> {
  // The task list is read less often than the alerts: it may not show yet that the session was closed.
  if (!lost && task.pi_sessions.length && watcherAlerts.get(task.id)?.open === false) { await refreshAfterWrite(); lost = active?.lostSessions?.[task.id]; }
  const alert = watcherAlerts.get(task.id);
  if (!alert) return;
  if (lost) { api.logUse('action', 'resume'); return resumeSession(task, lost, alert.ids); }
  // Pi sessions older than the tracking, or a failed read, look closed here.
  if (!alert.open && task.pi_sessions.length) {
    confirmAction('Resume Pi session?', `Pinote found no open Pi for task ${task.id}, but cannot be sure its session is closed. A second copy would write to the same conversation.`,
      'Resume in Kitty', () => { api.logUse('action', 'resume'); return resumeSession(task, undefined, alert.ids); });
    return;
  }
  if (!alert.open) {
    // No session yet: Start in Kitty opens one, and the alert waits there for an idle agent.
    const start = customAction('kitty');
    // An edited action may run anything: only a handoff in Kitty gives the task to an agent.
    if (!start || start.mode !== 'kitty' || !start.handoff || !actionForTag(start, task.tag)) { report(`Task ${task.id} has no Pi session to wake. Start one for it first.`); return; }
    api.logUse('action', 'kitty');
    if (!await runCustomAction(task, start)) return;
  }
  try { await api.wakeAgent(task.id, alert.ids); } catch (error) { throw new Error(ipcMessage(error)); }
  await refreshAfterWrite();
}
/** Saves the task as a Markdown file the user picks; `text` and `tag` replace the saved ones for an edit in progress. */
async function exportNote(task: Task, text = task.text, tag = task.tag): Promise<void> {
  try { await api.exportNote({ id: task.id, text, tag, state: task.state, created_at: task.created_at, updated_at: task.updated_at }); }
  catch (error) { throw new Error(ipcMessage(error)); }
}
/** Runs a saved custom action for the task, or Start in Kitty as shipped. A background command is not waited for: its button is busy until it ends,
 * and a failure is reported then. Closing Pinote stops it. */
/** False when nothing ran: the folder choice was cancelled, or the launch failed. */
async function runCustomAction(task: Task, action: CustomAction, duplicate = false): Promise<boolean> {
  const key = `${customActionId(action)}:${task.id}`;
  let ran = false;
  if (runningActions.has(key)) return ran;
  await launch(task, action.start, action.name, async launchTask => {
    const params = target(launchTask);
    if (action.mode === 'kitty') { ran = await submit(true, () => api.runAction(action.id, params) as Promise<Result<Mutation>>) !== null; return; }
    // Like submit() for Kitty, flush picker changes before the main process expands the command.
    await persist();
    if (readonly || closing) return;
    runningActions.add(key); ran = true;
    void api.runAction(action.id, params).then(result => {
      if ('summary' in result) report(`${action.name} failed on task ${task.id}: ${result.summary}${result.output ? `\n${result.output}` : ''}`);
      else if (!result.ok) report(`${action.name} did not run on task ${task.id}: ${result.error.message}`);
    }, error => report(`${action.name} did not run on task ${task.id}: ${ipcMessage(error)}`)).finally(() => { runningActions.delete(key); renderTasks(); });
  }, duplicate);
  return ran;
}
/** Settles the task folder, asking for one when the tag has none, continues with a copy of a task open in
 * Pi when `duplicate`, starts the task first when `start`, then runs `run`.
 * The main process resolves the folder and keeps it. */
async function launch(task: Task, start: boolean, what: string, run: (task: Task) => Promise<void>, duplicate = false): Promise<void> {
  if (readonly || busyTasks.has(task.id)) return;
  const busy = [task.id];
  busyTasks.add(task.id); renderTasks();
  try {
    // The main process settles the folder: the tag's, or one picked in its native dialog.
    try { if (!await api.actionFolder(task.id)) return; } catch (error) { throw new Error(ipcMessage(error)); }
    let launchTask = task;
    // Read explicitly: refresh() may skip while another poll is running.
    const reread = async (id: number, revision?: string) => {
      const next = await call('snapshot', { view: 'active' });
      if (!next) return;
      active = next; marked.delete(id);
      renderTasks(); renderToolbar();
      // Only the revision written here can inherit the folder settled before it.
      const current = next.notes.find(t => t.id === id && t.updated_at === revision);
      if (!current) report(`Task changed before ${what} could start. Check its current state before retrying.`);
      return current;
    };
    if (duplicate) {
      const copied = await submit(true, () => api.duplicateOpen(target(task)));
      if (!copied || readonly) return;
      if (copied.changed) {
        busy.push(copied.id); busyTasks.add(copied.id);
        copyTaskLaunch(task, copied.id);
        const copy = await reread(copied.id, copied.revision);
        placeLaunchCopies();
        if (!copy) return;
        launchTask = copy;
      }
    }
    if (start && !isProgress(launchTask)) {
      const started = await call('transition', { ...target(launchTask), action: 'start', state: launchTask.state });
      if (!started || readonly) return;
      showStarted(launchTask, started.revision);
      const current = await reread(launchTask.id, started.revision);
      if (!current) return;
      launchTask = current;
    }
    // Progress is already saved and visible, even if launching fails.
    await run(launchTask);
  } finally { for (const id of busy) busyTasks.delete(id); renderTasks(); await refresh(); }
}

async function edit(task: Task, afterClose: (() => void) | undefined, mount: EditMount): Promise<void> {
  // A detached editor still owns its pending save; never open a second writer.
  if (closedEdits.has(task.id)) {
    await closedEdits.get(task.id);
    task = active?.notes.find(t => t.id === task.id) ?? task;
  }
  const definitions = new Map((await loadFieldDefinitions()).map(field => [field.name, field]));
  task = active?.notes.find(t => t.id === task.id) ?? task;
  if (closing || !mount.open()) return;
  const existing = layers.find(l => l.kind === 'edit' && l.taskId === task.id); if (existing) { existing.panel.focus(); return; }
  const id = String(task.id), modal = mount.begin();
  const draft = state.edits[id] ?? { text: task.text, revision: task.updated_at };
  let revision = draft.revision, savedText = task.text, tag = task.tag;
  // Without Autosave nothing is written until saved explicitly (`mode` follows the setting live); `discarded` drops the edit.
  let paused = !!state.edits[id], conflict = false, saving = false, detached = false, draining = false, discarded = false, mode = autosave();
  let queuedTag = state.edits[id]?.pendingTag, queuedFolder = state.edits[id]?.pendingTagFolder, queuedFolderIfNew = state.edits[id]?.pendingTagFolderIfNew, queuedLaunch = state.edits[id]?.pendingLaunch;
  let queuedTargets = state.edits[id]?.pendingLaunchTargets;
  // `requested`: a Save without Autosave, from the request until it has settled (it may first wait for pasted images).
  let work: Promise<void> | undefined, requested: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // A save without Autosave: what is being written cannot be edited meanwhile.
  const held = () => (saving || !!requested) && !autosave();
  const editorHost = el('div', undefined, 'edit-text');
  const changed = () => {
    if (readonly || closing || conflict || discarded) return;
    retain(); check();
    if (!paused && autosave()) scheduleSave();
  };
  let idle: ReturnType<typeof setTimeout> | undefined, maximum: ReturnType<typeof setTimeout> | undefined;
  let pendingRevision: string | undefined;
  function scheduleSave() {
    clearTimeout(timer);
    timer = setTimeout(() => { if (autosave()) void track(save()); }, 650);
    clearTimeout(idle);
    idle = setTimeout(() => void track(checkpoint(true)), 30_000);
    maximum ??= setTimeout(() => void track(checkpoint(true)), 300_000);
  }
  async function checkpoint(deadline = false) {
    clearTimeout(idle); clearTimeout(maximum); maximum = undefined;
    // The five-minute deadline also covers uninterrupted typing (no debounce
    // has fired yet). Never submit an unsaved draft after Autosave is disabled.
    if (deadline && autosave() && !detached) await save();
    else await work;
    const pending = pendingRevision;
    // A conflicting write already published the prior revision. Do not keep
    // a stale editor in the close queue while its draft awaits recovery.
    if (!pending || readonly || conflict) return;
    const result = await call('checkpoint', { id: task.id, revision: pending }, draining);
    if (result && pendingRevision === pending) pendingRevision = undefined;
  }
  // Ctrl+Enter, from anywhere in the editor: save, then close once everything is saved.
  const finish = () => { void track(retry().then(() => { if (!paused && !conflict && !readonly && !unsaved()) modal.close(); })); };
  const currentTag = () => queuedTag === undefined ? tag : queuedTag;
  const editor = new MarkdownEditor(editorHost, draft.text, 'Task text', false, changed, finish, slashOnLastLine,
    file => storeImage(file), () => commandUses([currentTag()]));
  liveEditors.add(editor);
  // Saved definitions are offered even without a value; clearing a value removes the field.
  const savedFields = new Map(Object.entries(task.agent_notes)), draftFields = new Map(Object.entries(draft.fields ?? {}));
  // A field without a definition is text, unless its value is already a list.
  const typeOf = (name: string): FieldType => definitions.get(name)?.type ?? (Array.isArray(savedFields.get(name)) ? 'list' : 'text');
  // Each field's current value and the value it had when saved, in the shape its type stores.
  const fieldValues = new Map<string, { read: () => FieldValue; saved: () => FieldValue }>();
  // Each list's add-entry input: whether it holds an entry to add, and adding it (false when refused: the text keeps its reason).
  const adders = new Map<string, { typed: () => boolean; add: () => boolean }>();
  let fieldsLocked = false;
  const lockFields = () => {
    for (const input of fieldList.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea')) put(input, { readOnly: fieldsLocked });
    for (const control of fieldList.querySelectorAll<HTMLButtonElement>('button')) put(control, { disabled: fieldsLocked });
  };
  const fieldList = el('div', undefined, 'edit-fields'); fieldList.setAttribute('role', 'group'); fieldList.setAttribute('aria-label', 'Agent fields');
  fieldList.append(el('h3', 'Agent fields'));
  // A list is edited one entry per row. A unique list refuses an entry it already has.
  const listField = (name: string, unique: boolean) => {
    const items = fieldItems(draftFields.get(name) ?? savedFields.get(name), unique);
    const row = el('div', undefined, 'field-row'), label = withFieldIcon(el('span', name), definitions.get(name)), box = el('div', undefined, 'field-list'), hint = el('p', undefined, 'field-hint');
    label.title = `${name} (${unique ? 'unique list' : 'list'})`; hint.setAttribute('role', 'status'); hint.hidden = true;
    row.setAttribute('role', 'group'); row.setAttribute('aria-label', `Agent field ${name}`);
    const say = (text: string) => { hint.textContent = text; hint.hidden = !text; };
    const draw = (focusAdd = false) => {
      box.replaceChildren();
      items.forEach((item, index) => {
        const line = el('div', undefined, 'field-item'), input = el('input');
        input.value = item; input.spellcheck = false; input.setAttribute('aria-label', `${name} entry ${index + 1}`);
        // What cannot be saved is not taken: the entry returns to the value it had when editing began. The button removes an entry.
        let kept = item; input.addEventListener('focus', () => { kept = items[index]; });
        input.addEventListener('input', () => {
          const value = input.value.trim();
          const refused = !value ? ' ' : unique && items.some((item, other) => other !== index && item.trim() === value) ? `Already in this list: ${value}`
            : Array.from(value).length > 4096 ? 'An entry takes at most 4096 characters.' : '';
          if (refused) { input.setAttribute('aria-invalid', 'true'); say(refused.trim()); items[index] = kept; changed(); return; }
          input.removeAttribute('aria-invalid'); say(''); items[index] = input.value; changed();
        });
        input.addEventListener('change', () => { if (input.getAttribute('aria-invalid')) { input.value = items[index]; input.removeAttribute('aria-invalid'); say(''); } });
        input.addEventListener('paste', event => {
          if (!/[\r\n]/.test(event.clipboardData?.getData('text/plain') ?? '')) return;
          event.preventDefault(); say('Paste several lines into the last row: each becomes an entry.');
        });
        line.append(input, button('close', `Remove ${name} entry ${index + 1}`, () => { items.splice(index, 1); say(''); draw(); changed(); }));
        box.append(line);
      });
      const line = el('div', undefined, 'field-item field-add'), adder = el('input');
      adder.placeholder = unique ? 'Add entry (no duplicates)' : 'Add entry'; adder.spellcheck = false; adder.setAttribute('aria-label', `Add ${name} entry`);
      const commit = (text = adder.value, focus = true) => {
        const entries = fieldItems(text), skipped = entries.filter(entry => unique && items.some(item => item.trim() === entry));
        if (!entries.length || fieldsLocked) return;
        const added = (unique ? [...new Set(entries)] : entries).filter(entry => !skipped.includes(entry));
        // What the store would refuse stays in the input, with the reason.
        const refused = entries.some(entry => Array.from(entry).length > 4096) ? 'An entry takes at most 4096 characters.'
          : items.length + added.length > 256 ? 'A list holds at most 256 entries.' : '';
        if (refused) { say(`Nothing was added. ${refused}`); return; }
        items.push(...added);
        say(skipped.length ? `Already in this list: ${[...new Set(skipped)].join(', ')}` : '');
        if (!added.length) { adder.select(); return; }
        // Emptied first: removing the focused input reports its value as a change again.
        adder.value = ''; draw(focus); changed();
      };
      // A Save or closing takes the typed entry too; the focus stays where it is.
      adders.set(name, { typed: () => fieldItems(adder.value).some(entry => !unique || !items.some(item => item.trim() === entry)), add: () => { if (adder.value.trim()) commit(adder.value, document.activeElement === adder); return !adder.value.trim(); } });
      adder.addEventListener('input', () => check());
      // Ctrl+Enter adds the entry too, then saves and closes unless something typed was refused.
      adder.addEventListener('keydown', event => {
        if (event.key !== 'Enter') return;
        event.preventDefault(); commit();
        if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && !adder.value.trim()) finish();
      });
      // Leaving the row keeps what was typed; several pasted lines become several entries.
      adder.addEventListener('change', () => commit());
      adder.addEventListener('paste', event => {
        const text = event.clipboardData?.getData('text/plain') ?? '';
        if (!/[\r\n]/.test(text) || fieldsLocked) return;
        // Split here: a single-line input would join the lines.
        event.preventDefault(); commit(adder.value.slice(0, adder.selectionStart ?? adder.value.length) + text + adder.value.slice(adder.selectionEnd ?? adder.value.length));
      });
      line.append(adder, button('add', `Add ${name} entry`, () => commit())); box.append(line, hint);
      lockFields();
      if (focusAdd) adder.focus();
    };
    draw(); row.append(label, box); fieldList.append(row);
    fieldValues.set(name, { read: () => fieldItems(items, unique), saved: () => fieldItems(savedFields.get(name), unique) });
  };
  for (const name of new Set([...[...definitions.values()].filter(field => field.saved).map(field => field.name), ...savedFields.keys(), ...draftFields.keys()])) {
    const type = typeOf(name);
    if (type !== 'text') { listField(name, type === 'unique-list'); continue; }
    const input = el('textarea'); input.rows = 1; input.spellcheck = false; input.placeholder = 'Not set';
    input.value = fieldText(draftFields.get(name) ?? savedFields.get(name) ?? ''); input.setAttribute('aria-label', `Agent field ${name}`);
    input.addEventListener('input', changed);
    const row = el('label'), label = withFieldIcon(el('span', name), definitions.get(name)); label.title = name; row.append(label, input); fieldList.append(row);
    // Text is kept verbatim (Markdown indentation matters); only a blank value means removal.
    fieldValues.set(name, { read: () => input.value.trim() ? input.value : '', saved: () => fieldText(savedFields.get(name) ?? '') });
  }
  fieldList.hidden = !fieldValues.size;
  // An untouched value is not rewritten, so its stored shape changes only with an edit.
  const pendingFields = (): Record<string, FieldValue> => Object.fromEntries([...fieldValues].map(([name, value]) => [name, value.read(), value.saved()] as const)
    .filter(([, value, saved]) => JSON.stringify(value) !== JSON.stringify(saved)).map(([name, value]) => [name, value]));
  const detailsDirty = () => queuedTag !== undefined || Object.keys(pendingFields()).length > 0;
  const dirty = () => editor.value !== savedText || queuedLaunch !== undefined || detailsDirty();
  // Cleared text is never sent: the backend refuses it, and a refusal would stop autosave for the text typed next.
  const cleared = () => editor.value !== savedText && /^[\p{White_Space}\x1c-\x1f]*$/u.test(editor.value);
  // Also an entry typed but not added yet (a repeat a unique list already has is not a change).
  const unsaved = () => dirty() || [...adders.values()].some(adder => adder.typed());
  const addEntries = () => fieldsLocked || [...adders.values()].map(adder => adder.add()).every(Boolean);
  const warning = el('p', undefined, 'warning'); warning.setAttribute('role', 'status');
  const status = el('span', undefined, 'edit-status'); status.setAttribute('role', 'status');
  const tagControl = button(actionChoices.tag.icon, 'Change tag', () => { api.logUse('action', 'tag'); tagsMenu('task', task, async (name, folder, folderIfNew) => {
    // Choosing a tag is an explicit retry, so a failed tag change can be corrected. A Save in flight holds the choice.
    if (readonly || closing || conflict || held()) return false;
    queuedTag = name; queuedFolder = folder; queuedFolderIfNew = folderIfNew;
    // Without Autosave the choice, even a new tag, waits for Save like the text.
    if (!autosave()) { retain(); check(); return true; }
    paused = false;
    // The picker may outlive the debounce and accept this while text is already
    // in flight. Journal it now, even if that earlier write fails.
    retain(); check();
    await save();
    return !paused && !conflict && queuedTag === undefined;
  }); });
  tagControl.className = 'edit-tag'; tagControl.setAttribute('aria-haspopup', 'dialog');
  const tagName = el('span'); tagControl.append(tagName, el('span', '▾', 'tag-chevron'));
  // Waits for Save like the tag. A change made here belongs to the edit, so a failed or conflicting save holds it back too.
  const launchButton = button(actionChoices.launch.icon, 'Launch options', () => { api.logUse('action', 'launch'); launchMenu([task], { tag: currentTag, values: () => queuedLaunch ?? taskLaunch(task), targets: () => queuedTargets, set: (options, changes) => {
    if (readonly || closing || conflict || held()) return false;
    const targets = changes ? { ...queuedTargets, ...changes } : queuedTargets;
    const pending = editDraft(options, targets);
    if (!launchFits({ ...state, edits: { ...state.edits, [id]: pending } })) return false;
    queuedTargets = targets; queuedLaunch = options; retain(pending); check();
    if (autosave() && !paused) void track(save());
    return true;
  } }); });
  launchButton.setAttribute('aria-haspopup', 'dialog');
  mount.tag.replaceChildren(tagControl); launchButton.classList.add('bar-launch');
  const footer = el('div', undefined, 'edit-footer');
  const feedback = el('div', undefined, 'edit-feedback');
  const hint = el('span', undefined, 'edit-hint');
  feedback.append(status, hint);
  const actions = el('div', undefined, 'controls');
  const undoButton = button('undo', 'Undo text edit (Ctrl+Z)', () => { undo(editor.view); editor.view.focus(); check(); });
  const retryButton = button('save', 'Retry saving changes (Ctrl+S)', () => retry());
  // Disabled once saved: the text keeps the keyboard focus.
  const saveButton = button('save', 'Save changes (Ctrl+S)', () => retry().then(() => { if (!detached && layers[layers.length - 1] === modal && !modal.panel.contains(document.activeElement) && !awayFrom(modal)) editor.view.focus(); }));
  actions.append(retryButton, saveButton, undoButton, launchButton,
    button(actionChoices.export.icon, 'Export draft to Markdown…', () => { api.logUse('action', 'export'); return exportNote(active?.notes.find(t => t.id === task.id) ?? task, editor.value, currentTag()); }));
  modal.panel.addEventListener('keydown', event => {
    if (event.defaultPrevented || !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
    if (event.key === 'Enter') { event.preventDefault(); finish(); }
    else if (event.key.toLowerCase() === 's') { event.preventDefault(); void track(retry()); }
  }, { signal: mount.signal() });
  footer.append(feedback, actions);
  function editDraft(launch = queuedLaunch, targets = queuedTargets) {
    return { text: editor.value, revision,
      ...(queuedTag !== undefined ? { pendingTag: queuedTag } : {}),
      ...(queuedFolder !== undefined ? { pendingTagFolder: queuedFolder } : {}),
      ...(queuedFolderIfNew !== undefined ? { pendingTagFolderIfNew: queuedFolderIfNew } : {}),
      ...(launch !== undefined ? { pendingLaunch: launch, pendingLaunchTargets: targets } : {}),
      ...(Object.keys(pendingFields()).length ? { fields: pendingFields() } : {}),
    };
  }
  function retain(pending = editDraft()): void {
    state.edits[id] = pending; saveSoon();
  }
  function check(): void {
    const current = active?.notes.find(t => t.id === task.id);
    if (!saving && (!current || current.updated_at !== revision)) conflict = true;
    // Without Autosave a Save writes what was submitted: text, fields and tag wait until it has settled.
    const locked = readonly || closing || conflict || held();
    editor.readOnly = locked; editor.acceptImages = held() && !readonly && !closing && !conflict;
    fieldsLocked = locked; lockFields();
    const displayedTag = currentTag();
    showTag(tagControl, tagName, displayedTag);
    putLabel(tagControl, `Change tag: ${displayedTag ?? 'No tag'}${queuedTag === undefined ? '' : ' (not saved)'}`);
    // Stays enabled during an autosave: a tag picked meanwhile is queued behind it.
    put(tagControl, { disabled: locked }); put(launchButton, { disabled: locked });
    const launch = queuedLaunch ?? taskLaunch(task);
    showOwnLaunch(launchButton, launch);
    putLabel(launchButton, ['Launch options', ...launchSummary(launch), ...pendingLaunchSummary(queuedTargets)].join(' · ') + (queuedLaunch === undefined || autosave() ? '' : ' (not saved)'));
    put(undoButton, { disabled: locked || !undoDepth(editor.view.state) });
    put(retryButton, { hidden: !paused || conflict || readonly, disabled: saving || !!requested || closing });
    put(saveButton, { hidden: autosave() || paused || conflict || readonly, disabled: saving || !!requested || closing || !unsaved() });
    put(hint, { textContent: autosave() ? 'Autosave · Esc: stop editing' : 'Ctrl+S: save · Esc: stop editing' });
    // Turning Autosave on saves what is pending; turning it off stops a pending save.
    if (mode !== autosave()) {
      mode = autosave(); clearTimeout(timer);
      if (mode && !saving && !paused && !readonly && !closing && !conflict && dirty()) scheduleSave();
    }
    put(warning, { hidden: !readonly && !conflict && !paused, textContent: readonly ? 'Saving paused. Copy your text and resolve the recovery notice before retrying.'
      : conflict ? 'Task changed elsewhere. Local changes kept; copy your text, then stop editing and choose Recover draft to reconcile with the latest task.'
      : paused ? 'Local changes kept. Review them, then retry saving. Nothing is retried automatically.' : '' });
    // A save that worked shows nothing, and with Autosave neither does one under way or about to start: only what
    // stops it is shown. `data-pending` marks those two hidden states for the tests.
    const writing = saving || !!requested, pending = !readonly && !conflict && (writing || !paused && unsaved() && !cleared()), quiet = autosave();
    put(status, { textContent: readonly || conflict ? 'Saving paused' : writing ? (quiet ? '' : 'Saving…') : cleared() ? 'Not saved — text is empty' : paused ? 'Not saved — retry' : unsaved() && !quiet ? 'Unsaved changes' : '' });
    status.toggleAttribute('data-pending', pending);
    if (readonly || conflict) clearTimeout(timer);
  }
  // A list entry typed but not added belongs to the request; a refused one stops it. Images pasted before it belong to
  // it too: without Autosave the editor is read-only from the request on, so it writes exactly what was submitted.
  function retry(): Promise<void> {
    if (requested) return requested;
    if (!addEntries()) return Promise.resolve();
    const run = (async () => {
      await editor.imagesSettled();
      if (discarded || readonly || (closing && !draining) || conflict) return;
      paused = false; await save(); await checkpoint();
    })();
    if (autosave()) return run;
    requested = run.finally(() => { requested = undefined; check(); }); check();
    return requested;
  }
  function save(): Promise<void> {
    clearTimeout(timer);
    if (work) return work;
    if (readonly || (closing && !draining) || conflict || paused || discarded) return Promise.resolve();
    if (!dirty() && state.edits[id]) { delete state.edits[id]; saveSoon(); }
    work = (async () => {
      while (!readonly && (!closing || draining) && !conflict && !paused && !discarded && (cleared() ? detailsDirty() : dirty())) {
        // Last, once the task itself is saved: a rejected text must not start with the options meant for it.
        if (queuedLaunch !== undefined && editor.value === savedText && !detailsDirty()) {
          delete state.edits[id]; // The saved options replace this draft, including in the storage limit check.
          if (!setTaskLaunch([[task, queuedLaunch]], queuedTargets)) { retain(); paused = true; break; }
          queuedLaunch = queuedTargets = undefined; check(); continue;
        }
        const text = editor.value, textChanged = text !== savedText && !cleared(), nextTag = queuedTag, folder = queuedFolder, folderIfNew = queuedFolderIfNew, base = revision;
        // One revision-bound write per pass: text, then tag, then agent fields.
        const tagChanged = !textChanged && nextTag !== undefined, fields = pendingFields(), wasRead = !unread(task);
        retain(); saving = true; check();
        const defer = autosave();
        const result = textChanged
          ? await call('edit', { id: task.id, revision: base, text, autosave: defer }, draining)
          : !tagChanged
            ? await call('agent', { id: task.id, revision: base, autosave: defer, fields: Object.fromEntries(Object.entries(fields).map(([name, value]) => [name, value.length ? value : null])) }, draining)
          : folder !== undefined
            ? await call('create_tag', { id: task.id, revision: base, name: nextTag!, folder, ...(folderIfNew !== undefined ? { folderIfNew } : {}) }, draining)
            : await call('tag', { id: task.id, revision: base, tag: nextTag! }, draining);
        if (!result) { paused = true; break; }
        // Never infer a committed revision from a later snapshot: another client
        // may have changed the task between our commit and that read.
        if (!result.revision) {
          paused = true;
          report('Backend did not acknowledge the saved revision. Local changes kept; update the backend and reconcile before retrying.');
          conflict = true; break;
        }
        revision = result.revision; editEpoch++;
        if (revision !== base) pendingRevision = !tagChanged && defer ? revision : undefined;
        if (textChanged) { rememberCommands(savedText, text); savedText = text; }
        else if (!tagChanged) for (const [name, value] of Object.entries(fields)) { if (value.length) savedFields.set(name, value); else savedFields.delete(name); }
        else {
          tag = result.tag ?? nextTag!;
          if (queuedTag === nextTag && queuedFolder === folder && queuedFolderIfNew === folderIfNew) { queuedTag = undefined; queuedFolder = undefined; queuedFolderIfNew = undefined; }
        }
        // Your own field edit is not an unread agent update, even if a newer snapshot already replaced this revision.
        if (!textChanged && !tagChanged && wasRead && result.agentEvent !== undefined) state.read[id] = Math.max(state.read[id] ?? 0, result.agentEvent);
        const current = active?.notes.find(t => t.id === task.id);
        if (current && (current.updated_at === base || current.updated_at === revision)) {
          current.updated_at = revision; current.text = savedText.replace(/\r\n/g, '\n').trim(); current.tag = tag; searchTexts.delete(current);
          if (!textChanged && !tagChanged) { current.agent_notes = Object.fromEntries(savedFields); current.agent_event_id = result.agentEvent ?? current.agent_event_id; }
          task = current;
        }
        if (!dirty()) delete state.edits[id]; else retain();
        saveSoon(); saving = false; check();
        renderTasks();
      }
    })().catch(e => { paused = true; report(message(e)); }).finally(() => {
      saving = false; work = undefined; check();
    });
    return work;
  }
  // Without Autosave, closing or quitting writes nothing to the task: unsaved changes stay a private draft.
  const flush = async () => {
    // A save already requested finishes first, even when quitting.
    if (requested) draining = true;
    await editor.imagesSettled();
    if (discarded) { await checkpoint(); return; }
    // A typed entry is added even while quitting locks the fields: it is saved, or kept in the draft when the editor
    // is paused or conflicting. An editor without one leaves its draft as it was.
    const typed = [...adders.values()].filter(adder => adder.typed());
    if (typed.length) {
      const locked = fieldsLocked; fieldsLocked = false; for (const adder of typed) adder.add(); fieldsLocked = locked; lockFields();
      if (!readonly && dirty()) retain();
    }
    draining = true;
    if (autosave()) await save();
    else if (work || requested) { await requested; await work; }
    await checkpoint();
    // Every edit has already retained its draft: nothing rewrites it here.
    if (!dirty() && state.edits[id] && !paused && !conflict && !readonly) { delete state.edits[id]; saveSoon(); }
    if (detached && !readonly && dirty() && !layers.some(l => l.kind === 'review' && l.taskId === task.id)) report('Editor closed with unsaved local changes. Use Menu → Recover edit drafts.');
  };
  editFlushers.add(flush);
  const close = modal.close;
  modal.close = () => {
    if (detached) return;
    // An entry typed but not added counts as added; without Autosave a refused one keeps its reason and the editor open.
    if (!discarded && !addEntries() && !autosave()) return;
    // Unsaved changes are discarded only when confirmed; conflicts and failed saves keep their draft for recovery.
    if (!autosave() && !work && !requested && !discarded && !paused && !conflict && !readonly && !closing && dirty()) {
      confirmAction('Discard changes?', `Unsaved changes to task ${task.id} will be lost.`, 'Discard changes', async () => {
        // A conflict found meanwhile keeps the draft.
        if (!conflict && !readonly && !paused) { discarded = true; delete state.edits[id]; saveSoon(); }
        modal.close();
      }, { danger: true });
      return;
    }
    detached = true; clearTimeout(timer);
    const done = track(flush().finally(() => {
      editor.destroy(); liveEditors.delete(editor); editFlushers.delete(flush); closedEdits.delete(task.id); void pruneImages();
      afterClose?.();
    }));
    closedEdits.set(task.id, done); close();
  };
  mount.bar.replaceChildren(footer); mount.place(editor, warning, editorHost, fieldList); modal.update = check; check(); fitWindow(); editor.view.focus();
}
function recoverDrafts(): void {
  const modal = layer('Recover edit drafts');
  const list = el('div', undefined, 'scroll'); modal.panel.append(list);
  const draw = () => {
    list.replaceChildren();
    for (const [id, draft] of Object.entries(state.edits)) {
      const row = el('article', undefined, 'aux-row');
      row.append(el('h3', `Task ${id}`), el('p', `Revision: ${draft.revision}`, 'metadata'));
      if (draft.pendingTag !== undefined) row.append(el('p', draft.pendingTag === null ? 'Pending change: remove tag' : `Pending tag: ${draft.pendingTag}`, 'metadata'));
      if (draft.pendingTagFolder !== undefined) row.append(el('p', `New tag folder: ${draft.pendingTagFolderIfNew ?? draft.pendingTagFolder ?? 'None'}`, 'metadata'));
      if (draft.pendingLaunch) row.append(el('p', `Pending launch options: ${launchSummary(draft.pendingLaunch).join(' · ') || 'use default'}`, 'metadata'));
      for (const change of pendingLaunchSummary(draft.pendingLaunchTargets)) row.append(el('p', change, 'metadata'));
      for (const [name, value] of Object.entries(draft.fields ?? {})) row.append(el('p', `Pending agent field ${name}: ${(Array.isArray(value) ? value.join(' · ') : value) || '(removed)'}`, 'metadata'));
      const text = el('textarea', undefined, 'recovery-text'); text.value = draft.text; text.readOnly = true; text.setAttribute('aria-label', `Private draft for task ${id}`); row.append(text);
      const bar = controls(row);
      bar.append(button('copy', 'Copy private draft', () => api.copy(draft.text)), button('edit', 'Open revision-bound editor', () => {
        const task = active?.notes.find(t => String(t.id) === id);
        if (task) api.logUse('action', 'edit');
        if (task) return editTask(task, '.task-title', () => {
          if (!modal.panel.isConnected) return;
          const focused = row.contains(document.activeElement);
          draw();
          if (focused) modal.panel.focus();
        });
        report(`This task is not active. Copy its private draft here, or run “pinote restore ${id}” first.`);
      }), button('trash', 'Discard private draft', () => confirmAction('Discard draft?', `Discard the private text for task ${id}? No task will be changed.`, 'Discard draft', async () => {
        if (closedEdits.has(Number(id))) { report('This editor is still saving. Wait for it to finish before discarding local text.'); return; }
        delete state.edits[id]; saveSoon(); draw(); void pruneImages();
      }, { danger: true }), readonly));
      list.append(row);
    }
    if (!Object.keys(state.edits).length) list.append(el('p', 'No private edit drafts.'));
  };
  draw();
}
/** Pins a task to the top, or unpins it, with every task of its chain. */
function togglePin(task: Pick<Task, 'id'>): void {
  const restoreFocus = holdRowFocus(task.id), pin = !(chainPinned(task.id) || active!.notes.some(note => note.id === task.id && isPinned(note))), ids = new Set(chainOf(task.id)?.steps.flat().map(step => step.id) ?? [task.id]);
  const pins = { ...state.pins };
  // Unpinning also forgets a completed step, which would pin its chain again.
  for (const id of ids) delete pins[id];
  if (pin) for (const { id, created_at } of active!.notes) if (ids.has(id)) pins[id] = created_at;
  state.pins = pins; saveSoon();
  settleTasks(); restoreFocus();
}
/** A task linked to a pinned one is pinned too. Tasks that left the active list are forgotten, unless they can still be undone. */
function syncPins(): void {
  if (!state.pins) return;
  const old = state.pins, own = new Set(active!.notes.filter(isPinned).map(task => task.id));
  const pinnedChains = (active!.chains ?? []).filter(chain => chain.steps.some(step => step.some(task => own.has(task.id))));
  const linked = new Set(pinnedChains.flatMap(chain => chain.steps.flat().map(task => task.id)));
  const pins = Object.fromEntries(active!.notes.filter(task => own.has(task.id) || linked.has(task.id)).map(task => [task.id, task.created_at]));
  for (const id of [...undoable.keys(), ...busyTasks]) if (old[id]) pins[id] ??= old[id];
  if (JSON.stringify(pins) === JSON.stringify(old)) return;
  if (Object.keys(pins).length) state.pins = pins; else delete state.pins;
  saveSoon();
}
async function setLater(tasks: Task[], hide: boolean): Promise<boolean> {
  if (readonly || closing || !active || !tasks.length || tasks.some(t => busyTasks.has(t.id))) return false;
  // Only the single-task reminder picker can pass a scheduled task or an older snapshot.
  const single = tasks.length === 1 ? tasks[0] : undefined;
  const scheduled = single?.state === 'scheduled';
  if (single && !scheduled && !active.notes.some(t => t.id === single.id && t.updated_at === single.updated_at)) {
    report('This task changed. Reopen it to use the latest version.'); return false;
  }
  const ids = tasks.map(task => task.id), focus = single && holdRowFocus(single.id);
  setBusy(ids, true);
  try {
    // Write the hiding preference before cancelling a real timer. If releasing
    // the reminder fails, leave it scheduled and withdraw the preference.
    await persist({ laterChange: { tasks, hide } });
    if (scheduled && !await changeState(single, 'restore')) {
      await persist({ recovery: true, laterChange: { tasks, hide: false } });
      return false;
    }
    if (scheduled) editEpoch++; // Discard a poll from before the release: it must not prune the new entry.
    for (const task of tasks) marked.delete(task.id);
    if (!hide) showSaved(tasks[0].id);
    return true;
  } finally {
    setBusy(ids, false); focus?.(); renderToolbar();
    if (scheduled) await refresh();
  }
}
let dismissLaterNotice: (() => void) | undefined;
function laterNotice(tasks: Task[]): void {
  if (closing || readonly) return;
  dismissLaterNotice?.();
  const ids = new Set(tasks.map(t => t.id));
  const message = el('span', ids.size === 1 ? 'Moved to Later' : `Moved ${ids.size} tasks to Later`);
  const dismiss = () => {
    if (dismissLaterNotice !== dismiss) return;
    dismissLaterNotice = undefined;
    if (message.isConnected) {
      const launches = message.querySelector('.chain-launches');
      if (launches) report(launches.textContent!.trim(), notice.dataset.kind as NoticeKind);
      else { notice.replaceChildren(); notice.hidden = true; }
    } else undo.remove();
    fitWindow();
  };
  dismissLaterNotice = dismiss;
  const undo = labelled(button('undo', 'Undo move to Later', async () => {
    api.logUse('action', 'undo'); dismiss();
    const current = active?.notes.filter(t => ids.has(t.id) && inLater(t));
    if (current?.length) await setLater(current, false);
  }), notice.hidden ? 'Undo' : 'Undo move');
  // Keep an outstanding warning visible without losing the chance to undo.
  if (notice.hidden) { setNoticeKind('information'); notice.replaceChildren(noticeIcon, message, labelled(button(laterIcon, 'View Later', () => { dismiss(); auxiliary('later'); }), 'View'), undo); }
  else addNoticeAction(undo);
  notice.hidden = false; fitWindow(); setTimeout(dismiss, 5000);
}
function schedule(task: Task): void {
  dismissLaterNotice?.();
  const modal = layer(`Later or reminder for task ${task.id}`, 'schedule', task.id);
  const title = modal.panel.querySelector('h2')!; title.className = 'task-title'; title.textContent = compactTitle(task.text);
  if (!inLater(task)) {
    const later = el('div', undefined, 'reminder-footer no-date');
    const move = labelled(button(laterIcon, 'Move to Later', () => whileBusy(move, async () => {
      if (!await setLater([task], true)) return;
      modal.close();
      if (task.state !== 'scheduled') laterNotice([task]);
    }), readonly), 'Move to Later');
    later.append(el('p', 'No date · bring back manually'), move);
    modal.panel.append(later);
  }
  // An existing reminder keeps its time; a new one starts at tomorrow 09:00.
  const times = reminderPresets(new Date()).map(([label, date]) => [label, localInput(date)] as const);
  const when = field('When (local time)', task.state === 'scheduled' && task.remind_at ? localInput(task.remind_at) : times.find(([label]) => label.startsWith('Tomorrow'))![1]); when.input.type = 'datetime-local';
  // Quick times fill the field, which stays editable; the footer says how far away its time is.
  const presets = el('div', undefined, 'reminder-presets'), delay = el('p'), bar = el('div', undefined, 'reminder-footer');
  presets.setAttribute('role', 'group'); presets.setAttribute('aria-label', 'Quick times');
  const quick = times.map(([label, value]) => [textButton(label, () => { when.input.value = value; describe(); when.input.focus(); }), value] as const);
  presets.append(...quick.map(([b]) => b));
  const describe = () => {
    const now = new Date(), date = new Date(when.input.value), label = reminderLabel(now, date);
    delay.textContent = reminderDelay(now, date);
    for (const [b, value] of quick) b.setAttribute('aria-pressed', String(value === when.input.value));
    set.disabled = readonly || !(date > now);
    if (setText.textContent !== label) { setText.textContent = set.title = label; set.setAttribute('aria-label', label); }
  };
  modal.panel.append(presets, when.wrapper, bar);
  const setText = el('span'), set = button('schedule', 'Remind', () => whileBusy(set, async () => {
    if (busyTasks.has(task.id)) return;
    setBusy([task.id], true);
    try {
      const result = await call('schedule', { ...target(task), when: when.input.value });
      if (!result) return;
      modal.close();
    } finally { setBusy([task.id], false); }
    await refresh();
  }));
  set.classList.add('labelled', 'primary'); set.append(setText); bar.append(delay, set);
  // The time can pass while the dialog is open.
  when.input.addEventListener('input', describe); modal.update = describe; describe();
  if (task.state === 'scheduled') {
    const release = button('reset', 'Release reminder now', () => whileBusy(release, async () => {
      if (busyTasks.has(task.id)) return;
      api.logUse('action', 'restore'); setBusy([task.id], true);
      try { if (await changeState(task, 'restore')) { modal.close(); await refresh(); } }
      finally { setBusy([task.id], false); }
    }), readonly);
    set.before(release);
  }
  fitWindow();
  // Chromium scrolls a focused date control into view even with preventScroll.
  // Keep the no-date action visible when the picker needs to scroll.
  if (modal.panel.scrollHeight <= modal.panel.clientHeight) when.input.focus();
}
function localInput(value: string | Date): string {
  const date = new Date(value); const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

type TagMode = 'creation' | 'filter' | 'task';
function tagsMenu(mode: TagMode, task?: Task, selectTag?: (tag: string | null, folder?: string | null, folderIfNew?: string) => Promise<boolean>): void {
  const restoreFocus = task && !selectTag ? holdRowFocus(task.id) : undefined;
  const menu = layer(mode === 'filter' ? 'Filter by tag' : mode === 'creation' ? 'New-task tag' : 'Task tag', 'tags', task?.id);
  const search = el('input'); search.type = 'search'; search.placeholder = 'Search or create tag…'; search.setAttribute('aria-label', 'Search tags');
  const list = el('div', undefined, 'tag-list scroll');
  list.setAttribute('role', 'group'); list.setAttribute('aria-label', mode === 'filter' ? 'Tag filters' : 'Tags');
  menu.panel.append(search, list);
  let picked = false;
  const pick = (tags: string[]) => { picked = true; pickCreationTags(tags); };
  let showSeveral: (() => void) | undefined;
  if (mode === 'creation') {
    const hint = el('p', 'Check several tags to add a task for each', 'tag-hint'), bar = controls(menu.panel); bar.classList.add('filter-footer');
    const link = settingCheckbox(), order = el('span'), linkField = el('label', undefined, 'tag-link'), linkImage = el('img'); linkImage.src = linkIcon.src; linkImage.alt = '';
    link.setAttribute('aria-label', 'Link the new tasks');
    link.addEventListener('change', () => { state.creationLinked = link.checked; saveSoon(); renderToolbar(); });
    linkField.append(link, linkImage, order); bar.append(linkField); menu.panel.append(hint);
    showSeveral = () => {
      const tags = creationTags(), several = tags.length > 1;
      bar.hidden = !several; hint.hidden = several; link.checked = !!state.creationLinked;
      order.textContent = `Link: ${tags.join(' → ')}`; linkField.title = `${order.textContent}\nEach task waits for the one before it`;
    };
    // The draft comes next once tags are picked.
    const close = menu.close; menu.close = () => { close(); if (picked) composer.focus(); };
  }
  const choose = async (name: string, choice: HTMLButtonElement) => {
    if (mode === 'filter') {
      const shown = state.filters ?? everyTag();
      filterTags(shown.includes(name) ? shown.filter(t => t !== name) : [...shown, name]); draw();
    } else if (mode === 'creation') { pick(name ? [name] : []); menu.close(); }
    else if (selectTag) await whileBusy(choice, async () => { if (await selectTag(name || null)) { menu.close(); await refresh(); } });
    else if (task) await whileBusy(choice, async () => {
      if (busyTasks.has(task.id)) return;
      setBusy([task.id], true);
      try {
        if (!await call('tag', { ...target(task), tag: name || null })) return;
        // The row is already redrawn, so closing focused the composer. A menu dismissed meanwhile leaves focus alone.
        if (menu.panel.isConnected) { menu.close(); restoreFocus?.(true); }
        await refreshAfterWrite();
      } finally { setBusy([task.id], false); restoreFocus?.(); }
    });
  };
  const tagOf = (control: HTMLElement) => control instanceof HTMLInputElement ? control.value : control.dataset.tag;
  let lastDraw = '';
  function draw(): void {
    const query = search.value.trim(), lower = query.toLocaleLowerCase();
    const key = JSON.stringify([query, active?.tags, active?.notes.map(t => [t.tag, t.state, inLater(t)]), state.filters, state.creationTag]);
    if (lastDraw === key) return; lastDraw = key;
    showSeveral?.();
    const top = list.scrollTop;
    const focused = list.contains(document.activeElement) ? document.activeElement as HTMLElement : undefined, focusedTag = focused && tagOf(focused);
    list.replaceChildren();
    // The backend orders tags by newest associated task, oldest first.
    const names = [...(active?.tags.map(t => t.name) ?? [])].reverse();
    names.push('');
    // Preserve unknown saved selections until the registry catches up or the user clears them.
    for (const selected of state.filters ?? []) if (!names.includes(selected)) names.push(selected);
    const tagCounts = checklistTagCounts();
    for (const name of names) {
      if (lower && !(name || '# No tag').toLocaleLowerCase().includes(lower)) continue;
      const selected = mode === 'filter' ? state.filters === null || state.filters.includes(name) : mode === 'creation' ? newTaskTags().includes(name || null) : (task?.tag ?? '') === name;
      const { count = 0, progress = 0 } = tagCounts.get(name) ?? {};
      if (mode === 'filter' && !query && !count && !selected && name !== focusedTag) continue;
      const b = button('tag', `${name || 'No tag'}: ${count} task${count === 1 ? '' : 's'}${progress ? `, ${progress} in progress` : ''}`, () => choose(name, b), mode === 'task' && readonly);
      b.className = `tag-choice${selected ? ' chosen' : ''}`; b.dataset.tag = name;
      if (!name) b.querySelector('img')!.replaceWith(el('span', '#', 'no-tag'));
      b.append(el('span', name || 'No tag', 'tag-name'));
      if (progress) b.append(el('span', `${progress} in progress`, 'tag-active'));
      b.append(el('span', String(count), 'tag-count'));
      if (mode === 'filter') { b.setAttribute('role', 'checkbox'); b.setAttribute('aria-checked', String(selected)); b.prepend(el('span', undefined, 'check')); }
      b.addEventListener('contextmenu', e => { e.preventDefault(); openSettings('tags', name || undefined); });
      if (mode !== 'creation') { list.append(b); continue; }
      const check = settingCheckbox(selected), area = el('label', undefined, 'tag-check'), pair = el('div', undefined, 'model-pair');
      check.value = name; check.setAttribute('aria-label', name || 'No tag');
      check.disabled = !!name && !selected && creationTags().length >= MAX_ADD_TAGS;
      if (check.disabled) area.title = `At most ${MAX_ADD_TAGS} tags`;
      check.addEventListener('change', () => {
        pick(!name ? [] : check.checked ? [...creationTags(), name] : creationTags().filter(tag => tag !== name));
        // Always redraw: No tag stays checked until a tag replaces it.
        lastDraw = ''; draw();
      });
      area.append(check); pair.append(area, b); list.append(pair);
    }
    if (query && !active?.tags.some(t => t.name.toLocaleLowerCase() === lower)) {
      list.append(textButton(`Create tag “${query}”…`, () => newTag(query, async name => {
        if (mode === 'creation') { pick([name]); menu.close(); }
        // The row is already redrawn, so closing focused the composer.
        else if (mode === 'task') { menu.close(); restoreFocus?.(true); }
        else draw();
      }, mode === 'task' && !selectTag ? task : undefined, selectTag ? (name, folder, folderIfNew) => selectTag(name, folder, folderIfNew) : undefined)));
    }
    if (focusedTag !== undefined) Array.from(list.querySelectorAll<HTMLElement>(focused!.localName)).find(control => tagOf(control) === focusedTag)?.focus({ preventScroll: true });
    list.scrollTop = top;
  }
  menu.update = draw;
  if (mode === 'filter') {
    const status = el('select'); status.id = 'agent-filter';
    for (const [key, label] of Object.entries(filterOptions())) status.append(new Option(label, key));
    status.value = statusFilter;
    status.addEventListener('change', () => {
      statusFilter = status.value;
      if (!readonly && notice.querySelector('[data-hidden-task]')) notice.hidden = true;
      refilter();
    });
    const field = el('label', 'Status', 'agent-filter'); field.append(status);
    menu.panel.insertBefore(field, search);
    const bar = controls(menu.panel); bar.classList.add('filter-footer');
    bar.append(labelled(button('all', 'Select all tags', () => { selectAll(); draw(); }), 'All'),
      labelled(button('clear', 'Clear selection (in-progress only)', () => { filterTags([]); draw(); }), 'None'), el('p', 'Tags only filter tasks not started'));
    // While all tags are shown, Enter on a typed tag shows only that one. Otherwise it toggles, as a click does.
    for (const node of [search, list]) node.addEventListener('keydown', event => {
      const typed = search.value.trim();
      if (event.key !== 'Enter' || !typed) return;
      const rows = [...list.querySelectorAll<HTMLElement>('[data-tag]')];
      const named = matchingTag(active?.tags ?? [], typed)?.name;
      const row = node === list ? rows.find(row => row === event.target) : rows.find(row => row.dataset.tag === named) ?? rows[0];
      if (!row) return;
      event.preventDefault(); event.stopImmediatePropagation();
      if (allTags(state.filters)) { filterTags([row.dataset.tag!]); draw(); } else row.click();
    });
  }
  searchableList(search, list, draw);
}
function newTag(prefill = '', after?: (name: string) => unknown, attachTask?: Task, create?: (name: string, folder: string | null, folderIfNew?: string) => Promise<boolean>): void {
  const modal = layer('New tag'); const name = field('Name', prefill); modal.panel.append(name.wrapper);
  // With a base folder, a new tag's folder follows its name until one is chosen or cleared.
  let folder: string | null = null, follow = state.tagBaseFolder !== undefined;
  const folderLabel = el('span', undefined, 'folder-path'), folderHint = el('p', undefined, 'tag-hint folder-status');
  folderHint.setAttribute('role', 'status');
  const hints = {
    exists: 'Folder already exists', new: 'Folder will be created with the tag',
    blocked: 'A file is using this name', unknown: 'Couldn’t check this folder', checking: 'Checking folder…',
  };
  const hint = (status: TagFolderStatus | 'checking') => {
    if (folderHint.dataset.status === status) return;
    folderHint.dataset.status = status; folderHint.textContent = hints[status];
  };
  let preview: { path: string; tag: string | null; pending: boolean } | undefined;
  const showFolder = () => {
    const tag = follow ? savedTagName(name.input.value) : null, match = tag && active ? matchingTag(active.tags, tag) : undefined;
    const shown = match ? match.folder : tag && state.tagBaseFolder ? tagFolderPath(state.tagBaseFolder, tag) : folder;
    folderLabel.textContent = shown ?? 'No project folder'; folderLabel.title = shown ?? ''; folderHint.hidden = !!match || !shown; clearFolder.disabled = !shown;
    if (match || !shown) { preview = undefined; return; }
    // Refresh rechecks the same path without flashing the hint or overlapping a slow check.
    if (preview?.path !== shown || preview.tag !== tag) {
      preview = { path: shown, tag, pending: false }; hint('checking');
    }
    if (preview.pending) return;
    const current = preview; current.pending = true;
    window.setTimeout(async () => {
      if (preview !== current || !folderHint.isConnected) return;
      const status = await api.tagFolderStatus(tag, shown).catch(() => 'unknown' as const);
      if (preview === current) { current.pending = false; hint(status); }
    }, 120);
  };
  name.input.addEventListener('input', showFolder);
  const chooseFolder = button('folder', 'Choose project folder', async () => { const chosen = await api.chooseFolder(); if (chosen) { folder = chosen; follow = false; showFolder(); } });
  // Clearing disables the button, so focus moves to the one beside it.
  const clearFolder = button('close', 'Clear project folder', () => { folder = null; follow = false; showFolder(); chooseFolder.focus(); });
  const folderField = el('div', 'Project folder', 'folder-field'); folderField.append(pathField(folderLabel, chooseFolder, clearFolder));
  modal.panel.append(folderField, folderHint);
  modal.update = showFolder; showFolder();
  const submit = labelled(button('done', 'Create tag', () => whileBusy(submit, async () => {
      if (attachTask && busyTasks.has(attachTask.id)) return;
      if (attachTask) setBusy([attachTask.id], true);
      try {
        // The name is read once so the folder always matches the tag submitted.
        const typed = name.input.value, chosen = follow ? null : folder;
        const folderIfNew = follow && state.tagBaseFolder !== undefined ? tagFolderPath(state.tagBaseFolder, typed) ?? undefined : undefined;
        if (create) {
          // The editor journals and serializes creation plus tagging as one
          // revision-bound operation, including when the app starts closing.
          if (await create(typed, chosen, folderIfNew)) { await refresh(); modal.close(); await after?.(typed.trim()); }
          return;
        }
        const result = await call('create_tag', { name: typed, folder: chosen, ...(folderIfNew ? { folderIfNew } : {}), ...(attachTask ? target(attachTask) : {}) });
        if (result) { await refresh(); if (attachTask) setBusy([attachTask.id], false); const savedName = result.tag ?? typed.trim(); modal.close(); await after?.(savedName); }
      } finally { if (attachTask && busyTasks.has(attachTask.id)) setBusy([attachTask.id], false); }
    }), readonly), 'Create');
  submit.classList.add('primary'); controls(modal.panel).append(submit);
  name.input.addEventListener('keydown', event => { if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); submit.click(); } });
  name.input.focus();
}
function manageTags(modal: Pane, selected?: string): void {
  modal.panel.classList.add('manage-tags');
  const layout = el('div', undefined, 'tag-layout'), sidebar = el('div', undefined, 'tag-sidebar');
  const searchBar = el('div', undefined, 'tag-search'), search = el('input');
  search.type = 'search'; search.placeholder = 'Find tag…'; search.setAttribute('aria-label', 'Find saved tag');
  const create = button('add', 'Create saved tag', () => newTag('', name => leaveName(() => { selected = name; general = false; search.value = ''; draw(); })));
  searchBar.append(search, create);
  const count = el('p', undefined, 'tag-hint'), list = el('div', undefined, 'tag-list scroll');
  list.setAttribute('role', 'group'); list.setAttribute('aria-label', 'Saved tags');
  // A new name typed but not applied: other changes here apply at once, this one waits for Rename.
  let renaming = false;
  const markName = (typed: boolean) => {
    if (typed === renaming) return;
    renaming = typed; modal.dirty(typed); modal.note(typed ? 'New name not saved. Press Rename or Enter.' : '', true);
  };
  /** Shows something else in the editor, asking first when that drops a typed name. */
  const leaveName = (next: () => void) => {
    if (!renaming) { next(); return; }
    confirmAction('Discard changes?', `The new name typed for “${editorTag}” will be lost.`, 'Discard changes', async () => next(), { danger: true });
  };
  const basePath = el('span', undefined, 'folder-path');
  const setBase = (next: string | undefined) => save(async () => {
    const previous = state.tagBaseFolder; state.tagBaseFolder = next;
    try { await persist(); } catch (error) { state.tagBaseFolder = previous; throw error; }
  });
  const chooseBase = button('folder', 'Choose base folder for new tags', async () => { const chosen = await api.chooseFolder(); if (chosen !== null) await setBase(chosen); });
  const clearBase = button('close', 'Clear base folder', () => setBase(undefined));
  // What new tags start with has its own entry, above the tags.
  const defaults = button('settings', 'Defaults', () => leaveName(() => { selected = undefined; general = true; draw(); })); defaults.append(el('span', 'Defaults'));
  sidebar.append(searchBar, count, defaults, list, el('p', 'Tags stay saved without tasks.', 'tag-hint'));
  const editor = el('div', undefined, 'tag-editor'); layout.append(sidebar, editor); modal.panel.append(layout);
  selected ??= active?.tags.at(-1)?.name;
  // `general`: Defaults is shown instead of a tag. `editorTag` is the tag in the editor, null for Defaults.
  let general = selected === undefined, lastDraw = '', listSelection: string | undefined, editorTag: string | null | undefined, saving = false;
  let folder: { path: HTMLElement; clear: HTMLButtonElement; missing: HTMLElement } | undefined, launch: ReturnType<typeof launchPickers.launchModel.row>[] = [];
  const save = async (action: () => Promise<void>) => {
    if (saving || readonly) return;
    saving = true; draw();
    try { await action(); } finally { saving = false; draw(); }
  };
  const drawEditor = (tag?: Tag) => {
    editor.replaceChildren(); folder = undefined; launch = []; markName(false);
    if (general) { editor.append(el('h3', 'Defaults'), settingRow('Base folder', pathField(basePath, chooseBase, clearBase), 'New tags default to a folder named after the tag inside it.')); return; }
    if (!tag) { editor.append(el('p', 'Select a tag to edit its name and project folder.', 'empty')); return; }
    const name = el('input'); name.value = tag.name;
    name.addEventListener('input', () => markName(name.value.trim() !== tag.name));
    const rename = labelled(button('done', 'Rename tag', async () => {
      // Leaving Settings waits for the rename instead of asking about its name.
      modal.busy(true);
      try {
        await save(async () => {
          const result = await call('rename_tag', { name: tag.name, newName: name.value });
          if (result) {
            const next = result.tag ?? name.value.trim();
            name.value = next; markName(false);
            const launch = tagLaunch(state, tag.name);
            if (next !== tag.name && Object.keys(launch).length) { state.tagLaunch = withTagLaunch(tag.name, {}); state.tagLaunch = withTagLaunch(next, launch); }
            pickCreationTags(creationTags().map(t => t === tag.name ? next : t));
            if (state.filters) state.filters = state.filters.map(t => t === tag.name ? next : t);
            saveSoon(); selected = next; search.value = ''; await refresh();
          }
        });
      } finally { modal.busy(false); }
    }), 'Rename');
    name.addEventListener('keydown', event => { if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); rename.click(); } });
    folder = { path: el('span', undefined, 'folder-path'), missing: el('p', 'This folder no longer exists or can’t be opened.', 'tag-hint warning'),
      clear: button('close', 'Clear project folder', () => save(async () => {
        if (await call('tag_folder', { name: tag.name, folder: null })) await refresh();
      })) };
    folder.missing.setAttribute('role', 'status');
    editor.append(el('h3', tag.name), settingRow('Tag name', name, rename, 'Renaming updates this tag on every task. Enter renames.'),
      settingRow('Project folder', pathField(folder.path, button('folder', 'Choose project folder', () => save(async () => {
        const chosen = await api.chooseFolder(); if (chosen === null) return;
        if (await call('tag_folder', { name: tag.name, folder: chosen })) await refresh();
      })), folder.clear), folder.missing, 'Where “Start in Kitty…” opens tasks with this tag.'));
    const own: OwnLaunch = { values: () => tagLaunch(state, tag.name), differs: () => false, set: options => { if (!setTagLaunch(tag.name, options)) return false; draw(); return true; } };
    launch = TAG_LAUNCH_KEYS.map(key => launchPickers[key].row(own));
    editor.append(settingRow('Launch options', launch[0].line, launch[1].line, 'Replace Default for tasks with this tag. Presets and a task’s own launch options take priority. Right-click a field to use Default.'));
    const danger = el('div', undefined, 'tag-danger'), explanation = el('div');
    explanation.append(el('p', 'Delete tag', 'tag-editor-label'), el('p', 'Clears it from tasks. Tasks and history stay.', 'tag-hint'));
    danger.append(explanation, labelled(button('trash', 'Delete saved tag…', async () => {
      // Scheduled and archived tasks lose the tag too: only the backend knows them all.
      const usage = await call('tag_usage', { name: tag.name }); if (!usage || !modal.panel.isConnected) return;
      const count = (tasks: number) => `${tasks} task${tasks === 1 ? '' : 's'}`, { tasks, open } = usage;
      confirmAction(`Delete tag “${tag.name}”?`, tasks ? [el('strong', count(tasks)), ` lose${tasks === 1 ? 's' : ''} this tag${open < tasks ? `, including ${tasks - open} in the archive` : ''}. Tasks and history are kept.`] : 'No tasks use this tag.', 'Delete tag', archive => save(async () => {
        const result = await call('delete_tag', archive ? { name: tag.name, archive } : { name: tag.name });
        if (result) {
          pickCreationTags(creationTags().filter(t => t !== tag.name)); setTagLaunch(tag.name, {});
          if (state.filters) { state.filters = state.filters.filter(t => t !== tag.name); if (!state.filters.length) state.filters = null; }
          saveSoon(); selected = undefined; await refresh();
        }
      }), { danger: true, ...(open ? { option: `Also move its ${open === 1 ? 'open task' : count(open).replace(' ', ' open ')} to the archive as deleted, or as failed if started` } : {}) });
    }), 'Delete…'));
    editor.append(danger);
  };
  const draw = () => {
    // The tag of the newest task first, as in the tag picker.
    const tags = [...(active?.tags ?? [])].reverse(), query = search.value.trim().toLocaleLowerCase();
    const matches = tags.filter(tag => tag.name.toLocaleLowerCase().includes(query));
    count.textContent = query ? `${matches.length} of ${tags.length} tags` : `${tags.length} tag${tags.length === 1 ? '' : 's'}`;
    const key = JSON.stringify([tags.map(tag => tag.name), selected, query]);
    if (key !== lastDraw) {
      lastDraw = key;
      const focused = list.contains(document.activeElement) ? document.activeElement?.getAttribute('aria-label') : null;
      const top = list.scrollTop; list.replaceChildren();
      for (const tag of matches) {
        const b = button('tag', tag.name, () => { if (tag.name !== editorTag) leaveName(() => { selected = tag.name; general = false; draw(); }); });
        b.append(el('span', tag.name)); b.className = `tag-choice${selected === tag.name ? ' chosen' : ''}`;
        b.setAttribute('aria-pressed', String(selected === tag.name)); list.append(b);
        if (focused === tag.name) b.focus();
      }
      if (!matches.length) list.append(el('p', tags.length ? 'No matching tags.' : 'No saved tags. Use + to create one.', 'empty'));
      list.scrollTop = top;
      if (listSelection !== selected) { listSelection = selected; showChosen(list); }
    }
    const tag = tags.find(tag => tag.name === selected);
    // Polling updates folder metadata, but never replaces a name being edited.
    const shown = general ? null : tag?.name;
    if (editorTag !== shown || !editor.childElementCount) { editorTag = shown; drawEditor(tag); }
    basePath.textContent = state.tagBaseFolder ?? 'No base folder'; basePath.title = state.tagBaseFolder ?? '';
    defaults.className = `tag-choice${general ? ' chosen' : ''}`; defaults.setAttribute('aria-pressed', String(general));
    create.disabled = readonly || saving; search.disabled = defaults.disabled = saving;
    for (const b of list.querySelectorAll('button')) b.disabled = saving;
    for (const row of launch) row.draw();
    for (const b of editor.querySelectorAll('button')) b.disabled = readonly || saving;
    if (folder) {
      folder.path.textContent = tag?.folder ?? 'No project folder'; folder.path.title = tag?.folder ?? '';
      folder.missing.hidden = !tag?.folder || tag.available !== false; folder.clear.disabled ||= !tag?.folder;
    }
    chooseBase.disabled = readonly || saving || !stateLoaded; clearBase.disabled = chooseBase.disabled || state.tagBaseFolder === undefined;
    const input = editor.querySelector('input'); if (input) input.readOnly = readonly || saving;
  };
  managedList(search, list, draw);
  modal.update = draw; draw(); search.focus(); fitWindow();
}
const lf = (text: string) => text.replace(/\r\n?/g, '\n');
/** Puts a template in the composer: silently over a fresh draft, otherwise after asking. Nothing is saved until submitted. */
function insertTemplate(template: Template): void {
  if (readonly || closing || !stateLoaded) return;
  const apply = () => {
    // The state may have changed while the Replace dialog was open.
    if (readonly || closing || !stateLoaded) return;
    // The editor normalizes line endings, so the cursor comes from its document: the end of the first line.
    setComposerDraft(lf(template.text));
    composerEditor.view.dispatch({ selection: { anchor: composerEditor.view.state.doc.line(1).to } });
    composerEditor.view.focus();
  };
  // Empty, or the fresh Markdown draft "# ".
  if (['', '#'].includes(composerEditor.value.trim())) { apply(); return; }
  // Focus returns to the composer whether or not the draft is replaced.
  composer.focus();
  confirmAction('Replace draft?', `The input already has text. Replace it with “${template.name}”?`, 'Replace draft', async () => apply(), { danger: true });
}
// Unlike creation fields, launch preferences apply to existing tasks too.
type LaunchKey = keyof LaunchSelection;
/** The launch options of one task, or those that several share, as a dialog reads and changes them. */
type NextLaunch = ReturnType<typeof nextLaunch>;
type OwnLaunch = {
  /** The tags of these tasks, whose options stand in for the global ones. */
  tags?: () => (string | null)[];
  values: () => TaskLaunch;
  differs: (key: LaunchKey) => boolean;
  set: (options: TaskLaunch, keys: LaunchKey[]) => boolean;
  picks?: ModelPick[];
};
type LaunchEdit = { tag: () => string | null; values: () => TaskLaunch; set: (options: TaskLaunch, changes?: LaunchTargets) => boolean; targets: () => LaunchTargets | undefined };
function laterLaunchTasks(task: Task): Task[] {
  const chain = chainOf(task.id);
  if (!active || !chain) return [];
  const step = chain.steps.findIndex(group => group.some(member => member.id === task.id));
  const later = new Set(chain.steps.slice(step + 1).flat().map(member => member.id));
  return active.notes.filter(note => later.has(note.id));
}
function taskLaunch(task: Task): TaskLaunch {
  const own = state.taskLaunch?.[task.id];
  return own?.created === task.created_at ? own.options : {};
}
/** What tasks with these tags get for one option from them: no value where they follow Default. */
function tagDefault(tags: (string | null)[], key: LaunchKey): { value?: TaskLaunch[LaunchKey]; differs?: true } {
  const values = tags.map(tag => (tagLaunch(state, tag) as TaskLaunch)[key]), set = values.filter(value => value !== undefined);
  if (!set.length) return {};
  return new Set(values.map(value => value === undefined ? state[key] ?? null : value)).size > 1 ? { differs: true } : { value: set[0] };
}
const tagDefaults = (tags: (string | null)[]): TaskLaunch =>
  Object.fromEntries(TAG_LAUNCH_KEYS.map(key => [key, tagDefault(tags, key).value]).filter(([, value]) => value !== undefined));
const tagWords = (tags: string[]) => `Tag${tags.length > 1 ? 's' : ''} ${tags.join(', ')}`;
/** Sets a tag's options, or with none removes them. */
function withTagLaunch(tag: string, options: TaskLaunch): UIState['tagLaunch'] {
  const all = Object.entries(state.tagLaunch ?? {}).filter(([name]) => name !== tag);
  if (Object.keys(options).length) all.push([tag, options]);
  return all.length ? Object.fromEntries(all) : undefined;
}
function setTagLaunch(tag: string, options: TaskLaunch): boolean {
  const next = withTagLaunch(tag, options);
  if (!launchFits({ ...state, tagLaunch: next })) return false;
  if (next) state.tagLaunch = next; else delete state.tagLaunch;
  return true;
}
// Match save-state: drop histories if drafts need the space.
function launchFits(proposed: UIState): boolean {
  const next = { ...proposed, draft: savedDraft(), collapsed, warning: '', launchHistory: undefined, modelHistory: undefined, promptHistory: undefined };
  if (new Blob([JSON.stringify(next)]).size <= MAX_STATE_PAYLOAD_BYTES) return true;
  report('Not enough draft storage to save these launch options.');
  return false;
}
/** Commit together, including only the later tasks still in the chain at Save. Several tasks are of one chain step. */
function setTaskLaunch(picks: [Task, TaskLaunch][], targets?: LaunchTargets): boolean {
  const changed = [...picks];
  const all = { ...state.taskLaunch };
  const put = (note: Task, values: TaskLaunch) => {
    if (!Object.keys(values).length) delete all[note.id];
    else all[note.id] = { created: note.created_at, options: values };
  };
  for (const [task, options] of picks) put(task, options);
  if (targets) for (const note of laterLaunchTasks(picks[0][0])) {
    const next = { ...taskLaunch(note) };
    const keys = (Object.keys(targets) as LaunchKey[]).filter(key => targets[key]?.tasks[note.id] === note.created_at && !(targets[key].fill && next[key] !== undefined));
    if (!keys.length) continue;
    for (const key of keys) {
      const value = targets[key]?.value;
      if (value === undefined) delete next[key];
      else Object.assign(next, { [key]: value });
    }
    put(note, next);
    changed.push([note, next]);
  }
  const count = Object.keys(all).length;
  if (count > TASK_LAUNCH_LIMIT) { report(`The launch options were not saved: at most ${TASK_LAUNCH_LIMIT} tasks can have their own.`); return false; }
  // A kept draft takes over the options changed here and keeps its other ones.
  const edits = { ...state.edits };
  for (const [task, options] of changed) {
    const draft = edits[task.id];
    if (!draft?.pendingLaunch) continue;
    const before = taskLaunch(task), propagated = !picks.some(([source]) => source.id === task.id);
    const launch = { ...draft.pendingLaunch }, waiting = { ...draft.pendingLaunchTargets };
    for (const key of new Set([...Object.keys(before), ...Object.keys(options)] as LaunchKey[])) {
      if (JSON.stringify(before[key]) === JSON.stringify(options[key])) continue;
      // Update the later draft’s stale snapshot, not independent edits made there.
      if (propagated && (waiting[key] || JSON.stringify(launch[key]) !== JSON.stringify(before[key]))) continue;
      if (options[key] === undefined) delete launch[key]; else Object.assign(launch, { [key]: options[key] });
      delete waiting[key];
    }
    const { pendingLaunchTargets: _old, ...rest } = draft;
    edits[task.id] = { ...rest, pendingLaunch: launch, ...(Object.keys(waiting).length && { pendingLaunchTargets: waiting }) };
  }
  if (!launchFits({ ...state, edits, taskLaunch: count ? all : undefined })) return false;
  state.edits = edits;
  if (count) state.taskLaunch = all;
  else delete state.taskLaunch;
  renderTasks(); renderToolbar(); saveSoon();
  for (const item of [...layers]) if (item.kind === 'review') item.update?.();
  return true;
}
/** Finished tasks keep their options for a restore. Once many are kept, those of finished tasks go when Pinote starts. */
async function pruneTaskLaunch(): Promise<void> {
  if (readonly || !state.taskLaunch || (Object.keys(state.taskLaunch).length <= TASK_LAUNCH_LIMIT / 2 &&
    new Blob([JSON.stringify(state.taskLaunch)]).size <= MAX_STATE_PAYLOAD_BYTES / 2)) return;
  const open = await call('snapshot', { view: 'active' }), scheduled = open && await call('snapshot', { view: 'scheduled' });
  if (!scheduled || !state.taskLaunch) return;
  const kept = new Set([...open.notes, ...scheduled.notes].map(task => task.id));
  for (const id of Object.keys(state.taskLaunch)) if (!kept.has(Number(id))) delete state.taskLaunch[id];
  saveSoon();
}
// Launch options for copies of tasks, until a read shows the copy.
const launchCopies = new Map<number, TaskLaunch>();
function copyTaskLaunch(from: Task, to: number): void {
  const options = taskLaunch(from);
  if (Object.keys(options).length) launchCopies.set(to, { ...options });
  placeLaunchCopies();
}
function placeLaunchCopies(notes = active?.notes): void {
  for (const [id, options] of [...launchCopies]) {
    const copy = notes?.find(task => task.id === id);
    // Retry on the next read if the cache was full. Never replace a newer task pick.
    if (copy && setTaskLaunch([[copy, { ...options, ...taskLaunch(copy) }]])) launchCopies.delete(id);
  }
}
/** The preset a task launches with: each field it sets equals the task's own value, its tag's or Default's. The one that sets most wins, then toolbar order. */
function launchPreset(own: TaskLaunch, tag: string | null): NextAction | undefined {
  const used = { ...state, ...tagLaunch(state, tag), ...own }, fields = (preset: NextAction) => Object.entries(presetOptions(preset)) as [LaunchKey, TaskLaunch[LaunchKey]][];
  const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  return (state.toolbar?.order ?? []).flatMap(id => isNextAction(id) && presetById(id) || []).filter(preset => fields(preset).length && fields(preset).every(([key, value]) => same(used[key], value)))
    .sort((a, b) => fields(b).length - fields(a).length)[0];
}
/** The icon, description and name of what a task's own options or its tag's make it launch with, or nothing while it follows Default.
 * Without a preset the name is the model and thinking level. */
function launchLook(task: Task): { icon: IconSource; label: string; name: string } | undefined {
  const own = taskLaunch(task);
  const fromTag = !Object.keys(own).length ? tagLaunch(state, task.tag) : {}, tagged = !!Object.keys(fromTag).length;
  if (!Object.keys(own).length && !tagged) return;
  const preset = launchPreset(own, task.tag), { launchModel = null, launchThinking } = { ...state, ...tagLaunch(state, task.tag), ...own };
  const name = nextActionName(preset ?? { id: 'next:', icon: '', launchModel, launchThinking });
  return { icon: preset ? { src: customIconUrl(preset.icon) } : tagged ? tagLaunchIcon : ownLaunchIcon, name,
    label: [preset ? `Preset: ${name}` : name, ...tagged ? [`From tag ${task.tag}`] : [], ...launchSummary(tagged ? fromTag : own)].join(' · ') };
}
const launchSummary = (options: TaskLaunch) => Object.values(launchPickers).flatMap(picker => picker.ownSummary(options));
const pendingLaunchSummary = (targets?: LaunchTargets) => targets ? Object.values(launchPickers).flatMap(picker => picker.pendingSummary(targets)) : [];
function showOwnLaunch(b: HTMLButtonElement, options: TaskLaunch): void { b.classList.toggle('own-launch', !!Object.keys(options).length); }
function currentLaunch(own?: OwnLaunch): TaskLaunch { return own ? { ...state, ...tagDefaults(own.tags?.() ?? []), ...own.values() } : state; }
function rememberPick(pick: ModelPick): void {
  state.modelHistory = modelHistory([pick]);
  for (const later of savingPicks) later.push(pick);
}
/** A model and any remembered thinking are one change, including on chain steps. Commands never change other fields. */
function changeLaunch(own: OwnLaunch | undefined, change: TaskLaunch, pick?: ModelPick): boolean {
  if (readonly || closing) return false;
  const keys = Object.keys(change) as LaunchKey[];
  if (own) {
    const next = { ...own.values(), ...change };
    for (const key of keys) if (next[key] === undefined) delete next[key];
    if (!own.set(next, keys)) return false;
  } else {
    const next = { ...state, clearedLaunch: state.clearedLaunch && { ...state.clearedLaunch } };
    for (const key of keys) {
      const value = change[key];
      if (value) Object.assign(next, { [key]: value });
      else {
        if (next[key]) Object.assign(next.clearedLaunch ??= {}, { [key]: next[key] });
        delete next[key];
      }
    }
    if (!launchFits(next)) return false;
    state = next;
  }
  if (own?.picks) {
    if (pick) own.picks.push(pick);
  } else {
    if (pick) rememberPick(pick);
    renderTasks(); renderToolbar(); saveSoon();
  }
  return true;
}
function editStartPrompt(own?: OwnLaunch) {
  const menu = layer('Start prompt', 'launch-prompt'), input = el('textarea');
  input.rows = 5; input.placeholder = 'Type a prompt…'; input.setAttribute('aria-label', 'Prompt');
  const current = (own ? own.values() : state).kittyStartCommand;
  if (current && typeof current === 'object') input.value = current.prompt;
  const hint = el('p', undefined, 'tag-hint');
  menu.panel.append(input, hint);
  const save = button('save', 'Use prompt (Ctrl+Enter)', () => {
    if (readonly || closing) return;
    const choice = { prompt: input.value };
    if (!changeLaunch(own, { kittyStartCommand: choice })) return;
    menu.close();
  });
  controls(menu.panel).append(save);
  const check = () => {
    const valid = validKittyStartPrompt(input.value);
    save.disabled = !valid || !input.value.trim();
    hint.textContent = valid ? 'Pi sends this text to the model on start. Slash commands and placeholders stay literal.'
      : 'Use at most 4000 characters without control characters (except tabs and newlines).';
  };
  input.addEventListener('input', check);
  input.addEventListener('keydown', e => { if (!e.isComposing && e.ctrlKey && e.key === 'Enter') { e.preventDefault(); save.click(); } });
  check(); input.focus();
}
function launchPicker(key: LaunchKey, label: string, iconName: string, searchFor: string, hint: string) {
  const icon = slotted(`toolbar-${key === 'kittyStartCommand' ? 'startCommand' : key}`, { src: `icons/${iconName}.svg` }), name = label.replace(/^\w+ /, '').replace(/^./, first => first.toUpperCase());
  // Judge has no list. On a task it is on or off; for new tasks a click cycles its three states.
  const isSwitch = key === 'launchJudge';
  const node = button(icon, label, event => { if (isSwitch && event.detail) composer.focus(); return open(); });
  node.className = 'launch-picker composer-field';
  if (!isSwitch) node.setAttribute('aria-haspopup', 'dialog');
  const caption = el('span'); node.append(caption);
  const makeBadge = () => {
    const badge = el('span', undefined, key);
    badge.append(iconImage(icon), el('span')); return badge;
  };
  /** Its part of the summary in the editor's corner. */
  const badge = makeBadge();
  const choose = (own: OwnLaunch | undefined, value?: TaskLaunch[LaunchKey], restore = false) => {
    const current = currentLaunch(own);
    if (key === 'launchModel' && typeof value === 'string' && !restore) {
      const last = modelHistory(own?.picks).find(row => row.model === value);
      changeLaunch(own, { launchModel: value, ...(last && { launchThinking: last.thinking ?? null }) },
        { model: value, thinking: last ? last.thinking : current.launchThinking ?? undefined, selected: true });
    } else {
      const model = current.launchModel;
      // Tasks that start with different models have none to remember the level for.
      const mixed = own && (own.differs('launchModel') || own.values().launchModel === undefined && tagDefault(own.tags?.() ?? [], 'launchModel').differs);
      const remember = key === 'launchThinking' && value !== undefined && model && !mixed;
      changeLaunch(own, { [key]: value }, remember ? { model, thinking: (value ?? undefined) as Thinking, selected: false } : undefined);
    }
  };
  const toggle = (e: Event) => { e.preventDefault(); if (isSwitch) openJudgeSettings(); else choose(undefined, state[key] ? null : state.clearedLaunch?.[key], true); };
  node.addEventListener('contextmenu', toggle);
  const preview = (prompt: string) => {
    const text = prompt.trim().replace(/\s+/g, ' ');
    return text.length > 80 ? `${text.slice(0, 80)}…` : text;
  };
  const unset = key === 'kittyStartCommand' ? 'None' : key === 'launchModel' ? 'Pi default' : isSwitch ? 'Off' : 'Model default';
  function display(value?: LaunchSelection[LaunchKey]) {
    if (typeof value === 'object') return `Prompt: ${preview(value.prompt)}`;
    if (value === true) return 'On' + judgeBarred();
    return value ? key === 'kittyStartCommand' ? `/${value}` : value : unset;
  }
  const short = (value: NonNullable<LaunchSelection[LaunchKey]>) => {
    if (typeof value === 'object') return preview(value.prompt);
    if (isSwitch) return label;
    return typeof value === 'string' && key.endsWith('Model') ? shortModel(value) : display(value);
  };
  const isOff = () => isSwitch && judgeIsOff();
  const effective = (used?: TaskLaunch) => isOff() ? undefined : used?.[key] === undefined ? state[key] : used[key] ?? undefined;
  function drawBadge(badge: HTMLElement, used?: TaskLaunch, differs = false) {
    const next = effective(used);
    badge.classList.toggle('unset', !next && !differs); badge.classList.toggle('replaced', differs || used?.[key] !== undefined);
    badge.lastElementChild!.textContent = differs ? 'Differs' : next ? used && typeof next === 'object' ? 'Prompt' : short(next) : used ? isSwitch ? `${label} off` : unset : name;
  }
  /** A copy for Settings, without the next-task action that is on; a value that is not set shows its name. */
  const sample = () => { const badge = makeBadge(); drawBadge(badge); return badge; };
  function render(next: NextLaunch) {
    node.disabled = readonly; drawBadge(badge, next.options, next.differs(key));
    if (isSwitch) node.setAttribute('aria-disabled', String(isOff())); // Not disabled: a right-click still leads to Settings.
    if (isOff()) { pressStep(node, 'off'); caption.textContent = ''; node.title = `${label}: Off for all tasks · ${NEEDS_JUDGE}`; }
    else if (isSwitch) {
      const step = judgeStep(), [name, click] = stepTips[step];
      pressStep(node, step); caption.textContent = step === 'off' ? '' : label;
      node.title = `${label}: ${name}${step === 'off' ? '' : judgeBarred()} · ${click} · Right-click for the judge model`;
    } else {
      const value = state[key], cleared = state.clearedLaunch?.[key];
      node.classList.toggle('chosen', !!value); caption.textContent = value ? short(value) : '';
      node.title = `${label}: ${display(value)}${value ? ' · Right-click to clear' : cleared ? ` · Right-click to restore ${display(cleared)}` : ''}`;
    }
    node.setAttribute('aria-label', node.title);
  }
  const summary = (next: NextLaunch) => `${label}: ${next.differs(key) ? 'Differs between tags' : display(effective(next.options))}`;
  /** What tasks without a choice of their own get, and from where. */
  const inherited = (own: OwnLaunch) => {
    const { value, differs } = tagDefault(own.tags?.() ?? [], key);
    return { source: differs || value !== undefined ? 'Tag default' : 'Default', value: value === undefined ? state[key] : value ?? undefined, differs };
  };
  const ownSummary = (options: TaskLaunch) => options[key] === undefined ? [] : [`${label}: ${display(options[key] ?? undefined)}`];
  const pendingSummary = (targets: LaunchTargets) => {
    const change = targets[key];
    return change ? [`Later steps · ${label}: ${change.value === undefined ? 'Use default' : display(change.value ?? undefined)}`] : [];
  };
  /** Its line in Launch options. */
  function row(own?: OwnLaunch) {
    const line = button(icon, label, () => open(own)), value = el('span', undefined, 'launch-value');
    line.className = 'launch-row'; if (!isSwitch) line.setAttribute('aria-haspopup', 'dialog'); line.addEventListener('contextmenu', e => { if (!own || isOff()) { toggle(e); return; } e.preventDefault(); choose(own); });
    line.append(el('span', name));
    line.append(value, ...isSwitch ? [] : [el('span', '▾', 'tag-chevron')]);
    const drawOwn = (own: OwnLaunch) => {
      const picked = own.values()[key], base = inherited(own), differs = own.differs(key);
      line.disabled = readonly;
      line.classList.toggle('chosen', differs || picked !== undefined);
      line.title = `${label}: ${differs ? 'Differs between tasks · Right-click to use default' : picked === undefined ? `Use ${base.source.toLowerCase()} (${base.differs ? 'differs between tasks' : display(base.value)})` : `${display(picked ?? undefined)} · Right-click to use default`}`;
      line.setAttribute('aria-label', line.title);
      value.textContent = differs ? 'Differs' : picked === undefined ? `${base.source}: ${base.differs ? 'Differs' : base.value && !isSwitch ? short(base.value) : display(base.value)}` : display(picked ?? undefined);
    };
    const draw = () => {
      if (isSwitch) line.setAttribute('aria-disabled', String(isOff()));
      if (isOff()) {
        line.disabled = readonly; line.classList.remove('chosen'); value.textContent = 'Off for all tasks';
        line.title = `${label}: Off for all tasks · ${NEEDS_JUDGE}`; line.setAttribute('aria-label', line.title); return;
      }
      if (own) { drawOwn(own); return; }
      line.disabled = node.disabled; line.title = node.title; line.setAttribute('aria-label', node.title);
      line.classList.toggle('chosen', isSwitch ? judgeStep() !== 'off' : !!state[key]);
      value.textContent = isSwitch ? stepWords[judgeStep()] + (judgeStep() === 'off' ? '' : judgeBarred()) : state[key] ? display(state[key]) : unset;
    };
    return { line, draw };
  }
  async function open(own?: OwnLaunch) {
    if (isOff()) return;
    if (isSwitch && !own) {
      if (readonly || closing) return;
      const step = afterStep[judgeStep()];
      if (step === 'on') { if (!launchFits({ ...state, launchJudge: true })) return; state.launchJudge = true; } else delete state.launchJudge;
      judgeNext = step === 'next';
      renderTasks(); renderToolbar(); saveSoon(); return;
    }
    if (isSwitch) {
      choose(own, currentLaunch(own)[key] && !own?.differs(key) ? null : true);
      layers.at(-1)?.update?.(); return;
    }
    const value = own ? own.values()[key] : state[key] ?? null;
    const list = launchList(label, icon, searchFor, hint);
    const resets = () => {
      const base = own && inherited(own);
      if (own && base) list.reset(`Use ${base.source.toLowerCase()}: ${base.differs ? 'Differs' : display(base.value)}`, value === undefined && !own.differs(key), () => choose(own));
      list.reset(unset, value === null, () => choose(own, null));
    };
    if (key === 'launchModel') {
      const active = currentLaunch(own).launchThinking;
      modelRows(list, modelHistory(own?.picks), resets, value, active ?? undefined, model => choose(own, model));
      return;
    }
    let names: readonly string[] | undefined = key === 'launchThinking' ? THINKING_LEVELS : undefined, hints = new Map<string, string>();
    list.draw(() => {
      resets();
      if (key === 'kittyStartCommand' && list.match('Prompt')) list.choice('Prompt…', !!value && typeof value === 'object', () => editStartPrompt(own));
      for (const name of names ?? []) if (list.match(name)) {
        const row = list.choice(display(name), name === value, () => choose(own, name)), args = hints.get(name);
        if (!args) continue;
        row.querySelector('.tag-name')!.append(el('span', ` ${args}`, 'argument-hint'));
        row.title += ` ${args}`; row.ariaDescription = `Arguments: ${args}`;
      }
      list.status(names);
    });
    if (key !== 'kittyStartCommand') return;
    const [prompts, history] = await Promise.all([api.piPrompts(), api.launchHistory()]);
    hints = new Map(prompts.map(({ name, hint }) => [name, hint]));
    const rank = new Map(history.map((item, index) => [item.kittyStartCommand, index]));
    names = prompts.map(({ name }) => name).sort((a, b) => (rank.get(a) ?? rank.size) - (rank.get(b) ?? rank.size));
    list.refresh();
  }
  const compact = (options: TaskLaunch) => {
    const value = options[key];
    return value === undefined ? [] : [value ? typeof value === 'object' ? 'Prompt' : short(value) : isSwitch ? `${label} off` : unset];
  };
  return { icon, label, node, badge, sample, compact, set: (next: NextLaunch) => next.differs(key) || !!effective(next.options) || next.options?.[key] === null, render, summary, ownSummary, pendingSummary, row };
}
/** Task actions save immediately; the editor queues the same changes until Save. Several tasks are of one chain step; without any, the options are global.
 * With `start`, picks wait for the button named after `action`: `save` keeps them and closes the dialog, or returns false. `keep` is the same for the button that only saves. */
function launchMenu(tasks: Task[] = [], edit?: LaunchEdit, start?: { run: (save: () => boolean) => Promise<void>; keep: (save: () => boolean) => void }, action = KITTY_ACTION): void {
  const [task] = tasks, about = tasks.length > 1 ? `these ${tasks.length} tasks` : 'this task';
  const menu = layer(task ? `Launch options for ${about}` : 'Launch options', 'launch');
  const later = task ? laterLaunchTasks(task) : [], apply = settingSwitch();
  // Picks waiting for `start`; an undefined value is a return to the default.
  const staged: TaskLaunch = {}, picks: ModelPick[] = [];
  let stagedTargets: LaunchTargets = {};
  if (start) {
    const which = el('p', undefined, 'launch-task');
    if (tasks.length === 1) which.append(el('span', `#${task.id}`));
    which.append(tasks.map(note => compactTitle(note.text)).join(', ')); which.title = tasks.map(note => `#${note.id} ${compactTitle(note.text)}`).join('\n');
    menu.panel.append(which);
  }
  if (later.length) {
    const label = el('label', undefined, 'setting-toggle');
    label.append(apply, el('span', `Also apply to later steps (${later.length} ${later.length === 1 ? 'task' : 'tasks'})`));
    menu.panel.append(label);
  }
  const target = (options: TaskLaunch, key: LaunchKey, tasks: Task[], fill = false) => ({ [key]: { tasks: Object.fromEntries(tasks.map(note => [note.id, note.created_at])), value: options[key], ...(fill && { fill: true }) } });
  const differs = (key: LaunchKey) => !(key in staged) && new Set(tasks.map(note => JSON.stringify(taskLaunch(note)[key]))).size > 1;
  const store = (options: TaskLaunch, changes?: LaunchTargets, keys: LaunchKey[] = []) => setTaskLaunch(tasks.map(note => {
    const next = { ...taskLaunch(note) };
    for (const key of keys) {
      if (options[key] === undefined) delete next[key]; else Object.assign(next, { [key]: options[key] });
    }
    return [note, next];
  }), changes);
  const save = (options: TaskLaunch, changes?: LaunchTargets, keys: LaunchKey[] = []) => {
    if (edit) return edit.set(options, changes);
    if (!start) return store(options, changes, keys);
    for (const key of keys) Object.assign(staged, { [key]: options[key] });
    Object.assign(stagedTargets, changes); menu.update?.();
    return true;
  };
  const own: OwnLaunch | undefined = task && {
    tags: () => edit ? [edit.tag()] : tasks.map(note => note.tag),
    differs,
    values: edit?.values ?? (() => Object.fromEntries(Object.entries({ ...taskLaunch(task), ...staged }).filter(([key, value]) => value !== undefined && !differs(key as LaunchKey)))),
    set: (options, keys) => save(options, apply.checked ? Object.assign({}, ...keys.map(key => target(options, key, later))) : undefined, keys),
    ...(start && { picks }),
  };
  // Turning it on brings what the task already has to later tasks that have no choice of their own.
  apply.addEventListener('change', () => {
    if (!apply.checked) { stagedTargets = {}; return; }
    const options = own!.values(), changes: LaunchTargets = {};
    for (const key of Object.keys(options) as LaunchKey[]) {
      // An unsaved pick for later tasks counts as their choice; an unsaved Use default leaves them all without one.
      const queued = edit?.targets()?.[key], picked = queued && !queued.fill;
      if (picked && queued.value !== undefined) continue;
      const tasks = picked ? later : later.filter(note => taskLaunch(note)[key] === undefined);
      if (tasks.length) Object.assign(changes, target(options, key, tasks, !picked));
    }
    if (Object.keys(changes).length) save(options, changes);
  });
  const rows = Object.values(launchPickers).map(picker => picker.row(own));
  launchPanel(menu, launchIcon);
  const update = own ? undefined : presetList(menu.panel, rows.map(row => row.line));
  if (own) menu.panel.append(...rows.map(row => row.line), el('p',
    (start ? '' : 'Applies every time this task starts in Kitty. ') + 'Right-click a field to use its default.', 'tag-hint'));
  if (start) {
    const commit = () => {
      if (readonly || closing || !menu.panel.isConnected || !store(staged, stagedTargets, Object.keys(staged) as LaunchKey[])) return false;
      for (const pick of picks) rememberPick(pick);
      menu.close(); return true;
    };
    const name = action.name.replace(/…$/, '');
    dialogButtons(menu.panel, menu.close, name, () => start.run(commit), false, { src: customIconUrl(action.icon) });
    const confirm = menu.panel.querySelector<HTMLButtonElement>('.dialog-buttons .primary')!;
    const only = labelled(button('save', 'Save without starting', () => start.keep(commit)), 'Save'); only.classList.add('launch-save'); confirm.before(only);
    confirm.classList.add('launch-start'); confirm.title = `${name} (Ctrl+Enter)`;
    menu.panel.addEventListener('keydown', e => { if (!e.isComposing && !e.repeat && e.ctrlKey && e.key === 'Enter') { e.preventDefault(); confirm.click(); } });
  }
  menu.update = () => { for (const row of rows) row.draw(); update?.(); };
  menu.update(); rows[0].line.focus();
}
/** The default and presets use the same picker rows as task overrides. */
function presetList(panel: HTMLElement, defaults: HTMLElement[]): () => void {
  const cat = button(addStartIcon, 'Enter adds and starts in Kitty', cycleStarts), starts = el('span', undefined, 'launch-value');
  cat.className = 'launch-row'; cat.append(el('span', 'Enter adds and starts in Kitty'), starts); cat.addEventListener('contextmenu', e => e.preventDefault());
  const heading = el('section', undefined, 'preset-heading'), badge = el('span'); heading.append(el('strong', 'Default'), badge);
  const presets = el('section', undefined, 'preset-heading');
  const add = labelled(button('add', 'New preset', () => editPreset()), 'New preset');
  presets.append(el('strong', 'Presets'), add);
  const list = el('div', undefined, 'preset-list scroll'), help = el('p', undefined, 'tag-hint'), priority = el('p', undefined, 'tag-hint');
  panel.append(cat, heading, ...defaults, priority, presets, list, help);
  let previous = '', rows: (() => void)[] = [];
  return () => {
    const layout = normalizeToolbar(state.toolbar), actions = layout.next ?? [];
    const step = startBlocked() ? 'off' : startStep(), used = usedNextAction(), starter = step === 'off' && !startBlocked() && used?.startInKitty;
    cat.disabled = !canToggleStarts(); putLabel(cat, addStartControl.title); cat.classList.toggle('chosen', enterStarts());
    starts.textContent = stepWords[step] + (starter ? ` · ${nextActionName(used)} starts` : '');
    badge.textContent = usedNextAction() ? '' : enterStarts() ? 'In use' : 'Add only';
    badge.classList.toggle('active', enterStarts());
    const { tags } = nextLaunch(), wins = 'Presets and a task’s own launch options take priority.';
    priority.textContent = usedNextAction() || !tags.length ? 'Tags, presets and a task’s own launch options take priority.' :
      tags.length > 1 ? `${tagWords(tags)} have launch options of their own. ${wins}` :
      `${tagWords(tags)} uses ${Object.values(launchPickers).flatMap(picker => picker.compact(tagLaunch(state, tags[0]))).join(' · ')} instead. ${wins}`;
    const full = actions.length >= MAX_NEXT_ACTIONS;
    add.disabled = readonly || full;
    help.textContent = [actions.length ? 'Click a preset for the next task only, again to keep it on, again to turn it off. Right-click to edit.' :
      'Create a preset to override the default for new tasks.', full ? `${MAX_NEXT_ACTIONS} presets saved. Remove one to create another.` : ''].join(' ').trim();
    // Update in place: the next click must land on the same button.
    const key = JSON.stringify([actions, layout.order]);
    if (key !== previous) {
      previous = key; list.replaceChildren(); rows = [];
      for (const id of layout.order.filter(isNextAction)) {
        const action = actions.find(item => item.id === id)!;
        const row = el('div', undefined, 'preset-row'), use = presetButton(action, false);
        const label = nextActionName(action), name = el('span', label), info = el('span', undefined, 'preset-info');
        info.append(name, el('small', Object.values(launchPickers).flatMap(picker => picker.compact(action)).concat(action.startInKitty ? 'starts' : []).join(' · ')));
        const shown = el('span', undefined, 'preset-state'); use.append(info, shown);
        const edit = button('edit', `Edit ${label}`, () => editPreset(action));
        row.append(use, edit); list.append(row);
        rows.push(() => {
          showNextAction(use, action);
          row.dataset.step = use.dataset.step; shown.textContent = stepWords[use.dataset.step as Step];
          use.disabled = readonly || !nextActionWorks(action);
          edit.disabled = readonly;
        });
      }
    }
    for (const row of rows) row();
  };
}
/** The same editor commits to the live toolbar or to Settings' unsaved layout. */
function editPreset(original?: NextAction, settings?: { layout: ToolbarSettings; picks: ModelPick[]; saved: (layout: ToolbarSettings, id?: NextActionId) => void }): void {
  if (closing || readonly) return;
  // Settings holds a copy of the presets: it saves and closes first.
  const open = settings ? undefined : layers.find(l => l.kind === 'settings');
  if (open) { void uncover(layers[layers.indexOf(open) - 1]).then(left => { const preset = original && presetById(original.id); if (left && (preset || !original)) editPreset(preset || undefined); }); return; }
  const layout = settings?.layout ?? normalizeToolbar(state.toolbar);
  if (!original && (layout.next?.length ?? 0) >= MAX_NEXT_ACTIONS) return;
  const id = original?.id ?? `next:${Array.from(crypto.getRandomValues(new Uint8Array(6)), byte => byte.toString(16).padStart(2, '0')).join('')}`;
  const used = layout.next?.map(action => action.icon) ?? [];
  let icon = original?.icon ?? ['rocket', 'zap', 'lightbulb', 'brain', 'sparkles', 'atom'].find(name => !used.includes(name)) ?? 'rocket';
  const modal = layer(original ? 'Edit preset' : 'New preset', 'preset');
  launchPanel(modal, launchIcon);
  const name = el('input'); name.maxLength = CUSTOM_ACTION_LIMITS.name; name.value = original?.name ?? ''; name.spellcheck = false; name.ariaLabel = 'Name';
  const choose = button({ src: customIconUrl(icon) }, '', () => chooseActionIcon(icon, picked => { icon = picked; draw(); }));
  choose.append(el('span', '▾', 'tag-chevron'));
  const title = el('div', undefined, 'preset-title'); title.append(choose, name);
  let options = original ? presetOptions(original) : {}, starts = !!original?.startInKitty;
  const picks = [...settings?.picks ?? []], inherited = picks.length;
  const own: OwnLaunch = { picks, values: () => options, differs: () => false, set: next => { options = next; draw(); return true; } };
  const rows = Object.values(launchPickers).map(picker => picker.row(own));
  const start = button({ src: 'icons/enter-play.svg' }, 'Start in Kitty', () => { starts = !starts; draw(); }), startValue = el('span', undefined, 'launch-value');
  start.className = 'launch-row'; start.append(el('span', 'Start in Kitty'), startValue); start.addEventListener('contextmenu', e => { e.preventDefault(); starts = false; draw(); });
  const hint = el('p', undefined, 'tag-hint'); hint.setAttribute('role', 'status');
  modal.panel.append(el('span', 'Name'), title, el('strong', 'Overrides'), ...rows.map(row => row.line), start, hint);
  const action = (): NextAction => ({ id, icon, ...(name.value.trim() && { name: name.value.trim() }), ...options, ...(starts && { startInKitty: true }) });
  const commit = async (remove = false) => {
    if (readonly || closing || !modal.panel.isConnected) return;
    const next = normalizeToolbar(layout);
    if (remove) removeNextAction(next, id);
    else if (original) next.next = next.next!.map(item => item.id === id ? action() : item);
    else {
      // New shortcuts join the cat. Existing layouts keep their user-chosen placement.
      addNextAction(next, action(), true, 'always', { at: presetSlot(next.order), corner: false });
    }
    if (settings) {
      if (!remove) settings.picks.push(...picks.slice(inherited));
      modal.close(); settings.saved(next, remove ? undefined : id);
      return;
    }
    if (!launchFits({ ...state, toolbar: next })) return;
    const previous = state.toolbar, pin = state.pinnedPreset;
    state.toolbar = next;
    if (remove && pin === id) delete state.pinnedPreset;
    try { await persist({ picks: remove ? undefined : picks }); }
    catch (error) { state.toolbar = previous; state.pinnedPreset = pin; throw error; }
    modal.close(); placeToolbar(); renderToolbar(); renderTasks();
    const parent = layers.at(-1);
    if (parent?.kind === 'launch') {
      const focus = remove ? '.preset-heading button' : `[data-next="${id}"] ~ button:last-child`;
      parent.panel.querySelector<HTMLButtonElement>(focus)?.focus();
    } else if (!parent) composer.focus();
  };
  dialogButtons(modal.panel, modal.close, original ? 'Save preset' : 'Create preset', () => commit());
  const save = modal.panel.querySelector<HTMLButtonElement>('.primary')!;
  if (original) {
    const label = nextActionName(original);
    const remove = button('trash', `Remove ${label}`, () => confirmAction('Remove preset?',
      `Remove “${label}”? Existing tasks keep their launch options.`, 'Remove preset', () => commit(true), { danger: true }));
    remove.className = 'remove-preset'; save.parentElement!.prepend(remove);
  }
  function draw() {
    for (const row of rows) row.draw();
    start.classList.toggle('chosen', starts); startValue.textContent = starts ? 'On' : 'Default';
    putLabel(start, `Start in Kitty: ${starts ? 'On · Right-click to use default' : 'Use default (the cat)'}`);
    choose.querySelector('img')!.src = customIconUrl(icon);
    choose.title = choose.ariaLabel = `Choose icon: ${customIconFile(icon) ? 'Your own image' : icon.replaceAll('-', ' ')}`;
    const preset = action();
    name.placeholder = nextActionName({ ...preset, name: undefined });
    const duplicate = layout.next?.some(other => other.id !== id && folded(nextActionName(other)) === folded(nextActionName(preset)));
    save.disabled = !!duplicate || !nextActionWorks(preset);
    hint.classList.toggle('warning', !!duplicate);
    hint.textContent = duplicate ? 'A preset with that name already exists.' : save.disabled ? 'Choose at least one override to save this preset.' :
      'Default fields follow your launch settings. Overrides are saved on the task. Start in Kitty acts only when you add it.';
  }
  name.addEventListener('input', draw);
  name.addEventListener('keydown', event => { if (!event.isComposing && event.key === 'Enter') { event.preventDefault(); save.click(); } });
  draw(); name.focus();
}
function templatesMenu(): void {
  const menu = layer('Template', 'templates');
  const search = el('input'); search.type = 'search'; search.placeholder = 'Search templates…'; search.setAttribute('aria-label', 'Search templates');
  const list = el('div', undefined, 'tag-list scroll');
  list.setAttribute('role', 'group'); list.setAttribute('aria-label', 'Templates');
  // Short windows scroll the list and its actions together (see style.css).
  const body = el('div', undefined, 'template-menu');
  const manage = (select?: string, create = false) => { menu.close(); openSettings('templates', select, create); };
  const actions = el('div', undefined, 'template-actions');
  for (const [icon, text, action] of [['add', 'New template…', () => manage(undefined, true)], ['settings', 'Manage templates…', () => manage()]] as const) {
    const b = button(icon, text, action); b.append(el('span', text)); actions.append(b);
  }
  body.append(list, actions); menu.panel.append(search, body);
  const uses = new Map<Template, string>(), [tag, ...others] = creationTags();
  const showUse = (b: HTMLElement, template: Template) => {
    const used = uses.get(template); if (!used) return;
    const when = new Date(used);
    b.title = `${template.name}\nLast used for ${tag}: ${when.toLocaleString()}`;
    b.append(el('span', shortAge(new Date(), when), 'template-used'));
  };
  let rows: [HTMLElement, Template][] = [];
  const draw = () => {
    rows = [];
    const templates = state.templates ?? [], query = search.value.trim().toLocaleLowerCase();
    list.replaceChildren();
    for (const template of templates) {
      if (query && !template.name.toLocaleLowerCase().includes(query)) continue;
      const b = button('template', template.name, () => { menu.close(); insertTemplate(template); }, readonly);
      b.className = 'tag-choice'; b.append(el('span', template.name)); showUse(b, template); rows.push([b, template]);
      b.addEventListener('contextmenu', e => { e.preventDefault(); manage(template.name); });
      list.append(b);
    }
    if (!list.childElementCount) list.append(el('p', templates.length ? 'No matching templates.' : 'No templates yet.', 'empty'));
  };
  searchableList(search, list, draw);
  const templates = state.templates ?? [];
  // Each lookup would hold up the next save, so several tags show none.
  if (!tag || others.length || !templates.length) return;
  // Rows are kept: one may already have focus.
  void call('template_uses', { tag, texts: templates.map(t => lf(t.text)) }, false, true).then(result => {
    result?.forEach((used, i) => { if (used) uses.set(templates[i]!, used); });
    for (const [b, template] of rows) showUse(b, template);
  });
}
function launchPanel(menu: Layer, icon: IconSource): void {
  menu.panel.classList.add('launch-panel');
  const header = menu.panel.querySelector('header')!;
  header.prepend(layers.length > 1 ? button('back', 'Back', menu.close) : iconImage(icon));
}
/** Search and reset behavior shared by all launch, summary and alert pickers. */
function launchList(title: string, icon: IconSource, searchFor: string, hint: string, model?: string) {
  const menu = layer(title, 'launch-picker');
  launchPanel(menu, icon); menu.panel.classList.add('launch-list');
  if (model) menu.panel.append(el('p', model, 'level-model'));
  const search = el('input'); search.type = 'search'; search.placeholder = `Search ${searchFor}…`; search.ariaLabel = `Search ${searchFor}`;
  const list = el('div', undefined, 'tag-list scroll'); list.setAttribute('role', 'group'); list.ariaLabel = searchFor;
  menu.panel.append(search, list, el('p', hint, 'tag-hint'));
  let draw: () => void, query = '';
  const match = (text: string) => text.toLocaleLowerCase().includes(query);
  const choice = (label: string, chosen: boolean, pick: () => void) => {
    const b = button(chosen ? 'done' : null, label, () => { menu.close(); pick(); });
    b.className = chosen ? 'tag-choice chosen' : 'tag-choice'; b.setAttribute('aria-pressed', String(chosen));
    b.append(el('span', label, 'tag-name')); list.append(b);
    return b;
  };
  const reset = (label: string, chosen: boolean, pick: () => void) => {
    if (match(label.split(': ')[0])) choice(label, chosen, pick).classList.add('reset');
  };
  const refresh = () => {
    if (!menu.panel.isConnected) return;
    query = search.value.trim().replace(/^\//, '').toLocaleLowerCase();
    list.replaceChildren(); draw();
    // Matching "low" should pick low, not the summary reset "Default (low)".
    if (query) list.append(...list.querySelectorAll('.reset'));
    if (!list.childElementCount) list.append(el('p', 'No matches.', 'empty'));
    list.scrollTop = 0;
  };
  const status = (names?: readonly string[] | null) => {
    if (!names || !names.length) list.append(el('p', names === null ? 'Could not run pi --list-models. Check Pi on PATH.' :
      names ? `No ${searchFor} found.` : 'Loading…', 'empty'));
  };
  return { list, choice, reset, match, refresh, status, close: menu.close, draw: (rows: () => void) => {
    draw = rows; searchableList(search, list, refresh, menu.close);
  } };
}
type LaunchList = ReturnType<typeof launchList>;
type ModelRole = 'Summary' | 'Alert session' | 'Judge';
function modelRows(picker: LaunchList, history: ModelChoice[], resets: () => void, chosen: TaskLaunch[LaunchKey], active: Thinking,
  pick: (model: string, level: Thinking, selected: boolean) => void, role?: ModelRole) {
  const recent = new Map(history.map(item => [item.model, item]));
  let names: string[] | null | undefined;
  const group = (title: string, models: string[]) => {
    if (!models.length) return;
    const heading = el('div', title, 'model-group');
    if (role || title === 'Recent') heading.append(el('span', 'Thinking'));
    picker.list.append(heading);
    for (const model of models) {
      const last = recent.get(model), level = last ? last.thinking : active;
      const b = picker.choice(model, chosen === model, () => pick(model, level, true));
      if (!role && !last) continue;
      const name = level ?? 'Default';
      if (chosen === model && active !== level) {
        const detail = `In use: ${active ?? 'Default'} · Reselect for ${name}`;
        b.querySelector('.tag-name')!.append(el('small', detail)); b.ariaDescription = detail;
      } else b.ariaDescription = `Thinking: ${name}`;
      b.title += ' · ' + b.ariaDescription;
      if (!role) { b.append(el('span', name, 'model-level')); continue; }
      const pair = el('div', undefined, 'model-pair');
      const change = button(null, `Choose ${model} and set thinking · ${name}`, () => {
        const selected = chosen === model, about = role === 'Alert session' ? 'alerts' : role === 'Judge' ? 'the judge' : 'summaries';
        const levels = launchList(`${role} thinking`, { src: 'icons/lucide-brain.svg' }, 'thinking levels',
          selected ? `Change the current thinking level for ${about}.` : `Choosing a level also selects this model for ${about}.`, model);
        const value = selected ? active : level;
        const apply = (level: Thinking) => { picker.close(); pick(model, level, !selected); };
        levels.draw(() => {
          levels.reset(role === 'Alert session' ? 'Pi default' : 'Default (low)', !value, () => apply(undefined));
          for (const effort of THINKING_LEVELS) if (levels.match(effort)) levels.choice(effort, effort === value, () => apply(effort));
        });
      });
      change.className = 'model-level'; change.setAttribute('aria-haspopup', 'dialog'); change.append(name, el('span', '▾', 'tag-chevron'));
      pair.append(b, change); picker.list.append(pair);
    }
  };
  picker.draw(() => {
    resets(); picker.status(names);
    if (!names) return;
    const matches = new Set(names.filter(picker.match));
    group('Recent', [...recent.keys()].filter(model => matches.delete(model)));
    group('Other models', [...matches]);
  });
  void api.piModels().catch(() => null).then(found => { names = found; picker.refresh(); });
}
function settingsModel(role: ModelRole, chosen: string | undefined, level: HTMLSelectElement, picks: ModelPick[], set: (model?: string) => void) {
  const picker = launchList(`${role} model`, { src: 'icons/lucide-cpu.svg' }, 'Pi models',
    'Choose a model to use the level shown, or click its Thinking level to choose both.');
  modelRows(picker, modelHistory(picks), () => {
    if (role !== 'Alert session') picker.reset('None', !chosen, () => { level.value = ''; set(); });
  }, chosen, levelOf(level), (model, thinking, selected) => {
    picks.push({ model, thinking, selected }); level.value = thinking ?? ''; set(model);
  }, role);
}
function searchableList(search: HTMLInputElement, list: HTMLElement, draw: () => void, keep?: () => void): void {
  search.addEventListener('input', draw);
  search.addEventListener('keydown', e => {
    if (e.isComposing || !['ArrowDown', 'ArrowUp', 'Enter'].includes(e.key)) return;
    e.preventDefault();
    const items = list.querySelectorAll<HTMLButtonElement>('button:not(.model-level)');
    if (e.key !== 'Enter') items[e.key === 'ArrowUp' ? items.length - 1 : 0]?.focus();
    else if (keep && !search.value.trim().replace(/^\//, '')) keep();
    else items[0]?.click();
  });
  listArrows(list);
  list.addEventListener('keydown', e => {
    if (e.isComposing) return;
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      const pair = [...(e.target as HTMLElement).closest('.model-pair')?.querySelectorAll<HTMLElement>('button, input') ?? []];
      pair[pair.indexOf(e.target as HTMLElement) + (e.key === 'ArrowRight' ? 1 : -1)]?.focus();
    } else if (e.key.length === 1 && e.key !== ' ' && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); search.focus(); search.value += e.key; draw(); }
    else if (e.key === 'Backspace') { e.preventDefault(); search.focus(); search.value = search.value.slice(0, -1); draw(); }
  });
  draw(); search.focus();
}
/** Scrolls a list only as far as its chosen row needs. */
function showChosen(list: HTMLElement): void {
  const chosen = list.querySelector<HTMLElement>('.chosen'); if (!chosen) return;
  const row = chosen.getBoundingClientRect(), viewport = list.getBoundingClientRect();
  if (row.top < viewport.top) list.scrollTop -= viewport.top - row.top;
  else if (row.bottom > viewport.bottom) list.scrollTop += row.bottom - viewport.bottom;
}
/** A manager's list: Enter in its search only focuses the first row, and typing in the list does nothing.
 * Its height follows the window's, and its chosen row stays in view. */
function managedList(search: HTMLInputElement, list: HTMLElement, draw: () => void): void {
  new ResizeObserver(() => showChosen(list)).observe(list);
  search.addEventListener('input', draw);
  search.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown' || e.key === 'Enter') { e.preventDefault(); list.querySelector<HTMLButtonElement>('button')?.focus(); }
  });
  listArrows(list);
}
function listArrows(list: HTMLElement): void {
  list.addEventListener('keydown', e => {
    if (e.isComposing || e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const column = ['button.model-level', 'input.check:enabled'].find(control => document.activeElement?.matches(control)) ?? 'button:not(.model-level)';
    const items = Array.from(list.querySelectorAll<HTMLElement>(column));
    const index = items.indexOf(document.activeElement as HTMLElement);
    e.preventDefault(); items[(index + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]?.focus();
  });
}
// Templates are Electron working state: a save persists the whole list, and a failed save restores it.
function manageTemplates(modal: Pane, select?: string, create = false): void {
  modal.panel.classList.add('manage-tags', 'templates');
  const layout = el('div', undefined, 'tag-layout'), sidebar = el('div', undefined, 'tag-sidebar');
  const searchBar = el('div', undefined, 'tag-search'), search = el('input');
  search.type = 'search'; search.placeholder = 'Find template…'; search.setAttribute('aria-label', 'Find template');
  const add = button('add', 'New template', () => void leave(() => open(null)));
  searchBar.append(search, add);
  const count = el('p', undefined, 'tag-hint'), list = el('div', undefined, 'tag-list scroll');
  list.setAttribute('role', 'group'); list.setAttribute('aria-label', 'Templates');
  sidebar.append(searchBar, count, list);
  const editor = el('div', undefined, 'tag-editor'), form = el('div', undefined, 'template-form');
  const empty = el('p', 'Select a template to edit it, or add one with +.', 'empty');
  const heading = el('h3'), host = el('div', undefined, 'template-text'), starter = '# ';
  let text: MarkdownEditor;
  const danger = el('div', undefined, 'tag-danger'), explanation = el('div');
  explanation.append(el('p', 'Delete template', 'tag-editor-label'), el('p', 'Tasks created from it stay.', 'tag-hint'));
  const save = button('save', 'Save template', () => store());
  const remove = labelled(button('trash', 'Delete template…', () => {
    if (!editing || saving || readonly) return;
    confirmAction('Delete template?', `Delete “${editing.name}”? Tasks created from it stay.`, 'Delete template', async () => {
      // The template being edited is deleted, as an autosave made meanwhile left it.
      await storing;
      const target = editing;
      if (!target || saving || readonly || closing || !stateLoaded) return;
      const rest = templates().filter(t => t !== target), index = templates().indexOf(target);
      saving = true; error = ''; update();
      try { await commit(rest); open(rest[Math.min(index, rest.length - 1)]); }
      catch (reason) { error = `Template not deleted: ${message(reason)}`; }
      finally { saving = false; draw(); }
      // Delete is hidden once none is left, so the closing dialog keeps focus on the re-enabled +.
      if (!editing) add.focus();
    }, { danger: true });
  }), 'Delete…');
  danger.append(explanation, remove);
  form.append(heading, host, el('p', 'The first line is the template name and task title. Press Enter to start a list.', 'tag-hint'), danger);
  editor.append(empty, form); layout.append(sidebar, editor); modal.panel.append(layout);
  // `editing` is the saved template in the editor, null for a new one, undefined for none.
  let editing: Template | null | undefined, saving = false, error = '', lastDraw = '', storing: Promise<void> | undefined;
  const templates = () => state.templates ?? [];
  // The list joins the shared state only once written.
  const commit = async (next: Template[]) => { await persist({ templates: next }); if (state.templates !== next) throw new Error('Writes are disabled.'); };
  // Older templates can have a separate name. Keep it until the text is edited and saved.
  const dirty = () => editing !== undefined && text.value !== lf(editing?.text ?? starter);
  // Unsaved edits are kept until discarded explicitly; the Settings page asks the same on leaving.
  // With Autosave they are saved first, and only what cannot be saved is discarded.
  const leave = async (next: () => void) => {
    // Edits typed during that save are saved too; it stops once a save makes no progress.
    let tried: string | undefined;
    while (autosave()) {
      await storing;
      const now = text.value;
      if (!dirty() || now === tried) break;
      tried = now; await store();
    }
    if (!dirty()) { next(); return; }
    confirmAction('Discard changes?', `Unsaved changes to “${editing?.name ?? 'New template'}” will be lost.`, 'Discard changes', async () => next(), { danger: true });
  };
  const open = (template: Template | null | undefined) => {
    editing = template; error = '';
    // Each template has its own undo history.
    text?.destroy();
    text = new MarkdownEditor(host, lf(template?.text ?? starter), 'Template text', false,
      () => { error = ''; update(); modal.edited(); }, () => save.click(), slashOnLastLine);
    draw();
    if (template === null) {
      text.view.dispatch({ selection: { anchor: starter.length } });
      text.view.focus();
    }
    showChosen(list);
  };
  const store = async () => {
    if (saving || readonly || stopped() || !stateLoaded || editing === undefined) return storing;
    if (editing && !dirty()) return;
    const title = text.view.state.doc.line(1).text;
    const name = /^ {0,3}#{1,6}$/.test(title) ? '' : compactTitle(title).trim();
    const entry: Template = { name, text: text.value }, next = [...templates()];
    const index = editing ? next.indexOf(editing) : -1;
    if (index >= 0) next[index] = entry; else next.push(entry);
    error = templateProblem(next) ?? '';
    if (error) { if (autosave()) error = `Not saved: ${error}`; update(); return; }
    saving = true; update();
    const work = commit(next).then(() => { editing = entry; },
      reason => { error = `Template not saved: ${message(reason)}`; }).finally(() => { saving = false; storing = undefined; draw(); });
    storing = work; return work;
  };
  const update = () => {
    const changed = dirty();
    modal.dirty(changed); modal.busy(saving);
    heading.textContent = editing ? editing.name : 'New template';
    modal.note(error, true);
    empty.hidden = editing !== undefined; form.hidden = !empty.hidden; danger.hidden = !editing;
    const locked = readonly || saving && !autosave();
    if (text.view.state.readOnly !== locked) text.readOnly = locked;
    save.disabled = add.disabled = remove.disabled = readonly || saving || !stateLoaded;
    for (const b of list.querySelectorAll('button')) b.disabled = saving;
  };
  // Rows are rebuilt only when names or the search change, so a dialog can return focus to the row that opened it.
  const draw = () => {
    const all = templates(), query = search.value.trim().toLocaleLowerCase();
    const matches = all.filter(t => t.name.toLocaleLowerCase().includes(query));
    count.textContent = query ? `${matches.length} of ${all.length} templates` : `${all.length} template${all.length === 1 ? '' : 's'}`;
    const key = JSON.stringify([all.map(t => t.name), query]);
    if (key !== lastDraw) {
      lastDraw = key;
      const focused = list.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.template : undefined;
      const top = list.scrollTop; list.replaceChildren();
      for (const template of matches) {
        const b = button('template', template.name, () => { if (template.name !== editing?.name) return leave(() => open(templates().find(t => t.name === template.name))); });
        b.append(el('span', template.name)); b.dataset.template = template.name; list.append(b);
        if (focused === template.name) b.focus();
      }
      if (!matches.length) list.append(el('p', all.length ? 'No matching templates.' : 'No templates. Use + to add one.', 'empty'));
      list.scrollTop = top;
    }
    for (const b of list.querySelectorAll<HTMLButtonElement>('button')) {
      const chosen = b.dataset.template === editing?.name;
      b.className = `tag-choice${chosen ? ' chosen' : ''}`; b.setAttribute('aria-pressed', String(chosen));
    }
    update();
  };
  managedList(search, list, draw);
  modal.saveWith(save, false, button('undo', 'Discard unsaved template changes', () => { if (!saving) open(editing); }));
  open(create ? null : templates().find(t => t.name === select) ?? templates()[0]);
  modal.close = () => text.destroy();
  modal.update = draw; if (!create) search.focus(); fitWindow();
}
const FIELD_TYPES: [FieldType, string][] = [['text', 'Text'], ['list', 'List'], ['unique-list', 'Unique list']];
const whole = (value: number, min: number, max: number) => Number.isInteger(value) && value >= min && value <= max;
/** The footer as written to pi-note.json. Presets that were never added stay out of the file. */
const footerInput = (source: FooterSettings): FooterInput => ({ titleWidth: source.titleWidth, fieldWidth: source.fieldWidth, maxFields: source.maxFields,
  ...(source.fieldIcons === undefined ? {} : { fieldIcons: source.fieldIcons }),
  ...(source.fieldsOnNewLine === undefined ? {} : { fieldsOnNewLine: source.fieldsOnNewLine }),
  ...(source.bar ? { bar: source.bar } : {}),
  // No field list at all stays that way until a field is saved: Pi then shows what a task's own Bar names.
  ...(source.fieldsDefined || source.fields.some(field => field.saved) ? { fields: source.fields.filter(field => field.saved).map(field => { const { saved: _saved, ...input } = plain(field); return input; }) } : {}) });
const reloadButton = (reload: () => Promise<void>) => labelled(button('refresh', 'Reload and keep my edit', reload), 'Reload and keep my edit');
const retryButton = (load: () => Promise<void>) => labelled(button('refresh', 'Try again', load), 'Try again');
const STALE = 'Not saved: pi-note.json changed elsewhere.';
/** Whether pi-note.json, as just `read`, is no longer the revision a tab holds. */
const changedElsewhere = (read: Promise<{ raw: string | null }>, raw: string | null) => read.then(now => now.raw !== raw, () => false);
/** Why Pi would reject each part of the footer layout. Pi validates again when saving. */
const footerLayoutProblems = (footer: FooterSettings) => ({
  titleWidth: whole(footer.titleWidth, 3, 1000) ? undefined : 'Title width must be a whole number from 3 to 1000.',
  fieldWidth: whole(footer.fieldWidth, 3, 1000) ? undefined : 'Field width must be a whole number from 3 to 1000.',
  maxFields: whole(footer.maxFields, 0, 64) ? undefined : 'Max fields must be a whole number from 0 to 64.',
  bar: footer.bar && footer.bar.length > 64 ? 'At most 64 fields can be visible in Pi.' : undefined,
});
/** The first of them, or nothing. */
const footerLayoutProblem = (footer: FooterSettings) => Object.values(footerLayoutProblems(footer)).find(Boolean);
/** The same for the whole footer. */
function footerProblem(footer: FooterSettings): string | undefined {
  const control = /[\x00-\x1f\x7f-\x9f]/u, layout = footerLayoutProblem(footer); if (layout) return layout;
  for (const field of footer.fields.filter(field => field.saved)) {
    if (control.test(field.label) || Array.from(field.label).length > 64) return `${field.name}: the label takes at most 64 characters on one line.`;
    const tokens = formatPlaceholders(field.name);
    if (control.test(field.format) || field.format.length > 4096 || field.format.match(/<[^>]*>/gu)?.some(token => !tokens.includes(token))) {
      return `${field.name}: the format supports only <value>, <number>${tokens.includes('<diff>') ? ', <url> and <diff>' : ' and <url>'}.`;
    }
    if (field.instructions.length > 4096 || /[\x00-\x08\x0b-\x1f\x7f-\x9f]/u.test(field.instructions)) return `${field.name}: instructions take at most 4096 characters.`;
    if (field.width !== undefined && !whole(field.width, 3, 1000)) return `${field.name}: the footer width must be a whole number from 3 to 1000.`;
  }
  return footer.fields.filter(field => field.saved).length > 64 ? 'At most 64 fields can be saved.' : undefined;
}
function configureFields(modal: Pane): void {
  modal.panel.classList.add('manage-tags', 'watchers', 'fields');
  const layout = el('div', undefined, 'tag-layout'), sidebar = el('div', undefined, 'tag-sidebar'), editor = el('fieldset', undefined, 'tag-editor watcher-editor');
  const searchBar = el('div', undefined, 'tag-search'), search = el('input');
  search.type = 'search'; search.placeholder = 'Find field…'; search.setAttribute('aria-label', 'Find field');
  const count = el('p', undefined, 'tag-hint'), list = el('div', undefined, 'tag-list scroll');
  list.setAttribute('role', 'group'); list.setAttribute('aria-label', 'Fields');
  // `selected` is a field name.
  let settings: FieldSettings | undefined, draft: FooterSettings | undefined, selected: string | undefined, busy = false, stale = false, note = '', error = '';
  // The shown field's Visible in Pi, which the Pi tab's bar also changes.
  let visible: HTMLInputElement | undefined;
  /** Brings the shown field's Show in task list up to date with the Actions tab. */
  let syncListed: (() => void) | undefined;
  const inBar = (name: string) => draft?.bar?.includes(name) ?? true;
  /** Fields turned on or off in every task state, to save beside the definitions: Actions can show one in some states only. */
  const turned = new Map<string, boolean>();
  const inList = (item: FieldDefinition) => {
    const id = layoutFieldId(item.name), settings = actionSettings();
    return turned.get(item.name) ?? (rowFields.has(id) ? TASK_ACTION_STATES.some(shown => rowShows(settings[shown], id)) : !!item.taskList);
  };
  const turnInList = (item: FieldDefinition, on: boolean) => {
    turned.delete(item.name); delete item.taskList;
    const id = layoutFieldId(item.name), layouts = actionSettings();
    // A save under way still changes what the states show, so a click meanwhile is saved after it.
    if (!busy && (rowFields.has(id) ? TASK_ACTION_STATES.every(shown => rowShows(layouts[shown], id) === on) : !on)) { if (settings?.footer.fields.find(field => field.name === item.name)?.taskList) item.taskList = true; return; }
    turned.set(item.name, on); if (on) item.taskList = true;
  };
  const draftText = () => draft && JSON.stringify([footerInput(draft), ...turned]);
  // The draft as last seen: any change to it is an edit, however it was made.
  let edited: string | undefined;
  const dirty = () => !!settings && !!draft && (turned.size > 0 || JSON.stringify(footerInput(draft)) !== JSON.stringify(footerInput(settings.footer)));
  const load = async () => {
    try {
      settings = await api.fieldSettings(); draft = structuredClone(settings.footer); edited = draftText();
      if (!draft.fields.some(field => field.name === selected)) selected = draft.fields[0]?.name;
    } catch (reason) { settings = undefined; draft = undefined; note = `Could not load fields: ${ipcMessage(reason)}`; }
    draw();
  };
  const retry = () => { note = ''; draw(); return load(); };
  modal.rebase = (from, to, written) => {
    if (settings?.raw !== from) return;
    settings.raw = to; if (!written || !draft) return;
    const { fields: _fields, fieldsDefined: _defined, bar, ...layout } = written;
    Object.assign(draft, layout, { bar: mergeBar(settings.footer, draft, written) }); Object.assign(settings.footer, layout, { bar: bar && [...bar] });
    if (visible && selected) visible.checked = inBar(selected);
    edited = draftText(); update();
  };
  // A new field is named in its own dialog, like a new tag.
  const add = button('add', 'Add field', () => {
    if (!draft || busy && !autosave()) return;
    const dialog = layer('New field'), named = field('Name'), problem = el('p', undefined, 'warning'); problem.setAttribute('role', 'alert'); named.input.spellcheck = false;
    const submit = labelled(button('done', 'Create field', () => {
      const name = named.input.value.normalize('NFC').trim();
      if (!draft || !name) return;
      problem.textContent = /[\x00-\x1f\x7f-\x9f]/u.test(name) || Array.from(name).length > 64 ? 'A field name takes at most 64 characters on one line.'
        : name === 'Bar' || name === 'PR' ? `${name} is reserved${name === 'PR' ? '; use PRs' : ''}.`
        : draft.fields.some(field => field.name === name) ? `${name} already exists.`
        : draft.fields.filter(field => field.saved).length >= 64 ? 'At most 64 fields can be saved.' : '';
      if (problem.textContent) return;
      // After the saved fields: presets not saved yet stay last, as Pi lists them.
      draft.fields.splice(draft.fields.filter(field => field.saved).length, 0, { name, label: name, type: 'text', link: true, format: '<value>', instructions: '', saved: true });
      selected = name; search.value = ''; note = ''; dialog.close(); draw();
      editor.querySelector<HTMLSelectElement>('select')?.focus();
    }), 'Create');
    submit.classList.add('primary'); dialog.panel.append(named.wrapper, problem); controls(dialog.panel).append(submit);
    named.input.addEventListener('keydown', event => { if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); submit.click(); } });
    named.input.focus();
  });
  const revert = button('undo', 'Discard unsaved field changes', () => { if (!settings || busy) return; draft = structuredClone(settings.footer); turned.clear(); note = ''; draw(); if (stale) return reload(); });
  const save = button('save', 'Save field settings', async () => {
    if (!settings || !draft || busy || readonly || !dirty() || footerProblem(draft)) return;
    busy = true; error = ''; update();
    const sent = JSON.stringify(footerInput(draft)), footer = structuredClone(draft), quiet = autosave(), followed = [...turned];
    try {
      const from = settings.raw, to = await api.saveFieldSettings(footerInput(draft), from); modal.saved(from, to, footer); note = ''; stale = false;
      // The states drop their own choices for these fields and follow the definition. Until that is saved too, the fields stay changed.
      const changed = followed.map(([name]) => layoutFieldId(name));
      if (changed.length) {
        for (const name of changed) { const field = rowFields.get(name), own = footer.fields.find(field => layoutFieldId(field.name) === name); if (field && own) field.taskList = own.taskList; }
        if (state.taskActions) {
          const previous = state.taskActions, next = actionSettings(); for (const shown of TASK_ACTION_STATES) for (const id of changed) delete next[shown].shown?.[id];
          state.taskActions = next;
          try { await persist(); } catch (reason) { if (state.taskActions === next) state.taskActions = previous; settings = { raw: to, footer }; throw reason; }
        }
        refreshTaskRow?.(changed); rowKeys.clear(); renderTasks();
        for (const [name, on] of followed) if (turned.get(name) === on) turned.delete(name);
      }
      // A Save shows the file as written when nothing changed meanwhile. Otherwise, and always after an autosave, the
      // draft and its controls are kept: they hold what was saved, or newer edits. The sent draft is what is saved, even
      // where the file normalises it differently, with the revision of that write: a change made elsewhere since then
      // makes the next save stale instead of being overwritten.
      if (!quiet && !autosave() && JSON.stringify(footerInput(draft)) === sent) await load();
      else {
        settings = { raw: to, footer };
        // Rows the written file implies, such as a removed preset returning, come from a read of that same file.
        const written = await api.fieldSettings().catch(() => undefined);
        if (written && written.raw === settings.raw) reconcile(written.footer);
      }
      void loadFieldDefinitions();
    }
    catch (reason) { error = ipcMessage(reason); if (await changedElsewhere(api.fieldSettings(), settings.raw)) { stale = true; error = ''; } }
    finally { busy = false; update(); }
  });
  const reload = async () => {
    if (!settings || !draft || busy || readonly) return;
    busy = true; error = ''; update();
    try {
      const fresh = await api.fieldSettings();
      draft = mergeFooter(settings.footer, draft, structuredClone(fresh.footer)); settings = fresh; stale = false; note = '';
      for (const item of draft.fields) if (turned.has(item.name)) { if (turned.get(item.name)) item.taskList = true; else delete item.taskList; }
      if (!draft.fields.some(field => field.name === selected)) selected = draft.fields[0]?.name;
      busy = false; draw(); modal.edited(true); void loadFieldDefinitions();
    } catch (reason) { busy = false; error = `Could not reload: ${ipcMessage(reason)}`; update(); }
  };
  // After a save that kept the draft: rows the file gained or lost join the saved state and the draft (a row changed since
  // the save is kept). Only the list is redrawn, so an input being typed in stays.
  const reconcile = (written: FooterSettings) => {
    if (!settings || !draft) return;
    const sent = settings.footer, kept = new Map(sent.fields.map(item => [item.name, JSON.stringify(item)]));
    const names = new Set(written.fields.map(item => item.name)), rows = JSON.stringify(draft.fields.map(item => item.name));
    for (const target of [draft, sent]) {
      for (let at = target.fields.length - 1; at >= 0; at--) {
        const item = target.fields[at];
        if (!names.has(item.name) && kept.get(item.name) === JSON.stringify(item)) target.fields.splice(at, 1);
      }
      // A returning row goes before the next row the file lists after it.
      written.fields.forEach((item, at) => {
        if (kept.has(item.name) || target.fields.some(field => field.name === item.name)) return;
        const next = written.fields.slice(at + 1).map(field => target.fields.findIndex(other => other.name === field.name)).find(index => index >= 0);
        target.fields.splice(next ?? target.fields.length, 0, structuredClone(item));
      });
      target.fieldsDefined = written.fieldsDefined;
    }
    if (JSON.stringify(draft.fields.map(item => item.name)) === rows) return;
    if (draft.fields.some(item => item.name === selected)) drawList();
    else { selected = draft.fields[0]?.name; draw(); }
  };
  const layoutLink = button(piIcon, 'Open Pi footer layout', () => modal.go('kitty', 'Footer layout')); layoutLink.className = 'tag-choice'; layoutLink.append(el('span', 'Footer layout'));
  searchBar.append(search, add); sidebar.append(searchBar, count, layoutLink, list,
    el('p', 'Green: has instructions, so agents maintain it. This order applies to the task editor and Pi’s default footer. Editing a field keeps saved values.', 'tag-hint'));
  layout.append(sidebar, editor); modal.panel.append(layout); modal.saveWith(save, false, revert, reload);
  const locked = () => readonly || busy && !autosave();
  const toggle = (text: string, checked: boolean, change: (checked: boolean) => void, ...hint: (HTMLElement | string)[]) => {
    const box = settingSwitch(checked); box.addEventListener('change', () => change(box.checked)); return settingRow(text, box, ...hint);
  };
  const drawField = (item: FieldDefinition, fields: FieldDefinition[]) => {
    if (!item.saved) {
      const line = el('div', undefined, 'controls');
      line.append(labelled(button('add', `Add field ${item.name}`, () => { item.saved = true; draw(); editor.querySelector<HTMLSelectElement>('select')?.focus(); }), 'Add'));
      editor.append(withFieldIcon(el('h3', item.name), item), el('p', `Not added yet. Once added, agents maintain it: ${item.instructions}`, 'tag-hint'), line);
      return;
    }
    // Rows may join or leave the list after a save: actions find the field when used.
    const at = () => fields.indexOf(item), type = el('select');
    for (const [value, text] of FIELD_TYPES) { const option = el('option', text); option.value = value; type.append(option); }
    type.value = item.type; type.addEventListener('change', () => {
      item.type = type.value as FieldType;
      update(); draw(); editor.querySelector<HTMLSelectElement>('select')?.focus();
    });
    // An icon the shipped set lacks, such as one from a newer version, is kept until changed.
    const iconSrc = fieldIconUrl(item), iconLine = el('div', undefined, 'action-icon-choice');
    // Redrawn for the new icon, focus returns to the icon button.
    const setIcon = (icon?: string) => { if (icon) item.icon = icon; else delete item.icon; update(); draw(); editor.querySelector<HTMLButtonElement>('.action-icon-choice button')?.focus(); };
    iconLine.append(button(iconSrc ? { src: iconSrc } : 'add', 'Choose icon…', () => chooseActionIcon(item.icon ?? '', setIcon, false)),
      el('span', iconSrc ? item.icon : (item.icon ? `${item.icon} (not available)` : 'No icon') + (item.name === 'PRs' ? ' · the task list shows a pull request icon' : ''), 'settings-hint'),
      ...item.icon ? [button('close', 'Remove icon', () => setIcon())] : []);
    const taskListOptions = el('div', undefined, 'task-list-options');
    taskListOptions.hidden = !inList(item);
    taskListOptions.append(
      toggle('Show icon', item.taskListIcon ?? rowIconDefault(item), checked => { item.taskListIcon = checked; update(); }),
      toggle('Small size', item.taskListSmall !== false, checked => { item.taskListSmall = checked; update(); }));
    const label = el('input'), format = el('input'); label.value = item.label; format.value = item.format;
    label.addEventListener('input', () => { item.label = label.value; update(); });
    format.spellcheck = false; format.addEventListener('input', () => { item.format = format.value; update(); });
    const instructions = el('textarea');
    instructions.rows = 3; instructions.value = item.instructions; instructions.addEventListener('input', () => { item.instructions = instructions.value; update(); });
    const width = el('input'); width.type = 'number'; width.step = '1'; width.placeholder = 'Default'; width.value = String(item.width ?? '');
    width.addEventListener('input', () => { if (width.value === '') delete item.width; else item.width = Number(width.value); update(); });
    // Pi's default bar shows every saved field.
    const shown = toggle('Visible in Pi', inBar(item.name), checked => {
      if (!draft) return;
      const bar = (draft.bar ?? fields.filter(other => other.saved).map(other => other.name)).filter(name => name !== item.name);
      draft.bar = checked ? [...bar, item.name] : bar; update();
    }, 'Shows the saved value in Pi’s bottom bar. Order it under Pi → Footer layout.');
    visible = shown.querySelector('input')!;
    editor.append(withFieldIcon(el('h3', item.name), item),
      settingRow('Type', type, 'Text: one Markdown value. List: one entry per row, repeats allowed. Unique list: no repeats. A saved value changes shape the next time it is edited.'),
      settingSection('Agents',
        settingRow('Agent instructions', instructions, 'What to save and when. Given to agents as trusted instructions. Leave empty for a field only you set.')));
    const tokens = formatPlaceholders(item.name);
    const listed = toggle('Show in task list', inList(item), checked => { turnInList(item, checked); taskListOptions.hidden = !checked; update(); },
        `${item.name === 'PRs' ? 'Shows how many linked PRs pass their checks or are merged, in the color of the most urgent one. Needs a PR watcher. ' : ''}Turns it on or off in every task state. Set the position, display style and single states in Actions.`), listBox = listed.querySelector('input')!;
    syncListed = () => { listBox.checked = inList(item); taskListOptions.hidden = !listBox.checked; };
    const display = [
      settingRow('Icon', iconLine, 'Shown before the field name in the desktop: the task editor, previews and this list.'),
      settingRow('Label', label), settingRow('Format', format, placeholderChips(format, tokens),
        "Used for Pi's footer and for list entries in previews." + (tokens.includes('<diff>') ? " <diff> shows lines added and removed in Pi's footer only." : '')),
      settingRow('Footer width', width),
      listed, taskListOptions,
      toggle('Link URLs', item.link, checked => { item.link = checked; update(); }),
    ];
    editor.append(settingSection('Display', ...display, shown));
    const danger = el('div', undefined, 'tag-danger'), explanation = el('div');
    explanation.append(el('p', 'Remove field', 'tag-editor-label'), el('p', 'Task values are kept. A preset returns with its defaults.', 'tag-hint'));
    danger.append(explanation, labelled(button('trash', `Remove field ${item.name}…`, () => confirmAction(`Remove field “${item.name}”?`,
      'Its settings and agent instructions are deleted. Task values are kept.', 'Remove field', async () => {
        const index = at(); if (index < 0) return;
        fields.splice(index, 1); if (draft?.bar) draft.bar = draft.bar.filter(name => name !== item.name);
        selected = fields[Math.min(index, fields.length - 1)]?.name; draw();
      }, { danger: true })), 'Remove…'));
    editor.append(danger);
  };
  // Without rebuilding controls: typing must keep its focus.
  const update = () => {
    const problem = draft ? footerProblem(draft) : undefined;
    for (const row of list.querySelectorAll<HTMLElement>('[data-field]')) {
      const item = draft?.fields.find(field => field.name === row.dataset.field); if (!item) continue;
      const type = FIELD_TYPES.find(([value]) => value === item.type)![1].toLowerCase();
      const maintained = item.saved && !!item.instructions.trim(), status = maintained ? 'maintained by agents' : 'not maintained by agents';
      row.querySelector('.watcher-dot')!.className = `watcher-dot ${maintained ? 'on' : 'off'}`;
      row.querySelector('.field-kind')!.textContent = type;
      row.title = `${item.name}: ${type}, ${item.saved ? status : 'preset, not added'}`; row.setAttribute('aria-label', row.title);
    }
    if (editor.disabled !== readonly) { editor.disabled = readonly; drawList(); }
    syncListed?.(); modal.busy(busy); modal.dirty(dirty()); modal.stale(stale);
    const now = draftText(); if (now !== edited) { edited = now; modal.edited(); }
    // `note` holds only a failed load.
    modal.retry(note ? retry : undefined);
    modal.note(error || (problem && autosave() ? `Not saved: ${problem}` : problem) || (stale ? STALE : note), !!(error || problem || stale || note));
    // With Autosave, saving never disables what is being edited.
    save.disabled = busy || readonly || !dirty() || !!problem; add.disabled = locked() || !draft;
  };
  // The handles order the whole list: a search shows its matches and locks them.
  const drawList = (moved?: string) => {
    const all = draft?.fields ?? [], query = search.value.trim().toLocaleLowerCase(), matches = all.filter(item => item.name.toLocaleLowerCase().includes(query));
    count.classList.toggle('warning', !!note);
    count.textContent = note ? 'Fields could not be loaded.' : !draft ? 'Loading fields…' : query ? `${matches.length} of ${all.length} fields` : `${all.filter(field => field.saved).length} of 64 used${readonly ? '' : ' · drag to reorder'}`;
    const focused = list.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.choice : undefined;
    const choice = (name: string) => {
      const item = all.find(other => other.name === name)!, chosen = selected === name;
      const b = button('preview', name, () => { selected = name; draw(); });
      b.replaceChildren(el('span', undefined, 'watcher-dot'), withFieldIcon(el('span', name), item), el('span', undefined, 'field-kind'));
      b.className = `tag-choice${chosen ? ' chosen' : ''}`; b.dataset.field = b.dataset.choice = name; b.setAttribute('aria-pressed', String(chosen)); return b;
    };
    const added = all.filter(item => item.saved), suggested = all.filter(item => !item.saved), shown = suggested.filter(item => matches.includes(item));
    orderedList(list, added.map(item => item.name), name => name, choice, () => !!query || locked(), (name, to) => {
      added.splice(to, 0, ...added.splice(added.findIndex(item => item.name === name), 1)); all.splice(0, all.length, ...added, ...suggested); drawList(name); update();
    }, (row, name) => { row.hidden = !matches.some(item => item.name === name); });
    if (shown.length) {
      const group = el('div', undefined, 'field-suggestions'); group.setAttribute('role', 'group'); group.setAttribute('aria-label', 'Suggested, not added');
      group.append(el('p', 'Suggested, not added', 'tag-hint'), ...shown.map(item => choice(item.name))); list.append(group);
    }
    if (draft && !matches.length) list.append(el('p', 'No matching fields.', 'empty'));
    if (moved) focusHandle(list, moved); else if (focused) Array.from(list.querySelectorAll<HTMLElement>('[data-choice]')).find(node => node.dataset.choice === focused)?.focus();
  };
  const draw = () => {
    error = ''; visible = syncListed = undefined; drawList(); editor.replaceChildren();
    if (draft) {
      const item = draft.fields.find(field => field.name === selected);
      if (item) drawField(item, draft.fields); else editor.append(el('p', 'Select a field, or add one with +.', 'empty'));
    }
    update();
  };
  search.addEventListener('input', () => { drawList(); update(); });
  list.addEventListener('keydown', e => {
    // The arrow keys on a handle move its field.
    if ((e.target as HTMLElement).classList.contains('action-drag')) return;
    const buttons = Array.from(list.querySelectorAll<HTMLButtonElement>('.tag-choice')).filter(button => !button.closest('[hidden]'));
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault(); buttons[(index + (e.key === 'ArrowDown' ? 1 : buttons.length - 1)) % buttons.length]?.focus();
    }
  });
  // Also before the fields are loaded, which keeps the selected one.
  modal.show = name => { selected = name; search.value = ''; if (draft) { draw(); editor.querySelector<HTMLButtonElement>('.action-icon-choice button')?.focus(); } };
  modal.update = update; draw(); search.focus(); fitWindow(); void load();
}
function configureWatchers(modal: Pane): void {
  modal.panel.classList.add('manage-tags', 'watchers');
  const layout = el('div', undefined, 'tag-layout'), sidebar = el('div', undefined, 'tag-sidebar'), editor = el('fieldset', undefined, 'tag-editor watcher-editor');
  const searchBar = el('div', undefined, 'tag-search'), search = el('input');
  search.type = 'search'; search.placeholder = 'Find watcher…'; search.setAttribute('aria-label', 'Find watcher');
  const count = el('p', undefined, 'tag-hint'), list = el('div', undefined, 'tag-list scroll');
  list.setAttribute('role', 'group'); list.setAttribute('aria-label', 'Watchers');
  let settings: WatcherSettings | undefined, draft: Watcher[] = [], selected: string | undefined, busy = false, stale = false, note = '', error = '';
  let refreshEditor = () => {}, suggestFields = () => {};
  const empty = (value: WatcherValue | undefined) => value === undefined || value === '' || Array.isArray(value) && !value.length;
  // Rows left blank in a list are not saved.
  const entry = (w: Watcher): WatcherEntry => ({ path: w.path, enabled: w.enabled, appEvents: w.appEvents, taskEvents: w.taskEvents, fieldEvents: w.fieldEvents, fields: w.fields,
    timeoutSeconds: w.timeoutSeconds, cooldownSeconds: w.cooldownSeconds,
    params: Object.fromEntries(Object.entries(w.params).map(([key, value]) => [key, Array.isArray(value) ? value.filter(row => Object.keys(row).length) : value] as const).filter(([, value]) => !empty(value))) });
  // Compared by key at every depth: clearing and refilling a parameter or a row's cell moves it to the end.
  const saved = (list: Watcher[]) => JSON.stringify(list.map(entry), (_key, value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : 1)) : value);
  const dirty = () => !!settings && saved(draft) !== saved(settings.watchers);
  const limitLabels = { timeoutSeconds: 'Time limit', cooldownSeconds: 'Cooldown' } as const;
  const problem = (w: Watcher) => {
    const missing = w.spec.find(param => param.required && empty(entry(w).params[param.key]));
    const limit = (Object.keys(WATCHER_LIMITS) as (keyof typeof WATCHER_LIMITS)[]).find(key => !Number.isInteger(w[key]) || w[key] < WATCHER_LIMITS[key].min || w[key] > WATCHER_LIMITS[key].max);
    return missing ? `Needs parameter: ${missing.label}` : limit ? `${limitLabels[limit]} must be a whole number of seconds from ${WATCHER_LIMITS[limit].min} to ${WATCHER_LIMITS[limit].max}` : w.problem && !/^(Needs|Invalid) parameter/.test(w.problem) ? w.problem : undefined;
  };
  const load = async () => {
    try {
      settings = await api.watcherSettings(); draft = structuredClone(settings.watchers);
      if (!draft.some(w => w.id === selected)) selected = draft[0]?.id;
    } catch (error) { settings = undefined; draft = []; note = `Could not load watchers: ${ipcMessage(error)}`; }
    draw();
  };
  const retry = () => { note = ''; draw(); return load(); };
  // Fields may have changed the names suggested here; nothing else is redrawn or taken from that read.
  modal.rebase = (from, to) => {
    if (settings?.raw === from) settings.raw = to;
    void api.watcherSettings().then(fresh => { if (!settings) return; settings.fieldNames = fresh.fieldNames; suggestFields(); }, () => undefined);
  };
  const add = button('add', 'Add watcher script…', async () => {
    if (!settings || busy) return;
    try {
      const chosen = await api.chooseWatcher(); if (!chosen) return;
      const known = draft.find(w => w.path === chosen.path);
      if (!known && draft.length >= 32) { error = 'At most 32 watchers can be configured.'; update(); return; }
      if (!known) draft.push(chosen);
      selected = (known ?? chosen).id; note = ''; search.value = ''; draw();
    } catch (reason) { error = ipcMessage(reason); update(); }
  });
  const revert = button('undo', 'Discard unsaved watcher changes', () => { if (!settings || busy) return; draft = structuredClone(settings.watchers); note = ''; draw(); if (stale) return reload(); });
  const save = button('save', 'Save watcher settings…', async () => {
    if (!settings || busy || readonly || !dirty()) return;
    busy = true; error = ''; update();
    try { const from = settings.raw, to = await api.saveWatchers(draft.map(entry), from); if (to !== false) { modal.saved(from, to); note = ''; stale = false; await load(); } }
    catch (reason) { error = ipcMessage(reason); if (await changedElsewhere(api.watcherSettings(), settings.raw)) { stale = true; error = ''; } }
    finally { busy = false; update(); }
  });
  const reload = async () => {
    if (!settings || busy || readonly) return;
    busy = true; error = ''; update();
    try {
      const fresh = await api.watcherSettings();
      draft = mergeWatchers(settings.watchers, draft, structuredClone(fresh.watchers), { app: APP_EVENTS, task: TASK_EVENTS, field: FIELD_EVENTS });
      settings = fresh; stale = false; note = '';
      if (!draft.some(w => w.id === selected)) selected = draft[0]?.id;
      busy = false; draw();
    } catch (reason) { busy = false; error = `Could not reload: ${ipcMessage(reason)}`; update(); }
  };
  searchBar.append(search, add); sidebar.append(searchBar, count, list, el('p', 'Trusted code, not sandboxed. Runs while Pinote is open.', 'tag-hint'), labelled(button({ src: 'icons/lucide-bot.svg' }, 'Alert settings: which agent gets the alerts', openAlertSettings), 'Alert settings'));
  // Saving asks for confirmation, so Watchers keeps its Save button with Autosave on.
  layout.append(sidebar, editor); modal.panel.append(layout); modal.saveWith(save, true, revert, reload);
  const checks = (title: string, names: readonly string[], chosen: string[], ...hint: string[]) => {
    const group = el('div', undefined, 'watcher-events'); group.setAttribute('role', 'group'); group.setAttribute('aria-label', `${title} events`);
    for (const name of names) {
      const label = el('label', undefined, 'setting-toggle'), input = settingCheckbox(chosen.includes(name));
      input.addEventListener('change', () => {
        // Keep the declared order whatever the click order.
        const next = names.filter(n => n === name ? input.checked : chosen.includes(n)); chosen.splice(0, chosen.length, ...next); update();
      });
      label.append(input, el('span', name)); group.append(label);
    }
    return settingRow(title, group, ...hint);
  };
  const parameter = (w: Watcher, param: WatcherParam): HTMLElement => {
    const current = w.params[param.key], hint = param.help ? [param.help] : [];
    const set = (value: WatcherValue | undefined) => {
      for (const target of param.configKey ? draft : [w]) {
        const key = target === w ? param.key : target.spec.find(other => other.configKey === param.configKey)?.key;
        if (!key) continue;
        if (value === undefined) delete target.params[key]; else target.params[key] = target === w ? value : structuredClone(value);
      }
      update();
    };
    const title = `${param.label}${param.required ? ' *' : ''}`;
    if (param.type === 'boolean') {
      const input = settingSwitch(current === true); input.addEventListener('change', () => set(input.checked)); return settingRow(title, input, ...hint);
    }
    if (param.type === 'select') {
      const select = el('select');
      for (const option of ['', ...param.options ?? []]) { const node = el('option', option || 'Select…'); node.value = option; select.append(node); }
      select.value = typeof current === 'string' && param.options?.includes(current) ? current : '';
      select.addEventListener('change', () => set(select.value || undefined)); return settingRow(title, select, ...hint);
    }
    if (param.type === 'list') {
      const rows = Array.isArray(current) ? current : [], box = el('div', undefined, 'watcher-param');
      rows.forEach((row, index) => {
        const line = el('div', undefined, 'watcher-row');
        for (const column of param.columns ?? []) {
          const input = el('input'); input.value = row[column.key] ?? ''; input.placeholder = column.label; input.setAttribute('aria-label', `${column.label} ${index + 1}`);
          input.addEventListener('input', () => { if (input.value) row[column.key] = input.value; else delete row[column.key]; set(rows); });
          line.append(input);
        }
        line.append(button('trash', `Remove ${param.label} row ${index + 1}`, () => { rows.splice(index, 1); set(rows); draw(); }));
        box.append(line);
      });
      const more = el('div', undefined, 'watcher-row');
      more.append(button('add', `Add ${param.label} row`, () => { if (rows.length < 64) { rows.push({}); set(rows); draw(); } }), el('span', `Add to ${param.label}`, 'tag-hint'));
      box.append(more); return settingRow(title, box, ...hint);
    }
    const input = el('input'); input.value = current === undefined ? '' : String(current);
    if (param.type === 'number') input.type = 'number';
    input.addEventListener('input', () => {
      const value = input.value;
      set(value === '' ? undefined : param.type === 'number' ? Number.isFinite(Number(value)) ? Number(value) : undefined : value);
    });
    return settingRow(title, input, ...param.type === 'directory' ? [button('folder', `Choose ${param.label}`, async () => {
      const chosen = await api.chooseFolder(); if (chosen === null) return;
      input.value = chosen; set(chosen);
    })] : [], ...hint);
  };
  // Pi can save its own copy of a PR watcher, so use the reserved names rather than the bundled path.
  const prDescriptions = new Map([
    ['GitHub PR', 'Tracks checks and merge status for GitHub pull requests linked in task fields. Requires the GitHub CLI (gh) to be signed in on this computer.'],
    ['Forgejo PR', 'Tracks checks and merge status for Forgejo pull requests linked in task fields. Requires at least one configured Forgejo instance.'],
  ]);
  const drawEditor = (w?: Watcher) => {
    editor.replaceChildren(); refreshEditor = suggestFields = () => {};
    if (!w) { editor.append(el('p', settings ? 'Select a watcher, or add a script with +.' : '', 'empty')); return; }
    const issue = el('p', undefined, 'watcher-problem'), toggle = el('label', undefined, 'setting-toggle'), enabled = settingSwitch(), title = el('div', undefined, 'watcher-title');
    enabled.setAttribute('aria-label', 'Enabled while Pinote is open'); toggle.title = 'Enabled while Pinote is open'; toggle.append(el('span', 'Enabled'), enabled); title.append(el('h3', w.name), toggle);
    enabled.addEventListener('change', () => { w.enabled = enabled.checked; update(); });
    refreshEditor = () => {
      const text = problem(w); issue.textContent = text ?? ''; issue.hidden = !text;
      enabled.checked = w.enabled; enabled.disabled = busy || !!text && !w.enabled;
    };
    const chips = el('div', undefined, 'watcher-chips'), input = el('input'), options = el('datalist');
    options.id = 'watcher-field-names'; input.setAttribute('list', options.id); input.placeholder = 'Add field…'; input.setAttribute('aria-label', 'Add field');
    suggestFields = () => { options.replaceChildren(); for (const name of settings?.fieldNames ?? []) if (!w.fields.includes(name)) { const option = el('option'); option.value = name; options.append(option); } };
    suggestFields();
    const addField = () => {
      const name = input.value.normalize('NFC').trim();
      if (!name || name.length > 128 || w.fields.length >= 64) return;
      if (!w.fields.includes(name)) w.fields.push(name);
      draw(); editor.querySelector<HTMLInputElement>('.watcher-chips input')?.focus();
    };
    input.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); addField(); } });
    // Choosing a suggestion fills the input without a key press.
    input.addEventListener('change', addField);
    for (const name of w.fields) {
      const chip = el('span', name, 'watcher-chip');
      chip.append(button('close', `Remove field ${name}`, () => { w.fields.splice(w.fields.indexOf(name), 1); draw(); }));
      chips.append(chip);
    }
    chips.append(input, options);
    const limits = (Object.keys(WATCHER_LIMITS) as (keyof typeof WATCHER_LIMITS)[]).map(key => {
      const input = el('input'); input.value = String(w[key]); input.setAttribute('aria-label', `${limitLabels[key]} (seconds)`);
      Object.assign(input, { type: 'number', min: String(WATCHER_LIMITS[key].min), max: String(WATCHER_LIMITS[key].max), step: '1' });
      // Blank or invalid stays visible as a problem rather than silently becoming a default.
      input.addEventListener('input', () => { w[key] = input.value === '' ? NaN : Number(input.value); update(); });
      return settingRow(limitLabels[key], input, el('span', key === 'cooldownSeconds' ? 'seconds between two runs · 0 for none' : 'seconds', 'tag-hint'));
    });
    const script = el('span', w.path, 'data-path watcher-path'); script.title = w.path;
    const description = w.description ?? prDescriptions.get(w.name);
    editor.append(title, ...description ? [el('p', description)] : [], issue, settingRow('Script', pathField(script), w.bundled ? 'Bundled with Pinote.' : 'Your own script.'));
    if (w.spec.length) editor.append(settingSection('Options', ...w.spec.map(param => parameter(w, param))));
    editor.append(
      settingSection('Runs on', checks('App', APP_EVENTS, w.appEvents, 'startup: once each time Pinote starts.'),
        checks('Task', TASK_EVENTS, w.taskEvents), checks('Field', FIELD_EVENTS, w.fieldEvents),
        settingRow('Only fields', chips, 'Field events: only these fields. Task events: only tasks that have one. Empty: all.')),
      settingSection('Limits', ...limits, el('p', 'Events that arrive during the cooldown wait.', 'tag-hint')));
    if (!w.bundled) {
      const danger = el('div', undefined, 'tag-danger'), explanation = el('div');
      explanation.append(el('p', 'Remove watcher', 'tag-editor-label'), el('p', 'The script file is kept.', 'tag-hint'));
      danger.append(explanation, labelled(button('trash', 'Remove watcher', () => { draft.splice(draft.indexOf(w), 1); selected = draft[0]?.id; draw(); }), 'Remove'));
      editor.append(danger);
    }
    refreshEditor();
  };
  // Without rebuilding controls: typing must keep its focus.
  const update = () => {
    for (const row of list.querySelectorAll<HTMLElement>('[data-watcher]')) {
      const w = draft.find(item => item.id === row.dataset.watcher); if (!w) continue;
      const state = problem(w) ? 'needs attention' : w.enabled ? 'enabled' : 'disabled';
      row.querySelector('.watcher-dot')!.className = `watcher-dot ${problem(w) ? 'warn' : w.enabled ? 'on' : 'off'}`;
      row.title = `${w.name}: ${state}`; row.setAttribute('aria-label', row.title);
    }
    refreshEditor(); editor.disabled = readonly;
    // A failed save stays visible until the next attempt or selection.
    modal.busy(busy); modal.dirty(dirty()); modal.stale(stale);
    // `note` holds only a failed load.
    modal.retry(note ? retry : undefined);
    modal.note(error || (stale ? STALE : dirty() ? 'Unsaved changes. Saving asks for confirmation.' : note), !!(error || stale || note) || dirty());
    save.disabled = busy || readonly || !dirty(); add.disabled = busy || readonly || !settings;
  };
  const draw = () => {
    const query = search.value.trim().toLocaleLowerCase(), matches = draft.filter(w => w.name.toLocaleLowerCase().includes(query));
    error = '';
    count.classList.toggle('warning', !!note);
    count.textContent = note ? 'Watchers could not be loaded.' : !settings ? 'Loading watchers…' : query ? `${matches.length} of ${draft.length} watchers` : `${draft.length} of 32 watchers`;
    const focused = list.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.watcher : undefined;
    list.replaceChildren();
    for (const w of matches) {
      const b = button('preview', w.name, () => { selected = w.id; draw(); });
      b.replaceChildren(el('span', undefined, 'watcher-dot'), el('span', w.name));
      b.className = `tag-choice${selected === w.id ? ' chosen' : ''}`; b.dataset.watcher = w.id; b.setAttribute('aria-pressed', String(selected === w.id));
      list.append(b); if (focused === w.id) b.focus();
    }
    if (!matches.length && settings) list.append(el('p', draft.length ? 'No matching watchers.' : 'No watchers. Use + to add a script.', 'empty'));
    drawEditor(draft.find(w => w.id === selected)); update();
  };
  search.addEventListener('input', draw);
  list.addEventListener('keydown', e => {
    const buttons = Array.from(list.querySelectorAll<HTMLButtonElement>('button'));
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault(); buttons[(index + (e.key === 'ArrowDown' ? 1 : buttons.length - 1)) % buttons.length]?.focus();
    }
  });
  modal.update = update; draw(); search.focus(); fitWindow(); void load();
}
/** Every field can be shown in the Archive: "Show in task list" is about the checklist. */
const archiveFields = () => new Map(fieldDefinitions.map(field => [layoutFieldId(field.name), field]));
const archiveSort = () => state.archiveSort ?? 'archived';
const archiveLayout = (layout = state.archiveLayout) => normalizeArchiveLayout(layout, [...archiveFields().keys()]);
/** Each report is read once: a search goes through all of them with every key. */
const readReports = new Map<string, ReturnType<typeof reportLines>>();
function summaryLines(report: string): ReturnType<typeof reportLines> {
  let lines = readReports.get(report);
  // Older queue reports end their first line with a generated price.
  if (!lines) readReports.set(report, lines = reportLines(report.replace(/^([^\n]+) Estimated worker cost: (?:<?\$\d+\.\d+ USD|usage unavailable\.)(?=\n\nPreview:)/i, '$1')));
  return lines;
}
/** The report's first line, past a heading that only names it, or its first line holding the search. */
function summaryLine(report: string, query = ''): string {
  const lines = summaryLines(report), found = query ? lines.find(line => line.search.includes(query)) : undefined;
  // A match in the address of a link shows the address.
  if (found) return findFolded(found.text, query) ? found.text : found.text + ' ' + found.links;
  return (lines.find(line => !line.heading || !/^(?:summary|outcome|results?|report|done):?$/i.test(line.text)) || lines[0])?.text ?? '';
}
/** How the summary of the latest work goes, by the same rules as summaryStatus, which also starts it. */
function summaryState(id: number, run: TaskRun | undefined): 'running' | 'failed' | undefined {
  if (!run?.pending || run.running.length || !summaryModel(state)) return;
  return summarizing.has(id) ? 'running' : summaryFailed.has(id) && summaryTried.get(id) === run.finished ? 'failed' : undefined;
}
/** Whether a saved report is from before the latest work: known for a generated one, not for an agent's own or from an older backend. */
const reportAge = (run: TaskRun | undefined, generated: boolean, outdated: boolean): 'Earlier' | 'Maybe earlier' | undefined => !outdated && !run?.pending && !run?.running.length ? undefined : generated ? 'Earlier' : 'Maybe earlier';
/** Text with its first match of the search marked and in sight: a long line starts near it, and shortens around it. */
function matched(text: string, query: string, className: string): HTMLElement {
  const found = query ? findFolded(text, query) : undefined, node = el('span', found ? undefined : text, className);
  if (!found) return node;
  const [at, end] = found;
  let before = text.slice(0, at);
  if (at > 36) { const space = before.lastIndexOf(' ', at - 20) + 1; before = '…' + before.slice(space > at - 40 ? space : at - 20); }
  const mark = el('mark', text.slice(at, end)), after = text.slice(end);
  node.classList.add('clipped'); node.append(el('span', before), mark, el('span', after));
  return node;
}
/** A list field's values as in the details: short and linked, such as #12 for a PR. */
const archiveChips = (name: string, value: FieldValue) => fieldChips(name, fieldItems(value), fieldDisplays().find(shown => shown.name === name),
  { markdown: true, openLink });
/** A saved field as the search reads it: its value, and the short texts a list shows for it. */
function fieldSearchTexts(name: string, value: FieldValue): string[] {
  const type = fieldDefinitions.find(field => field.name === name)?.type;
  return [fieldText(value), ...(type ? isListType(type) : Array.isArray(value)) ? Array.from(archiveChips(name, value).children, chip => chip.textContent ?? '') : []];
}
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();
/** What a search reads: the text, tag, whole summary and every saved field, shown in the rows or not. */
const archiveSearchText = (task: Task) => [...[task.text, task.tag ?? '', ...Object.entries(task.agent_notes).flatMap(([name, value]) => fieldSearchTexts(name, value))].map(text => folded(oneLine(text))),
  ...task.agent_report ? summaryLines(task.agent_report).map(line => line.search) : []].join('\n');
/** The line holding the search, and where it is from. */
function archiveMatch(task: Task, query: string): { from: string; text: string; report?: true } | undefined {
  const holds = (text: string) => folded(text).includes(query);
  // A search can run over a line's end: then all of the text is its line.
  const line = (text: string) => { const all = oneLine(text); return holds(all) ? text.split('\n').map(oneLine).find(holds) ?? all : undefined; };
  const text = line(task.text); if (text) return { from: 'Task text', text };
  if (task.tag && holds(task.tag)) return { from: 'Tag', text: task.tag };
  if (task.agent_report && summaryLines(task.agent_report).some(line => line.search.includes(query))) return { from: 'Agent summary', text: summaryLine(task.agent_report, query), report: true };
  for (const [name, value] of Object.entries(task.agent_notes)) for (const part of fieldSearchTexts(name, value)) { const text = line(part); if (text) return { from: name, text }; }
}
const archiveTime = (run: TaskRun) => duration(agentTime(run)) + (run.running.length ? ' · working' : '');
/** The row item showing what the Archive is sorted by, so the order can be read from the rows. */
const ARCHIVE_SORT_ITEMS: Partial<Record<ArchiveSort, ArchiveItemId>> = { tag: 'task-tag', time: 'work-time', cost: 'cost' };
const childrenText = (children: ChildUsage) => children.count + (children.usd === null ? '' : ' · ' + costAmount(children.usd, children.partial, true));
const childrenLabel = (children: ChildUsage) => 'Pi Child tasks: ' + childrenText(children) + (children.usd === null ? ', cost unknown' : ', not in the agent cost');
type ArchiveRowData = { finished?: FinishedByAgent; query?: string; run?: TaskRun; children?: ChildUsage; generated?: boolean; outdated?: boolean; failed?: boolean; expanded?: boolean; dated?: boolean; disabled?: boolean; sample?: boolean; toggle?: () => void; duplicate?: () => unknown };
/** One row of the Archive, by the layout; the settings preview draws a sample with it too. */
function archiveRow(task: Task, layout: ArchiveLayout, data: ArchiveRowData): HTMLElement {
  const { query = '', run, children, generated = false, outdated = false, failed = false, sample = false } = data, at = task.archived_at ? new Date(task.archived_at) : null;
  const [icon, outcome] = task.state === 'done' ? [archiveIcons.done, 'Completed'] as const : failed ? [archiveIcons.failed, 'Failed'] as const : [archiveIcons.deleted, 'Deleted'] as const;
  const { finished } = data, status = `${finished ? `Finished by agent, ${finished.checked ? '' : 'not '}checked` : outcome}${at ? ' · ' + at.toLocaleString() : ''}`, fields = archiveFields();
  const item = (id: ArchiveItemId): HTMLElement | undefined => {
    const style = rowStyle(layout, id, fields), metric = (icon: IconSource, text: string, title: string) => styledItem(el('span', undefined, 'archive-metric'), icon, text, style, title);
    if (id === 'task-tag') return task.tag ? tagBadge(task.tag, style, archiveIcons.tag) : undefined;
    if (isLayoutField(id)) {
      const label = taskRowLabel(task, id, layout, sample, fields), field = fields.get(id)!;
      if (!label || sample || style === 'icon' || !isListType(field.type)) return label;
      const chips = archiveChips(field.name, task.agent_notes[field.name]);
      const node = el('span', undefined, 'archive-field'); node.title = `${field.name}: ${fieldText(task.agent_notes[field.name])}`; node.append(chips);
      if (style === 'both') node.prepend(fieldImage(field));
      return node;
    }
    if (id === 'archive-state') {
      const image = iconImage(icon); image.className = 'archive-state';
      if (style === 'icon') image.alt = image.title = status;
      if (style === 'icon' && finished?.checked !== false) return image;
      const box = el('span', undefined, 'archive-status'); box.classList.toggle('archive-unchecked', finished?.checked === false);
      if (style !== 'icon') box.title = status;
      box.append(...style === 'text' ? [] : [image], ...style === 'icon' ? [] : [el('span', outcome, style === 'both' ? 'spare' : undefined)]); return box;
    }
    if (id === 'task-text') { const title = matched(compactTitle(task.text), query, 'task-title'); title.title = taskHover(task.text); return title; }
    if (id === 'task-id') return styledItem(el('span', undefined, 'task-id'), archiveIcons.id, style === 'text' ? `#${task.id}` : String(task.id), style, style === 'text' ? '' : `Task #${task.id}`);
    if (id === 'more-lines') return hiddenCharacters(task.text, archiveIcons.count, style);
    if (id === 'archived-at') return styledItem(el('span', undefined, 'archive-time'), archiveIcons.at, (data.dated ? at?.toLocaleDateString() : at?.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })) ?? '', style, status);
    // Without its button, the title opens the details by keyboard: see below.
    if (id === 'details') return withText(button(data.expanded ? archiveIcons.hide : archiveIcons.details, data.expanded ? 'Hide details' : 'Show details', () => data.toggle?.()), data.expanded ? 'Hide details' : 'Show details', style);
    if (id === 'duplicate') return withText(button(archiveIcons.duplicate, 'Duplicate task without its fields', () => data.duplicate?.(), data.disabled), 'Duplicate task', style);
    if (id === 'summary') {
      const progress = summaryState(task.id, run), age = reportAge(run, generated, outdated), found = query && task.agent_report && summaryLines(task.agent_report).some(line => line.search.includes(query));
      const note = found ? '' : progress === 'running' ? 'Summarizing…' : progress === 'failed' ? summaryFailure(task.id) : '';
      const text = note || (task.agent_report ? summaryLine(task.agent_report, query) : '');
      if (!text) return;
      const line = el('span', undefined, 'archive-summary');
      // A report can be the agent's last question, so this does not promise an outcome.
      const from = note ? '' : age ? age + ', from the agent: ' : 'From the agent: ';
      line.title = from + text;
      if (style !== 'text') line.append(iconImage(archiveIcons.summary));
      if (style === 'icon') { iconOnly(line); return line; }
      line.append(el('span', from, 'sr-only'));
      if (!note && age) { const label = el('span', age + ':', 'archive-earlier'); label.setAttribute('aria-hidden', 'true'); line.append(label); }
      line.append(matched(text, query, 'archive-summary-text')); return line;
    }
    if (id === 'work-time') {
      return run && metric(archiveIcons.time, archiveTime(run), workTime(run).description);
    }
    if (id === 'children') {
      if (!children) return;
      return metric(archiveIcons.children, childrenText(children), childrenLabel(children));
    }
    if (run?.usd == null) return;
    const cost = costAmount(run.usd, run.partial || run.running.length > 0, true);
    return metric(archiveIcons.cost, cost, 'Estimated agent cost: ' + cost);
  };
  const shown = (ids: ArchiveItemId[]) => ids.filter(id => !layout.hidden.includes(id)).flatMap(id => { const node = item(id); if (node) node.dataset.item = id; return node ?? []; });
  const row = el('article', undefined, 'aux-row archive-row'), heading = el('div', undefined, 'aux-heading'); heading.append(...shown(layout.title)); row.append(heading);
  if (data.toggle) heading.addEventListener('click', event => {
    // Dragging selects text. A double click opens the details once. Text selected in the search field does not count.
    const selection = window.getSelection();
    if (event.detail > 1 || (event.target as HTMLElement).closest('button, a') || selection && !selection.isCollapsed && heading.contains(selection.anchorNode)) return;
    data.toggle!();
  });
  const title = heading.querySelector<HTMLElement>('.task-title');
  if (data.toggle && title && layout.hidden.includes('details')) {
    title.tabIndex = 0; title.setAttribute('role', 'button'); title.setAttribute('aria-expanded', String(!!data.expanded));
    title.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); data.toggle!(); } });
  }
  // The dot shows also without the status: hidden by the layout, or below the title of an open row.
  if (finished?.checked === false && (layout.hidden.includes('archive-state') || data.expanded && layout.below.includes('archive-state'))) heading.prepend(item('archive-state')!);
  // The details repeat all of it in full.
  const below = data.expanded ? [] : shown(layout.below);
  // A tag or field may be cut off before the match, so only a mark in the title or summary counts as shown.
  const match = query && !data.expanded && ![heading, ...below].some(node => node.querySelector('mark')) ? archiveMatch(task, query) : undefined;
  if (match) {
    const line = el('span', undefined, 'archive-summary archive-match'), image = el('img'); image.src = iconUrl('find'); image.alt = '';
    const age = match.report ? reportAge(run, generated, outdated) : undefined, from = age ? age + ' agent summary' : match.from;
    line.title = `${from}: ${match.text}`; line.append(image, el('span', from + ':', age ? 'archive-earlier' : 'archive-from'), matched(match.text, query, 'archive-summary-text')); below.push(line);
  }
  if (below.length) { const line = el('div', undefined, 'archive-below'); line.append(...below); row.append(line); }
  return row;
}
/** Text with its web addresses as links, a pull request by its number. */
function linkedText(text: string): (Node | string)[] {
  return text.split(/(https?:\/\/[^\s<>"]*[^\s<>".,;:!?)\]])/).flatMap((part, index) => index % 2 ? webLink(part, /\/pulls?\/(\d+)$/.exec(part)?.[1].replace(/^/, '#') ?? part) : part || []);
}
function webLink(url: string, text: string, title = url): HTMLElement {
  const link = el('a', text); link.href = url; link.title = title;
  link.addEventListener('click', event => { event.preventDefault(); openLink(url); }); return link;
}
const checksText = { passed: 'checks passed', failed: 'checks failed', pending: 'checks not finished', none: 'no checks' };
const taskLinks = (list: FinishedByAgent['next'], show: (id: number, state: string) => unknown) => list.map(({ id, title, state }) => { const open = textButton(compactTitle(title), () => show(id, state)); open.className = 'task-link'; open.title = `Open task #${id}`; return [open]; });
/** The follow-ups created when the user accepted a task. */
function followUpsCard(tasks: FinishedByAgent['followUps'], show: (id: number, state: string) => unknown): HTMLElement {
  const card = el('section', undefined, 'judge-card'), facts = el('dl', undefined, 'judge-facts'), value = el('dd'); card.setAttribute('aria-label', 'Follow-ups');
  for (const [open] of taskLinks(tasks, show)) { const row = el('div'); row.append(open); value.append(row); }
  facts.append(el('dt', 'Follow-ups'), value); card.append(facts); return card;
}
/** What the judge accepted for the user when the agent of a task asked, oldest first. */
function answersCard({ id }: Pick<Task, 'id'>, from: Snapshot | null | undefined): HTMLElement[] {
  const all = from?.accepted?.[id]; if (!all?.length) return [];
  const card = el('section', undefined, 'judge-card'), heading = el('h3', 'Accepted for you'), list = el('dl', undefined, 'judge-facts'); heading.id = `accepted-${id}`; card.setAttribute('aria-labelledby', heading.id);
  for (const { at, question, answer } of all) { const value = el('dd'), asked = el('div'), said = el('div'); asked.append(el('strong', question)); said.append(...linkedText(answer)); value.append(asked, said); const time = el('dt'); time.append(judgedAt(at)); list.append(time, value); }
  card.append(heading, list); return [card];
}
const judgedAt = (time: number) => el('time', new Date(time).toLocaleString([], { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }));
/** What the agent of a finished task disclosed, below a verdict without a card. */
function knownCard(known: string[] = []): HTMLElement[] {
  if (!known.length) return [];
  const card = el('section', undefined, 'judge-card'), facts = el('dl', undefined, 'judge-facts'), value = el('dd'); card.setAttribute('aria-label', KNOWN);
  for (const text of known) { const row = el('div'); row.append(...linkedText(text)); value.append(row); }
  facts.append(el('dt', KNOWN), value); card.append(facts); return [card];
}
const KNOWN = 'Worth knowing';
/** What the judge did for a task it completed. */
function judgeCard(task: Task, done: FinishedByAgent, known: string[] = [], show: (id: number, state: string) => unknown, suggested: FollowUp[] = []): HTMLElement {
  const card = el('section', undefined, 'judge-card'), line = el('p', undefined, 'verdict-line'), badge = el('span', undefined, 'verdict finished'), text = el('span'), facts = el('dl', undefined, 'judge-facts');
  card.setAttribute('aria-label', 'Judge'); badge.setAttribute('aria-hidden', 'true');
  text.append(el('strong', 'Judge: Finished. '), ...linkedText(done.reason)); line.append(badge, text, showInJudgeLog({ task: task.id, run: done.run }));
  const fact = (name: string, lines: (Node | string)[][]) => {
    if (!lines.length) return;
    const value = el('dd'); for (const parts of lines) { const row = el('div'); row.append(...parts); value.append(row); }
    facts.append(el('dt', name), value);
  };
  fact(KNOWN, known.map(linkedText));
  const { prs } = done;
  fact('Merged', prs.length ? prs.map(({ url, merge, checks }) => [...linkedText(url), ...merge ? [' as ', webLink(url.replace(/\/pulls?\/\d+$/, '/commit/' + merge), merge.slice(0, 7), 'Open the merged commit')] : [], ...checks ? [' · ' + checksText[checks]] : []])
    : [[fieldItems(task.agent_notes.Worktrees).length ? 'No PR. The work in its worktree is on the main branch.' : 'No PR.']]);
  fact('Sent back', done.sent.length ? done.sent.map(({ at, reason }) => [judgedAt(at), ...linkedText(reason)]) : [['Never']]);
  fact('Follow-ups', taskLinks(done.followUps, show)); fact('Started next', taskLinks(done.next, show));
  fact('Judge', [[[done.model && shortModel(done.model), done.thinking && done.thinking + ' thinking', `${done.verdicts} verdict${done.verdicts === 1 ? '' : 's'}`, done.usd === null ? 'cost unknown' : costAmount(done.usd)].filter(Boolean).join(' · ')]]);
  card.append(line, facts); if (suggested.length) card.append(suggestions(task.id, done.run, suggested)); return card;
}
/** A verdict Pinote does nothing about, with the follow-ups that completing the task creates. */
function adviceCard(judged: TaskVerdict, task: number, run: string, note: string | undefined, known: string[] | undefined, suggested: FollowUp[]): HTMLElement {
  const card = el('section', undefined, 'judge-card'); card.setAttribute('aria-label', 'Judge'); card.append(verdictLine(judged, task, note), ...knownCard(known), suggestions(task, run, suggested)); return card;
}
/** The follow-ups of a task that waits for the user, to choose which ones completing it creates. */
function suggestions(task: number, run: string, tasks: FollowUp[]): HTMLElement {
  const box = el('div', undefined, 'follow-ups'), heading = el('h3', 'Suggested follow-ups'); heading.id = `follow-ups-${task}`; box.setAttribute('role', 'group'); box.setAttribute('aria-labelledby', heading.id);
  box.append(heading, el('p', `The judge ticked the important ones. ${judgedComplete({ id: task }) ? 'Accepting' : 'Completing the task'} creates what is ticked` + (tasks.length > 1 && tasks.every(({ linked }) => linked) ? ', linked in this order.' : '.')), ...tasks.map(({ id, title, text, ticked, files = [] }) => {
    const label = el('label', undefined, 'follow-up'), tick = settingCheckbox(ticked), words = el('span'); tick.value = String(id);
    tick.addEventListener('change', () => void track(tickFollowUp(task, run, id, tick.checked)));
    const draft = text.includes('\n'); // The whole task as its agent wrote it, beginning with the title.
    words.append(el('strong', title), ...text && !draft ? [el('span', text)] : [], ...files.map(listedFile)); label.append(tick, words); if (!draft) return label;
    const row = el('div', undefined, 'follow-up-draft'), body = el('p', title.endsWith('…') ? text : text.slice(text.indexOf('\n')).trim()); body.id = `follow-up-${id}`;
    const show = (open: boolean) => {
      const toggle = button(open ? archiveIcons.hide : archiveIcons.details, open ? 'Hide details' : 'Show details', () => { show(!open).focus(); });
      toggle.setAttribute('aria-expanded', String(open)); toggle.setAttribute('aria-controls', body.id); row.classList.toggle('open', open); row.replaceChildren(label, toggle, body); return toggle;
    };
    show(false); return row;
  }));
  return box;
}
/** A file the created task brings, or why it does not. */
function listedFile({ name, path, problem }: NonNullable<FollowUp['files']>[number]): HTMLElement {
  const line = el('span', undefined, 'follow-up-file' + (problem ? ' missing' : '')), icon = el('img'); icon.src = `icons/${problem ? 'notice-warning-symbolic' : 'lucide-file-text'}.svg`; icon.alt = '';
  line.title = path; line.append(icon, el('span', problem ? `${name}: not attached. ${problem}` : name)); return line;
}
async function tickFollowUp(task: number, run: string, suggestion: number, ticked: boolean): Promise<void> {
  const choice = { ticked }, show = () => { renderTasks(); layers.find(l => l.kind === 'review' && l.taskId === task)?.update?.(); };
  tickChoices.set(suggestion, choice); show();
  const saving = Promise.all([tickSaves.get(task), call('judge_tick', { id: task, run, suggestion, ticked })]).then(([before, saved]) => before !== false && !!saved?.changed);
  tickSaves.set(task, saving); const saved = await saving;
  // A list read before this was saved still has the earlier choice. After a failure, the next one shows what is saved: until then, Accept waits.
  await refreshAfterWrite();
  if (tickSaves.get(task) === saving) tickSaves.delete(task);
  if (tickChoices.get(suggestion) !== choice) return;
  const found = saved && active?.suggested?.[task]?.find(({ id }) => id === suggestion); if (found) found.ticked = ticked; // That list could not be read.
  tickChoices.delete(suggestion); show();
}
/** The changes a completed task needs. The text stays in the state until it is sent. */
function changesBox(task: Task, done: FinishedByAgent, sent: (result: Operations['request_changes']['result']) => void, close: () => void, settled: () => void) {
  const box = el('div', undefined, 'judge-reply'), text = el('textarea'), hint = el('p', undefined, 'tag-hint'), failed = el('p', undefined, 'tag-hint failed'), actions = el('div', undefined, 'judge-actions');
  const forget = () => { if (state.replies?.[task.id]) { delete state.replies[task.id]; saveSoon(); } };
  text.rows = 3; text.maxLength = 65536; text.placeholder = 'What should change?'; text.setAttribute('aria-label', 'Requested changes');
  const kept = state.replies?.[task.id]; if (kept?.action === 'changes' && [CHANGES, draftAbout(done)].includes(kept.about)) text.value = kept.text;
  hint.id = `changes-hint-${task.id}`; text.setAttribute('aria-describedby', hint.id); failed.setAttribute('role', 'alert'); failed.hidden = true;
  const submitChanges = async () => {
    if (send.disabled) return;
    api.logUse('action', 'changes');
    failed.hidden = true; text.readOnly = cancel.disabled = true; setBusy([task.id], true);
    try {
      const { result, failure } = await sendToSession(task, done.run, text.value);
      if (result) { forget(); sent(result); }
      else if (failure) { failed.textContent = `Not sent: ${failure} The task stays in the archive, and your text is kept.`; failed.hidden = false; }
    } finally { text.readOnly = cancel.disabled = false; setBusy([task.id], false); settled(); }
  };
  const cancel = labelled(button('close', 'Cancel', close), 'Cancel'), send = labelled(button({ src: customIconUrl('send') }, 'Send changes (Ctrl+Enter)', () => whileBusy(send, submitChanges)), 'Send changes');
  send.classList.add('primary');
  const sync = () => {
    const { session } = done, next = done.next.filter(({ state }) => state === 'in_progress');
    hint.textContent = Array.from(text.value).length > 32768 ? 'Too long: at most 32,768 characters'
      : session === 'busy' ? 'Its Pi session works on another task now. Send this once that session is free or closed.'
      : `Reopens the task and ${{ open: 'sends this to its Pi session', closed: 'sends this to its Pi session, resumed in Kitty', gone: 'starts a new Pi session with this, as its own is gone' }[session]}. Merged code stays: the fix is new work.${next.length === 1 ? ` “${compactTitle(next[0].title)}” keeps going.` : next.length ? ` The ${next.length} tasks started next keep going.` : ''}`;
    send.disabled = readonly || session === 'busy' || !text.value.trim() || Array.from(text.value).length > 32768;
  };
  text.addEventListener('input', () => { if (text.value) { (state.replies ??= {})[task.id] = { action: 'changes', text: text.value, about: CHANGES }; saveSoon(); } else forget(); sync(); });
  text.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.isComposing || !(event.ctrlKey || event.metaKey)) return;
    event.preventDefault(); void whileBusy(send, submitChanges);
  });
  actions.append(cancel, send); box.append(text, hint, failed, actions); sync();
  return { id: task.id, box, text, 
    // It stays open while the archive is read again.
    update: (nowTask: Task, now: FinishedByAgent) => { task = nowTask; done = now; sync(); } };
}
function archiveDay(at: Date): string {
  const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(at).setHours(0, 0, 0, 0)) / 86400000);
  return days === 0 ? 'Today' : days === 1 ? 'Yesterday' : at.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short', ...(at.getFullYear() !== new Date().getFullYear() && { year: 'numeric' }) });
}
function hiddenCharacters(text: string, icon: IconSource, style: TaskRowStyle): HTMLElement | undefined {
  const end = text.indexOf('\n'), characters = end < 0 ? 0 : Array.from(text.slice(end + 1).trim()).length;
  if (!characters) return;
  return styledItem(el('span', undefined, 'character-count'), icon, `+${characters < 1000 ? characters : `${Math.round(characters / 100) / 10}k`}`, style, `${characters} character${characters === 1 ? '' : 's'} below the title`);
}
const commandAge = (run: CommandRun) => (run.kind === 'run' ? '' : '~') + shortAge(new Date(), new Date(run.started));

/** Share one newest-first lookup across the list and its filtered rows, without delaying completion. */
function commandUses(tags: (string | null)[]) {
  const last = call('command_history', {}, false, true).then(history => {
    if (!history) return;
    const runs = new Map<string, CommandRun>();
    for (const run of history.runs) if (tags.includes(run.tag) && !runs.has(run.command)) runs.set(run.command, run);
    return runs;
  });
  return (name: string, hint = '') => {
    const used = el('span', undefined, 'template-used never');
    void last.then(runs => {
      if (!used.isConnected) return;
      used.parentElement!.title = ('/' + name + ' ' + hint).trim();
      if (!runs) return;
      const run = runs.get(name);
      if (!run) {
        used.title = 'No run recorded for ' + tags.map(tag => tag ?? 'No tag').join(', ');
        const dash = el('span', '—'); dash.setAttribute('aria-hidden', 'true');
        used.append(dash, el('span', 'No run recorded', 'sr-only'));
        return;
      }
      const kind = run.kind === 'run' ? 'Last started' : run.kind === 'queued' ? 'Queued' : 'Estimated run';
      used.title = `${kind} for ${run.tag ?? 'No tag'}: ${new Date(run.started).toLocaleString()}`;
      if (run.kind === 'queued') used.title += '\nSent while Pi was working. It may have been withdrawn.';
      used.classList.remove('never');
      used.append(el('span', run.kind === 'run' ? 'Last run ' : 'May have run ', 'sr-only'), commandAge(run));
    });
    return used;
  };
}

/** The command shown last, until the window closes. */
let historyCommand: string | undefined;
/** When each slash command ran, on which tag, how long it took and what it cost. */
function commandHistory(): void {
  const open = layers.find(l => l.kind === 'commands'); if (open) { void showPage(open); return; }
  const modal = layer('Command history', 'commands'); modal.overlay.classList.add('aux-page');
  const header = modal.panel.querySelector('header')!;
  header.replaceChildren(button('back', backLabel(), () => modal.close()), header.querySelector('h2')!);
  const bar = el('div', undefined, 'aux-tools'), list = el('div', undefined, 'aux-list scroll');
  let history: CommandHistory | null = null, prompts: string[] = [], tag: string | null | undefined, loading = false, stale = true, failed = false, signature = '';
  const runsOf = (command?: string) => history?.runs.filter(run => run.command === command) ?? [];
  const current = () => historyCommand ?? history?.runs[0]?.command ?? prompts[0];
  const choose = <T,>(title: string, search: string, choices: { value: T; label: string; last?: CommandRun }[], pick: (value: T) => void) => {
    const menu = layer(title, 'command-picker'), field = el('input'), rows = el('div', undefined, 'tag-list scroll');
    field.type = 'search'; field.placeholder = search; field.setAttribute('aria-label', search);
    rows.setAttribute('role', 'group'); rows.setAttribute('aria-label', title);
    menu.panel.append(field, rows);
    searchableList(field, rows, () => {
      const query = field.value.trim().toLocaleLowerCase();
      rows.replaceChildren(...choices.filter(choice => choice.label.toLocaleLowerCase().includes(query)).map(({ value, label, last }) => {
        const b = button(null, label, () => { menu.close(); pick(value); draw(); }); b.className = 'tag-choice';
        const used = el('span', last ? commandAge(last) : 'None recorded', 'template-used'); used.classList.toggle('never', !last);
        b.title = label + '\n' + (last ? 'Last started ' + new Date(last.started).toLocaleString() : 'Older or unlisted runs are possible');
        b.append(el('span', label), used); return b;
      }));
      if (!rows.childElementCount) rows.append(el('p', 'No matches.', 'empty'));
    });
  };
  const picker = (icon: IconSource, label: string, open: () => void) => {
    const control = button(icon, label, open), caption = el('span', undefined, 'history-choice'); control.setAttribute('aria-haspopup', 'dialog');
    control.append(caption, el('span', '▾', 'tag-chevron')); bar.append(control);
    return { control, show: (text: string) => { caption.textContent = text; control.setAttribute('aria-label', label + ': ' + text); } };
  };
  const commands = picker({ src: 'icons/slash-command.svg' }, 'Command', () => {
    const names = [...new Set([...history?.runs.map(run => run.command) ?? [], ...prompts])];
    choose('Command', 'Search commands…', names.map(name => ({ value: name, label: '/' + name, last: runsOf(name)[0] })), name => { historyCommand = name; tag = undefined; });
  });
  const tagName = (name?: string | null) => name === undefined ? 'All tags' : name ?? 'No tag';
  const tags = picker('tag', 'Tag', () => {
    const runs = runsOf(current());
    choose('Tag', 'Search tags…', [undefined, ...new Set(runs.map(run => run.tag))].map(name => ({ value: name, label: tagName(name), last: runs.find(run => name === undefined || run.tag === name) })), name => { tag = name; });
  });
  modal.panel.append(bar, list);
  const took = (ms: number) => { const minutes = Math.floor(ms / 60000); return minutes < 1 ? Math.floor(ms / 1000) + 's' : minutes < 60 ? minutes + 'm' : Math.floor(minutes / 60) + 'h ' + minutes % 60 + 'm'; };
  function describe(run: CommandRun) {
    const working = run.finished === null, started = new Date(run.started).toLocaleString();
    const time = run.kind === 'queued' ? 'Queued' : run.kind === 'estimated' ? 'Estimated' : run.finished === undefined ? '—' : (working ? 'Working · ' : '') + took(Math.max(0, (run.finished ?? Date.now()) - run.started));
    const queued = 'Sent while Pi was working. Its time and cost are not known, and it may have been withdrawn.';
    return { working, age: commandAge(run), time, cost: costAmount(run.usd),
      ageTitle: started + (run.kind === 'queued' ? '\n' + queued : run.kind === 'estimated' ? `\nEstimated: the task ended with /${run.command} when it was started.` : ''),
      timeTitle: run.kind === 'queued' ? queued : run.kind === 'estimated' || run.finished === undefined ? 'Its time was not recorded.' : 'From the command until Pi finished, including anything you sent meanwhile.',
      costTitle: run.usd !== null ? 'Estimated agent cost, without Pi Child tasks' : working ? 'Known when Pi finishes' : 'Its cost was not recorded.' };
  }
  function draw(): void {
    const command = current(); commands.control.hidden = !command;
    const all = runsOf(command);
    if (tag !== undefined && !all.some(run => run.tag === tag)) tag = undefined;
    commands.show('/' + command); tags.show(tagName(tag)); tags.control.hidden = !all.length;
    const shown = all.filter(run => tag === undefined || run.tag === tag).map(run => ({ run, ...describe(run) }));
    const next = JSON.stringify([command, tag, shown, history?.since, failed]);
    if (next === signature) return;
    signature = next;
    const focused = Array.from(list.querySelectorAll('button')).indexOf(document.activeElement as HTMLButtonElement), top = list.scrollTop;
    list.replaceChildren();
    if (!history) {
      if (failed) { const retry = button('refresh', 'Retry', () => { failed = false; void track(update()); }); retry.append(el('span', 'Retry')); list.append(el('p', 'Command history could not be loaded.', 'empty'), retry); }
      return;
    }
    if (shown.length) {
      const head = el('div', undefined, 'history-row history-head'); head.setAttribute('aria-hidden', 'true');
      head.append(...['Tag', 'Task', 'Started', 'Took', 'Cost'].map(name => el('span', name))); list.append(head);
    } else list.append(el('p', command ? `No runs recorded for /${command}.` : 'No commands recorded yet.', 'empty'));
    for (const { run, working, age, time, cost, ageTitle, timeTitle, costTitle } of shown) {
      const title = compactTitle(run.title), row = button(null, [title, run.args, 'tag ' + tagName(run.tag), age.replace('~', 'uncertain '), time, cost === '—' ? '' : cost].filter(Boolean).join(', '), () => openById(run.id, run.state));
      row.className = 'history-row'; row.title = '';
      const text = el('span', undefined, 'history-text'); text.append(el('span', title)); text.title = [title, run.args].filter(Boolean).join('\n');
      if (run.args) text.append(el('span', run.args, 'history-args'));
      const cell = (value: string, description: string) => { const node = el('span', value, 'history-cell'); node.title = description; return node; };
      const worked = cell(time, timeTitle); worked.classList.toggle('running', working);
      row.append(run.tag === null ? el('span', 'No tag', 'history-untagged') : tagBadge(run.tag), text, cell(age, ageTitle), worked, cell(cost, costTitle)); list.append(row);
    }
    const before = history.since === null ? 'before recording started' : 'before ' + new Date(history.since).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' });
    for (const note of [shown.some(({ run }) => run.kind !== 'run') && `~ May not have run: estimated from the text of a task started ${before}, or queued while Pi was working.`,
      `Not listed: Start command runs ${before} and commands run without a selected task.`,
      shown.some(({ run }) => run.usd !== null) && 'Cost leaves out Pi Child tasks.']) if (note) list.append(el('p', note, 'tag-hint history-note'));
    list.scrollTop = top;
    if (focused >= 0) (list.querySelectorAll('button')[focused] ?? modal.panel).focus({ preventScroll: true });
  }
  const update = async (unchanged = false) => {
    if (!unchanged) stale = true;
    // Without anything to show, only Retry reads again.
    if (!stale || failed) { draw(); return; }
    if (loading || !layers.includes(modal)) return; loading = true; stale = false;
    try {
      const [result, names] = await Promise.all([call('command_history', {}, false, true), api.piPromptNames().catch(() => [])]);
      if (!layers.includes(modal)) return;
      prompts = names;
      if (result) history = result; else { stale = true; failed = !history; }
      draw();
    } finally { loading = false; }
  };
  modal.update = unchanged => { void track(update(unchanged)); };
  fitWindow(); void track(update());
}
const scrollIcon = { src: 'icons/lucide-scroll.svg' };
/** Where a judgement is in the judge log: by its try, or a verdict by its run or by when it was given. */
type JudgeTarget = { task: number; try?: number; run?: string; at?: number };
const showInJudgeLog = (target: JudgeTarget) => button(scrollIcon, 'Show in Judge log', () => judgeLog(target));
const sentence = (text: string) => { const parts = linkedText(text), [first] = parts; return typeof first === 'string' ? [first.charAt(0).toUpperCase() + first.slice(1), ...parts.slice(1)] : parts; };
const prNames = (urls: string[]) => urls.map(url => /\/pulls?\/(\d+)$/.exec(url)?.[1].replace(/^/, '#') ?? url).join(', ');
/** What became of a verdict, or that there is none. */
function judgeOutcome({ task, outcome, prs, verdict, failure, ended }: JudgeEntry): string {
  if (!verdict) return failure || ended !== null ? 'Not judged' : 'Cut off';
  if (outcome === 'merges' || outcome === 'waits') {
    const note = active?.notes.find(({ id }) => id === task), left = prs.filter(url => prStates.get(task)?.[url] !== 'merged');
    const own = outcome === 'merges' && state.judgeMergesSince !== undefined && ended! >= state.judgeMergesSince && note && judgeable(note) && judgeSource(state, note);
    return left.length ? `${own ? 'Pinote merges' : 'Waits until you merge'} ${prNames(left)}` : '';
  }
  return outcome ? { done: 'Marked Done', complete: 'Agent complete', taken: 'Agent went on', outdated: 'Outdated', sent: 'Sent back' }[outcome] : '';
}
// The judge strip: what the judge does now, and its last try, with how many there were if it then gave up. Without the rows, the main process has not answered yet.
let judgeRows: JudgeNow[] | undefined, lastTry: JudgeEntry & { gaveUp?: number } | undefined, lastVerdict: string | undefined, triesStale = true, readingTries = false;
const judgeStripShown = () => stateLoaded && !!state.judgeModel && !state.judgeOff && !state.judgeStatusHidden;
const stripPart = (classes: string, run: () => unknown) => { const part = button(null, '', run); part.removeAttribute('aria-label'); part.className = classes; return part; };
const judgeNowMark = el('span', undefined, 'verdict planned'), judgeDoes = el('span'), judgeTask = el('span', undefined, 'judge-strip-task'), judgeCount = el('span', undefined, 'judge-strip-count'), judgeNowPart = stripPart('judge-strip-now', () => judgeLog());
const lastWord = el('span'), lastMark = el('span'), lastLabel = el('span', undefined, 'judge-strip-label'), lastTask = el('span', undefined, 'judge-strip-task'), lastAge = el('span', undefined, 'judge-strip-age'), lastPart = stripPart('judge-strip-last', () => lastTry && judgeLog({ task: lastTry.task, try: lastTry.id }));
judgeNowMark.setAttribute('aria-hidden', 'true'); lastMark.setAttribute('aria-hidden', 'true');
judgeNowPart.append(judgeNowMark, judgeDoes, judgeTask, judgeCount); lastPart.append(lastWord, lastMark, lastLabel, lastTask, lastAge); $('judge-strip').append(judgeNowPart, lastPart);
function drawJudgeStrip(): void {
  const shown = judgeStripShown(); put($('judge-strip'), { hidden: !shown });
  if (shown !== alertsInStrip()) { const placed = alertsInStrip(); placeAlertBar(); if (placed !== alertsInStrip() && !alertBar.hidden) fitWindow(); }
  if (!shown) return;
  const titleOf = (id: number, known = '') => compactTitle(active?.notes.find(note => note.id === id)?.text ?? known), named = (id: number, known?: string) => `#${id} ${titleOf(id, known)}`.trim();
  const { text, ink, task, count, reasons } = judgeStrip(judgeRows ?? [], outlooks?.values() ?? []), most = 10, lines = [...reasons].map(([id, why]) => `${named(id)}: ${why}`);
  put(judgeNowPart.dataset, { ink }); put(judgeDoes, { textContent: judgeRows ? text : '' }); put(judgeTask, { textContent: task === undefined ? '' : titleOf(task) }); put(judgeCount, { hidden: !count });
  if (judgeCount.textContent !== count) { const [number, ...words] = count.split(' '); judgeCount.replaceChildren(number, el('span', ` ${words.join(' ')}`)); }
  put(judgeNowPart, { title: [...lines.length ? lines.slice(0, most) : ['No task waits for the judge'], ...lines.length > most ? [`And ${lines.length - most} more`] : [], 'Click for the Judge log'].join('\n') });
  put(lastPart, { hidden: !lastTry }); if (!lastTry) { fitJudgeStrip(); return; }
  const { verdict, outcome, reason, failure, ended, title, gaveUp } = lastTry, outdated = outcome === 'outdated' || !!verdict && !!active?.verdicts?.[lastTry.task]?.outdated, at = ended!;
  const label = verdict ? verdictLabels[verdict] : gaveUp ? `Gave up after ${gaveUp} tries` : 'Not judged', last = outdated ? 'Last (outdated)' : 'Last';
  put(lastWord, { textContent: last }); put(lastMark, { className: `verdict ${verdict ?? 'failed'}${outdated ? ' outdated' : ''}` }); put(lastLabel, { textContent: label });
  put(lastTask, { textContent: titleOf(lastTry.task, title) }); put(lastAge, { textContent: ago(Date.now() - at) });
  put(lastPart, { title: [`${last}: ${label}`, named(lastTry.task, title), reason ?? failure ?? 'The task changed or its agent went on meanwhile.', outdated ? '' : judgeOutcome(lastTry), new Date(at).toLocaleString(), 'Click to show it in the Judge log'].filter(Boolean).join('\n') });
  fitJudgeStrip();
}
/** Beside alerts, the last verdict gives way first, down to its icon: its title is cut, then its age, title, first word and label go. The title of what the judge does is cut next.
 * A wide window cuts that before the label goes. Then the words of the count and of the alerts go, and the alerts that still do not fit. */
function fitJudgeStrip(): void {
  const strip = $('judge-strip'), steps = ['no-age', 'no-title', 'no-word', 'no-label', 'no-count', 'short', 'shorter', 'cut'], cut = (node: HTMLElement) => node.scrollWidth > node.clientWidth;
  strip.classList.remove(...steps);
  if (!alertsInStrip() || alertBar.hidden) return;
  const full = [() => cut(lastTask) && lastTask.clientWidth < 40, () => cut(lastTask) && lastTask.clientWidth < 40, () => cut(judgeTask) || cut(strip), () => cut(judgeTask) && (innerWidth < 700 || judgeTask.clientWidth < 100) || cut(strip)];
  for (const [at, step] of steps.entries()) if (full[at]?.() ?? cut(strip)) strip.classList.add(step);
}
window.addEventListener('resize', fitJudgeStrip);
/** Reads what the judge does now, and the log again once it `ended` a judgement or the newest verdict in the list changed. */
function updateJudgeStrip(ended = false): void {
  if (ended) triesStale = true;
  if (judgeStripShown()) void track((async () => {
    const verdict = JSON.stringify(Object.entries(active?.verdicts ?? {}).reduce<[string, TaskVerdict] | undefined>((last, next) => last && last[1].at >= next[1].at ? last : next, undefined));
    if (verdict !== lastVerdict) { lastVerdict = verdict; triesStale = true; }
    judgeRows = await api.judgeNow().catch(() => judgeRows); drawJudgeStrip();
    if (!triesStale || readingTries) return;
    readingTries = true; triesStale = false;
    try {
      // A try without an end goes on, or Pinote was closed before it had one.
      const entries = await call('judge_log', {}, false, true);
      const last = entries?.find(({ ended }) => ended !== null), steps = last?.failure ? (await call('judge_try', { try: last.id }, false, true))?.steps : [];
      if (entries && steps) lastTry = last && { ...last, gaveUp: steps.find(({ step }) => step === 'gave_up')?.count }; else triesStale = true;
    } finally { readingTries = false; }
    drawJudgeStrip();
  })());
}
/** Hears the main process while the judge log is open. */
let judgeLive: ((live: JudgeNow | null) => void) | undefined;
/** Every judgement: those going on and waiting, then the tries by day, each with what the judge got and said. `show` is a verdict to open. */
async function judgeLog(show?: JudgeTarget): Promise<void> {
  const existing = layers.find(l => l.kind === 'judge-log');
  if (existing) { if (!show) return showPage(existing); if (!await uncover(existing)) return; await closeLayer(existing); }
  const modal = layer('Judge log', 'judge-log'); modal.overlay.classList.add('aux-page');
  const header = modal.panel.querySelector('header')!;
  header.replaceChildren(button('back', backLabel(), () => modal.close()), header.querySelector('h2')!, button('settings', 'Choose the judge model…', openJudgeSettings));
  const bar = el('div', undefined, 'aux-tools'), search = el('input'), filter = el('select'), list = el('div', undefined, 'aux-list scroll');
  search.type = 'search'; search.placeholder = 'Find in judge log…'; search.setAttribute('aria-label', 'Find in judge log');
  filter.title = 'Verdict'; filter.setAttribute('aria-label', 'Verdict');
  filter.append(new Option('All verdicts', ''), ...Object.entries(verdictLabels).map(([value, label]) => new Option(label, value)), new Option('No verdict', 'none'));
  bar.append(search, filter); modal.panel.append(bar, list);
  type Row = { key: string; task: number; now?: JudgeNow; entry?: JudgeEntry };
  type Step = Omit<JudgeStep, 'step'> & { step: JudgeStep['step'] | 'stopped' | 'waiting' | 'answering' };
  const page = 100, opened = new Set<string>(), parts = new Set<string>(), details = new Map<number, { key: string; data?: JudgeDetails }>();
  /** The tries whose details could not be read, as they were then: read again once they change, or when asked. */
  const unread = new Map<number, string>();
  let entries: JudgeEntry[] | null = null, now: JudgeNow[] = [], limit = page, stale = true, loading = false, failed = false, signature = '', followed = '';
  /** What changes without a redraw: the clocks, and the text the model is writing. */
  let clocks: [HTMLElement, () => string][] = [], writing: HTMLElement | undefined;
  const time = (at: number, seconds = false) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', ...(seconds && { second: '2-digit' }), hour12: false });
  const taskOf = ({ task, entry }: Row) => { const note = active?.notes.find(note => note.id === task); return { title: note ? compactTitle(note.text) : compactTitle(entry?.title ?? ''), tag: note ? note.tag : entry?.tag ?? null, state: note?.state ?? entry?.state ?? 'done' }; };
  const stage = ({ state: at, since, until = 0, count, of }: JudgeNow) => at === 'judging' ? `Judging · ${span(Date.now() - since)}` : at === 'next' ? 'Next' : at === 'limit' ? `Waiting until ${time(until)}`
    : at === 'retry' ? `Try ${count} of ${of} in ${span(until - Date.now())}` : `Waiting · ${span(Date.now() - since)}`;
  const reason = ({ now, entry }: Row): (Node | string)[] => now?.state === 'waiting' ? linkedText('Waits for ' + now.why) : now?.state === 'limit' ? ['The usage limit of the judge model is reached.']
    : now?.state === 'judging' || now?.state === 'next' ? [] : linkedText(entry?.reason ?? entry?.failure ?? (entry?.ended === null ? 'Pinote was closed before the judge answered.' : 'The task changed or its agent went on meanwhile.'));
  /** The rows of the page: a failed try stands above while the next one is planned. */
  const rows = (): { now: Row[]; past: Row[] } => {
    const query = folded(search.value.trim()), wanted = filter.value;
    const current = now.map(row => { const last = entries?.find(({ run }) => run === row.run); return { key: 'run:' + row.run, task: row.task, now: row, entry: row.state === 'judging' ? last?.id === row.id ? last : undefined : last?.failure ? last : undefined }; });
    // Without that part of the page, a failed try is with the others.
    const above = new Set(current.map(({ now, entry }) => now.id ?? (wanted ? undefined : entry?.id)));
    // A recent try without an end may have got one since: it is not shown as cut off until the log is read again.
    const past = (entries ?? []).filter(({ id, started, ended }) => !above.has(id) && (ended !== null || !stale && !loading || started < performance.timeOrigin)).map(entry => ({ key: 'try:' + entry.id, task: entry.task, entry }));
    const found = (row: Row) => {
      if (!query) return true;
      const { title, tag } = taskOf(row), { entry } = row;
      return folded([`#${row.task}`, title, tag ?? '', ...reason(row).map(part => typeof part === 'string' ? part : (part as HTMLElement).title + ' ' + part.textContent), ...entry && !row.now ? [judgeOutcome(entry), entry.verdict ? verdictLabels[entry.verdict] : ''] : []].join('\n')).includes(query);
    };
    return { now: wanted ? [] : current.filter(found), past: past.filter(row => (!wanted || (row.entry.verdict ?? 'none') === wanted) && found(row)) };
  };
  const mark = (kind: string, faded = false) => { const badge = el('span', undefined, 'verdict ' + kind); badge.classList.toggle('outdated', faded); badge.setAttribute('aria-hidden', 'true'); return badge; };
  const part = (text: string, more = '') => { const node = el('pre', text, more); node.tabIndex = 0; return node; };
  /** Buttons that each open a text below them. */
  const disclosures = (row: Row, choices: [string, () => (Node | string)[]][]) => {
    const line = el('div', undefined, 'judge-parts'), bodies: HTMLElement[] = [];
    for (const [name, content] of choices) {
      const key = `${row.key}:${name}`, open = parts.has(key), control = textButton(name, () => { if (open) parts.delete(key); else parts.add(key); draw(); });
      control.setAttribute('aria-expanded', String(open)); line.append(control);
      if (open) { const body = el('div', undefined, 'judge-part'); body.dataset.part = key; body.setAttribute('role', 'region'); body.setAttribute('aria-label', name); body.tabIndex = 0; body.append(...content()); bodies.push(body); }
    }
    return [line, ...bodies];
  };
  const prLine = ({ url, state: at, checks, draft }: NonNullable<JudgeStep['prs']>[number]) => { const line = el('p'); line.append(...linkedText(url), ` ${draft ? 'draft' : at}${checks ? ' · ' + (checksText[checks as keyof typeof checksText] ?? checks) : ''}`); return line; };
  const treeLine = ({ path, merged }: { path: string; merged: boolean }) => el('p', `${path} · ${merged ? 'on main' : 'not on main yet'}`);
  const inputParts = (row: Row, { prompt, input }: JudgeDetails) => disclosures(row, [
    ...prompt ? [['Instructions', () => [part(prompt)]] as [string, () => Node[]]] : [],
    ...input ? [
      ['Task', () => [part(input.task), ...input.specs.flatMap(({ name, text }) => [el('h4', name), text === undefined ? el('p', 'Too long: the judge got only its name.') : part(text)])]],
      ['Saved fields', () => Object.keys(input.fields).length ? Object.entries(input.fields).map(([name, value]) => { const line = el('p'); line.append(el('strong', name + ' '), ...linkedText(fieldText(value))); return line; }) : ['None.']],
      ['PRs and worktrees', () => input.prs.length + input.worktrees.length ? [...input.prs.flatMap(pr => [prLine(pr as Parameters<typeof prLine>[0]), ...pr.title ? [el('h4', pr.title)] : [], ...pr.description ? [part(pr.description)] : [], ...pr.diff ? [part(pr.diff, 'judge-diff')] : []]), ...input.worktrees.map(treeLine)] : ['None.']],
      ...input.tasks ? [['Other tasks', () => { const { open, saved, previous } = input.tasks!, group = (name: string, lines: string[]) => lines.length ? [el('h4', name), ...lines.map(line => el('p', line))] : [];
        return [...group('Open', open), ...group('Saved by the agent', saved), ...group('Suggested before', previous.map(({ title, text, ticked, chosen_by, created }) => `${ticked ? '☑' : '☐'} ${title} · ${created ? 'created' : `${ticked ? 'ticked' : 'unticked'} by ${chosen_by === 'person' ? 'you' : 'the judge'}`}${text && `: ${text}`}`))]; }]] : [],
      ...input.accepted ? [['Accepted for you', () => input.accepted!.flatMap(({ question, answer }) => [el('h4', question), el('p', answer)])]] : [],
      [`Messages · ${input.conversation.length}`, () => [...input.conversation.map(({ from, text, interrupted }) => { const line = el('p', undefined, 'judge-message from-' + from); line.append(el('strong', (from === 'person' ? 'You' : 'Agent') + (interrupted ? ' (cut off)' : '')), text); return line; }),
        el('p', `As the judge got them: without tool calls and progress notes${input.conversation.some(({ interrupted }) => interrupted) ? ', except from runs that were cut off' : ''}. Long messages are cut, and old ones may be missing.`, 'judge-note')]],
    ] as [string, () => (Node | string)[]][] : []]);
  /** One step on the timeline: its icon, title, what stands beside that, and what is below. Nothing for one that says nothing. */
  function describe(row: Row, { step, why = '', at, verdict, count, of, until, task, url, asks, compacts, answers, tasks = [], prs = [], worktrees = [] }: Step, all: Step[], data?: JudgeDetails): [HTMLElement, string | (Node | string)[], string?, (Node | string)[]?] | undefined {
    const icon = (source: IconSource) => iconImage(source), own = (name: string) => icon({ src: customIconUrl(name) }), live = row.now?.state === 'judging' ? row.now : undefined, pi = () => icon({ src: 'icons/pi.svg' });
    const line = (text: string) => { const node = el('p'); node.append(...sentence(text)); return [node]; };
    switch (step) {
      case 'stopped': return [pi(), 'Agent stopped', '', line('No background job can wake it.')];
      case 'asked': return [own('gavel'), 'You asked for this check'];
      case 'waited': return why.startsWith('the checks of') && all.some(({ step }) => step === 'checked') ? undefined : [own('clock'), 'Waited', '', line('for ' + why)];
      case 'try': return [own('refresh-cw'), 'Tried again', `${count} of ${of}`];
      case 'checked': { const wait = all.some(({ step, why }) => step === 'waited' && why?.startsWith('the checks of')) ? at - all.find(({ step }) => step === 'stopped')!.at : 0;
        return [own('list-checks'), 'Pinote checked its work', wait >= 1000 ? `waited ${span(wait)} for checks` : '', prs.length + worktrees.length ? [...prs.map(prLine), ...worktrees.map(treeLine)] : line('No PRs or worktrees.')]; }
      case 'sent': { const model = live?.model ?? data?.model, thinking = live?.thinking ?? data?.thinking;
        return [own('send'), 'Sent to the judge', [model && shortModel(model), thinking && `${thinking} thinking`].filter(Boolean).join(' · '), data?.input || data?.prompt ? inputParts(row, data) : live ? [] : line(data?.path === null ? 'Its session file is gone.' : 'No session was saved.')]; }
      case 'thought': { const text = live ? live.thought : data?.thought; if (!live && !text) return;
        const quote = el('div', text ?? '', 'judge-thought'); if (live && live.answer === undefined) { writing = quote; quote.classList.add('writing'); }
        return [own('brain'), live && live.answer === undefined ? 'Judge is thinking' : 'Judge thought', '', [quote]]; }
      case 'waiting': return [own('brain'), 'Waiting for the answer'];
      case 'answering': writing = part(live?.answer ?? '', 'judge-answer writing'); return [own('gavel'), 'Judge is answering', '', [writing]];
      case 'answered': return [mark(verdict!), data && data.model === null ? `Pinote decided without the judge: ${verdictLabels[verdict!]}` : `Judge answered: ${verdictLabels[verdict!]}`, '', !data?.answer ? line(why) : why ? [...line(why), ...disclosures(row, [['Raw answer', () => [part(data.answer!)]]])] : [part(data.answer, 'judge-answer')]];
      case 'noted': return [icon('information'), KNOWN, '', why.split('\n').flatMap(line)];
      case 'suggested': return [own('list-checks'), 'Judge suggested follow-ups', `${tasks.filter(({ ticked }) => ticked).length} of ${tasks.length} ticked`, tasks.map(({ title, ticked }) => el('p', `${ticked ? '☑' : '☐'} ${title}`))];
      case 'created': return [icon('add'), `Pinote created ${tasks.length === 1 ? 'a follow-up' : `${tasks.length} follow-ups`}`, 'as its task was done', tasks.map(({ id, title }) => { const line = el('p'), link = textButton(title, () => openCreated(id!)); link.className = 'task-link'; link.title = `Open task #${id}`; line.append(link); return line; })];
      case 'dropped': return [icon('information'), 'Verdict not used', '', line('The task changed or its agent went on meanwhile.')];
      case 'failed': return [icon('warning'), 'Not judged', '', [...line(why), ...data?.answer ? [part(data.answer, 'judge-answer')] : []]];
      case 'limit': return [own('timer'), 'Usage limit reached', `waits until ${time(until!)}`];
      case 'retry': return [own('timer'), 'Pinote tries again', `${count} of ${of} at ${time(until!, true)}`];
      case 'gave_up': return [icon('warning'), 'Pinote gave up', `after ${count} tries`, line('It judges the task again once its agent stops again, or when you click its crossed-out gavel.')];
      case 'outdated': return [icon('information'), 'Verdict outdated', '', line(why)];
      case 'changed': return [mark(verdict!), `Pinote changed the verdict: ${verdictLabels[verdict!]}`, '', line(why)];
      case 'held': return [own('clock'), 'Pinote did not act on it yet', '', line(why)];
      case 'merged': return [own('git-merge'), ['Pinote merged ', ...linkedText(url ?? '')]];
      case 'sent_back': { const said = all.findLast(step => step.step === 'answered')?.why;
        return [own('undo-2'), answers ? 'Pinote sent the agent back with a yes' : 'Pinote sent the agent back', `${count} of ${of}`, [...compacts ? line(`Its prompt cache expired, so its session is compacted first: ${compacts}.`) : [], // Agents were told something else while they could be allowed to save follow-up tasks.
          ...said === undefined || !asks ? [] : disclosures(row, [['Message to the agent', () => [part(sentBack(row.task, said, answers))]]])]]; }
      case 'taken': { const how = all.findLast(step => step.step === 'sent_back')?.why, next = entries?.findLast(entry => entry.task === row.task && entry.stopped > at);
        const again = next && textButton(time(next.started), () => reveal(next.id)); if (again) { again.className = 'task-link'; again.setAttribute('aria-label', `Show the judgement at ${time(next!.started)}`); }
        const body = el('p'); if (again) body.append('Stopped and judged again at ', again);
        return [pi(), 'Agent went on', how === 'open' ? 'in its open Pi session' : how ? 'in its Pi session, resumed in Kitty' : 'in its Pi session', again ? [body] : []]; }
      case 'withdrawn': return [icon('undo'), 'Pinote took that back', '', line(why)];
      case 'alert': return [icon({ src: 'icons/bot-alert.svg' }), 'Watcher alert', '', line(why)];
      case 'complete': return [icon({ src: customIconUrl(statusFor('complete', statusList()).icon) }), 'Pinote marked the task Agent complete'];
      case 'done': return [icon('done'), 'Pinote marked the task Done'];
      case 'not_started': case 'started': { const link = textButton(`#${task}`, () => openById(task!, 'in_progress')); link.className = 'task-link'; link.setAttribute('aria-label', `Open task #${task}`); return step === 'started' ? [icon('start'), ['Pinote started ', link], 'the next step of its chain'] : [icon(why ? 'information' : 'warning'), [link, why ? ' was not started' : ' did not start'], 'the next step of its chain', why ? line(why) : []]; }
    }
  }
  function timeline(row: Row): HTMLElement {
    const box = el('div', undefined, 'judge-details'), { now: live, entry } = row, judging = live?.state === 'judging', id = live?.id ?? entry?.id, data = id === undefined ? undefined : details.get(id)?.data;
    if (!judging && id !== undefined && unread.has(id)) {
      const line = el('p', 'The details could not be read.', 'judge-note'); line.append(textButton('Try again', () => { unread.delete(id); draw(); load(); })); box.append(line);
    } else if (!judging && entry && !data) box.append(el('p', 'Loading…', 'judge-note'));
    if (!judging && entry && !data) return box;
    // Between two tries, what happened since the last one follows its steps.
    const stopped = entry?.stopped ?? live!.stopped, known: Step[] = judging ? live.steps : [...data?.steps ?? [], ...live?.steps ?? []];
    // An alert can have woken the agent before this stop.
    const steps: Step[] = [...known.filter(({ at }) => at < stopped), { at: stopped, step: 'stopped' }, ...known.filter(({ at }) => at >= stopped)];
    if (judging && live.model && live.thought === undefined) steps.push({ at: Date.now(), step: live.answer === undefined ? 'waiting' : 'answering' });
    else if (judging && live.answer !== undefined) steps.push({ at: Date.now(), step: 'answering' });
    if (entry && entry.id < 0) box.append(el('p', 'Judged before sessions were saved', 'judge-note'));
    const lines = el('ol');
    for (const step of steps) {
      const found = describe(row, step, steps, data); if (!found) continue;
      const [icon, title, beside, below = []] = found, item = el('li'), at = el('time', step.step === 'waiting' || step.step === 'answering' ? '' : time(step.at, true)), body = el('div'), heading = el('div', undefined, 'judge-step'), name = el('strong');
      at.title = at.textContent && new Date(step.at).toLocaleString(); name.append(...typeof title === 'string' ? [title] : title); heading.append(name, ...beside ? [el('span', ' · ' + beside)] : []); body.append(heading, ...below);
      const rail = el('span', undefined, 'judge-rail'); rail.append(icon); item.append(at, rail, body); lines.append(item);
    }
    box.append(lines);
    if (data?.session && !judging) {
      const { session, path, tokens, usd } = data, foot = el('footer');
      foot.append(el('span', [`Pi session ${session.split('-').slice(0, 3).join('-')}`, tokens && `${tokens.input.toLocaleString('en')} tokens in, ${tokens.output.toLocaleString('en')} out`, usd !== null && costAmount(usd)].filter(Boolean).join(' · ')),
        button('copy', 'Copy session path', () => api.copy(path!), !path));
      box.append(foot);
    }
    return box;
  }
  function drawRow(row: Row): HTMLElement {
    const { now: live, entry, key } = row, { title, tag, state: at } = taskOf(row), open = opened.has(key), node = el('article', undefined, 'aux-row archive-row judge-row'), heading = el('div', undefined, 'aux-heading'), query = folded(search.value.trim());
    const toggle = () => { if (opened.has(key)) opened.delete(key); else opened.add(key); if (followed === key) followed = ''; draw(); load(); };
    node.dataset.key = key;
    const badge = live ? mark(live.state === 'judging' ? 'planned judging' : 'planned') : mark(entry!.verdict ?? 'failed', entry!.outcome === 'outdated'), label = live ? stage(live) : [entry!.verdict && verdictLabels[entry!.verdict], judgeOutcome(entry!)].filter(Boolean).join(', ');
    badge.removeAttribute('aria-hidden'); badge.setAttribute('role', 'img'); badge.title = label; badge.setAttribute('aria-label', label);
    const text = matched(title, query, 'task-title'), when = el('span', live ? stage(live) : `${entry!.usd === null ? '' : costAmount(entry!.usd) + ' '}${time(entry!.ended ?? entry!.started)}`, 'judge-when');
    text.title = title; if (live) { when.classList.toggle('judging', live.state === 'judging'); clocks.push([when, () => stage(live)]); } else when.title = new Date(entry!.ended ?? entry!.started).toLocaleString();
    const expand = button(open ? archiveIcons.hide : archiveIcons.details, open ? 'Hide details' : 'Show details', toggle); expand.setAttribute('aria-expanded', String(open)); expand.dataset.act = 'details';
    const show = button('preview', 'Open task', () => openById(row.task, at)); show.dataset.act = 'open';
    heading.append(badge, el('span', `#${row.task}`, 'task-id'), text, ...tag === null ? [] : [tagBadge(tag)], when, show, expand);
    heading.addEventListener('click', event => { const selection = getSelection(); if (event.detail > 1 || (event.target as HTMLElement).closest('button, a') || selection && !selection.isCollapsed && heading.contains(selection.anchorNode)) return; toggle(); });
    node.append(heading);
    const why = reason(row), outcome = live ? '' : judgeOutcome(entry!);
    // Open, its steps tell the rest.
    if (open && outcome && ['merges', 'waits', 'outdated'].includes(entry?.outcome ?? '')) node.append(el('p', outcome, 'judge-reason'));
    if (why.length && !open) { const line = el('p', undefined, 'judge-reason'); line.classList.toggle('failed', !!live && live.state !== 'waiting'); if (outcome) line.append(el('strong', outcome), ' · '); line.append(...why); node.append(line); }
    if (open) node.append(timeline(row));
    return node;
  }
  function draw(): void {
    if (!layers.includes(modal)) return;
    const { now: current, past } = rows(), shown = past.slice(0, limit), days = new Map<string, number>();
    const dayOf = (entry: JudgeEntry) => archiveDay(new Date(entry.ended ?? entry.started));
    for (const { entry } of past) days.set(dayOf(entry!), (days.get(dayOf(entry!)) ?? 0) + 1);
    const liveKey = ({ thought, answer, ...row }: JudgeNow) => [row, thought === undefined, answer === undefined];
    const next = JSON.stringify([current.map(row => [liveKey(row.now!), row.entry, taskOf(row)]), shown.map(row => [row.entry, taskOf(row), judgeOutcome(row.entry!)]), [...days], [...opened], [...parts], [...details].map(([id, { key, data }]) => [id, key, !!data?.input]), [...unread], entries === null, failed, search.value]);
    if (next === signature) { for (const [node, text] of clocks) put(node, { textContent: text() }); return; }
    signature = next; clocks = []; writing = undefined;
    const held = list.contains(document.activeElement) ? document.activeElement as HTMLElement : undefined, focus = held && { row: held.closest<HTMLElement>('[data-key]')?.dataset.key, act: held.dataset.act, part: held.dataset.part, text: held.textContent };
    const edge = list.getBoundingClientRect().top, anchor = list.scrollTop ? [...list.querySelectorAll<HTMLElement>('[data-key]')].find(node => node.getBoundingClientRect().bottom > edge) : undefined, offset = anchor && anchor.getBoundingClientRect().top - edge;
    const inner = new Map([...list.querySelectorAll<HTMLElement>('[data-part]')].map(node => [node.dataset.part, node.scrollTop]));
    list.replaceChildren();
    if (current.length) list.append(el('h3', `Now · ${current.length}`, 'archive-day'), ...current.map(drawRow));
    let day = '';
    for (const row of shown) { const name = dayOf(row.entry!); if (name !== day) { day = name; list.append(el('h3', `${day} · ${days.get(day)}`, 'archive-day')); } list.append(drawRow(row)); }
    if (past.length > shown.length) { const more = textButton(`Show ${Math.min(page, past.length - shown.length)} more`, () => { limit += page; draw(); }); more.classList.add('archive-more'); list.append(more); }
    if (!current.length && !past.length) {
      const status = el('p', failed && !entries ? 'The judge log could not be read. Trying again…' : !entries ? 'Loading judge log…' : search.value.trim() || filter.value ? 'No judgements match.' : 'Nothing was judged yet. With Judge on in Launch options, tasks appear here once their agent stops.', 'empty'); status.setAttribute('role', 'status'); list.append(status);
    }
    for (const node of list.querySelectorAll<HTMLElement>('[data-part]')) node.scrollTop = inner.get(node.dataset.part) ?? 0;
    const find = (key?: string) => key === undefined ? undefined : list.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`), kept = find(anchor?.dataset.key);
    if (kept) list.scrollTop += kept.getBoundingClientRect().top - edge - offset!;
    if (focus) {
      const own = find(focus.row), same = focus.act ? own?.querySelector<HTMLElement>(`[data-act="${focus.act}"]`) : focus.part ? own?.querySelector<HTMLElement>(`[data-part="${CSS.escape(focus.part)}"]`) : [...own?.querySelectorAll<HTMLElement>('button, a') ?? []].find(node => node.textContent === focus.text);
      (same ?? own?.querySelector<HTMLElement>('[data-act="details"]') ?? modal.panel).focus({ preventScroll: true });
    }
  }
  /** Opens a try where it is, among those of now or by day, and goes to it. */
  const reveal = (id: number) => {
    const find = () => { const { now: current, past } = rows(); return [...current, ...past].find(({ now, entry }) => (now?.id ?? entry?.id) === id)?.key; };
    let key = find(); if (!key) { search.value = filter.value = ''; key = find(); } if (!key) return;
    opened.add(key);
    limit = Math.max(limit, rows().past.findIndex(row => row.key === key) + 1); draw(); load();
    const node = list.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`); node?.scrollIntoView({ block: 'start' }); node?.querySelector<HTMLElement>('[data-act="details"]')?.focus({ preventScroll: true });
  };
  /** Reads what the open rows show. While a judgement goes on, its session appears a moment after its ID. */
  let reading = false;
  const load = () => { if (!reading) void track(read()); };
  const read = async () => {
    reading = true;
    const later = new Set<number>(); // Looked at again with the next update.
    try {
      for (;;) {
        const { now: current, past } = rows(), open = [...current, ...past].filter(row => opened.has(row.key)).flatMap(({ now: live, entry }) => {
          const id = live?.id ?? entry?.id, key = live?.state === 'judging' ? 'live' : JSON.stringify(entry), known = id === undefined ? undefined : details.get(id);
          return id === undefined || known?.key === key || unread.get(id) === key || later.has(id) ? [] : live?.state === 'judging' && !live.session ? [] : [{ id, key }];
        });
        if (!open.length) return;
        const [{ id, key }] = open, data = await call('judge_try', { try: id }, false, true);
        if (!layers.includes(modal)) return;
        // One that fails, or has no input yet, does not keep the others from being read.
        if (key === 'live' && !data?.input) later.add(id);
        if (data) { unread.delete(id); details.set(id, { key: key === 'live' && !data.input ? '' : key, data }); } else if (key !== 'live') unread.set(id, key);
        draw();
      }
    } finally { reading = false; }
  };
  /** A judged row stays open where it goes. The one going on is open by itself, until the next one is. */
  const follow = () => {
    for (const key of [...opened]) if (key.startsWith('run:') && !now.some(({ run }) => 'run:' + run === key)) {
      const entry = entries?.find(({ run }) => 'run:' + run === key); if (!entry || stale) continue;
      opened.delete(key); opened.add('try:' + entry.id); if (followed === key) followed = 'try:' + entry.id;
      for (const name of [...parts]) if (name.startsWith(key + ':')) { parts.delete(name); parts.add(`try:${entry.id}${name.slice(key.length)}`); }
    }
    const judged = now.find(({ state }) => state === 'judging'), key = judged && 'run:' + judged.run;
    if (key && !seen.has(key + judged.since)) { seen.add(key + judged.since); if (!opened.has(key)) { opened.delete(followed); opened.add(key); followed = key; } }
  };
  const seen = new Set<string>();
  const update = async (unchanged = false) => {
    if (!unchanged) stale = true;
    now = await api.judgeNow().catch(() => now);
    if (!layers.includes(modal)) return;
    if (stale && !loading) {
      loading = true; stale = false;
      try { const result = await call('judge_log', {}, false, true); if (!layers.includes(modal)) return; if (result) { entries = result; failed = false; } else stale = failed = true; }
      finally { loading = false; }
      if (entries && show) {
        const { task, try: id, run, at = 0 } = show, own = entries.filter(entry => entry.task === task), entry = own.find(entry => entry.id === id) ?? own.find(({ verdict, started, ended, ...entry }) => verdict && (run ? entry.run === run : at >= started && at <= ended!)) ?? own[0]; show = undefined;
        follow(); draw(); if (entry) { reveal(entry.id); return; }
      }
    }
    follow(); draw(); load();
  };
  search.addEventListener('input', () => { limit = page; list.scrollTop = 0; draw(); }); filter.addEventListener('change', () => { limit = page; list.scrollTop = 0; draw(); });
  judgeLive = live => {
    if (!live) { void track(update()); return; }
    const known = now.find(({ run, state }) => run === live.run && state === 'judging');
    now = [live, ...now.filter(({ run }) => run !== live.run)]; follow(); draw(); if (!known || !known.session) load();
    const text = live.answer ?? live.thought; if (writing && text !== undefined && writing.textContent !== text) writing.textContent = text;
  };
  const heard = judgeLive, close = modal.close; modal.close = () => { if (judgeLive === heard) judgeLive = undefined; close(); };
  modal.update = unchanged => { void track(update(unchanged)); };
  if (!show) search.focus();
  fitWindow(); draw(); void track(update());
}
/** Opens the archive, with the word in Find while that is open. */
function searchArchive(): Promise<void> { return auxiliary('archive', undefined, findInput.value.trim()); }
/** `show` is a task to open and scroll to, `query` fills in the archive's search. */
async function auxiliary(view: 'archive' | 'later' | 'scheduled', show?: number, query?: string): Promise<void> {
  dismissLaterNotice?.();
  const kind = view === 'archive' ? 'archive' : 'later';
  const existing = layers.find(l => l.kind === kind);
  if (existing) {
    if (!await uncover(existing)) return;
    // Command history asks for one task: the page opens there again.
    if (show !== undefined) await closeLayer(existing);
    else {
      existing.panel.querySelector<HTMLInputElement>(`input[name="later-view"][value="${view}"]`)?.click();
      logPage(kind);
      const search = existing.panel.querySelector<HTMLInputElement>('input[type="search"]');
      (search ?? existing.panel).focus();
      if (search && query) { search.value = query; search.select(); search.dispatchEvent(new Event('input')); }
      return;
    }
  }
  const modal = layer(kind === 'archive' ? 'Archive' : 'Later', kind);
  modal.overlay.classList.add('aux-page');
  const header = modal.panel.querySelector('header')!;
  header.replaceChildren(button('back', backLabel(), () => modal.close()), header.querySelector('h2')!);
  let snapshot: Snapshot | null = null, days = 0, loading = false, stale = true, failed = false, signature = '';
  // Drawing every row of a long archive takes most of a second. Later and Scheduled stay short.
  const page = view === 'archive' ? 100 : Infinity;
  let limit = page, typed = '', typing: number | undefined, searchTexts = new WeakMap<Task, string>(), searchedFields = fieldRevision;
  const expanded = new Set<number>(show === undefined ? [] : [show]), older = el('div', undefined, 'archive-older');
  const list = el('div', undefined, 'aux-list scroll'), search = el('input');
  // Tasks finished by the agent: only those, the open box for changes, and what the last choice did.
  let onlyFinished = false, reply: ReturnType<typeof changesBox> | undefined;
  const strip = el('div', undefined, 'checked-strip'), finishedOf = (task: Task) => view === 'archive' ? snapshot?.finishedTasks?.[task.id] : undefined;
  const say = (text?: string, action?: HTMLButtonElement) => { strip.hidden = !text; strip.replaceChildren(...text ? [el('span', text), ...action ? [action] : []] : []); };
  const quoted = (task: Task) => { const title = compactTitle(task.text), most = innerWidth < 420 ? 28 : 60; return `“${title.length > most ? title.slice(0, most - 2).trimEnd() + '…' : title}”`; };
  const focusOn = (id: number, selector: string) => { const node = list.querySelector<HTMLElement>(`[data-task="${id}"] ${selector}`); (node ?? modal.panel).focus({ preventScroll: true }); node?.scrollIntoView({ block: 'nearest' }); };
  const focusNext = () => { const next = Array.from(list.querySelectorAll<HTMLElement>('[data-task]'), row => Number(row.dataset.task)).find(id => snapshot?.finishedTasks?.[id]?.checked === false); if (next !== undefined) focusOn(next, '[data-item="details"]'); else modal.panel.focus({ preventScroll: true }); };
  const finishedFilter = button({ src: customIconUrl('gavel') }, 'Finished by agent', () => { onlyFinished = !onlyFinished; say(); limit = page; list.scrollTop = 0; draw(); });
  /** Whether the user has checked it. The lists read it again later. */
  const check = async (task: Task, checked: boolean) => {
    const done = finishedOf(task); if (!done) return false;
    if (!(await call('judge_check', { id: task.id, run: done.run, checked }))?.changed) return false;
    const now = finishedOf(task); if (now) now.checked = checked;
    if (active) { const rest = (active.unchecked ?? []).filter(id => id !== task.id); active.unchecked = checked ? rest : [...rest, task.id]; }
    drawUnchecked(); return true;
  };
  const showTask = async (id: number, state?: string) => {
    const kept = active?.notes.find(note => note.id === id);
    if (kept && inLater(kept)) return auxiliary('later', id);
    if (kept) { modal.close(); if (await showList()) { showSaved(id); renderTasks(); rowNodes.get(id)?.querySelector<HTMLElement>('.task-title')?.focus({ preventScroll: true }); } }
    else await auxiliary(state === 'scheduled' ? 'scheduled' : 'archive', id);
  };
  const closeReply = () => { const id = reply!.id; reply = undefined; draw(); focusOn(id, '[data-act="changes"]'); };
  const finishedCard = (task: Task, done: FinishedByAgent) => {
    const card = judgeCard(task, done, snapshot?.worthKnowing?.[task.id], showTask);
    if (reply?.id === task.id) { reply.update(task, done); card.append(reply.box); }
    else {
      const actions = el('div', undefined, 'judge-actions'), act = (icon: IconSource, label: string, text: string, name: string, run: () => unknown) => {
        const control: HTMLButtonElement = labelled(button(icon, label, () => whileBusy(control, run), readonly || busyTasks.has(task.id)), text); control.dataset.act = name; actions.append(control); return control;
      };
      act({ src: customIconUrl('message-square') }, 'Request changes', 'Request changes', 'changes', () => {
        reply = changesBox(task, done, ({ session }) => {
          reply = undefined; expanded.delete(task.id);
          if (snapshot) snapshot.notes = snapshot.notes.filter(note => note.id !== task.id);
          if (active?.unchecked) active.unchecked = active.unchecked.filter(id => id !== task.id);
          drawUnchecked(); draw();
          say(`Reopened ${quoted(task)}. ${{ open: 'Its Pi session gets your text.', closed: 'Resuming its Pi session with your text.', gone: 'Starting a new Pi session with your text.' }[session]}`,
            labelled(button('back', 'Go to task', async () => { await refreshAfterWrite(); await showTask(task.id); }), 'Go to task'));
          focusNext();
        }, closeReply, draw);
        draw(); reply.text.focus({ preventScroll: true }); reply.box.scrollIntoView({ block: 'nearest' });
      });
      if (done.checked) act('done', 'Mark as not checked', 'Checked', 'good', async () => { if (await check(task, false)) { say(); draw(); focusOn(task.id, '[data-act="good"]'); } }).setAttribute('aria-pressed', 'true');
      else act('done', 'Looks good', 'Looks good', 'good', async () => {
        if (!await check(task, true)) return;
        expanded.delete(task.id); draw();
        say(`Checked ${quoted(task)}.`, labelled(button('reset', 'Undo', async () => { if (await check(task, false)) { say(); expanded.add(task.id); draw(); focusOn(task.id, '[data-act="good"]'); } }), 'Undo'));
        focusNext();
      }).classList.add('primary');
      card.append(actions);
    }
    return card;
  };
  if (view === 'archive') {
    const bar = el('div', undefined, 'aux-tools'), range = segmented('Archived within', 'archive-range', [['0', 'All'], ['1', '1d'], ['7', '7d']]);
    const sorting = el('select'); sorting.title = 'Sort archive by'; sorting.setAttribute('aria-label', sorting.title);
    sorting.append(new Option('Archived', 'archived'), new Option('Created', 'created'), new Option('Title', 'title'), new Option('Tag', 'tag'), new Option('Agent time', 'time'), new Option('Agent cost', 'cost'));
    sorting.value = archiveSort();
    search.type = 'search'; search.placeholder = 'Find in archive…'; search.setAttribute('aria-label', 'Find in archive');
    // Another search, range or order starts at the top of its own list.
    const find = () => { clearTimeout(typing); typed = search.value.trim(); days = Number(range.chosen()); say(); limit = page; list.scrollTop = 0; draw(); };
    search.addEventListener('input', () => { clearTimeout(typing); typing = window.setTimeout(find, 150); });
    range.inputs[0].checked = true; range.box.addEventListener('change', find);
    if (query) search.value = typed = query;
    // The default is not written. A choice that cannot be saved still applies until Pinote closes.
    sorting.addEventListener('change', () => { state.archiveSort = sorting.value === 'archived' ? undefined : sorting.value as ArchiveSort; find(); void persist().catch(() => undefined); });
    older.setAttribute('role', 'status'); older.hidden = true;
    older.append(el('span'), textButton('Search all', () => { range.inputs[0].checked = true; if (typed) onlyFinished = false; find(); search.focus(); }));
    finishedFilter.classList.add('finished-filter'); strip.setAttribute('role', 'status'); say();
    // Escape in the box for changes leaves only that.
    list.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || event.isComposing || !reply?.box.contains(event.target as Node)) return;
      event.preventDefault(); event.stopPropagation(); if (!reply.text.readOnly) closeReply();
    });
    bar.append(search, sorting, range.box, finishedFilter); modal.panel.append(bar, older, strip); search.focus(); search.select();
    header.append(button('settings', 'Choose what Archive rows show…', () => openSettings('actions', 'archive')));
    fitWindow();
    const close = modal.close; modal.close = () => { clearTimeout(typing); readReports.clear(); close(); };
  } else {
    const tabs = segmented('Later views', 'later-view', [['later', 'No date'], ['scheduled', 'Scheduled']]);
    tabs.inputs[view === 'later' ? 0 : 1].checked = true;
    tabs.box.addEventListener('change', () => { view = tabs.chosen()!; snapshot = null; list.scrollTop = 0; draw(); void track(update()); });
    const bar = el('div', undefined, 'aux-tools'); bar.append(tabs.box); modal.panel.append(bar);
    fitWindow();
  }
  modal.panel.append(list);
  function draw(): void {
    const source = view === 'later' ? active?.notes.filter(inLater) : snapshot?.notes;
    if (!source) {
      list.replaceChildren(); signature = '';
      if (view === 'archive') { const status = el('p', failed ? 'The archive could not be read. Trying again…' : 'Loading archive…', 'empty'); status.setAttribute('role', 'status'); list.append(status); }
      return;
    }
    const query = folded(typed.replace(/\s+/g, ' ')), layout = view === 'archive' ? archiveLayout() : defaultArchiveLayout(), sort = archiveSort();
    layout.hidden = layout.hidden.filter(id => id !== ARCHIVE_SORT_ITEMS[sort]);
    if (searchedFields !== fieldRevision) { searchedFields = fieldRevision; searchTexts = new WeakMap(); }
    const searchText = (task: Task) => { let text = searchTexts.get(task); if (text === undefined) searchTexts.set(task, text = archiveSearchText(task)); return text; };
    const found = !query ? source : source.filter(t => searchText(t).includes(query) || !layout.hidden.includes('task-id') && ('#' + t.id).includes(query));
    const mine = onlyFinished ? found.filter(finishedOf) : found;
    const inRange = !days ? mine : mine.filter(t => t.archived_at && Date.parse(t.archived_at) >= Date.now() - days * 86400000);
    let sorted = view === 'archive' ? sortArchive(inRange, sort, snapshot!, compactTitle) : inRange;
    const checked = (task: Task) => !!finishedOf(task)?.checked, waiting = onlyFinished ? sorted.filter(t => !checked(t)).length : 0;
    if (onlyFinished) sorted = [...sorted.filter(t => !checked(t)), ...sorted.filter(checked)];
    // Matches that the range or the filter hides, else unchecked tasks from before the range.
    const notes = sorted.slice(0, limit), more = sorted.length - notes.length, hidden = query ? found.length - inRange.length : onlyFinished ? mine.filter(t => !checked(t)).length - waiting : 0;
    if (view === 'archive') {
      const count = Object.values(snapshot!.finishedTasks ?? {}).filter(done => !done.checked).length;
      finishedFilter.hidden = !onlyFinished && !state.judgeModel && !Object.keys(snapshot!.finishedTasks ?? {}).length;
      finishedFilter.setAttribute('aria-pressed', String(onlyFinished)); showUnchecked(finishedFilter, 'Finished by agent', count);
    }
    older.hidden = !hidden;
    if (hidden) {
      const text = query ? hidden === 1 ? '1 other task matches.' : `${hidden} other tasks match.` : hidden === 1 ? '1 older task is not checked.' : `${hidden} older tasks are not checked.`, all = older.lastElementChild as HTMLButtonElement;
      if (older.firstElementChild!.textContent !== text) older.firstElementChild!.textContent = text;
      all.textContent = all.title = query ? 'Search all' : 'Show all'; all.setAttribute('aria-label', all.title);
    }
    const markdown = active?.config.markdownPreview !== false;
    const runs = (view === 'later' ? active : snapshot)?.taskRuns;
    // Only what is listed may start a summary, not a row opened before a search, or before its task left.
    if (view === 'archive') for (const id of [...expanded]) if (!source.some(t => t.id === id)) expanded.delete(id);
    if (reply && !expanded.has(reply.id)) reply = undefined;
    const statuses = new Map(notes.filter(t => expanded.has(t.id)).map(({ id }) => [id, summaryStatus(id, runs?.[id])]));
    const nextKey = JSON.stringify([view, notes, more, [...expanded].map(id => [runs?.[id], statuses.get(id)?.textContent]), [...expanded], days, query, readonly, expanded.size ? [fieldRevision, markdown] : null,
      view === 'archive' && [layout, sort, fieldRevision, new Date().toDateString(), runs, snapshot?.taskChildren, snapshot?.generated, snapshot?.outdated, snapshot?.failed, onlyFinished, waiting, reply?.id, notes.map(t => [finishedOf(t), snapshot?.followUps?.[t.id], busyTasks.has(t.id)]), !!summaryModel(state), notes.map(t => [summarizing.has(t.id), summaryFailed.has(t.id) && summaryFailure(t.id)])]]);
    if (signature === nextKey) {
      // A clock still running moves on without a redraw.
      if (view === 'archive') for (const [id, run] of Object.entries(runs ?? {})) if (run.running.length) {
        const time = list.querySelector<HTMLElement>(`[data-task="${id}"] [data-item="work-time"]`);
        if (time) { const text = time.querySelector('span'); if (text) text.textContent = archiveTime(run); time.title = workTime(run).description; if (!text) time.setAttribute('aria-label', time.title); }
      }
      return;
    }
    signature = nextKey;
    // A redraw, such as for another task's summary, keeps the focus on the same control.
    const controls = (id?: string) => Array.from(list.querySelectorAll<HTMLElement>(`[data-task="${id}"] :is(a, button, [role="button"])`));
    const held = list.contains(document.activeElement) ? document.activeElement as HTMLElement : undefined, heldTask = held?.closest<HTMLElement>('[data-task]')?.dataset.task, heldAt = held ? controls(heldTask).indexOf(held) : -1;
    const inView = (node: HTMLElement) => { const box = node.getBoundingClientRect(), around = list.getBoundingClientRect(); return box.top >= around.top + (parseFloat(getComputedStyle(list).scrollPaddingTop) || 0) && box.bottom <= around.bottom; }, seen = !!held && inView(held);
    if (view === 'archive') { const reports = new Set(source.map(t => t.agent_report)); for (const report of readReports.keys()) if (!reports.has(report)) readReports.delete(report); }
    const top = list.scrollTop; list.replaceChildren(); let lastDay = '';
    for (const task of notes) {
      const toggle = () => { if (expanded.has(task.id)) expanded.delete(task.id); else expanded.add(task.id); draw(); };
      if (onlyFinished) {
        const group = checked(task) ? `Checked · ${sorted.length - waiting}` : `Not checked · ${waiting}`;
        if (group !== lastDay) { lastDay = group; list.append(el('h3', group, 'archive-day')); }
      } else if (view === 'archive' && (sort === 'archived' || sort === 'created')) {
        const at = sort === 'created' ? task.created_at : task.archived_at, day = at ? archiveDay(new Date(at)) : 'Unknown date';
        if (day !== lastDay) { lastDay = day; list.append(el('h3', day, 'archive-day')); }
      }
      const row = view === 'archive' ? archiveRow(task, layout, { query, run: runs?.[task.id], children: snapshot?.taskChildren?.[task.id], generated: snapshot?.generated?.includes(task.id), outdated: snapshot?.outdated?.includes(task.id), failed: snapshot?.failed?.includes(task.id), expanded: expanded.has(task.id), dated: onlyFinished || sort !== 'archived', finished: finishedOf(task), disabled: readonly, toggle, duplicate: async () => { api.logUse('action', 'duplicate'); if (await duplicate(task)) modal.close(); } }) : el('article', undefined, 'aux-row');
      row.dataset.task = String(task.id);
      if (view !== 'archive') {
        const heading = el('div', undefined, 'aux-heading'); heading.append(el('span', compactTitle(task.text), 'task-title'), button(expanded.has(task.id) ? 'collapse' : 'expand', 'Expand/collapse full text', toggle));
        row.append(heading);
        const metadata = el('div', undefined, 'metadata');
        if (view !== 'later') metadata.append(el('span', `${task.remind_at ? new Date(task.remind_at).toLocaleString() : ''}`));
        if (task.tag) metadata.append(tagBadge(task.tag));
        const undated = view === 'later';
        metadata.classList.add('later-actions');
        metadata.append(button('schedule', undated ? 'Set reminder…' : 'Change reminder time', () => { api.logUse('action', 'schedule'); schedule(task); }, readonly),
          undated ? button('reset', 'Bring back to checklist', async () => { api.logUse('action', 'restore'); if (await setLater([task], false)) modal.close(); }, readonly)
            : button('reset', 'Release reminder now', () => { api.logUse('action', 'restore'); return transition(task, 'restore'); }, readonly));
        row.append(metadata);
      }
      if (expanded.has(task.id)) { const body = el('div', undefined, 'preview'); fillPreview(body, task, { markdown, fields: fieldDisplays(), openLink, openFile });
        const done = finishedOf(task), followed = snapshot?.followUps?.[task.id]; body.prepend(...answersCard(task, snapshot)); if (done) body.prepend(finishedCard(task, done)); else body.prepend(...knownCard(snapshot?.worthKnowing?.[task.id]), ...followed ? [followUpsCard(followed, showTask)] : []);
        const run = runs?.[task.id], status = statuses.get(task.id);
        if (run) body.append(el('p', (run.running.length ? 'Agent working since ' + new Date(run.running[0]).toLocaleString() : workTime(run).description) + (run.usd === null ? '' : ' · ' + costAmount(run.usd, run.partial, true)), 'worker-cost'));
        const age = view === 'archive' && task.agent_report ? reportAge(run, !!snapshot?.generated?.includes(task.id), !!snapshot?.outdated?.includes(task.id)) : undefined;
        if (age && !status) body.append(el('p', age === 'Earlier' ? 'The agent summary is from before the latest work.' : 'The agent summary may be from before the latest work.', 'summary-status'));
        const children = view === 'archive' ? snapshot?.taskChildren?.[task.id] : undefined;
        if (children) body.append(el('p', childrenLabel(children), 'worker-cost'));
        if (status) body.append(status);
        row.append(body); }
      list.append(row);
    }
    if (more) {
      const next = textButton(`Show ${Math.min(page, more)} more`, () => {
        const first = notes.length; limit += page; draw();
        list.querySelectorAll('[data-task]')[first]?.querySelector<HTMLElement>('[data-item="details"], .task-title[tabindex]')?.focus({ preventScroll: true });
      });
      next.classList.add('archive-more'); list.append(next);
    }
    if (!notes.length) list.append(el('p', view === 'later' ? 'No tasks set aside. Choose Later or reminder… in a task’s actions.' : view === 'scheduled' ? 'No scheduled reminders.' : query || days ? 'No archived tasks match.' : onlyFinished ? 'No tasks finished by the agent yet. With Judge on in Launch options, tasks it finds finished appear here.' : 'The archive is empty.', 'empty'));
    fitBars(); list.scrollTop = top;
    if (held && held === reply?.text) held.focus({ preventScroll: true });
    else if (held) {
      const now = controls(heldTask), same = (node: HTMLElement) => held.dataset.item ? node.dataset.item === held.dataset.item : node.title === held.title && node.textContent === held.textContent;
      const next = now[heldAt] && same(now[heldAt]) ? now[heldAt] : now.find(same);
      // A row that left the list leaves the focus on the page.
      (next ?? modal.panel).focus({ preventScroll: true });
      // Rows above may have grown, by a summary for example.
      if (next && seen && !inView(next)) next.scrollIntoView({ block: 'nearest' });
    }
  }
  const update = async (unchanged = false) => {
    if (view === 'later') { draw(); return; }
    // A change seen while loading, or a failed load, is read again at the next update.
    if (!unchanged) stale = true;
    if (!stale) { draw(); return; }
    if (loading || !layers.includes(modal)) return; loading = true; stale = false;
    try {
      const result = await call('snapshot', { view }, false, true);
      if (!result) { stale = failed = true; if (!snapshot && layers.includes(modal)) draw(); }
      else if (layers.includes(modal)) {
        snapshot = result;
        // The task to show may be past the first rows.
        if (show !== undefined) limit = Math.max(page, sortArchive(result.notes, archiveSort(), result, compactTitle).findIndex(t => t.id === show) + 1);
        draw();
        if (show !== undefined) { list.querySelector(`[data-task="${show}"]`)?.scrollIntoView(); show = undefined; }
      }
    } finally { loading = false; }
  };
  // Called from the single refresh loop, so auxiliary reads never overlap themselves.
  modal.update = unchanged => { void track(update(unchanged)); };
  if (view === 'archive') draw();
  void track(update());
}
// Filter recovery and Undo need a snapshot taken after the committed write,
// not a still-running poll from before it.
async function refreshAfterWrite(): Promise<void> {
  if (polling) {
    const written = ++editEpoch;
    await polling;
    // That poll has already read again.
    if (readEpoch >= written) return;
  }
  await refresh();
}
function refresh(): Promise<void> {
  if (closing) return Promise.resolve();
  return polling ??= poll();
}
// Dead Pi processes, due reminders, config.toml and missing folders change no database.
// Ticks are a second apart, so this refreshes within 10 s, reading included.
const RECHECK_AFTER = 8500;
let shownVersion: string | undefined, refreshedAt = 0;
const dataVersion = () => api.dataVersion().catch(() => undefined);
/** A failed read keeps the last known alerts. */
async function readAlerts(): Promise<void> {
  const alerts = await api.watcherAlerts().catch(() => undefined);
  if (alerts) watcherAlerts = new Map(alerts.map(alert => [alert.taskId, alert]));
  drawAlertBar(); for (const item of layers) if (item.kind === 'alert') item.update?.();
}
/** A failed read keeps what was known. */
async function readOutlooks(): Promise<void> {
  const rows = await api.taskOutlook().catch(() => undefined);
  if (rows) outlooks = new Map(rows.map(row => [row.task, row]));
}
/** A failed read keeps the last known states. */
async function readPRStates(tasks: Task[]): Promise<void> {
  const linked = tasks.map(({ id, agent_notes }) => ({ id, agent_notes: Object.fromEntries(['PRs', 'PR'].filter(name => Object.hasOwn(agent_notes, name)).map(name => [name, fieldText(agent_notes[name])])) }))
    .filter(task => Object.keys(task.agent_notes).length);
  const read = linked.length ? await api.prStates(linked).catch(() => undefined) : [];
  if (read) prStates = new Map(read.map(({ id, states }) => [id, states]));
}
/** Starts a backend process only when there may be something new to show. */
async function tick(): Promise<void> {
  if (polling) return;
  if (shownVersion === undefined || performance.now() - refreshedAt >= RECHECK_AFTER || await dataVersion() !== shownVersion) return refresh();
  // Watcher results are in neither database.
  await Promise.all([readAlerts(), readOutlooks(), readPRStates(active?.notes ?? [])]);
  if (polling || closing) return;
  // Running clocks and expiring marks still advance.
  renderTasks(); renderToolbar(); updateJudgeStrip();
  for (const modal of [...layers]) modal.update?.(true);
}
async function poll(): Promise<void> {
  const started = performance.now();
  let snapshotMs = 0, drawMs: number | undefined, completionsMs: number | undefined;
  let reads = 0, tasks = 0, ok = false;
  try {
    let epoch: number, version: string | undefined, next: Snapshot | null;
    // A write during the read makes it stale: read again, as others may be waiting for this poll.
    do {
      epoch = editEpoch; reads++;
      refreshedAt = performance.now(); shownVersion = undefined;
      // Read before the snapshot: a change made meanwhile is then seen at the next tick.
      version = await dataVersion();
      [next] = await Promise.all([call('snapshot', { view: 'active' }, false, true), readAlerts(), readOutlooks()]);
      if (next) await readPRStates(next.notes);
      snapshotMs = performance.now() - started;
      if (!next) return;
    } while (epoch !== editEpoch);
    readEpoch = epoch;
    const old = active;
    if (old) {
      const oldTags = new Set(old.tags.map(t => t.name)), nextTags = new Set(next.tags.map(t => t.name));
      if (state.filters !== null) {
        const deletedSelection = state.filters.some(name => oldTags.has(name) && !nextTags.has(name));
        state.filters = state.filters.filter(name => !oldTags.has(name) || nextTags.has(name));
        for (const tag of next.tags) if (!oldTags.has(tag.name) && !state.filters.includes(tag.name)) state.filters.push(tag.name);
        if (deletedSelection && !state.filters.length) state.filters = null;
        if (deletedSelection || next.tags.some(t => !oldTags.has(t.name))) saveSoon();
      }
    }
    const missing = baseline && !document.hidden && !collapsed && old ? old.notes.filter(t => visible(t) && !next.notes.some(n => n.id === t.id)).map(t => t.id) : [];
    active = next; shownVersion = version; clearRefreshNotice(); placeLaunchCopies();
    // Forget tasks that left the active list (archive, completion, dated reminder).
    if (state.later) {
      const kept = new Set(next.notes.filter(inLater).map(t => t.id));
      for (const key of Object.keys(state.later)) {
        if (!kept.has(Number(key)) && !busyTasks.has(Number(key))) { delete state.later[key]; saveSoon(); }
      }
    }
    syncPins();
    // Unsent text outlives a reminder and a completion elsewhere: only that of the oldest tasks goes, as the state has a limit.
    for (const key of Object.keys(state.replies ?? {}).slice(0, -500)) { delete state.replies![key]; saveSoon(); }
    const keptTags = creationTags().filter(name => next.tags.some(t => t.name === name));
    if (keptTags.length < creationTags().length) {
      // An external rename or deletion can change the tags without blurring the composer.
      pickCreationTags(keptTags); composerEditor.refreshCompletions();
    }
    for (const [id, revision] of marked) if (next.notes.find(t => t.id === id)?.updated_at !== revision) marked.delete(id);
    for (const [id, finished] of Object.entries(next.unsummarized ?? {})) void summarizeTask(Number(id), finished);
    if (missing.length) {
      const asked = performance.now();
      const done = await call('completions', { ids: missing.slice(0, 1000) }, false, true);
      completionsMs = performance.now() - asked;
      for (const id of done ?? []) animateDone(id);
    }
    baseline = !document.hidden && !collapsed;
    // A restored row must cancel a still-running exit animation. A task finished since the read is not restored.
    if (epoch === editEpoch) for (const id of exiting) if (next.notes.some(t => t.id === id)) { exiting.delete(id); undoable.get(id)?.cancel(); undoable.delete(id); rowNodes.get(id)?.classList.remove('completed'); rowKeys.delete(id); }
    const drawing = performance.now();
    renderTasks(); renderToolbar(); updateJudgeStrip();
    if (!scrollReady) { restoreScroll(); scrollReady = true; addPerf('first-list', {}); sendPerf(); }
    for (const modal of [...layers]) modal.update?.();
    drawMs = performance.now() - drawing; tasks = next.notes.length; ok = true;
  } finally {
    polling = undefined;
    const ms = performance.now() - started;
    addPerf('refresh', { ms, snapshotMs, completionsMs, drawMs, processMs: ms - snapshotMs - (completionsMs ?? 0) - (drawMs ?? 0), tasks, reads, ok });
  }
}
openImagesOnClick(hash => api.viewImage(hash), error => report(ipcMessage(error)));
// Focus stays in the row after an action, so a held Enter would go on to complete or open the task.
document.addEventListener('keydown', e => {
  if (e.repeat && e.key === 'Enter' && (e.target as HTMLElement).closest('.task-row, .chain-line')) { e.preventDefault(); e.stopPropagation(); }
}, true);
// Ctrl+Z takes back the last completion or archiving that still shows Undo. In a text field it is about the text, except in the new-task editor while that is empty. It hears the key first.
document.addEventListener('keydown', e => {
  if (closing || nativeMenuOpen || covered() || !undoable.size || e.isComposing || !(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== 'z') return;
  const field = (e.target as HTMLElement).closest('input, textarea, [contenteditable="true"]');
  if (field && !(composer.contains(field) && blankDraft(composerEditor.value) && !composerEditor.imagesPending)) return;
  e.preventDefault(); e.stopPropagation(); [...undoable.values()].pop()!.undo();
}, true);
document.addEventListener('keydown', e => {
  if (closing) { e.preventDefault(); return; }
  if (!nativeMenuOpen && !covered() && (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f') { e.preventDefault(); if (bulkBar.hidden) void openFind(); return; }
  // F6 goes round the page, what is in use below a task above the list, and the editor.
  if (!nativeMenuOpen && layers.length && composing() && e.key === 'F6' && !e.ctrlKey && !e.altKey && !e.metaKey) {
    e.preventDefault(); const at = document.activeElement, { panel, focused } = layers.at(-1)!, below = !covered();
    const places: [HTMLElement, () => HTMLElement | null][] = [
      [panel, () => panel.querySelector<HTMLElement>('.review-report .cm-content, .review-report:not(:has(.cm-content))') ?? (focused?.isConnected && focused.getClientRects().length ? focused : panel)],
      ...(below ? [[checklist, () => (rowNodes.get(dock!.id) ?? checklist).querySelector<HTMLElement>('.task-title[tabindex], input:enabled')] as [HTMLElement, () => HTMLElement | null]] : []),
      ...(below && !bulkBar.hidden ? [[bulkBar, () => bulkBar.querySelector<HTMLElement>('button:enabled, input:enabled')] as [HTMLElement, () => HTMLElement | null]] : []),
      [$('composer'), () => composerEditor.view.contentDOM]];
    const now = places.findIndex(([part]) => part.contains(at)), from = now < 0 ? places.length - 1 : now, step = e.shiftKey ? places.length - 1 : 1;
    // A search or filter may leave no row to go to.
    for (let turn = 1; turn < places.length; turn++) { const next = places[(from + turn * step) % places.length][1](); if (next) { next.focus({ preventScroll: true }); break; } }
    return;
  }
  if (!nativeMenuOpen && ['archive', 'judge-log'].includes(layers.at(-1)?.kind ?? '') && (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f') {
    e.preventDefault(); const search = layers.at(-1)!.panel.querySelector<HTMLInputElement>('input[type="search"]'); search?.focus(); search?.select(); return;
  }
  if (nativeMenuOpen || e.isComposing || e.key !== 'Escape') return;
  e.preventDefault(); e.stopPropagation();
  // What was opened last from the list closes before the task above it.
  if (docked() && !covered()) { if (taskActions) { closeTaskActions(); return; } if (rowItemsBar) { closeRowItems(); return; } }
  if (layers.length) { layers[layers.length - 1].close(); return; }
  if (optionsTip.checkVisibility({ visibilityProperty: true })) { draftOptions.classList.add('dismissed'); return; }
  if (taskActions) { closeTaskActions(); return; }
  if (rowItemsBar) { closeRowItems(); return; }
  if (!bulkBar.hidden) { selectionMode(false); return; }
  if (finding) { closeFind(); return; }
  if (dismissNotice()) return;
  if (state.creationTag) clearCreationTags();
});
// Row items: one switch for each optional row item, applied to every task state. Settings → Actions keeps the finer choices.
type RowItem = Exclude<RowItemId, 'task-text'> | TaskActionId;
let rowItemsBar: HTMLElement | undefined, rowItemsNamed: RowItem | undefined;
const rowItemIds = (settings = actionSettings().active): RowItem[] => [...settings.row.map(id => id === 'task-text' ? ROW_REASON : id).filter((id): id is Exclude<RowItemId, 'task-text'> => isRowItem(id) && rowItemStates(id).length > 0), ...settings.order, 'unmark'];
function lastRowItem(): RowItem | undefined { const last = state.rowToggles?.last as RowItem | undefined; return last && rowItemIds().includes(last) ? last : undefined; }
function rowItemLook(id: RowItem): { icon: IconSource; label: string } {
  if (isRowItem(id)) return rowItemChoice(id);
  const { icon, label } = actionChoice(id, 'active'); return { icon, label: customAction(id) ? label : label.replace(/…$/, '') };
}
const rowItemStates = (id: RowItem) => TASK_ACTION_STATES.filter(shown => rowSupports(shown, id));
function rowItemShown(id: RowItem, settings = actionSettings()): TaskActionState[] {
  return rowItemStates(id).filter(shown => rowShows(settings[shown], id));
}
function rowItemStatus(id: RowItem): string {
  const settings = actionSettings(), on = rowItemShown(id, settings), all = rowItemStates(id);
  if (!on.length) return 'hidden';
  const whens = new Set(isRowItem(id) || !activeMeaning(id) ? [] : on.map(shown => settings[shown].when?.[id])), when = whens.size === 1 ? [...whens][0] : undefined;
  const off = all.filter(shown => !on.includes(shown)), names = (states: TaskActionState[]) => states.map(shown => actionStateNames[shown]).join(', ');
  const selector = id === 'progress' ? '.tag-progress' : `[data-row-element="${CSS.escape(id)}"]`;
  const nodes = Array.from(checklist.querySelectorAll<HTMLElement>(`.task-row ${selector}`));
  const missing = !nodes.length ? ' · no listed task has it' : nodes.every(node => !node.getClientRects().length) ? ' · no room at this width' : '';
  const limits = (!off.length ? '' : off.length < on.length ? ` except ${names(off)}` : ` on ${names(on)}`) + (when ? ` if ${when === 'active' ? '' : 'not '}active` : '');
  return 'shown' + missing + (missing && limits && ' ·') + limits; // The reason nothing appeared comes first, so clipping never hides it.
}
/** Puts an item back after the nearest item that preceded it and is still in the row. */
function restoreInRow(row: TaskRowElementId[], id: TaskRowElementId, before: TaskRowElementId[]): void {
  let at = before.indexOf(id) - 1; while (at >= 0 && !row.includes(before[at])) at--;
  row.splice(at < 0 ? 0 : row.indexOf(before[at]) + 1, 0, id);
}
// Switches apply before their saves settle, so a failed one returns to the last saved rows.
let rowItemSave = Promise.resolve(), rowItemsSaving = 0, savedRowItems: Pick<UIState, 'taskActions' | 'rowToggles'> = {};
/** Hiding keeps where the item was in each state, and showing it again puts it back there. */
async function toggleRowItem(id: RowItem): Promise<void> {
  if (readonly || closing) return;
  const settings = structuredClone(actionSettings()), on = rowItemShown(id, settings), memory = structuredClone(state.rowToggles ?? { was: {} });
  for (const item of Object.keys(memory.was)) if (!(rowItemIds() as string[]).includes(item)) delete memory.was[item];
  if (on.length) {
    // Items hidden earlier belong in the remembered order too, or showing several again would swap them.
    memory.was[id] = Object.fromEntries(on.map(shown => {
      const row = [...settings[shown].row];
      for (const [item, was] of Object.entries(memory.was) as [TaskRowElementId, typeof memory.was[string]][]) if (was[shown]?.includes(item) && !row.includes(item)) restoreInRow(row, item, was[shown]);
      return [shown, row];
    }));
    for (const shown of on) if (isRowItem(id)) showInRow(settings[shown], id, false);
      else settings[shown].row = settings[shown].row.filter(item => item !== id);
  } else {
    const was = memory.was[id], known = rowItemStates(id).filter(shown => was?.[shown]), states = known.length ? known : rowItemStates(id);
    for (const shown of states) if (isRowItem(id)) showInRow(settings[shown], id, true);
      else {
        const { row } = settings[shown], before = was?.[shown];
        if (before) restoreInRow(row, id, before); else placeInRow(row, id, true);
      }
    delete memory.was[id];
  }
  if (!rowItemsSaving++) savedRowItems = { taskActions: state.taskActions, rowToggles: state.rowToggles };
  const next = { taskActions: settings, rowToggles: { ...memory, last: id } };
  Object.assign(state, next);
  closeTaskActions(false); renderTasks(); renderToolbar();
  try { rowItemSave = persist(); await rowItemSave; savedRowItems = next; } catch (error) {
    // A later switch holds this one too, and its own save decides both.
    if (state.taskActions === settings) {
      Object.assign(state, savedRowItems); renderTasks(); renderToolbar(); report(`Row items were not saved: ${ipcMessage(error)}`);
      // A write queued meanwhile holds the failed switch: the restored rows follow it.
      void persist().catch(() => undefined);
    }
  } finally { rowItemsSaving--; }
}
async function openRowItems(): Promise<void> {
  if (closing || !await showList() || rowItemsBar) return;
  if (collapsed) await toggleChecklist();
  const bar = el('div'), name = el('div', undefined, 'row-items-name'), text = el('span'), items = el('div', undefined, 'row-items');
  bar.id = 'row-items'; rowItemsBar = bar;
  text.setAttribute('aria-hidden', 'true');
  name.append(text, button('settings', 'Order and task states…', () => openSettings('actions')));
  items.setAttribute('role', 'toolbar'); items.setAttribute('aria-label', 'Row items');
  let group = '';
  for (const id of rowItemIds()) {
    const { icon, label } = rowItemLook(id), b = button(icon, label, () => { show(b); return toggleRowItem(id); }); b.title = ''; b.dataset.item = id;
    const next = isRowItem(id) ? 'info' : 'action'; b.classList.toggle('group-start', !!group && next !== group); group = next;
    items.append(b);
  }
  const buttons = Array.from(items.querySelectorAll('button')), focus = (b: HTMLButtonElement) => { for (const other of buttons) other.tabIndex = other === b ? 0 : -1; };
  const show = (target: EventTarget | null) => { const b = target instanceof Element ? target.closest<HTMLElement>('[data-item]') : null; rowItemsNamed = b?.dataset.item as RowItem | undefined; drawRowItems(); };
  const besideRow = (index: number, step: 1 | -1) => {
    const from = buttons[index].offsetTop, top = buttons.map(b => b.offsetTop).filter(at => (at - from) * step > 0).sort((a, b) => (a - b) * step)[0];
    const distance = (b: HTMLElement) => Math.abs(b.offsetLeft - buttons[index].offsetLeft);
    return top === undefined ? index : buttons.indexOf(buttons.filter(b => b.offsetTop === top).reduce((a, b) => distance(b) < distance(a) ? b : a));
  };
  items.addEventListener('focusin', e => { focus(e.target as HTMLButtonElement); show(e.target); });
  items.addEventListener('pointerover', e => { if ((e.target as Element).closest('[data-item]')) show(e.target); });
  items.addEventListener('pointerleave', () => show(document.activeElement));
  items.addEventListener('keydown', e => {
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? buttons.length - 1 : e.key === 'ArrowRight' ? (index + 1) % buttons.length : e.key === 'ArrowLeft' ? (index + buttons.length - 1) % buttons.length : e.key === 'ArrowDown' || e.key === 'ArrowUp' ? besideRow(index, e.key === 'ArrowDown' ? 1 : -1) : undefined;
    if (next !== undefined) { e.preventDefault(); buttons[next].focus(); }
  });
  bar.append(name, items); toolbar.before(bar); rowItemsControl.setAttribute('aria-expanded', 'true');
  const last = lastRowItem(), first = buttons.find(b => b.dataset.item === last) ?? buttons[0];
  focus(first); first.focus(); drawRowItems(); fitWindow();
}
function closeRowItems(restoreFocus = true): void {
  if (!rowItemsBar) return;
  rowItemsBar.remove(); rowItemsBar = rowItemsNamed = undefined; rowItemsControl.setAttribute('aria-expanded', 'false');
  fitWindow(); if (restoreFocus) rowItemsControl.focus({ preventScroll: true });
}
function drawRowItems(): void {
  const last = lastRowItem();
  rowItemsControl.disabled = readonly;
  rowItemsControl.title = 'Row items' + (last ? ` · Right-click to ${rowItemShown(last).length ? 'hide' : 'show'} ${rowItemLook(last).label}` : '');
  rowItemsControl.setAttribute('aria-label', rowItemsControl.title);
  if (!rowItemsBar) return;
  for (const b of rowItemsBar.querySelectorAll<HTMLButtonElement>('[data-item]')) {
    const id = b.dataset.item as RowItem; b.disabled = readonly;
    b.setAttribute('aria-pressed', String(rowItemShown(id).length > 0));
    b.setAttribute('aria-description', rowItemStatus(id));
  }
  const text = rowItemsBar.querySelector<HTMLElement>('.row-items-name span')!;
  text.textContent = text.title = rowItemsNamed ? `${rowItemLook(rowItemsNamed).label}: ${rowItemStatus(rowItemsNamed)}` : '';
}
function dismissOutsideActions(event: Event): void {
  if (taskActions && !rowNodes.get(taskActions.task.id)?.contains(event.target as Node)) closeTaskActions(false);
}
document.addEventListener('pointerdown', dismissOutsideActions, true);
document.addEventListener('focusin', dismissOutsideActions);
document.addEventListener('visibilitychange', () => { baseline = false; if (!document.hidden) void track(refresh()); });
window.addEventListener('focus', () => { if (!document.hidden) void track(refresh()); });
document.documentElement.addEventListener('pointerenter', () => { pointerInside = true; });
document.documentElement.addEventListener('pointerleave', () => { pointerInside = false; renderTasks(); });
window.addEventListener('blur', () => { closeTaskActions(false); });
checklist.addEventListener('mouseup', e => {
  if (!window.getSelection()?.isCollapsed) return; // A drag can end in the gap between lists.
  const target = e.target as HTMLElement;
  if (target === checklist || target === ordinary || target === pinned || target.classList.contains('empty')) composer.focus();
});
function updateEditors(): void {
  for (const modal of layers) if (modal.kind === 'edit' || modal.kind === 'settings') modal.update?.();
}
function setClosing(value: boolean): void {
  closing = value;
  usage.sync();
  document.body.inert = value;
  checklist.inert = $('composer').inert = popupRoot.inert = notice.inert = value;
  composerEditor.readOnly = readonly || value; updateEditors();
}
let phoneReport: { shown: PhoneReport; draw(): void } | undefined;
function showPhoneReport(next: PhoneReport): void {
  if (phoneReport) {
    phoneReport.shown.tags.push(...next.tags);
    phoneReport.shown.added.push(...next.added);
    phoneReport.draw(); return;
  }
  const modal = layer('Received from phone', 'phone-report'), shown = next, body = el('div', undefined, 'phone-report scroll');
  modal.panel.append(body);
  const close = modal.close; modal.close = () => { phoneReport = undefined; close(); };
  const drop = <T>(list: T[], item: T) => { list.splice(list.indexOf(item), 1); draw(); };
  // A task still open is opened for editing; one completed or removed is in the archive.
  const row = (entry: { id: number; text: string }) => {
    const line = el('div', undefined, 'phone-row'), open = el('button', undefined, 'phone-task'); open.type = 'button';
    open.append(el('span', `#${entry.id}`, 'phone-note'), el('span', compactTitle(entry.text)));
    open.addEventListener('click', () => {
      const task = active?.notes.find(t => t.id === entry.id);
      // An editor opened before the report stays beneath it.
      if (layers.some(l => (l.kind === 'edit' || l.kind === 'review') && l.taskId === entry.id)) report(`Task #${entry.id} is open behind this report.`, 'information');
      else if (task) openReview(task, '.task-title'); else report(`Task #${entry.id} is not in the open list.`); });
    line.append(open);
    return line;
  };
  const section = (title: string, rows: HTMLElement[], attention = false) => {
    if (!rows.length) return;
    const part = el('section', undefined, attention ? 'phone-section attention' : 'phone-section'); part.append(el('h3', `${title} · ${rows.length}`), ...rows); body.append(part);
  };
  const card = (content: HTMLElement[], ...actions: HTMLElement[]) => { const box = el('div', undefined, 'phone-card'), main = el('div'); main.append(...content); box.append(main, ...actions); return box; };
  const draw = () => {
    body.replaceChildren();
    section('Needs attention', [
      ...shown.tags.map(name => {
        const line = el('div', undefined, 'phone-row'); line.append(el('span', name, 'phone-tag'), el('span', 'new tag from the phone, no folder', 'phone-note'));
        return card([line], button('folder', `Choose a folder for ${name}`, async () => {
          const chosen = await api.chooseFolder(); if (chosen === null) return;
          if (await call('tag_folder', { name, folder: chosen })) { drop(shown.tags, name); await refresh(); }
        }), button('close', `Keep ${name} without a folder`, () => drop(shown.tags, name)));
      }),
    ], true);
    section('Added from phone', shown.added.map(entry => row(entry)));
  };
  phoneReport = { shown, draw }; draw();
}
api.onNotice(text => report(text));
api.onJudge(live => {
  judgeLive?.(live);
  // While the judge writes, the strip only counts the seconds.
  if (!live) updateJudgeStrip(true);
  else if (!judgeRows?.some(({ run, state }) => run === live.run && state === 'judging')) { judgeRows = [live, ...judgeRows?.filter(({ run }) => run !== live.run) ?? []]; drawJudgeStrip(); }
});
api.onPhoneReceived((received, warning) => { if (warning) recoveryWarning(warning, true); if (received) showPhoneReport(received); void track(refresh()); });
api.onCloseRequested(() => {
  if (closing || closeRequested) return;
  closeRequested = true;
  // Pastes already accepted are stored and inserted before editors freeze and save.
  void Promise.all([...liveEditors].map(editor => editor.imagesSettled())).finally(() => { closeRequested = false; finishClosing(); });
});
function finishClosing(): void {
  if (closing) return;
  const focused = document.activeElement as HTMLElement | null;
  if (settingsForClose) void track(settingsForClose.drain());
  for (const flush of editFlushers) void track(flush());
  setClosing(true); clearTimeout(persistTimer);
  void (async () => {
    // Wait for user callbacks, not just their individual IPC calls. They may update drafts after the reply.
    while (pending.size) await Promise.allSettled([...pending]);
    // Read-only recovery may still contain newer, unsaved text. A failed save must block close.
    await persist({ recovery: draftSaveFailed }); await persistChain;
    sendPerf();
    if (!await api.finishClose([...(settingsForClose?.unsaved ?? [])])) {
      setClosing(false);
      if (focused?.isConnected) focused.focus();
    }
  })().catch(async e => {
    setClosing(false);
    let detail = message(e);
    try { await api.cancelClose(); } catch (error) { detail += `; could not cancel close: ${message(error)}`; }
    report(`Could not finish closing: ${detail}`);
    if (focused?.isConnected) focused.focus();
  });
}
async function init(): Promise<void> {
  composerEditor.readOnly = true;
  try { state = await api.loadState(); stateLoaded = true; if (state.warning) { readonly = true; report(`Read-only draft recovery: ${state.warning}`); } }
  catch (e) { readonly = true; report(`Read-only: local drafts could not be loaded: ${message(e)}. Existing state will not be overwritten.`); }
  const order = state.bulkActions?.order;
  if (order && !order.includes('link')) order.unshift('link');
  if (order && !order.includes('later')) order.splice(order.indexOf('edit') + 1, 0, 'later');
  applyIcons(document.documentElement, state.icons); collapsed = state.collapsed ?? false; placeToolbar(); checklist.hidden = collapsed; placeComposer();
  if (!readonly && !state.draft && state.composerStartAsMarkdown) setComposerDraft(newComposerDraft());
  else { composerEditor.setText(state.draft); composerEditor.view.dispatch({ selection: { anchor: state.draft.length } }); }
  composerEditor.readOnly = readonly;
  // Without a saved warning, the notice already says why the drafts could not be loaded.
  if (state.warning) recoveryWarning(state.warning); else showLock();
  fitWindow(); renderToolbar();
  void api.windowSettings().then(applyWindowSettings, () => undefined);
  void api.usageSettings().then(usage.configure, () => undefined);
  // A reloaded window may find the link on.
  void api.phoneLink().then(showPhoneStatus, () => undefined);
  // The first refresh can finish after the user has moved focus, for example into Settings: keep it there.
  await refresh(); if (!document.activeElement || document.activeElement === document.body) composerEditor.view.focus();
  // Removes images left unreferenced, for example by a crash before their task was saved.
  void pruneImages();
  void track(pruneTaskLaunch());
  setInterval(() => { if (!document.hidden && !closing) void track(tick()); }, 1000);
}
watchPage();
void track(init()).catch(e => report(message(e)));
