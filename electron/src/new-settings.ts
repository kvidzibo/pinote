// Which settings are new or changed since the user last saw them. The build lists all settings: see settings-list.mjs.
import type { SettingsTab } from './protocol.ts';

/** `section` is given where a tab has the name twice, and for an `item` of a list. `changed`, `was` and `first` are of setting-notes.ts. */
export type ListedSetting = { id: string; tab: SettingsTab; section?: string; name?: string; item?: string; choices?: string[]; changed?: string; was?: string; first?: true };
/** A setting to mark. `seen` is saved once the user has seen it. */
export type FreshSetting = ListedSetting & { mark: 'New' | 'Changed'; line?: string; seen: string[] };

const choiceId = (id: string, choice: string) => `${id} > ${choice}`, changeId = (id: string, line: string) => `${id}: ${line}`;
/** What there is to see of a setting: itself, each choice and what changed. */
const parts = ({ id, choices = [], changed }: ListedSetting) => [id, ...choices.map(choice => choiceId(id, choice)), ...changed ? [changeId(id, changed)] : []];
export const allSeen = (list: readonly ListedSetting[]): string[] => list.flatMap(parts);
/** What of the list the user has seen, by the saved ids. Without any, they come from a version that marked no settings. */
export function seenBefore(list: readonly ListedSetting[], saved?: readonly string[]): string[] {
  if (!saved) return list.filter(({ first }) => !first).flatMap(one => parts({ ...one, changed: undefined }));
  const seen = new Set(saved);
  for (const { id, was } of list) if (was) for (const old of saved) if (old === was || [' > ', ': '].some(mark => old.startsWith(was + mark))) seen.add(id + old.slice(was.length));
  return allSeen(list).filter(id => seen.has(id));
}
export function freshSettings(list: readonly ListedSetting[], saved: readonly string[]): FreshSetting[] {
  const known = new Set(saved);
  return list.flatMap((one): FreshSetting[] => {
    const { id, choices = [], changed } = one, seen = parts(one).filter(part => !known.has(part));
    if (!seen.length) return [];
    if (changed && seen.includes(changeId(id, changed))) return [{ ...one, seen, mark: 'Changed', line: changed }];
    if (seen.includes(id)) return [{ ...one, seen, mark: 'New' }];
    const added = choices.filter(choice => seen.includes(choiceId(id, choice)));
    return [{ ...one, seen, mark: 'Changed', line: `New choice${added.length > 1 ? 's' : ''}: ${added.join(', ')}.` }];
  });
}

const PLACES = 'section, [data-section]', placeName = (place?: Element | null) => place?.getAttribute('data-section') ?? place?.getAttribute('aria-label') ?? undefined;
/** Where a setting is in the panel of its tab. It counts unless it only shows after another choice, which covers it. */
export type SettingPlace = { row?: HTMLElement; section?: string; counts: boolean };
/** Finds the row of a setting and marks it, unless it is marked. */
export function markSetting(panel: HTMLElement, { section, name, item, mark, line }: FreshSetting): SettingPlace {
  const place = section === undefined ? panel : [...panel.querySelectorAll(PLACES)].find(one => placeName(one) === section);
  // A list is drawn when its section opens.
  if (place && !place.querySelector('.setting-row, [data-element]')) return { section, counts: true };
  const label = name === undefined ? undefined : [...place?.querySelectorAll<HTMLElement>('.setting-row > label') ?? []].find(label => label.firstChild?.textContent === name);
  const row = label?.parentElement ?? (item === undefined ? undefined : place?.querySelector<HTMLElement>(`[data-element="${CSS.escape(item)}"]`));
  // Such as a setting of another tag or kind of field.
  if (!row) return { section, counts: true };
  const home = row.closest(PLACES);
  let counts = true; for (let at: HTMLElement | null = row; at && at !== home && at !== panel; at = at.parentElement) if (at.hidden) counts = false;
  if (!row.querySelector('.new-mark')) {
    const pill = document.createElement('span'); pill.className = 'check-count new-mark'; pill.textContent = mark;
    if (label) label.append(' ', pill); else row.querySelector('.action-name > :is(span, label)')?.after(pill);
    if (line) explain(row, label ? row.lastElementChild! : row, line);
  }
  return { row, section: placeName(home), counts };
}
function explain(row: HTMLElement, box: Element, text: string): void {
  const hint = box.querySelector(':scope > p'), beside = box !== row && box.firstElementChild!.matches('.switch') && hint;
  const line = document.createElement(beside ? 'span' : 'p'); line.className = 'tag-hint change-note'; line.textContent = text;
  // The help of a switch stands beside it, and the line with it.
  if (beside) hint.prepend(line); else box.insertBefore(line, hint);
}
/** Whether the name and control of a marked row are in sight: not scrolled away, and under no footer, dialog or other page. */
export function settingInSight(row: HTMLElement): boolean {
  const name = row.querySelector<HTMLElement>(':scope > label, :scope > .action-name')!;
  const control = name instanceof HTMLLabelElement ? name.control ?? row.querySelector(`#${CSS.escape(name.htmlFor)}`) : row.lastElementChild;
  return [name, control].every((node, index) => {
    const box = node?.getBoundingClientRect();
    if (!box?.width || !box.height) return index > 0; // Such as a list that is still empty.
    return node!.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
  });
}
