import type { Snapshot, Task, TaskRun } from './protocol.ts';

/** The checklist's order: tasks arrive oldest first. */
export const TASK_SORTS = ['oldest', 'newest', 'changed'] as const;
export type TaskSort = typeof TASK_SORTS[number];

const tagOrder = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });

/** What the Archive is sorted by. */
export const ARCHIVE_SORTS = ['archived', 'created', 'title', 'tag', 'time', 'cost'] as const;
export type ArchiveSort = typeof ARCHIVE_SORTS[number];

/** A copy sorted by this key: numbers highest first, text A to Z, tasks without one last. Ties keep their order. */
function sortByKey<T>(tasks: readonly T[], key: (task: T) => number | string | null | undefined): T[] {
  return tasks.map(task => ({ task, key: key(task) })).sort(({ key: a }, { key: b }) => {
    const missing = Number(a == null) - Number(b == null);
    if (missing || a == null || b == null) return missing;
    return typeof a === 'number' && typeof b === 'number' ? b - a : tagOrder.compare(String(a), String(b));
  }).map(({ task }) => task);
}

export const agentTime = (run: Pick<TaskRun, 'worked' | 'running'>) => run.running.reduce((sum, started) => sum + Date.now() - started, run.worked);

/** Archived tasks, given latest archived first, in the chosen order. */
export function sortArchive<T extends Pick<Task, 'id' | 'text' | 'tag' | 'created_at'>>(tasks: T[], sort: ArchiveSort,
  { taskRuns, workerTimes, workerCosts }: Pick<Snapshot, 'taskRuns' | 'workerTimes' | 'workerCosts'>, title: (text: string) => string): T[] {
  if (sort === 'archived') return tasks;
  return sortByKey(tasks, ({ id, text, tag, created_at }) => {
    if (sort === 'created') return Date.parse(created_at);
    if (sort === 'title') return title(text);
    if (sort === 'tag') return tag;
    // As the rows show it: the agent's own work and an assigned agent's together.
    const run = taskRuns?.[id], worker = sort === 'time' ? workerTimes?.[id] : workerCosts?.[id];
    const own = sort === 'time' ? run && agentTime(run) : run?.usd;
    return own == null && worker == null ? null : (own ?? 0) + (worker ?? 0);
  });
}

/** A copy of these tasks, given oldest first, in the chosen order. */
export function sortTasks<T extends Pick<Task, 'id' | 'tag' | 'updated_at'>>(tasks: readonly T[], sort: TaskSort = 'oldest', byTag = false): T[] {
  const list = [...tasks];
  if (sort === 'newest') list.reverse();
  // Backend timestamps are fixed-width UTC strings. Date.parse would drop microseconds.
  if (sort === 'changed') list.sort((a, b) => a.updated_at === b.updated_at ? b.id - a.id : a.updated_at > b.updated_at ? -1 : 1);
  // Sorting is stable: the chosen order stays within each tag.
  if (byTag) list.sort(({ tag: a }, { tag: b }) => {
    if (a === b) return 0;
    if (!a || !b) return a ? -1 : 1;
    // Natural ordering can tie distinct tags such as Project1 and Project01.
    return tagOrder.compare(a, b) || (a < b ? -1 : 1);
  });
  return list;
}
