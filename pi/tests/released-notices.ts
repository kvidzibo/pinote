import type { FieldAutomation } from '../field-events.ts';

/** Notices as if the user had just released every current alert, for tests about alert identity rather than release. */
export function releasedNotices(automation: FieldAutomation, task: any, ...rest: [owner: string, receipts?: readonly string[], grouped?: boolean]) {
  const internals = automation as any;
  for (const { id } of internals.openNotices(task, () => true)) internals.db.prepare('INSERT OR REPLACE INTO fw_releases(task_id,id) VALUES (?,?)').run(task.id, id);
  return automation.notices(task, ...rest);
}
