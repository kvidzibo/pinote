/** What the build cannot read from the code about a setting, by its id: its tab and name, as in `kitty/Watcher alerts`.
 * New settings and new choices of a button group need no entry. */
export const SETTING_NOTES: Record<string, {
  /** One line that says what changed. Another line marks the setting again. */
  changed?: string;
  /** Its id before it was renamed or moved, which keeps it from showing as new. */
  was?: string;
  /** Came with the version that started to mark settings, so users of an older one have not seen it. */
  first?: true;
}> = {
  'actions/Tasks/#status': { changed: 'Its icons moved to the new Status tab, where you also set names, texts, colours and when each shows.' },
  'actions/Tasks/#judge': { changed: 'A crossed-out gavel now marks tasks that will not be judged. Click it for one check. Its icon can be changed here.' },
  'actions/Status/#statuses': { changed: 'Click sets where a click on each status goes. New status: Needs you, when the judge leaves a task to you, which was Your turn before. Its click now goes to the Pi session with the question.' },
  'kitty/Accept closes Pi': { first: true },
  'kitty/Watcher alerts': { changed: 'New choice: Judge decides. Its limits show once it is chosen.' },
  'kitty/Judge model': { changed: 'The judge settings moved here from Agent tasks, with Cache lifetime.' },
  'kitty/Show judge status': { changed: 'This line now has the watcher alerts, too, unless the editor is at the top.' },
  'kitty/Reason length': { first: true },
  'kitty/When finished': { changed: 'Done and Accept now also create the ticked follow-up tasks the judge suggests. Done can start the next chain step, too: that setting shows once it is chosen. A task with a report to read always waits for you.' },
  'kitty/Send agent back': { first: true },
  'kitty/Start tasks': { first: true }, 'kitty/Mark tasks Done': { first: true }, 'kitty/Remove tasks': { first: true },
  'window/Sort tasks': { changed: 'In-progress tasks now have their own order. By status was Your turn first, and follows the order of Actions → Status.' },
  'usage/Usage limit': { was: 'window/Usage limit', changed: 'Moved here from Window. It shows once a provider above is on.' },
  'usage/Usage limit shows': { was: 'window/Usage limit shows', changed: 'Active agents now counts only those not idle. Minutes counted no longer decides who is active.' },
};
