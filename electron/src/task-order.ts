import type { Task } from './protocol.ts';

/** The checklist's order: tasks arrive oldest first. */
export const TASK_SORTS = ['oldest', 'newest', 'changed'] as const;
export type TaskSort = typeof TASK_SORTS[number];

const tagOrder = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });

/** A copy of these tasks, given oldest first, in the chosen order. */
export function sortTasks<T extends Pick<Task, 'id' | 'tag' | 'updated_at'>>(tasks: readonly T[], sort: TaskSort = 'oldest', byTag = false): T[] {
  const list = [...tasks];
  if (sort === 'newest') list.reverse();
  if (sort === 'changed') list.sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at) || b.id - a.id);
  // Sorting is stable: the chosen order stays within each tag.
  if (byTag) list.sort((a, b) => Number(!a.tag) - Number(!b.tag) || tagOrder.compare(a.tag ?? '', b.tag ?? ''));
  return list;
}
