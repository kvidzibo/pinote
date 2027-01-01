import type { SettingsTab } from './protocol.ts';

/** A setting marked in Settings until the user has seen it. */
export type NewSetting = {
  /** Saved once seen. A setting that changes again needs another id. */
  id: string;
  tab: SettingsTab; section: string;
  /** The name of its row or, for an item of a list, its `data-element`. */
  setting: string;
  /** For a setting that is not new: one line that says what changed. */
  changed?: string;
};
/** Entries can be removed once most users have seen them. A setting that only shows after another choice is covered by the one that reveals it. */
export const NEW_SETTINGS: readonly NewSetting[] = [
  { id: 'accept-closes-pi', tab: 'kitty', section: 'Sessions', setting: 'Accept closes Pi' },
  { id: 'watcher-alerts-judge', tab: 'kitty', section: 'Agent tasks', setting: 'Watcher alerts', changed: 'New choice: Judge decides. Its limits show once it is chosen.' },
  { id: 'judge-reason-length', tab: 'kitty', section: 'Agent tasks', setting: 'Reason length' },
  { id: 'judge-sends-back', tab: 'kitty', section: 'Agent tasks', setting: 'Send agent back' }, // Shows Accept suggested tasks, among others.
  { id: 'sort-in-progress', tab: 'window', section: 'Task list', setting: 'Sort tasks', changed: 'In-progress tasks now have their own order.' },
];
/** Marks the row of `entry` in `panel`, unless it is marked, and returns it. Without one, the result is null, or undefined while its section is not drawn. */
export function markSetting(panel: HTMLElement, { section, setting, changed }: NewSetting): HTMLElement | null | undefined {
  const name = CSS.escape(section), place = panel.querySelector(`section[aria-label="${name}"], [data-section="${name}"]`);
  if (place && !place.querySelector('.setting-row, [data-element]')) return undefined;
  const label = [...place?.querySelectorAll<HTMLElement>('.setting-row > label') ?? []].find(label => label.firstChild?.textContent === setting);
  const row = label?.parentElement ?? place?.querySelector<HTMLElement>(`[data-element="${CSS.escape(setting)}"]`) ?? null;
  if (!row || row.querySelector('.new-mark')) return row;
  const mark = document.createElement('span'); mark.className = 'check-count new-mark'; mark.textContent = changed ? 'Changed' : 'New';
  if (label) label.append(' ', mark); else row.querySelector('.action-name > :is(span, label)')?.after(mark);
  if (!changed) return row;
  const box = label ? row.lastElementChild! : row, hint = box.querySelector(':scope > p'), beside = !!label && box.firstElementChild!.matches('.switch') && hint;
  const line = document.createElement(beside ? 'span' : 'p'); line.className = 'tag-hint change-note'; line.textContent = changed;
  // The help of a switch stands beside it, and the line with it.
  if (beside) hint.prepend(line); else box.insertBefore(line, hint);
  return row;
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
