// Puts a Settings tab's unsaved changes on top of what another tab or program wrote: `from` is what the draft started from.
import type { FieldDefinition, FooterSettings, Watcher } from './protocol.ts';

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
/** `first`, with each name only `second` has after the one before it there, or last if it was last there. */
function mergeOrder(first: string[], second: string[]): string[] {
  const order = [...first];
  second.forEach((name, at) => {
    if (order.includes(name)) return;
    const last = !second.slice(at).some(other => first.includes(other));
    order.splice(last ? order.length : at ? order.indexOf(second[at - 1]) + 1 : 0, 0, name);
  });
  return order;
}
const reordered = (from: string[], draft: string[]) => !same(draft.filter(name => from.includes(name)), from.filter(name => draft.includes(name)));
/** `written` with the properties the draft changed. */
export function mergeEdits<T extends object>(from: T, draft: T, written: T): T {
  const merged = { ...written };
  for (const key of new Set([...Object.keys(from), ...Object.keys(draft)]) as Set<keyof T>) {
    if (same(draft[key], from[key])) continue;
    if (draft[key] === undefined) delete merged[key]; else merged[key] = draft[key];
  }
  return merged;
}
/** Items the draft added, changed or removed stay so, in its order if it reordered them, otherwise in the written one. */
function mergeList<T extends object>(from: T[], draft: T[], written: T[], id: (item: T) => string, merge: (from: T, draft: T, written: T) => T): T[] {
  const byId = (list: T[]) => new Map(list.map(item => [id(item), item])), before = byId(from), mine = byId(draft), theirs = byId(written);
  const own = [...mine.keys()], other = [...theirs.keys()];
  return (reordered([...before.keys()], own) ? mergeOrder(own, other) : mergeOrder(other, own)).flatMap(name => {
    const old = before.get(name), edited = mine.get(name), current = theirs.get(name);
    if (edited && current) return [merge(old ?? current, edited, current)];
    if (edited) return !old || !same(edited, old) ? [edited] : [];
    return old ? [] : [current!];
  });
}
/** The fields either showed or hid, in the draft's order if it reordered them, otherwise in the written one. */
export function mergeBar(from: FooterSettings, draft: FooterSettings, written: FooterSettings): string[] | null {
  // Removing a definition also takes it out of the bar, which is no choice about the bar.
  const saved = (footer: FooterSettings) => footer.fields.filter(field => field.saved).map(field => field.name);
  const kept = saved(draft), removed = saved(from).filter(name => !kept.includes(name));
  const unchanged = same(draft.bar, from.bar && from.bar.filter(name => !removed.includes(name)));
  if (!draft.bar && !unchanged || !written.bar && unchanged) return null;
  // Without a custom bar, Pi shows every saved field.
  const shown = (footer: FooterSettings) => footer.bar ?? saved(footer);
  const before = shown(from), mine = shown(draft), theirs = shown(written);
  return (draft.bar && reordered(before, mine) ? mergeOrder(mine, theirs) : mergeOrder(theirs, mine))
    .filter(name => !before.includes(name) || mine.includes(name) && theirs.includes(name));
}
export function mergeFooter(from: FooterSettings, draft: FooterSettings, written: FooterSettings): FooterSettings {
  // An edited preset that the file no longer defines is still listed there, as a suggestion: the edit keeps it added.
  const merge = (old: FieldDefinition, own: FieldDefinition, current: FieldDefinition) => own.saved && !current.saved && !same(own, old) ? own : mergeEdits(old, own, current);
  const fields = mergeList(from.fields, draft.fields, written.fields, field => field.name, merge);
  return { ...mergeEdits(from, draft, written), bar: mergeBar(from, draft, written), fields: [...fields.filter(field => field.saved), ...fields.filter(field => !field.saved)] };
}
/** Each event and field name is a choice of its own; `order` is how the events are listed. */
function mergeNames<T extends string>(from: T[], draft: T[], written: T[], order?: readonly T[]): T[] {
  if (same(from, draft)) return written;
  const names = [...written.filter(name => draft.includes(name) || !from.includes(name)), ...draft.filter(name => !from.includes(name) && !written.includes(name))];
  return order ? order.filter(name => names.includes(name)) : names;
}
export function mergeWatchers(from: Watcher[], draft: Watcher[], written: Watcher[], events: { app: readonly string[]; task: readonly string[]; field: readonly string[] }): Watcher[] {
  return mergeList(from, draft, written, watcher => watcher.id, (old, own, current) => ({ ...mergeEdits(old, own, current),
    appEvents: mergeNames(old.appEvents, own.appEvents, current.appEvents, events.app), taskEvents: mergeNames(old.taskEvents, own.taskEvents, current.taskEvents, events.task),
    fieldEvents: mergeNames(old.fieldEvents, own.fieldEvents, current.fieldEvents, events.field), fields: mergeNames(old.fields, own.fields, current.fields),
    params: mergeEdits(old.params, own.params, current.params) }));
}
