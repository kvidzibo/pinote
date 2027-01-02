// What the user opens and does, one app.log line each: docs/development.md, "Use log". Names are fixed, so no task content can get in.
import { BULK_ACTIONS, SETTINGS_TABS, TASK_ACTION_IDS } from './protocol.ts';

const USES = {
  /** The `kind` of a page, menu or dialog. */
  page: ['alert', 'alert-setup', 'archive', 'bulk', 'chain', 'command-picker', 'commands', 'file', 'judge-log', 'later', 'launch', 'launch-picker', 'launch-prompt',
    'phone-send', 'preset', 'resume', 'review', 'schedule', 'settings', 'tags', 'templates', 'usage'],
  settings: SETTINGS_TABS,
  /** `custom` is any custom action, because their IDs belong to the user's settings. */
  action: [...TASK_ACTION_IDS, 'unmark', 'reset', 'custom', 'mark', 'restore', 'undo', 'changes', 'answer', 'judge-once', 'resume-all', 'start-chain', ...BULK_ACTIONS.map(id => `bulk-${id}` as const)],
} as const;
export type Uses = { [Event in keyof typeof USES]: typeof USES[Event][number] };

/** The line for what the page sent, or nothing when a name is not one of ours. */
export function useLine(event: unknown, name: unknown): string | undefined {
  if (typeof event !== 'string' || !Object.hasOwn(USES, event)) return;
  return (USES[event as keyof Uses] as readonly unknown[]).includes(name) ? `Used ${event} ${name}` : undefined;
}
