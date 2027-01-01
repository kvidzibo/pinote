/** Repeats in `list` a move of `id` made in another list, from `before` to `after`. Moved first or last there, it is
 * first or last here. Otherwise it only has to pass the same items: where it already stands beyond them, it stays. */
export function moveAlike<T extends string>(list: T[], id: T, before: readonly T[], after: readonly T[]): T[] {
  if (!list.includes(id) || before.join() === after.join()) return list;
  const rest = list.filter(item => item !== id), from = before.indexOf(id), to = after.indexOf(id);
  if (to === 0) return [id, ...rest];
  if (to === after.length - 1) return [...rest, id];
  const passed = (to > from ? before.slice(from + 1, to + 1) : before.slice(to, from)).map(item => rest.indexOf(item)).filter(index => index >= 0);
  let at = list.indexOf(id);
  if (passed.length) at = to > from ? Math.max(at, Math.max(...passed) + 1) : Math.min(at, ...passed);
  rest.splice(at, 0, id);
  return rest;
}
/** The fewest items that explain why `list` orders those it shares with `reference` differently. Where either of two
 * items could be the moved one, both count. */
export function strays<T extends string>(list: readonly T[], reference: readonly T[]): T[] {
  const mine = list.filter(id => reference.includes(id)), at = mine.map(id => reference.indexOf(id));
  // The longest run in reference order through each item: those outside every longest run have moved.
  const up: number[] = [], down: number[] = [];
  at.forEach((value, i) => { up[i] = 1 + Math.max(0, ...up.filter((_, k) => at[k] < value)); });
  for (let i = at.length - 1; i >= 0; i--) down[i] = 1 + Math.max(0, ...at.flatMap((value, k) => k > i && value > at[i] ? [down[k]] : []));
  const longest = Math.max(0, ...up), kept = (i: number) => up[i] + down[i] - 1 === longest;
  return mine.filter((_, i) => !kept(i) || up.some((size, k) => k !== i && size === up[i] && kept(k)));
}
/** `all` with `id` moved to where it stands in `shown`, a part of `all` in which it alone has moved: beside the item it
 * passed last. The items `shown` leaves out keep their places among the others. */
export function moveBeside<T extends string>(all: readonly T[], shown: readonly T[], id: T): T[] {
  const from = all.filter(item => shown.includes(item)).indexOf(id), to = shown.indexOf(id), rest = all.filter(item => item !== id);
  if (from < 0 || from === to) return [...all];
  rest.splice(to > from ? rest.indexOf(shown[to - 1]) + 1 : rest.indexOf(shown[to + 1]), 0, id);
  return rest;
}
