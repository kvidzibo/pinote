import { appendFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { LocalStore } from './extension/local-store.ts';
import { FieldAutomation, prDisplay, type PublishReview, type SendMode, type SendOptions } from './field-events.ts';
import { parsePullRequests } from './pull-requests.js';
import { discoverFieldWatchers, parseFieldWatchers, validateWatcherExecutable, watcherEntries, type FieldWatcher } from './field-watchers.ts';
import { defaultFieldInstructions, footerCatalog, parseAutostart, parseFooterConfig, parseKittyOneTaskPerTab, parseStartPriority, parseTaskAdditions, parseTaskCompletion, parseTaskContextUpdates, parseWatcherPrompt, readConfigDocument, WATCHER_PROMPT } from './footer-config.ts';
import { parseAgentPermissions } from './agent-permissions.ts';
import { fieldType } from './field-values.ts';
import { getAgentDir } from './config-path.js';
import { countRepeats } from './failure-cause.ts';

/** The settings file shared with Pi, which the desktop's settings tabs read and write. */
export const settingsPath = () => join(getAgentDir(), 'pi-note.json');

/** Run the field-watcher scheduler for as long as the hosting process (the desktop) lives.
 * Pi sessions only read the results it saves. Failure details go to watchers.log beside the
 * watcher state, where Pi points to them; no task text, values or tokens are logged. */
export async function startFieldWatchers(options: { log?: (event: string) => void; publishReview?: PublishReview } = {}) {
  let logPath = '', changes = '';
  const record = (line: string) => {
    try { appendFileSync(logPath, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 }); }
    catch { options.log?.('watcher log write failed'); }
  };
  // A broken scheduler fails the same way on every retry.
  const failures = countRepeats((line) => { options.log?.(line); record(line); });
  const automation = await FieldAutomation.open({
    publishReview: options.publishReview,
    // Pi sessions watch this file, not the database: lease renewals must not refresh them.
    decided: (line) => { options.log?.(`watcher alerts: ${line}`); record(`watcher alerts: ${line}`); },
    changed: () => { if (changes) try { writeFileSync(changes, `${Date.now()}\n`, { mode: 0o600 }); } catch { options.log?.('watcher change marker write failed'); } },
    log: (failure) => {
      if ('operation' in failure) { failures.log(`field automation check failed; will retry ${JSON.stringify(failure)}`); return; }
      options.log?.('watcher check failed');
      record(`watcher check failed ${JSON.stringify(failure)}`);
    },
  });
  logPath = join(dirname(automation.path), 'watchers.log'); changes = automation.changes;
  if (automation.journal !== 'wal') { const line = `watcher state is in use; still journal=${automation.journal}, so writes are slower`; options.log?.(line); record(line); }
  automation.start();
  return {
    logPath,
    close: async () => { try { await automation.close(); } finally { failures.close(); } },
    /** Alerts the task list shows, and whether a running Pi can receive each. An agent still in its turn may be fixing
     * the problem already, so its task's alerts wait until the turn ends, unless the alert session has them. */
    alerts() {
      const alerts = automation.alerts(), ids = alerts.map(({ taskId }) => taskId);
      const open = LocalStore.openTasks(automation.database, ids), working = LocalStore.workingTasks(automation.database, ids);
      return alerts.filter(({ taskId, session }) => !working?.has(taskId) || session && session.state !== 'unsolved')
        .map((alert) => ({ ...alert, open: open.has(alert.taskId), agentBusy: !!working?.has(alert.taskId) }));
    },
    wake: (id: number, ids: string[], follow?: boolean) => automation.wake(id, ids, follow),
    alertQueue: automation.queue,
    refreshSessions: () => automation.changed(),
    sendToSession: (id: number, ids: string[], mode?: SendMode, options?: SendOptions) => automation.sendToSession(id, ids, mode, options),
    handOver: (id: number) => automation.handOver(id),
    compareConflicts: (ids: string[], auto: boolean) => automation.compareConflicts(ids, auto),
    dueConflicts: (automatic: (id: number) => boolean) => automation.dueConflicts(automatic),
    takeOut: (id: number) => automation.takeOut(id),
    linkedPRs: (id: number, fields: Record<string, string | string[]>) => automation.linkedPRs({ id, agent_notes: fields }),
    prStates: (tasks: { id: number; agent_notes: Record<string, string> }[]) => automation.prStates(tasks),
    recheckPRs: (id: number) => automation.recheckPRs(id),
    fixUnchecked: (id: number) => automation.fixUnchecked(id),
    reviewPRs(id: number, prs: string) {
      const urls = new Set(parsePullRequests(prs).map(({ url }) => url));
      if (!urls.size) return [];
      // Keep field text exact for matching the stored jobs, even though display URLs are canonicalized.
      const statuses = automation.statuses({ id, agent_notes: { PRs: prs } });
      return [...urls].map((url) => ({ url, ...prDisplay(statuses, url) }));
    },
  };
}

/** The desktop's Watchers settings. An unsaved bundled script is hidden when a saved entry is a copy of it (same
 * file name and parameter file): entries saved by Pi point at the package's own copy of that watcher. */
export function watcherSettings() {
  const { raw, value } = readConfigDocument();
  const saved = new Set(parseFieldWatchers(value).map((entry) => entry.path));
  const all = discoverFieldWatchers(value);
  const copy = (a: FieldWatcher, b: FieldWatcher) => basename(a.path) === basename(b.path) && a.declared === b.declared;
  const watchers = all.filter((watcher) => saved.has(watcher.path) || !all.some((other) => saved.has(other.path) && copy(other, watcher)))
    .map(({ config, declared, ...watcher }) => watcher);
  let fieldNames: string[] = [];
  try {
    fieldNames = footerCatalog(parseFooterConfig(value)).map((field) => field.name);
  } catch { /* Invalid footer settings: no suggestions. */ }
  return { raw, watchers, fieldNames };
}
export { saveFieldWatchers as saveWatcherSettings } from './footer-config.ts';
/** The desktop's Kitty settings, shared with Pi's settings. */
export function kittySettings() {
  const { raw, value } = readConfigDocument();
  return { raw, oneTaskPerTab: parseKittyOneTaskPerTab(value), onTaskComplete: parseTaskCompletion(value),
    taskContextUpdates: parseTaskContextUpdates(value), agentPermissions: parseAgentPermissions(value), ...parseAutostart(value), startPriority: parseStartPriority(value), taskAdditions: parseTaskAdditions(value), watcherPrompt: parseWatcherPrompt(value), watcherPromptDefault: WATCHER_PROMPT };
}
export { saveKittySettings } from './footer-config.ts';
/** The desktop's Fields settings: every definition (saved ones, then unsaved presets) with its effective values, and the footer layout.
 * `saved` is false for a preset that pi-note.json does not define yet. */
export function fieldSettings() {
  const { raw, value } = readConfigDocument();
  const config = parseFooterConfig(value), { fields: _fields, bar, ...layout } = config;
  const saved = new Set((config.fields ?? []).map((field) => field.name === 'PR' ? 'PRs' : field.name));
  const fields = footerCatalog(config).map(({ preset: _preset, ...field }) => ({ ...field, type: fieldType(field),
    instructions: field.instructions ?? defaultFieldInstructions(field.name), saved: saved.has(field.name) }));
  // Without a field list, Pi shows the fields a task's own Bar value names; saving must not end that by accident.
  return { raw, footer: { ...layout, bar: bar ?? null, fields, fieldsDefined: config.fields != null } };
}
export { saveFooterSettings as saveFieldSettings } from './footer-config.ts';
/** What saving these entries will trust, for the desktop's confirmation: enabled scripts and the shared values they are given. */
export function watcherSaveSummary(input: unknown): string[] {
  const { entries, shared } = watcherEntries(input);
  return [...entries.filter((entry) => entry.enabled).map((entry) => entry.path),
    ...Object.entries(shared).flatMap(([key, value]) => Array.isArray(value) ? value.map((row) => `${key}: ${JSON.stringify(row)}`) : [])];
}
/** A script chosen in the desktop but not saved yet, with the defaults its parameter file declares. */
export function describeWatcher(path: string) {
  validateWatcherExecutable(path);
  const { config, declared, ...watcher } = discoverFieldWatchers({ fieldWatchers: [{ path, enabled: false }] })[0];
  return watcher;
}
