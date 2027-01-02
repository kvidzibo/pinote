# Electron desktop frontend

[Quickstart](../README.md) · [CLI and data](usage.md) · [Electron](electron.md) · [Development](development.md)

Electron is Pinote's desktop frontend on the Node backend. Only Linux/X11/i3 is a
validation target; [macOS](#macos-experimental) support is experimental.

## Install and launch from a checkout

Requires Node.js **22.19.0+**, npm, and on Linux Electron's desktop runtime
libraries, including GTK 3 (`libgtk-3`). From the repository root:

```sh
npm --prefix electron ci --ignore-scripts
npm --prefix electron run setup
npm --prefix electron start
```

`setup` installs the locked backend and `pi/` watcher build dependencies, builds
the backend bundles, and downloads the locked Electron 45 binary. `start`
rebuilds before launching. Installation does not change desktop login startup, i3
rules, or user configuration. [Development checks](development.md#electron-frontend)
are not required to launch.

Runtime environment:

- `node` is found in absolute `PATH` directories, or set `PINOTE_NODE` to a
  **trusted absolute Node executable**. Relative `PATH` entries are ignored and
  unsupported Node versions fail at startup.
- `PINOTE_BRIDGE_COMMAND` is a trusted absolute bridge executable override for
  diagnostics and tests. It must support protocol 1 and be version 0.65.0 or newer.
- `HOME` must be absolute; `HOME`, `XDG_STATE_HOME` and `XDG_CONFIG_HOME` must not
  contain `..`.

The window is a compact, always-on-top utility window, which i3 floats without
additional rules. Native development `WM_CLASS` can be `electron` despite the
requested `--class=pinote-electron`; do not rely on it as window identity.

### macOS (experimental)

Start Pinote from a terminal with the commands above, so `PATH` contains `node`.
Dunst notifications are unavailable; the desktop window shows the reminders. CI
runs only a [basic macOS check](development.md#macos), with Start in Kitty
checked against a Kitty stand-in, not real Kitty.

## Field watchers

Electron runs [field watchers](../pi/FIELD_EVENTS.md) for exactly as long as the
desktop is open. They start once the window has loaded, so their alerts can appear
just after the task list. Tasks changed while it is closed are picked up on the next start.
Pi sessions read watcher results from the shared watcher state. An alert, such as a
PR conflict, marks the task instead of waking its agent (needs pi-note 0.135.0+).

- **Environment:** watchers use the desktop's, including any tokens they need and
  `PINOTE_NOTE_COMMAND` (default: the `note` alias on `PATH`; it must use the desktop's database).
- **Logs:** start and stop lines go to the desktop's `app.log`. Beside the watcher
  state, `watchers.log` records failed checks and [`github-requests.log`](../pi/FIELD_EVENTS.md#github-pr)
  records each GitHub PR lookup. If watchers cannot start, the desktop stays usable.
  Unexpected desktop errors and phone link, task chain, watcher startup and watcher
  scheduler failures name their cause without the error's message, which can hold
  task text: usually its class, codes and file positions. An identical failure is
  logged once, then as an hourly count. Errors that stop the desktop from starting
  are logged with their message.
- **Settings → Watchers** adds a script, chooses the app, task and field events it
  listens for, names its fields, fills in the
  [parameters it declares](../pi/FIELD_EVENTS.md#watcher-settings), and sets its
  time limit and cooldown under **Limits**. The **startup** app event runs a
  watcher once per desktop start. Up to four watchers run at once.
- **Saving** asks for confirmation, naming each enabled script and Forgejo
  instance, and applies to the next check.
- **Bundled watchers:** **Worktree cleanup** removes a completed task's clean Git
  worktrees (the `Worktrees` field). **Run command** runs a configured command at
  startup and after task completions, merging completions held by its cooldown
  into one run.
- Pi's `/pinote` settings can also enable watchers. Each side lists its own
  copies as **Bundled**; the desktop hides one when a saved entry is a copy of it
  and runs whichever executable path is saved.

Version requirements: task events need Pinote CLI 0.27.0+ (otherwise they are skipped
and field watchers keep running); non-default settings need pi-note 0.48.0+ in
Pi; app events, time limits and cooldowns need pi-note 0.53.0+.

Upgrading from older versions:

- A standalone `pinote.service` is no longer used: stop and disable it, and
  remove any leftover `pinote.service.d/90-node-backend.conf` drop-in.
- Entries saved by Electron 0.14 point at copies inside the application. They keep
  running and are listed as **Custom**; after switching entries, still failing
  checks can alert once more.

### Alert session

One separate Pi session, in a Kitty tab named **Pinote alerts** by default, can fix watcher
alerts of any task in progress, on its own and usually cheaper model. It needs
pi-note 0.144.0+ in Pi.

- **Send one:** select the task's **Your turn** [status](#who-is-next), then **Send to alert session**. The first
  time, Pinote asks for the model. **Send all** in the line above the task editor
  sends every waiting alert.
- **Without asking:** under **Settings → Pi → Agent tasks → Watcher alerts**, **Alert session**
  sends it new ones too. **Judge decides** picks [the cheaper agent](#judge-decides) for each.
- **Conflicts that overlap:** when merging one PR would put another in conflict again,
  Pinote sends the oldest only, unless you choose the agent for one alert. The others wait until it is
  merged: they are **Waiting**, and the tooltip says **Waits for PR #12 to merge**.
  They no longer wait if that PR is closed, not fixed or needs your answer. To fix one
  sooner, select the status and choose an agent. This needs the tag folder to be a clone of
  the repository; otherwise all conflicts with the same branch wait for each other.
- **Follow it:** alerts queue and are handled one at a time. The task's status is **Working**, **Waiting** while
  queued, or **Your turn** for a question and an alert it did not fix. The task's page shows the
  question. The line above the task editor sums this up, and opens the Kitty tab. With a judge model it is part of the
  [judge's line](#judge), unless the editor is at the top. A custom Kitty tab
  bar can show the queue too, from the
  [`pinote_alerts` variable](../pi/README.md#kitty) (pi-note 0.152.0+).
- **Answer it** in Kitty. The queue waits for your answer. The status goes there.
- **Take an alert back:** open the alert from its status, or from the line above the editor, and choose the task's own agent, or take it out of the queue.
  Stop the session in Kitty first if it is working on that alert.
- **Close the tab** to stop it: its unfinished alerts, and conflicts held behind them,
  wait for you. Only a new alert opens the session again, or a merge that a held
  conflict waited for once the fix was done. Without you, each alert is sent once, and
  a task at most 3 times a day (**Tries a day**).
- The queue runs on while Pinote is closed, but fixes are checked, and new alerts
  found, only while it is open.
- The session starts in your home folder and gets each task's folder, text and
  fields. Its cost is not added to the tasks' [agent cost](#agent-time-cost-and-summary).
- It handles each alert without the conversation about earlier ones. If it worked on
  the same task before, it is told how that ended (pi-note 0.151.0+).

#### Judge decides

An agent whose prompt cache still counts fixes its own PR for less than one that starts over, and
agents of different repositories can work at the same time. For tasks with [Judge](#judge) on,
**Watcher alerts → Judge decides** therefore picks the agent for each alert, by rules and without asking a model:

1. It waits while the task's agent works, also for a background job, and if you typed or sent
   something in its session after it stopped.
2. A conflict that overlaps with one already sent waits until that PR is merged. The session
   whose cache ends first goes first, if it may be woken. The others follow, oldest conflict first.
   The agent is picked when its turn comes.
3. The task's own agent gets the alert if its session is smaller than **Own agent up to** and was used
   within **Cache lifetime**. A closed session is resumed in the background.
4. Otherwise the alert session gets it. So it does when the own session cannot be resumed, or does
   not take the alert within five minutes.
5. It is left to you, as **Your turn**, if the own agent stopped and a later check finds the same
   problem on the same commit, or after **Tries a day**.

It needs a judge model, **Judge** on in Settings and an alert session model. Alerts of other tasks are only marked. The task's status shows
who has an alert, and choosing an agent for one alert skips these rules. The reasons are in the
[judge log](#judge-log) and, with sizes and times, in the desktop's `app.log`.

## Controls

Each row shows the task's first line as its title. Hover over it to see the list
right under it, up to a blank line or heading. Without at least two items there, you
see the whole text. **+N** counts the characters
below the title, excluding leading and trailing whitespace. Counts of 1,000 or
more use **k** (for example, **+2.1k** for 2,120). Hover over the count to see
the exact number. Click a task's play icon to start it. It becomes a grey ring
with a dot, which means only that the task is started. Point at the ring, or
focus it with the keyboard, to see a checkmark; click it to complete the task, or
to accept one the judge [found finished](#when-everything-is-merged).
Click the text, or press **Enter** on it, to open the task's [page](#task-page),
whoever wrote it. Dragging selects and copies text,
and **Ctrl/Cmd+click** selects the task.
The toolbar's **Menu** button holds **Select tasks…**, **Find tasks…**,
**Filter by tag…**, **Later and reminders**, [Archive](#archive) (grouped by day, with a search, a time range and
**Duplicate task without its fields**, which adds a new task with the same text and
tag, keeping its launch options; an external backend needs 0.96.0+),
[Command history](#command-history), [Judge log](#judge-log), [Usage](#usage),
**Collapse checklist**, the phone connection, draft recovery and **Quit Pinote**.

- **Task order:** **Settings → Window → Task list** sorts not-started and in-progress
  tasks separately. Both offer **Oldest first** (default), **Newest first** and **Last
  changed first**, which counts edits, tag changes, starts, due reminders and agent
  updates. An order saved before they were separate applies to both. **In progress** adds:
  - **By status** (**Your turn first** before): in the order of [your statuses](#your-own-statuses), as shipped
    **Your turn**, **Needs you**, **Review**, **Judging**, **Judge · waiting**, **Waiting**, **Working**, in each the latest first, then the rest by last change.
  - **Last started first:** agent updates do not move a task. An external backend needs
    Pinote 0.128.0+.

  Pinned tasks are sorted like the not-started ones. **Group by tag** comes before the chosen
  order: tags A to Z in every list, tasks without a tag last. Linked tasks stay together.
  Later, Archive and other clients keep their own order.
- **Find tasks:** **Ctrl+F** or **Menu → Find tasks…** puts a search field in
  place of the toolbar's new-task items; windows at least 700 px wide keep the
  new-task tag beside it. The list keeps the tasks whose text or
  tag holds the typed text, within the tag filter, and marks the match in each
  title. When only the text below the title matches, the matching line is shown
  under it. The field counts the rows shown, including the last completed step
  of a [chain](#task-chains). **↓** or **Enter** moves to the first one, on a
  completed step to its **Actions** button;
  **Escape** or the field's close button brings the list back. The search is
  not kept across restarts, and a fitted window keeps its height while it is open.
  Without a match, **Search the archive** opens the [Archive](#archive) with the same search. While Find is open,
  **Archive** in the toolbar and the menu does too.
- **Menus** for tags, templates, launch options, reminders and alerts open directly above or
  below the control you clicked, on the side with more room, and scroll when they
  don't fit. Menus of a task open beside its row, at the right edge. With less than
  200 px of room, as in a collapsed window, they open in the middle of the window, as do
  dialogs opened from a menu.
- **Escape** closes what is open: a page, menu, search or selection. With
  nothing open it hides a notice, then clears the new-task tag; of several
  tags it first keeps one. It never quits;
  use **Menu → Quit Pinote** or close the window. **Ctrl+W**, **Ctrl+Q** and
  **Ctrl+R** do nothing (on macOS the usual app shortcuts apply).
- **Keyboard focus** stays in the row after an action changes the task: on
  **Complete** after Start, and on **Undo** after Complete.
- **Undo:** a task completed, marked as failed (red) or deleted from its row stays
  about five seconds with an **Undo** button, then leaves. **Ctrl+Z** takes
  back the latest one, except in a text field with text or an open dialog; the empty new-task editor, which has the focus
  after you complete a task from its page, lets it through. Undo restores the task from the archive and starts it
  again if it was in progress. Tasks changed elsewhere or through Multi-select leave without it. Multi-select
  asks first, and says how many follow-up tasks completing also creates and how many Pi sessions it closes.
- **Collapsed**, the window is as tall as the editor and toolbar; a dialog
  or page opened from the toolbar makes room for itself. The toolbar then always has the
  button to expand it again.
- While a filter hides tasks, a bar above the list names it, counts the hidden
  tasks and offers **Show all**. With most tags on, it names the others:
  **All except infra · 2 hidden**.

The cog beside it opens **Settings** with a sidebar in three groups:
**Tags**, **Templates**, **Fields** and **Actions** for tasks,
**Editor**, **Window**, **Usage** and **Data** for the app, and **Pi**, **Watchers**
and **Phone** for what Pinote connects to. In narrow windows the sidebar
shows icons with tooltips instead of names. Scroll the sidebar or focus a
tab and use ↑ / ↓ to switch sections. Home and End go to the first and
last tabs. Settings reopens on the tab used last.

After an update, tabs count the settings that are new or changed, and those
settings are marked **New** or **Changed**, with a line that says what changed.
A setting counts until it has been in sight for a second in the focused window;
its mark stays until Settings closes. On a first install nothing is marked.

- Every tab ends in the same footer: what state its changes are in on the left,
  **Discard** and **Save** on the right when the tab has them.
- With **Autosave** (Settings → Editor, on by default) a tab saves a change after
  a 650 ms pause, or at once for a switch or choice, and shows no Save button.
  A value that cannot be saved, such as an empty Kitty tab name or an incomplete
  fixed window size, is kept, explained and saved once valid; a failed save is
  shown and tried again on the next change.
- With Autosave off, each tab saves with its **Save** button or **Ctrl+S** (from
  anywhere on the page, including the tab strip) and the page stays open.
  **Discard** returns the tab to what is saved. Unsaved changes survive
  switching tabs; a dot marks their tab.
- The footer shows whether the tab has unsaved changes and why a value cannot
  be saved; a save that failed is reported. When **Fields**, **Watchers** or
  **Pi** cannot be loaded, it says why and offers **Try again**. In **Pi**, each
  wrong value is outlined and a dot marks its section. In a read-only window every footer
  says so, and **Fields** and **Watchers** cannot be edited.
- When `pi-note.json` changed elsewhere, such as in Pi, **Fields**, **Pi** and
  **Watchers** refuse to save over it. **Reload and keep my edit** in the footer
  reads the file again and puts your unsaved changes on top; everything you did
  not change comes from the file. **Discard** shows the file as it is now.
- **Watchers** always saves with its button, after a confirmation: enabled
  watchers are trusted code.
- **Tags**, **Data** and **Phone** apply each change at once, as their footer
  says. Only a tag name being typed waits for **Rename** or **Enter**: the tab is
  marked unsaved, and leaving Settings or that tag asks before dropping the name.
  The **Phone** switch is not a saved setting: it is off whenever Pinote
  starts.
- The back arrow or **Escape** returns to the tasks. Autosave saves pending
  changes first, also when Pinote quits. If any Settings changes remain unsaved,
  you can cancel to keep editing or discard them. Tabs save one after another,
  including saves requested with **Ctrl+S** or a Save button, so tabs sharing
  `pi-note.json` never refuse each other's save as stale.
- **Data** sets the **Export** folder (see [Export](#export)), saved when chosen
  or cleared. **Backups** shares its folder and policy with [pinote backup](usage.md#desktop-backups).
  The icons in the folder field open, choose or reset it.
  **Back up now** creates a protected manual copy. The refresh icon updates the
  count, size and oldest/latest times. Auto backup and cleanup are independent
  and both default to off. Changes save immediately. A daily or weekly count
  outside 1 to 365 is explained as you type and stays unsaved; leaving Settings
  asks before dropping it. A backup folder that cannot be read shows no count.
  **Clean up…** previews
  the saved retention policy. You can edit the daily and weekly counts even
  when automatic cleanup is off. In that mode, only confirming a manual
  cleanup removes copies.
  The rest is read-only: where `notes.db`, `pi-note.json` and the
  backend's `app.log` are and their sizes, task counts by state, stored images,
  attached Markdown files and history events. Icons copy the database path or show a file in its folder;
  the refresh icon beside **Database** reads them again.

### Composer and editor

- **Enter** adds a task; **Shift+Enter** inserts a newline. The field clears at once
  for the next task. If the task cannot be added, its text returns above
  anything typed since.
- The editor and its toolbar stay usable on every page (a task, an attached file, Settings, Archive, Later, Usage,
  Command history and Judge log) and while you select tasks. Adding from a page keeps it open and shows **Added** with the
  task's number until you type. In a window up to 360 px high, a page covers the editor too.
- **F6** moves between the page and the editor, and **Tab** goes on from one to the other. Closing
  a page while you type leaves the caret in the editor. A page opened over another returns to it with **Back**;
  **Collapse** and **Find** return to the tasks.
- Both style Markdown **source** live (headings, bold, italic, code); markers
  stay visible and stored text is never rewritten by styling.
- The first newline after a plain single-line task turns it into `# Task`
  followed by `- `. Newlines after headings and bullets continue `- `. After a
  line ending with `:` the newline drops trailing spaces and starts a bullet:
  one level deeper under a bullet, at the same indent under plain text; headings
  and fenced code are unchanged. An empty nested bullet steps out one level; an
  empty top-level bullet ends the list.
- **Tab** indents a `-` bullet by two spaces. **Backspace** at the start of its
  text removes one level, then the bullet prefix. On a heading line below the
  first, Tab adds a level instead, up to `######`, wherever the caret is.
  **Shift+Tab**, or Tab on any other line, moves focus.
- **#** typed at the start of a line, before its `-` bullet at any indent, or
  anywhere in an empty bullet turns the line into a heading and removes the
  bullet. The heading takes the level of the nearest heading above, or `##`
  without one. **#** typed in a heading's marker adds a level, up to `######`;
  **Backspace** after the marker removes a level, then the `## ` marker. **-**
  typed in a heading without text turns it into a `- ` bullet. The first line
  is the title and keeps ordinary typing, as do fenced code and text that
  already starts with `#`.
- **Settings → Editor → Slash behavior** controls where typing `/` starts a
  command in new and existing tasks. On the first line (the title) and in
  fenced code, `/` stays literal in both modes.
  - **Current line** (default): in or immediately after a leading Markdown
    marker below the title, `/` replaces the indentation, bullet, checkbox,
    numbering, quote or heading marker and keeps the text that follows.
    After ordinary text, `/` stays literal.
  - **Last line**: below the title, `/` jumps to column one of the last
    body line if it’s blank or contains only a `-` or heading marker.
    Otherwise it adds a new line below the text. Further slashes in a command
    or an HTTP(S) address stay literal. If the task ends inside an unclosed
    code fence, `/` stays at the cursor instead of jumping into code.
- Type `/` at the start of a line outside fenced code to see Pi prompt
  templates, last used first and the rest by name. Saving a task with a new
  command line counts as use. A template’s `argument-hint` is shown beside its
  name, and after a chosen command until you type an argument; it is never part
  of the task. In the composer and task editor, the time beside
  each command shows when it last ran on a selected tag. `~` marks a queued
  or estimated run that may not have happened; `—` means no run was recorded.
  Hover over a time for the date and tag. Keep typing to narrow the list.
  Use **↑/↓** and **Tab** or click to insert a command like `/go`, or press
  **Esc** to dismiss. In the composer,
  **Enter** accepts the highlighted suggestion. Press **Enter** again to add
  the task. In the task editor, **Enter** still inserts a newline. Choosing a
  name never runs Pi.
  Suggestions come from the personal Pi agent directory (`~/.pi/agent` or
  `PI_CODING_AGENT_DIR`): `prompts/*.md` and files or directories listed in
  `settings.json` → `prompts`. Only direct Markdown files are scanned, not
  subdirectories, project or package prompts, skills or extension commands.
- **Settings → Editor → Start as Markdown** (default off) starts new drafts
  with `# `. **Editor at top** (default off) shows the new-task editor and toolbar
  above the tasks, with in-progress tasks directly below them, and the window keeps
  its top edge when its height changes. **Autosave** (default on) applies to Settings and the task editor at
  once, including ones already open; turning it on saves their pending changes.
- **Settings → Editor → Input corner and toolbar** arranges the toolbar under the new-task editor
  and the items at the editor's top right corner,
  with a live preview for each Enter mode. Drag an item or press **↑** / **↓** on its handle to
  reorder it: top to bottom is left to right. In the toolbar, items after **Flexible space**
  sit at the right edge. The launch command, model and thinking level and presets
  can be in either place; the launch values start in the corner. **Show** keeps an item **Always**, only while
  Enter adds and starts (green), only while Enter just adds (blue), or **Hidden**;
  **Settings** always stays. **Style** lets you choose **Icon only** for the new-task tag,
  **Template**, all three launch pickers, presets and the filter. By default, new-task
  controls and **Recent tags** are on the left and **Usage**, **Filter**, **Menu** and
  **Settings** on the right. **Move window** and
  **Row items** are hidden, as are the buttons for **Menu** entries, which stay in **Menu** when shown. A
  hidden tag picker keeps its value for new tasks. Drag the empty space
  between the two groups to move the window. Customized toolbars stay as they were: a launch
  picker shown there stays in the toolbar and leaves the corner. **Recent tags** is added
  before their **Flexible space**. The reset button
  beside the heading restores the default, after a confirmation. Presets
  keep their settings and move to the end of the corner. The layout is saved on this device.
- **Recent tags** offers up to five tags in the toolbar's free space, in the order of the
  tag list and without the ones already picked. Click one to pick only that tag and go on
  typing. The free space decides how many show, and the gaps between them still move the
  window. Their places don't change while the pointer is over them, and Find hides them.
- **Row items** opens switches above the toolbar for the items of
  **Settings → Actions**, fields and action buttons included; only the task text has none. Each one shows or hides
  that item at once, for every task state that had it. An item shown again returns
  to its place in the row. An item never shown before appears in every state that
  supports it. The line above names the switch and says when no listed task has the
  item or the window is too narrow for it. Right-click the toolbar button to switch
  the last item again. **Escape** or the same button closes the switches. The gear opens
  **Settings → Actions** for the order and separate task states.
- **Template**, beside the new-task tag (an icon only in narrow windows), lists
  saved templates; searching and the keyboard work as in the tag list. Picking
  one fills the composer and puts the cursor at the end of its first line. An
  empty draft (or only `#`) is replaced at once; other text asks before
  replacing. Nothing is added until you press **Enter**.
  With one new-task tag selected, a template shows how long ago you last added a
  task with that tag and the template's exact title; its tooltip has the date.
  This comes from task history, so typing the same title counts too, while
  tasks created by agents don't. Renaming the tag or changing the template's
  title starts over.
- **Launch options** opens from the arrow beside the cat, a right-click on the cat,
  or the summary in the editor's top right corner. Hide or move the arrow with
  **Launch options** in **Settings → Editor**; it still appears while toolbar
  presets don't fit, and takes the color of a hidden preset in use. **Default** sets the command,
  model and thinking level for every Start in Kitty, except for options set
  [on its tag](#launch-options-for-a-tag) or [on the task](#launch-options-for-one-task). Adding a task normally leaves
  those fields linked to Default. Hover over the summary or focus it to see what
  the next task will get, including full model names and a preview of a custom prompt.
  The summary starts with what **Enter** does: **↵** and the cat adds and starts the task,
  **↵** and a plus only adds it. A preset in use
  follows as **Next only** or **On**; narrow windows shorten those words before its name.
- **Start command** (terminal icon) searches the same personal Pi prompts as
  typing `/`. Or choose **Prompt…**, type a message and click **Use prompt**
  (Ctrl+Enter). On each fresh Start in Kitty, Pi sends it to the model instead
  of leaving it in the editor. The selection stays on this device across restarts, even if
  you hide the picker. Right-click or choose **None** to clear it; right-click
  the cleared picker to restore its last selection.
  Named commands appear in order of last successful use, with their template’s
  `argument-hint` beside them for reference: a command chosen here starts without
  arguments. Choosing, clearing or
  restoring a command or prompt never changes the model or thinking level.
- **Launch model** (CPU) and **Launch thinking** (brain) also persist. Right-click
  to clear or restore just that field. **Pi default** leaves the model to Pi.
  **Model default** leaves thinking to the model; **off** explicitly requests no
  thinking. Pi limits the level to what the model supports. The compact model
  name omits the provider and `claude-`. The list comes from `pi --list-models`
  in your home folder; project-only providers may not appear.
- **Judge**, the **cat** and **presets** have three states. Each click, **Enter** or **Space** on the
  button moves to the next one, in the toolbar and in **Launch options**:
  - **Off**: plain.
  - **Next only**: blue with a small **1**. It covers one add, with all its tasks when several tags are
    picked. A failed add gives it back with the text; a restart clears it.
  - **On**: green. It stays across adds and restarts until you turn it off.
- **Judge** (gavel) turns on the [judge](#judge) for new tasks; it is off by default. **On** counts
  for every task without its own choice, **Next only** is saved on the next task and beats a preset with
  Judge off. Right-click the button to choose the judge model, or
  a task's own switch to follow Default again.
- All model pickers, including **Summary**, **Judge** and **Alert session**, show recently
  selected models first. Picking a model recalls its last thinking level. With
  no history, the level stays as shown. Changing Thinking updates that memory
  without moving the model up or changing another picker's current setting.
  **Use default** inherits without changing memory. Press **Esc** or **Enter**
  in an empty search to keep the current selection.
- **Presets** override any combination of the four fields. Use **New preset**
  in Launch options or **Settings → Editor**. Right-click a preset or use the
  pencil to edit it. A preset copies just its overrides to each new task. Later
  edits or removal don't change those tasks. To see which preset a task matches, turn on
  [**Preset**](#launch-options-for-one-task).
  - One preset can be **On** while another is **Next only**: the next task gets the latter, then the
    first continues. Turning on a second preset replaces the first.
  - **Start in Kitty** in the preset is **Default**, which follows the cat, or **On**: then Enter
    adds and starts the task while the preset is in use, also with the cat off. It acts only when you add
    the task and is not saved on it. Presets and the cat don't switch each other.
  - In narrow windows the
    arrow shows the number of additional toolbar presets in Launch options.
- **Enter adds and starts in Kitty** (cat icon) switches what **Enter** does in the
  new-task editor. When the editor is
  green, Enter adds the draft with its tag,
  then runs [Start in Kitty](#start-in-kitty) on it. The task shows with the tasks in
  progress at once. If you cancel the folder chooser or it does not start, it moves to the
  tasks not started. Clicking the button never submits the draft.
  Double-click blank space in the editor to turn it on or off;
  double-clicking text still selects the word. The button is unavailable
  when Start in Kitty is limited to
  other tags; Enter then only adds, also with a preset that starts tasks. Right-clicking the button
  always opens **Launch options**.
  Off or On is also in **Settings → Pi → Enter adds and starts**, where it works with the button hidden.
- **Settings → Templates** adds, edits (with Autosave, or the save button or
  **Ctrl+S**) and deletes templates. Write a template like a task: the first line
  is the title and, without the Markdown heading marker, the template name
  (unique, up to 64 characters). **Enter** starts a list after the title and
  continues it after each item. The whole template can be up to 32768 characters.
  The menu's **New template…** and **Manage templates…** open it,
  and right-clicking a template opens it there. Templates are saved with
  Electron's working state; deleting one leaves tasks created from it.
- With Autosave the editor **saves after a 650 ms typing pause** and shows
  only a failed or paused save in the footer. **Ctrl+Enter** saves and stops editing, from the text or an agent
  field. An entry typed in a list's new-entry row is added first by **Ctrl+Enter**,
  **Ctrl+S**, **Save**, **Escape** and quitting; one that is refused (a repeat, too
  long) keeps its reason and stops the save (quitting drops it), and without Autosave
  **Escape** then keeps the editor open too. **Escape** dismisses
  the editor while the pending save finishes; closing the app also drains pending
  edits.
- Autosaves update the task immediately, but **history and watchers** see only
  net changes to text and agent fields after 30 seconds of inactivity, every
  five minutes during continuous editing, or on **Ctrl+S**, close or quit.
  Undoing back to the last checkpoint creates no event. Intermediate autosaves
  are not recoverable versions. A tag, state, CLI or agent change first records
  pending edits to that task. After an interruption, the desktop recovers
  unpublished saves on refresh once they are five minutes old.
- With Autosave off, the footer shows unsaved changes and a save under way, and nothing once saved. Text, tag (even a new one), launch option and agent-field changes wait for the footer's
  **Save** button, **Ctrl+S** or **Ctrl+Enter** (saves and closes). From the
  request until that save has settled (it first waits for images still being
  stored), text, fields and tag are read-only, so it writes exactly what was
  submitted; **Escape** then lets it finish. Otherwise **Escape** asks before
  discarding unsaved changes. Quitting writes nothing new: the changes stay a
  private draft for **Menu → Recover edit drafts…**.
- The header **tag button** chooses, creates or clears a tag, and **Launch options**
  beside it sets [the task's own launch options](#launch-options-for-one-task); with
  Autosave either change saves immediately. **Undo** (**Ctrl+Z**) reverts text edits in the open
  editor, not tag or launch option changes.
- **Menu → Select tasks…** or **Ctrl/Cmd+click** a task title to select tasks.
  Click rows to toggle, **Shift+click** for a range, or use the top checkbox
  for all tasks in the filtered list (including in-progress tasks).
  A search stays until the selection ends, and the bar shows it beside the count.
  **Link tasks…** closes it, as a chain needs other tasks too.
  **Move to Later** puts the selection in **Later → No date** without opening
  the reminder picker. **Undo** brings the whole batch back.
  **Link** joins two or more tasks in a [chain](#task-chains).
  **Edit** opens a bulk editor. Changing a value checks its row; uncheck it to leave
  that field alone. Checking an empty mixed text or list field clears it on
  Apply. **Add field**
  adds a text field by name, not a shared definition. Lists replace all entries,
  one per line. **Apply** is explicit even with Autosave. Writes stop at the
  first failure; already saved changes, including a tag saved before fields,
  are kept. **Escape** cancels the editor, then exits selection.
- **Agent fields**, below the text, lists the task's saved handoff fields plus
  those configured under **Settings → Fields**. A text field is one Markdown value;
  a list is one entry per row, added with **Enter** or **+** (pasting several
  lines adds several). A unique list refuses repeats.
  Edits save like the text; clearing a
  value or removing every entry removes the field. Your own edit does not mark
  the task as an unread agent update.
- **Settings → Fields** edits the field definitions shared with Pi
  (`pi-note.json`): name, [type](../pi/README.md#field-types), **Agent instructions**, **Icon**, label, format, footer width, link,
  order and **Visible in Pi**, which shows the field in Pi's bottom bar.
  Agents maintain every field with instructions; leave them empty for a field only
  you set. Presets not in use (**PRs**, **Worktrees**) are listed under
  **Suggested, not added**; **Add** turns one on.
  **+** names a new field; the box beside it searches the list. Drag a field's
  handle, or press **↑** / **↓** on it, to change the order. The format's chips insert its placeholders.
  In **PRs**, use `#<number> <diff>` to show the PR watcher's added and deleted
  line counts in Pi's footer. The task's page shows available counts
  automatically.
  **Show in task list** adds a movable, read-only value to the task row, skipping
  empty fields. It applies to every task state; **Settings → Actions** can show or
  hide the field in one. Hover to see the field name and full value.
  **Show icon** includes the field's icon by default; clear **Small size** to use normal text.
  For **PRs** it shows how many linked PRs pass their checks or are merged, such as
  `1/2`, with a pull request icon unless you choose another or clear **Show icon**. Red
  means a PR failed its checks or has a conflict, otherwise amber means one is pending or a draft,
  grey one was not checked or is unavailable, green all pass and blue all are merged.
  Closed PRs do not count; when all are closed, it says **closed**. Hover for each PR's
  state. It needs an enabled PR [watcher](#field-watchers). The Archive shows the links instead.
  A green dot means agents maintain the field. Choice and checkbox fields saved
  by earlier versions become text and keep their task values.
  Saved commands and prompts that name a formerly disabled field with
  `{field:Name}` now get its task values; remove the placeholder if unwanted. The
  icon, one of the shipped icons below, shows before the field name in the
  task editor, previews and these settings; with none
  only the name shows.
  **Footer layout** opens that tab of **Settings → Pi**. Removing a field asks
  first, as its agent instructions are deleted. Task values are kept when a
  definition changes or is removed; a value saved as text becomes a list the
  next time it is edited. Removing a saved preset brings back its
  default.
- **Empty text** is never saved. The editor says so, and autosave continues once
  you type new text.
- **Failed saves** pause autosave and offer an explicit retry; unknown outcomes
  need the [recovery acknowledgement](#shared-tasks-separate-ui-state-and-recovery)
  first. If another client changed the task, the editor becomes read-only: stop
  editing and choose **Recover draft…**, or use **Menu → Recover edit drafts…**, to
  copy or discard your text, then edit the task again. Recovered drafts never autosave merely because they are opened.
  Closing an editor with unsaved changes shows where to recover them.

### Images

Paste (**Ctrl+V**) or drop an image into the composer or editor. It is saved at
once and shown on its own line; the text keeps a short
`![image](pinote:sha256-…)` reference, which is what the CLI, Dunst and Pi show.

- **Conversion:** PNG, BMP and WebP become lossless WebP (quality 90 only if
  lossless exceeds 4 MiB). JPEG becomes WebP at quality 85, dropping camera and
  GPS metadata. Sides over 2560 px are scaled down. GIFs are kept as they are (up
  to 2560 px). Stored images are limited to 4 MiB.
- **Editing:** the picture behaves as one character: **Backspace** or **Delete**
  removes it and **Undo** restores it while the editor stays open.
- **Failures:** a new task whose image could not be stored stays in the editor when you
  press **Enter**, or returns there above anything typed since. Paste the image again, or press **Enter** once more to add the task without it.
- **While an image is stored**, you can press **Enter** and go on: the task is added once its image is ready. What you
  type meanwhile is for the next task, like the tags, presets and **Next only** choices you pick. A changed default, such
  as the model, counts for both.
- **Deletion:** an image is deleted from the database when no task, draft or
  template uses it. Archived tasks keep their images; task history does not, so older text may
  show **Image unavailable**.
- **Viewing:** click a picture in a preview or expanded archive row, or
  double-click it in an editor. **Settings → Window → Open images in** chooses
  **Image window** (default, full size scaled to the screen), **This window**, or
  **System viewer** (a temporary copy, removed when Pinote quits). A click or
  **Escape** closes Pinote's own views. Pictures inside links open the link.

### Attached Markdown files

Files attached with [`pinote add --file`](usage.md) are links in the task text.
Click one in a preview to read it here as rendered Markdown; it cannot be edited.
Only web and mail links in it open, and its images are not loaded. Like images, a
file is kept while a task, draft or template links it.

### Export

**Export to Markdown…** in a task's actions saves that task as a Markdown file;
the same button in the task editor exports the text as edited, saved or not.

- The save dialog starts in **Settings → Data → Export** folder, or your
  Documents folder when none is set, and suggests `<id>-<first line>.md`.
- The file holds YAML front matter (`id`, `tag` unless untagged, `state`,
  `created`, `updated`), then the task text unchanged. Agent fields are not exported.
- Pictures and attached Markdown files are written to a `<file name>.assets` folder beside the file and
  linked by relative path. One that was deleted keeps its
  `pinote:sha256-…` reference. An existing file there is reused when it is
  the same and never replaced; the dialog asks before replacing the
  Markdown file.
- Export works in a read-only window too.

### Agent tasks

Agents can [add tasks and report on them](usage.md#agent-created-tasks).

- A grey robot marks a task an agent created. Its [page](#task-page) shows the creator session and the
  related task number when known. Tasks a Pi agent adds stay unstarted and unselected.
- Agent summaries display as Markdown when Markdown preview is enabled. A row that does not fit its
  table is shown as text below it.
- The page colours each saved PR link like Pi’s bottom bar: green for passing,
  amber for pending, red for failed checks or conflicts, blue for merged and
  neutral for closed or unavailable. The enabled PR watcher supplies added and
  deleted line counts (for example, `+128 −43`); stale or missing checks show
  no counts.
- Tasks can no longer be assigned to agents. With backend 0.136.0+, one that still was is an
  ordinary task.

### Task actions

- Right-click task text or its status, use its Actions button, or press **Shift+F10** or the
  **Menu** key to open an inline toolbar under the task: first editing (**Edit**, **Tag**,
  **Later or reminder…**, **Pin to top**), then running (**Start/Reset**, **Complete**, **Start in Kitty…**,
  **Go to Kitty tab**, **Launch options…**), then **Copy note**, **Duplicate task** and **Export**, your
  [custom actions](#custom-actions), and in red **Delete**, or **Mark as failed** on a task
  in progress. Both move the task to the [Archive](#archive). Each
  action shows its icon and name, whatever its **Style** in the row, and they wrap in a narrow window. **Start** and **Open task** are left out
  while the row shows them. A menu order you changed stays as it was. Navigate
  with arrow keys or **Home/End**, activate with **Enter/Space**, and dismiss
  with the Actions button, **Escape**, **Tab** or a click outside.
- **Go to Kitty tab** (in-progress tasks) brings the Kitty tab of the running Pi
  that has the task selected to the front. It needs Kitty remote control, and
  Pinote 0.106.0+ if you use an external backend. On macOS, it can go to a task
  with the same ID from another Pinote database.
  While a running Pi has the task open, the top of its page has this button too (Pinote 0.129.0+ with an external backend).
- **Copy note** puts the task text on the clipboard. **Duplicate task** creates
  a new, unstarted task with the saved text, tag, fields, pictures and launch options. It has
  its own history and no reminders or Pi sessions. Older action menus get
  **Duplicate task** after **Copy note**. If you use an external backend,
  duplication requires Pinote 0.42.0+.
- **Pin to top** keeps a task above all others, started or not, with a pin in its
  row; click the pin, or choose **Unpin from top**, to release it. With many tasks,
  the pinned ones scroll on their own. Pinning a [linked task](#task-chains) pins its whole
  chain. The tag filter and Find still apply. Electron saves pins in
  `electron/state.json`, not in the task, and forgets them once the task is
  completed, archived or scheduled. **Settings → Window → Pinned tasks**
  puts them directly above the other tasks (default) or at the top of the window,
  with the empty space below them. It changes nothing when the list fills the
  window or with **Editor at top**.
- Right-click **Start in Kitty…**, in the row or the task's actions, to choose
  [launch options](#launch-options-for-one-task) before it starts.
- Right-click any other row action (except **Open task**): on an unstarted task it marks
  the task for deletion, on an in-progress task it resets progress, and on a
  marked task it deletes the task, which stays in the [Archive](#archive).
- While the pointer is inside the window, rows keep their order and section even
  after a state change. With **Group by tag** or a sort order other than **Oldest
  first** in its list, a new task joins where it belongs. A task added with Start in Kitty
  joins the tasks in progress, and leaves them if that start fails. Completed, archived and filtered-out tasks still
  disappear, the first two after their [Undo](#controls) row. Pinning a task, or
  changing the filter, search or task order, restores the usual order.
- **Settings → Actions** configures the row and the action menu of
  **Not started**, **In progress** and
  **Marked for deletion** tasks. It opens on **All states**: each edit changes
  that one setting in every state that supports it and keeps their other
  differences. Choose a state, by its name or its row, to edit only that one.
  - In **All states**, a dash in a checkbox or **Mixed** in a list means the
    states differ; the text beside it names them. Checking a box with a dash turns the
    setting on everywhere. **Not for Marked** and similar notes name states
    that do not support the action.
  - A move in **All states** makes the action pass the same neighbours in the
    other states, so it can move several places in a state with another order. Moving it back
    restores each state's order. A dot marks actions whose menu order differs;
    hover over the handle for the positions. **Cancel deletion mark** is
    reordered in the menu of **Marked** only.
  - Windows up to 680 pixels high, or with a narrow page, show one row
    preview. **Show other states** adds the rest.
  - **Row items** lists what a row can show, in the order of the row. Drag an item in the
    preview or focus it and press **←/→**, or use its handle in the list with **↑/↓**: both
    change the same order. The preview wraps in a narrow window, and its buttons run nothing. In
    **All states**, a dot marks items whose place differs between the states.
  - **Show** shows or hides an item, also by a click on its name. A hidden item keeps its place. Only the
    **Task text** always shows. New layouts hide **Preset**, **Task ID** and fields without
    **Show in task list**.
  - **Style** is **Text only**, **Icon + text** or **Icon only**, for every item and button except
    the **Task text**, per state. Whatever a style leaves out stays in the tooltip. A button's text is its
    name; the menu always shows the icon and the name. A field without an icon of its own uses
    the list icon, and **PRs** the pull request icon. Click a field's icon to open it in **Fields**.
  - **Preset** shows a task's [launch preset](#launch-options-for-one-task) by its icon, or by the
    preset's name or the model and thinking level. Click it for **Launch options**.
    **Marked** rows never show it.
  - **Task ID** is the task's number, such as `#1706`. On an in-progress task,
    clicking it runs **Go to Kitty tab**.
  - **In-progress count** is the amber number of started tasks with the tag. The tag's tooltip has it too.
  - **Status** says [who is next](#who-is-next): you, Pinote or an agent. **Not started** rows have none.
    Its icon here opens the **Status** tab, where you set [what each status is called and looks like](#your-own-statuses).
  - **Slash command** shows the command when the last line of a task
    starts with one, such as `/review src/main.ts`, also during multi-select. Hover for the full line. Long
    arguments are cut short. Windows up to 420 px
    wide show only the icon. This does not affect which commands run.
  - **Reason** is a small line below the title of an in-progress task that says [why it waits for you](#who-is-next).
    It has no place to move and no style. It is left out in windows narrower than 560 px, and where the text of the
    status shows `{reason}`. It starts on, also in saved layouts.
  - **Agent origin** is the robot of a task an agent created. With it and **Status** hidden you can still click the task
    title to open its review.
  - **Body character count** is the **+N** of a task with more than a title.
  - **Judge** shows a gavel for tasks that [will be judged](#judge), until their agent stops, and a crossed-out one for
    tasks that will not. Click that one for [one check](#one-check).
    **Marked** rows never show it. The task page shows it too, and the verdict.
  - **Actions button** opens the action menu.
  - Layouts saved by older versions keep their look: every item starts where it stood. **Status** takes the
    place and style of **Your turn** or **Agent status**, whichever showed first, and starts on. So does **Judge**, and a slash command set to **Name only** becomes **Icon + text**.
  - Titles of started tasks begin in one column: what one of them shows before its title, such as the status, **PRs**
    or the gavel, keeps its place in the others. What none shows takes no space. Marked tasks share the
    columns where their layout has the same order, and otherwise only the place of the title. In a narrow
    window, what has to go before the titles goes from all of these rows. Only a title that still has no room
    begins earlier.
  - The list under it is the menu's order: drag an action or press **↑/↓**
    on its handle. **Row** shows the action as a row button, **Menu** in the
    action menu.
    On narrow task rows, text shortens first, then the text beside icons goes, then the preset, and then excess buttons move under
    **Actions**. The character count, slash command and number are hidden before the
    first button moves. The pin of a pinned task goes last.
  - Actions with an active state also offer **Always**, **If active** or
    **If not active** while **Row** is checked. **Launch options** is active when
    the task has its own options, **Open task** when it has an unread agent
    update, **Later or reminder** when it has a reminder, **Link tasks** when
    it is linked, **Pin to top** when it is pinned (its default), and a background custom
    action while its command runs.
    The preview always shows these icons, and the menu is not affected.
  - **Apply to all states…**, shown while one state is chosen, copies its
    whole layout to the others. Each keeps its own first button where the selected state
    shows its own (**Start**, **Complete**, **Cancel deletion mark**), and
    the actions only it has. When the selected state shows the other state's
    first button too, the two change places.
- **Settings → Actions → Multi-select** controls the selection toolbar across
  all task states. Check actions to show them, choose their **Style**, and drag them in the preview or by
  a handle, or press **←/→** or **↑/↓** there, to change their order. The preview runs nothing. Select all, the count
  and Cancel stay fixed. **Restore default actions for Multi-select…** shows
  **Link**, **Edit**, **Move to Later** and **Send to Phone**. **Complete** and **Delete** ask for
  confirmation before changing the selected tasks; Delete marks started ones as failed. Changes stop at the first
  failure; earlier changes are kept.
- A save applies all task states and the selection toolbar; without Autosave, leaving Settings
  without saving discards changes. **Restore default actions…** resets only
  the chosen state, **Restore default actions for all states…** every one. Both ask first.
  Editing settings never runs an action. These preferences affect Electron only.
- **Later or reminder… → Move to Later** hides the task from the Electron checklist,
  including Find, tag counts and the in-progress section. **Menu → Later and reminders** opens as a
  page in place of the task list; **Back to tasks** or Escape returns to it. Its **No date** tab
  lists these tasks regardless of the tag filter. Use the return arrow to bring one
  back, or the bell to set a reminder. The brief **Undo** after a move also brings it back.
  Electron saves the choice in `electron/state.json`, not in the task. The task keeps
  its progress, tag and fields and stays visible to the CLI and Pi. Scheduling,
  completing or archiving it elsewhere also takes it out of **No date**, even
  if it is restored before Electron next opens.
- **Menu → Later and reminders → Scheduled** shows dated reminders.
  Changing a reminder to **No date** cancels its timer. To schedule a task, choose
  **Later or reminder…** and use the local date-time picker with quick times (**+1 h**,
  **Today 18:00** until then, **Tomorrow 09:00** and the next **Mon 09:00**). It opens
  on tomorrow 09:00, or on the time of an existing reminder. The button names the
  time it sets and is off for a past one. Skipped or repeated
  daylight-saving times are rejected; choose another time or use `pinote schedule`
  with an explicit offset. See [scheduled reminders](usage.md#scheduled-reminders).

### Icons

- In **Settings → Editor → Input corner and toolbar** and in every part of **Settings → Actions**, click the
  icon beside an item to choose another: a shipped one, or your own SVG or PNG file of up to 256 KiB.
  **Default icon**, first in the list, brings the shipped one back.
- An item with more than one icon shows the others after its name, such as **Reset progress** after
  **Start** or **Expand** after **Collapse**. Hover over an icon to see what it is for.
- An icon applies to every task state, and wherever that item is shown. The toolbar, row, selection
  toolbar and Archive each keep their own.
- A [status](#your-own-statuses) has its icon in **Settings → Actions → Status**.
- Status badges, the judge's marks and the slash command take only the shape of an icon and keep
  their colours, so a file for them needs a transparent background.
- The icon of a preset or [custom action](#custom-actions) belongs to it: the icon of a custom action,
  or of **Start in Kitty…**, opens its editor. Field icons are chosen in **Fields**.
- Items without a button around their icon do not show that icon anywhere else, such as **Usage**, which draws a gauge.
- **Restore default layout…** and **Restore default actions…** for the Archive, Multi-select or all states also
  restore their icons.

### Custom actions

A custom action runs your own command for a task. It appears in the task row
and the action menu like the built-in actions, per task state, in the order
you set.

- **Settings → Actions → Custom action** adds one; the pencil beside a
  custom action edits it. The editor opens on the same page: beside the lists
  in a window at least 760 pixels wide, in their place in a narrower one. Up
  to 32 can be saved. A deleted action leaves every row and menu.
- **Duplicate** in the editor opens the saved action as a new one named
  “… copy”, ticked for the same rows; it is saved and confirmed like any
  other. **Ctrl+S** in the editor saves the action.
- **Start in Kitty…** is a shipped action of the same kind, edited with the
  pencil beside it: the command `pi` in a Kitty tab, with the task
  started first and handed over. Change its arguments to pass other task values to Pi, or a fallback such as `{field:Model|sonnet}`. It keeps its place in every row and
  menu and cannot be deleted. Once edited it counts as one of the 32, and
  **Reset Start in Kitty to default…** in its editor restores it, as does
  saving it with the shipped values.
- **Name** is the tooltip and accessible name. For **Icon**, search the shipped
  icons (many from [Lucide](https://lucide.dev)) by name, e.g. `north star` or
  `open book`. You can also choose your own SVG (UTF-8) or PNG file of at most
  256 KiB. It is copied into `electron/action-icons` beside the database. A PNG
  keeps its own colours.
- **Command** is an argument list, one argument per line, at most 64 and 2000
  characters together. The first is the program. Each line is kept as written,
  spaces included; empty lines are skipped. Control and invisible formatting
  characters other than a tab are refused. It runs without a shell, so
  quotes, `$` and `;` are plain text; run `sh` with `-c` yourself when you
  want one. A first line with spaces, such as `npm test`, would be looked for
  as one program of that name: the editor warns and offers to split it into
  one argument per line, keeping each placeholder whole.
- **Preview** shows the command with its placeholders filled in for an open
  task the action is shown on, one whose tag has a folder when there is one,
  and the folder it would run in. Nothing runs, and the task is shown as it
  is: `{state}` is not yet `in_progress` for **Start the task first**. For a task whose tag has no
  folder, a command that names `{folder}` is not shown: the folder is asked
  for when it runs. **Test run** runs
  the saved action for that task without starting the task first; it is
  available once the action is saved and unchanged.
- **Only for tags** limits the action to tasks with one of the chosen tags:
  other tasks have it neither in their row nor in their menu. With no tag
  chosen it is shown on every task. A renamed tag is not followed.
- **Show in row** adds the action to, or removes it from, the row of each task
  state when it is saved, like the **Row** checkbox of that state, which it
  follows until changed. **All states** sets them together. The action's rows are saved with it,
  also without Autosave.
- The command runs in the task folder: the folder of the task's tag. When the
  tag has none, Pinote asks for a folder, as for **Start in Kitty…**.
- **Run in**:
  - **Kitty tab** opens a tab like **Start in Kitty…**, with the same tab
    name. A command that fails keeps its tab open until you press **Enter**.
    A program named without a folder is looked for in the absolute folders of
    Pinote's `PATH` before the tab opens, not on the `PATH` of a running
    Kitty; one that is not found starts nothing.
  - **Background** runs unseen. Its button shows a spinner until the command
    ends. A command that cannot start or exits with a non-zero status shows a
    notice with the status and the end of its error output (of its standard
    output when there is none). Closing Pinote asks the background commands
    still running, and the processes they started, to end (`SIGTERM`).
- **Start the task first** marks an unstarted task in progress before the
  command runs, as **Start in Kitty…** does. When preparing the command,
  Pinote checks that the task still has the revision saved by Start and
  the original tag and folder. A mismatch skips the command and handoff
  without undoing Start. Later edits don't redirect or cancel a prepared command.
- **Pass PINOTE_LAUNCH_TASK** hands the task to the command in that
  environment variable, for commands that start Pi: Pi then selects the task
  and drafts a prompt or starts a turn according to the autostart settings.
- **Draft prompt** fills Pi's editor without sending a message when the action
  hands off a task and Pi does not autostart. It takes the placeholders below
  and up to 4000 characters. Empty uses the draft in **Settings → Pi**.

Placeholders expand inside an argument, which always stays one argument,
whatever the value holds:

| Placeholder | Value |
| --- | --- |
| `{id}` | Task number |
| `{tag}` | Tag name; empty for an untagged task |
| `{title}` | First line of the task, without a Markdown heading marker |
| `{text}` | The whole task text |
| `{folder}` | The folder the command runs in |
| `{state}` | `active` or `in_progress`; after **Start the task first**, `in_progress` |
| `{field:Name}` | The task's value for the field `Name`, of any type; a list joins its entries with commas |
| `{launch:model}` | Command only: the selected launch model, otherwise empty |
| `{launch:thinking}` | Command only: the selected thinking level, otherwise empty |

- Text after `|` stands in for an empty value: `{field:Model|sonnet}`,
  `{tag|none}`. In commands, `{launch:model|sonnet}` uses `sonnet` only
  when no launch model is set. A field whose own name holds `|` is read only for a task that
  has a value under it.
- In a draft prompt, an empty value without such text leaves nothing; control
  characters a value brings are removed, and the result is cut to 4000
  characters.
- An argument holding an empty value is dropped. The argument before it is
  dropped too when it is a flag: it starts with `-`, has no placeholder and is
  not `--`. So `--ticket` and `{field:Ticket}` both go for a task without a
  ticket, and so does `--ticket={field:Ticket}`. A flag that takes no value,
  placed just before an optional argument, is dropped the same way: put it
  elsewhere.
- A field the task has no value for is empty. The editor warns about names
  that match no field in **Settings → Fields**; a value a task still holds
  under such a name is used. A placeholder with text after `|` is not warned
  about.
- The first argument must not come out empty; other text in braces is left as
  written. A field whose name holds `{` or `}` cannot be named in a
  placeholder.

Custom actions are trusted commands that run with your permissions. Start in
Kitty as shipped needs no confirmation. Saving a
new action, or one whose command, run mode or handoff changed, asks for
confirmation in a native dialog that shows the whole command. The folder a
command runs in is the tag's or one you pick in a native dialog. Editing settings never
runs an action. Custom actions are saved in Electron's `state.json` and affect
Electron only.

### Tags and filters

- In the checklist, an amber number beside a tag shows how many tasks with
  that tag are in progress. It excludes tasks in Later, ignores search and
  filters, and disappears when the count is zero.
- Click a task's tag, in its row or on its page, to change it.
- Tag selectors and filters are searchable. Tags with the newest tasks come
  first, then unused tags. Each shows its number of tasks and how many are in
  progress. The final **No tag** option (`#`) selects tasks without a tag
  or clears the tag in a picker. These tasks have no badge in the list.
  In the filter, **All** and **None** check or clear every tag. While all are
  shown, typing a tag and pressing **Enter** shows only that tag; a click
  switches one tag on or off.
  A highlighted funnel means a filter is active. While it hides tasks, it shows
  the visible and total number, such as `6/12`. In-progress tasks bypass the tag
  filter and always count as visible. New profiles start with every tag shown.
- To add the same task to several tags, open the new-task tag and check the box
  beside each one, up to 32. Every checked tag gets its own separate task, with the same
  text and launch options. With **Enter adds and starts in
  Kitty** on, they start one after another. The toolbar shows how many tags are
  checked; hover over it for their names. An external backend needs 0.114.0+.
  - **Link** puts the new tasks in a [chain](#task-chains) in the order you
    checked the tags. Only the first is shown and can start; the others
    wait for the one before.
  - Right-click the new-task tag in the toolbar to go back to the first checked
    tag. Clicking a tag instead of its box picks only that one.
- **Settings → Tags** lists the tags in the same order. It renames a tag across its tasks, sets or clears its
  project folder and [launch options](#launch-options-for-a-tag), creates tags, and deletes them after confirmation
  (keeping tasks and history). A project folder that no longer exists or can't be
  opened is marked. The confirmation says how many tasks lose the tag,
  archived and scheduled ones included (an external backend needs 0.84.0+). It can also move the tag's
  open tasks, scheduled ones included, to the archive: started ones as failed, the others as deleted.
- **Defaults → Base folder**, the first entry of the list, prefills each new tag's folder with `<base folder>/<tag>` (`/`
  in the name becomes `-`). The New tag dialog shows whether the folder already
  exists, will be created with the tag, or is blocked by a file. Typing a name
  creates nothing. If folder creation fails, the tag is not created. Existing
  tags and renames keep their folders.

### Task page

Every task opens on the same page: from its text or document icon in the list, **Usage**,
**Command history** and the phone connection report. The page shows its text as Markdown, saved agent
fields and full Pi session IDs. A blue dot on the icon marks an unread agent update. A list field's
entries appear as chips in the field's format, including a value still saved as text.

- **Edit text** (the pencil, **Ctrl/Cmd+E**, or **Enter** on the text) edits the task in place, at the line
  you were reading. The tag and launch options stay in reach, and the agent fields have their own
  pencil. **Escape** or the page icon stops editing. It is disabled while an agent's work awaits review.
- **Back** or **Escape** returns to the task in the list. The page stays open when its task stops matching
  the filters. It closes after a review action, or when the task is completed, archived or otherwise
  leaves the active list. **Edit text…** in a row's actions opens the page already editing, and one
  Escape returns to the list.
- **Settings → Window → Open tasks above the list** (default off) opens a task from the list in the free
  space above the first row when there are at least 360 px of it, up to 60 % of the window's height. The list and
  the new-task editor stay usable below it. With less room, with **Editor at top** or with a task pinned to the top of the
  window, the page covers the list as usual.
  - The open task's row is marked. Opening another task replaces it, saving edits as closing does.
  - The rows stay where they are when tasks are added elsewhere: without room left, new ones wait out of
    sight, so scroll to see them. With **Group by tag** a new one joins its group, and the row under the pointer stays. A task you add yourself scrolls into view.
  - **F6** moves between the task, the list and the new-task editor, **Shift+F6** the other way.
  - **Escape** closes a menu or row actions first, then editing, then the task, also from the list or the
    new-task editor, where the focus then stays.
  - The arrows button in the header covers the list with the task, and brings it back above the list. A window made too short
    for both does the same.
- Changes that could not be saved stay on this computer, and the page says so. **Continue editing** opens
  them again; **Recover draft…** appears instead when the task has changed elsewhere or cannot be edited.
- The footer shows the status and the next action: **Launch options**, and a start button or
  **Complete**. A task ready for review shows [its review actions](#tasks-finished-by-the-agent) instead, and one that the judge leaves
  to you also [**Answer**](#answering-the-agent).
  - The start button does what the first one in the task's row does: **Start in Kitty** or **Start**, whichever
    comes first in **Settings → Actions**. Start in Kitty is skipped where it is not available for the task's tag.
    **Start** only marks the task in progress; it stays in the task's actions too.
- Wide windows show the text and any agent report on the left, fields and Pi sessions on the right.
  In narrower windows they stack. **Created by agent** is below the text.
- The whole title is at the top of the text. The header shows it after you scroll past it.
- A task in a [chain](#task-chains) shows its step below the title, and the tasks of the next one. Click one to open it.

Raw HTML and remote images are not loaded, and links open externally only on explicit activation.

### Archive

The Archive opens as a page in place of the task list; **Back to tasks** or Escape returns to it.
Archived tasks are grouped by the day they were archived. The icon in front tells how a task
ended; point at it for the full date:

- **Green check:** completed.
- **Red cross:** failed, removed while it was in progress.
- **Grey minus:** deleted before it was started, or after it was completed.

This covers tasks removed before Electron 0.209.0 too. An external backend needs 0.118.0+; an older one
shows failed tasks as deleted. **Show details**, or a click on the title line,
opens the task's text, agent summary, cost, time, Pi Child tasks and saved fields. The list starts
with the newest 100 tasks; **Show 100 more** adds to it. Windows narrower than 380 px hide the archive time.

The list next to the search sorts by **Archived** (default) or **Created**, newest first; **Title** or **Tag**,
A to Z; or **Agent time** or **Agent cost**, highest first. Tasks without the value come last. **Created** groups
tasks by the day they were created. Except for **Archived**, rows show the archive date instead of the time.
Sorting by tag, time or cost shows it in the rows even when the layout hides it. The choice is remembered.

Only [tasks finished by the agent](#tasks-finished-by-the-agent) can be reopened here, with **Request changes**.
For others, **Duplicate task without its fields** adds the task again as a new one. Right after completing, failing or deleting a task, **Undo** brings it back; later, `pinote restore ID` does.

The gear, or **Settings → Actions → Archive**, chooses what each row shows and in which order:

- **Title line**: status, tag, archive time, **Show details** and **Duplicate task** by default,
  also task ID and body character count. The task text is always there. A click on the row opens its details, also
  without **Show details**.
- **Below the title**, only where the task has it: the first line of the agent summary by default, also
  agent time, agent cost, Pi Child tasks and any saved field. The choice does not depend on a field's **Show in task list**.

Each item has a **Style** and a place in the row: drag it in the preview or the list, or use the arrow keys.

The Archive opens with the cursor in its search, and **Ctrl/Cmd+F** returns there. The search covers
every archived task, not only the listed ones: its text, tag, whole agent summary and all saved fields,
shown in the rows or not. The task ID is searched only while shown. When the match is not in
the title or the shown summary, the matching line appears below the title. When **1d** or **7d** hides matches, a note counts the older
ones and **Search all** lists them.

**Earlier:** marks a summary written before the agent's latest work (**Maybe earlier:** when that is not
known). Listing the Archive never writes
a summary; showing the details of a task with new work can. Electron keeps these choices in
`electron/state.json`.

**Pi Child tasks** shows how many Pi Child tasks the agent started and their estimated cost, for example
`3 · ≈$0.030`. That cost is not part of the agent cost; `≥` means some had no complete price. It counts for the
last task selected in that agent run. This needs pi-note 0.136.0+ and, with an external backend, Pinote 0.101.0+.
Earlier work is not counted.

### Command history

**Menu → Command history** shows when a slash command such as `/audit` ran, newest first: the task and its
tag, what was typed after the command, when it started, how long it took and its estimated cost. Pick the
**Command**, then a **Tag** to see when it last ran there. Click a run to open its task. **Settings → Editor**
can add a toolbar button for it. An external backend needs Pinote 0.103.0+.

Pi (pi-note 0.138.0+) records prompt templates and skills used on a task you select yourself, whether typed,
on the task's last line or set as Start command:

- **Took** runs from the command until Pi finished, including anything you sent meanwhile. Cost leaves out Pi Child tasks.
- `~` marks a run that may not have happened: **Queued** ones were sent while Pi was working and may have been
  withdrawn. **Estimated** ones are tasks that ended with a command when they were started, before recording began.
- Moving a task to another tag later does not move its runs. Renaming a tag takes them along, and deleting it
  leaves them without a tag.
- Not listed: earlier Start command runs, commands of extensions and commands run
  without a selected task.

### Usage

Turn on **Claude**, **Codex** or both in **Settings → Usage**. Both are off at first, also after an
update: then Pinote reads no usage, and the toolbar gauge and the limit at the top of the window are hidden.

Click the toolbar gauge or **Menu → Usage**. With both on, select one there. Electron remembers
the selection. Each available limit has a tank, shortest first. Solid is used, faint is the forecast
at reset. Yellow means close to the limit, red with `!` that it runs out before reset, red with a bar
that it is reached. A dashed outline means a reading is missing or stale.

**Settings → Usage → Usage limit** shows the shortest available limit at the top of the window:
always, when red (default) or never. Collapsed windows and those under 160 pixels high (190 with
a filter) leave it out. **Usage limit shows** sets what follows the used share:

- **Pace**, **Safe pace**, **Forecast and reset**, **Active agents** and **Models**: all on by default.
  Models, then agents, are left out where they do not fit; the tooltip has them all. Agents are active while they
  work or need input. The Usage page also lists idle ones with a share of the minutes counted.
- **Models named**: 1 to 5 of the most used models, 2 by default.
- **Minutes counted**: how far back short-window pace, models and the agents' shares count, here
  and on the Usage page. 5 to 300, 30 by default. Another value needs backend 0.110.0+
  if you use an external one, as do the models.

Usage settings are saved in `window.json` in Electron's data directory.

**Account limits** come from the provider. The forecast projects the current pace until reset.
The safe pace would use exactly the remaining allowance. Use on other devices can count against
a limit but cannot be split up here.

- **Claude** uses pi-review's `review-usage-5h.json` and `review-usage-7d.json` in Pi's agent
  directory. The 5h pace counts the configured minutes; the weekly pace counts 24 hours.
  Shares and the shape of the weekly curve are estimates from Claude and Pi session tokens,
  weighted by relative API prices (output 5, cache read 0.1, cache write 1.25).
  Anthropic does not publish the real formula. External backends need Pinote 0.104.0+.
- **Codex** uses the windows Codex reports, which may be just a week. With pi-note 0.145.0+
  and a Pi version with provider event hooks, normal Pi replies can supply readings over
  WebSocket or HTTP. No separate login, polling or API requests. Only percentages, window
  durations, resets and observation times are kept in `pinote-codex-limits.db` in Pi's agent
  directory. The curve uses actual readings. Forecasts need a measurable change between
  readings in the same window; after 15 minutes without an update, forecasts stop. Expired
  limits disappear. Neither prices nor local token counts determine quota. External backends
  need Pinote 0.112.0+.

**Local activity** works even without account readings. Open agents show their current model,
context (yellow above 200k tokens) and estimated share in the counted minutes. Click an agent
to open its task. Pi Child use counts toward the parent session. Models, tags, cache reads and
busiest hours cover the last seven days. Codex shares count tokens in Pi's `openai-codex` sessions,
including existing sessions, not standalone Codex CLI history.

While visible, the dashboard reads local data once a minute. The first scan can take up to a minute.
Pinote caches session file paths, session and message IDs, provider, token counts, times and models
for a week in `claude-usage-*.db` in its state directory, never message text. Deleting the cache is safe.

### Agent time, cost and summary

For a task you select in Pi yourself, its preview and expanded Archive entry show:

- **Time**: how long the agent worked over all runs, with the time it waited for background jobs but
  not for you, and when it last finished. A run cut off by a crash counts until its last saved message.
- **Cost**: the estimated USD price of those runs. `≥` means some had no price,
  such as a run cut off by a crash.
- **Agent summary**: the outcome, what to look at and the checks the agent said it ran.
  A separate model writes it when you open the preview after new work, or once the task is
  completed and its agent has stopped, if Pinote runs within a day. If that fails, choose **Retry summary**.
  If the model does not answer, the task shows why, and Pinote waits 30 minutes before it sends other work to that model.

Summaries are off by default. To get them, turn on **Task summaries** and choose a
**Summary model** in [Settings → Pi → Agent tasks](#configuration). A hosted model receives
the task's text, its fields, your messages and the agent's final replies, not tool output.
For a run cut off by a crash, it also receives the agent's progress messages.

The Summary and Alert session models each have their own **Thinking** control.
Choose the model to use the level shown, or click its level (or press **→**)
to choose both. Launch presets don't apply. Hosted summaries default to **low**;
changing this requires Pinote 0.113.0+ with an external backend. Local llama.cpp
summaries always run with thinking off. **None** clears the Summary model.

Requires pi-note 0.132.0+ in a saved interactive session and, with an external backend,
Pinote 0.94.0+. Earlier work is not measured.

### Who is next

A task you started has one status. It says who is next, and hovering it says why, what
else is true of the task and what a click does.

These are the shipped statuses. You can [change them](#your-own-statuses).

| Status | Shown when |
| --- | --- |
| **Your turn · 12m** (amber) | The alert session asks you, an alert needs you to choose who fixes it, its Pi session was closed, or its agent stopped and nothing else comes |
| **Needs you · 12m** (amber) | The [judge](#judge) leaves the task to you: it has a question, or Pinote may not act on its verdict |
| **Review** (green) | The [judge](#when-everything-is-merged) reports it as finished. Accept it or ask for changes |
| **Judging** (blue) | The [judge](#judge) reads it now |
| **Judge · waiting** (grey) | It comes next, or the judge waits for its usage limit or its next try |
| **Waiting** (grey) | Something comes by itself: PR checks, a merge or another step of Pinote, or an alert that an agent gets |
| **Working · 4m** (blue) | Its agent or the alert session works on it |

The first of these that is true counts:

1. The alert session asks, or it and the task's own agent both work on the task: stop one.
2. An agent works on it.
3. An alert has no agent, was not fixed or was sent too often. The verdict is **Needs you**, or
   Pinote may not act on it: you typed something since, Judge is off, a PR was closed, or
   [your settings](#what-pinote-may-do), or a permission given only after the verdict, don't allow it.
4. It is ready for review.
5. Something comes by itself. Once you typed or sent something after the agent stopped, this does not count:
   Pinote then does nothing.
6. Its Pi session is closed, or its agent stopped.

A failed check or a conflict needs someone, whatever the other checks find. So does a PR that only a
draft holds up, or one no [watcher](#field-watchers) checks. A task started without an agent has no
status, also when it is started again after an agent worked on it. Just after the desktop starts,
a stopped agent has none until the watchers run.

Unless you [choose another place](#your-own-statuses), a click goes where you can act: to the task page for a review or
a verdict Pinote may not act on, to the [alert's menu](#alert-session), to the alert session when it works or asks, to the
closed Pi session, which it resumes, and otherwise to the task's Kitty tab. A question of the judge goes to the Pi session it is
about, even if that one has the task deselected or another Pi has it selected. If the session is gone, not in Kitty or on
another task, the click opens the task page. The task page shows the alert and the verdict as well,
and opens the alert's menu. There, the status is a button only when it stands for a closed session, which it resumes,
wherever a click in the list goes.

When an in-progress task needs you, a line below its title says why: `PR #88 checks failed`, the judge's reason,
`Finished. Waits until you merge #89`, `Finished.` and the judge's reason after [one check](#one-check) with Judge off, the question of the alert session, or that the Pi session is closed. An agent that
just stopped, without an alert or a verdict, has no line. **Reason** in **Settings → Actions** hides it.

The time is how long the status has lasted, as far as Pinote knows. Windows narrower than 700 px show only the icon
and the time. A status of yours without a time, such as **Review**, keeps its words. A full row leaves out the words where you have
nothing to do, as in **Working**, **Judging** and **Waiting**. An agent whose turn ended while a
[pi-job](https://github.com/kvidzibo/pi-job) command or pi-delegate child will wake it
counts as working (pi-note 0.147.1+). Hide the status in **Settings → Actions**. The **Status** filter in the
tag filter applies to both lists and resets on restart.

#### Your own statuses

**Settings → Actions → Status** sets what each status is called, how it looks and what it shows for. Rows, tooltips, the
task page, the **Status** filter and the order **By status** follow it.

- **Icon**, **Name** and **Colour** (amber, green, grey, blue or red).
- **Text** is what a row says: any words with `{name}`, `{reason}` and `{time}`. The reason is a word or two, such
  as `CI` or `question`. One that is empty takes the punctuation before it along, so `{name} · {time}` is only the name
  while the time is unknown. Nothing is saved while a name is empty or the text has another placeholder.
- **Click** is where a click on it in a row goes. **Where you can act** is described [above](#who-is-next). **Kitty tab** is
  the task's own: it resumes the Pi session if that is closed, and opens the task page if there is none. **Task page**
  always opens that.
- **Show** hides a status in rows. The task page, the filter and the order still have it.
- Under each status is what it shows for. Click one, such as **CI running**, to move it to another status.
- Drag a handle, or press **↑/↓** on it, to change the order of **By status**.
- **New status** adds one, up to 30. Deleting one asks where its situations go; the last one stays.
  **Restore default statuses…** brings back the shipped ones and deletes yours.

Which situation counts is fixed: in another order, a status could be false. The tab lists the order, and where
a click goes for each. Icons you chose for **Status** before this tab existed are kept. Once you change a status,
older versions of Pinote cannot read `electron/state.json` and open read-only.

An alert is listed only once the agent has finished its turn (needs pi-note 0.138.2+). Its menu lets you choose who
fixes it: the [alert session](#alert-session) or the task's own agent. An open Pi gets the alert once idle. A closed Pi session is resumed
in Kitty first; a task without one is started.

### Judge

When the agent of a task with **Judge** on stops and its PRs are green, a separate model compares them
with the task and decides whether it is finished. By default, Pinote only shows the verdict;
[you choose what it may do about it](#what-pinote-may-do). The task's [status](#who-is-next)
follows from it: **Needs you** when it is left to you, **Waiting** while Pinote acts on it, and **Review** once the task is
[Agent complete](#when-everything-is-merged), with the verdict and its reason on hover.
A line on the task page shows them too, with what a finished task still waits for, such as **Waits until you merge #89**. The [judge log](#judge-log) shows
how each verdict came about.

| Verdict | Meaning | What Pinote does if you allow it |
| --- | --- | --- |
| Finished | Everything asked for is done, its open PRs can be merged as they are, and nothing is running or open. It can come with [suggested follow-ups](#suggested-follow-ups) | [Merges its PRs](#merging-approved-prs), or waits until you have. The task is then [Agent complete, or Done](#when-everything-is-merged), which needs no permission |
| Agent can go on | Something is missing, wrong or still running that the agent can do alone | Sends the reason to the task's Pi session, and resumes it in Kitty if it is closed |
| Needs you | You have to decide, answer or read something, except for a [report with suggested tasks](#suggested-follow-ups) | Leaves the task to you. You can [answer on its page](#answering-the-agent) |

To use it, choose a **Judge model** in [Settings → Pi → Judge](#configuration), then turn on
**Judge** in [Launch options](#composer-and-editor), for all tasks, for the next one or [for one](#launch-options-for-one-task).
To stop judging altogether, turn off **Judge** in **Settings → Pi → Judge**. No task is judged then, whatever its own
choice, Pinote does nothing about earlier verdicts, and [Judge decides](#judge-decides) only marks alerts. The model
and all other choices stay for when you turn it on again. Until then the other judge settings, **Judge decides** and
**Judge** in the toolbar and Launch options are disabled, and their tooltips say why.

A gavel marks the tasks that will be judged in the list, unless **Judge** is off in **Settings → Actions**, and on the
task page, with **(default)** in its tooltip if the task only follows Default. In the list it goes once the agent stops,
on the page once there is a verdict. When the agent works again, the row shows the gavel again. A crossed-out gavel marks
the tasks that will not be judged, and a click asks for [one check](#one-check).
Opus 5.6 at low thinking did best in [our tests](../eval/README.md#results), at about $0.05 per verdict, and up to
$0.40 with long diffs.

A line above the editor always shows what the judge is doing, also on pages that leave the editor visible:

- On the left is the current step with its task, such as **Judging**, **Merging PR #121**, **Sending agent back**, **Next** or
  **Waiting for checks**. **Waiting for a fix** means that checks failed or a PR has a conflict. Blue is under
  way, grey waits, and amber is a retry or the model's usage limit. **+2 waiting** counts the other tasks that wait for
  the judge or Pinote; the tooltip lists them with their full reasons. Click it for the [judge log](#judge-log).
- On the right is the last verdict, or **Not judged** when the judge failed. It is **outdated** once it no longer counts,
  for example because the agent works again. Click it to open it in the judge log. Windows narrower than 700 px leave out its task and age.
- Between them are the [watcher alerts](#alert-session), if there are any. The last verdict then gives way first, down to
  its icon, and after it the judge's task. With **Editor at top**, or without this line, the alerts have one of their own.

Turn it off with **Show judge status** in [Settings → Pi → Judge](#configuration). It is also hidden while **Judge** is off there.

The model has no tools and changes nothing itself. It receives what a [summary model](#agent-time-cost-and-summary)
receives, plus:

- the agent's last reply whole, up to 24,000 characters,
- the title, description and whole diff of each open PR; of a file that was deleted whole, only its path and number of lines,
- the Markdown files attached to the task, and those that its text names by path, such as `docs/plan.md`,
- the state of the task's PRs and worktrees,
- the questions Pinote [accepted for you](#accept-suggestions) on this task, with the answers, which count as yours,
- the titles and tags of up to 300 open tasks, the newest of all tags, and the titles of follow-ups the agent saved, and what the judge suggested before with your choices.

Named files are read from the tag's folder when the judge decides; changing them later doesn't change the verdict.
A name with spaces must stand alone in quotes or backticks. Links that lead out of the folder are left out. Of a
file with more than 40,000 characters, the model only learns that it is too long.

When it decides:

- The judge waits until no background job (pi-job, Pi Delegate) can wake the agent and all linked PRs
  are green: no conflict, and checks that passed, or none at all. A draft on Forgejo is not green, as it doesn't
  tell whether it has conflicts. Merged and closed PRs don't hold it up.
  That needs the [PR watchers](../pi/README.md#field-watchers); a PR they don't check is waited for, also with a saved
  watcher script from before pi-note 0.148.0.
- Failed checks and merge conflicts are left to the watcher alerts, for you, the task's own agent or the
  [alert session](#alert-session), or for [Judge decides](#judge-decides) to choose. Judge doesn't send the agent back for them, also after **Finished**. It also
  waits while the alert session works on the task.
- A verdict is outdated, and dimmed on the task page, once the agent works again or an open PR gets another commit. After
  another commit, for example a fix by the alert session, the judge decides again once the PRs are green.
- PRs and Markdown files of more than 400,000 characters together are too long: the task **Needs you**, without asking the model.
- A stop is not judged if you aborted it. Tasks with a line starting with `READ ONLY`
  are not judged either. You can ask for [one check](#one-check) of both.
- When the model's usage limit is reached, Pinote waits for the reset. Other failures are tried
  three times. The [judge log](#judge-log) and the desktop's `app.log` say what was judged, what it waits for and why it failed.
- Verdicts are kept in `notes.db.local.db` with their reason, model, cost and PR commits, and what you have checked. So are
  the steps in the judge log.

#### One check

A crossed-out gavel, in the row and on the task page, marks a task that will not be judged. Its tooltip says why:

- The task is `READ ONLY`, or Judge is off for it or by default.
- Its agent stopped and no verdict will come: you interrupted it, edited the task since its verdict, or the judge failed
  three times.

Click it, and the judge reads the task once: now, once its PRs are green, or once its agent stops. Until that
stop, the task has a gavel that says so, and another click takes it back. The request is kept over a restart, until there is a
verdict or the task is done. The task's own **Judge** setting stays. Once the judge failed three times, a click starts its tries again.

For a task with Judge on, Pinote acts on the verdict as on any other. For one with Judge off or a `READ ONLY` task, you
only get the verdict and its [follow-ups](#suggested-follow-ups):

- Nothing is merged, completed or sent back. The task stays **Your turn**, and the line below its title has the judge's reason.
  If you turn Judge on for the task later, the judge reads it again before Pinote does anything, unless you
  interrupted its agent.
- The judge lists the tasks the agent suggested with any verdict, not only with **Finished**, up to ten.
- Completing the task creates what is ticked: **Complete + 2 tasks** on its page, in its action menu and on the ring in its row.

There is no such mark without a judge model, or while **Judge** is off in [Settings → Pi → Judge](#configuration). **Judge** in
**Settings → Actions** hides it in rows, and changes its icon. The judge log and `app.log` say when you asked. Needs Pinote 0.143.0+
with an external backend.

#### Worth knowing

With **Finished**, the judge also lists what the agent disclosed and you should know: departures from the task, known defects,
side effects and steps only you can do, such as restarting a server after the merge. These are at most four short lines,
or none. They never change the verdict.

**Worth knowing** stands below the judge's reason on the task's page, in the [Archive](#archive) and in the
[judge log](#judge-log). Needs Pinote 0.142.0+ with an external backend.

#### Answering the agent

While a verdict **Needs you** counts, **Answer** is the main button on the task's page. Write your answer and choose
**Send answer** (**Ctrl+Enter**). A draft is kept if you leave, also when the task gets a reminder or is completed on your phone
or in a terminal: its page shows the text again once the task is back in the list.

- The line below the text says where it goes: to the task's Pi session, which takes it once it is idle with an empty
  editor, or to the closed one, which is resumed in Kitty. If its file is gone, a new session starts with your answer and the judge's reason.
- **Resume session** opens a closed session without sending anything.
- If nothing can be sent, the page says why and keeps your text. That is so while the session works on another
  task, when the tag has no folder, or when the task changed meanwhile.
- One question takes one answer. Text for a later question or report replaces an answer that its session never took; the line below the text says so.
- An answer counts as your input, as if you had typed it in Pi: the judge waits until the agent stops again.

Requires pi-note 0.170.0+ in the task's session and, with an external backend, Pinote 0.140.0+. An older pi-note does
not take the answer. The page says so while it waits, and after a minute a notice does. Update pi-note and run `/reload` there.

#### What Pinote may do

Each action has its own setting in [Settings → Pi → Judge](#configuration), for all tasks, below **Judge model**:

| Setting | Without it |
| --- | --- |
| **Merge approved PRs** | You [merge](#merging-approved-prs) |
| **When finished → Done** | The task becomes [Agent complete](#when-everything-is-merged), as does one with a report to read in any case |
| **Start next chain step** | You choose [**Start next**](#task-chains). Only shown with **Done** |
| **Start next before review** | The chain waits until you accept a task left as Agent complete |
| **Link follow-ups** | [Suggested follow-ups](#suggested-follow-ups) become separate tasks |
| **Send agent back** | **Agent can go on** is only shown |
| **Accept suggestions** | A task whose agent asks something **Needs you**, also if it [recommends an answer](#accept-suggestions) |
| **Resume closed session** | A task whose Pi session is closed **Needs you** instead of being sent back |
| **Most send-backs** | 3: how often an agent is sent back without a message from you |
| **Expired cache** | **Compact first**: a large session whose prompt cache expired is [compacted](#expired-cache) before it goes on |

The last four need **Send agent back**, and are only shown with it.

**All are off until you turn them on, also after an update.** Earlier versions sent agents back, resumed
their sessions and started chain steps by themselves. Now they only
show the verdict until you allow more. **Merge approved PRs** and **When finished** stay as you set them.

A change counts at once: Pinote looks at the setting again right before each action, and takes back a reason
the agent has not got yet. The judge log and `app.log` say when Pinote did nothing because of a setting. **Send agent back**,
like **Merge approved PRs**, counts only for verdicts from after you turned it on.

These rules always hold:

- **Your input comes first.** If you typed or sent something in the task's session after the agent
  stopped, Pinote does nothing until the agent stops again. `/quit`, `/new`, `/resume` and `/reload` don't count. An
  outdated verdict does nothing either. One on a task you edited, retagged or started again since is outdated too.
- **Without PRs**, a finished task is complete only if Git confirms that each worktree saved on it is clean
  and its commits are on the main branch, or that it is gone. Otherwise the verdict changes to **Needs you**.
- **Follow-ups:** an agent that is sent back only does what is left of its task, and is told not to save follow-up tasks by
  itself. Until you write in its session, Pinote refuses to link new tasks to this one or others that already exist, so
  that none starts by itself. What is worth a task of its own, the judge [suggests to you](#suggested-follow-ups).
- **Limits:** after **Most send-backs**, **Agent can go on** changes to **Needs you**. So it does when the session cannot
  be reached or resumed, or does not take the reason within five minutes.
- Pinote always opens a new tab for this, without taking the focus.

##### Accept suggestions

When an agent stops with a question and recommends an answer, Pinote says yes for you, and the agent goes on. An offer such as
"Shall I also update the docs?" counts as a recommendation. The task still **Needs you** if one of its questions

- comes without a recommendation, or needs something only you know or can do,
- is about running evals, also free ones,
- is about something the agent calls dangerous or risky, or says cannot be undone,
- is one you wanted to decide, or is about a plan, mockup or report you asked to see,
- has a recommended answer that leaves out, replaces or weakens something the task asks for.

So does a task whose agent's last reply is too long for the judge to read whole.

Questions about creating tasks are never answered: they become [suggested follow-ups](#suggested-follow-ups).

The judge, a model, decides which questions these are, and can be wrong. The agent is therefore also told what the yes never covers.

**Accepted for you** on the task's page lists each question with its answer and time, while the agent works, once the task is
Agent complete, and in the archive. It lists only what the agent was told. The [judge log](#judge-log) has the message to the agent.

Each time counts as one of **Most send-backs**. The setting counts for verdicts from after you turned it on, also about a
question asked before. Turning it off takes back answers the agent has not got yet.

Needs pi-note 0.167.0+ in the task's session: an older one doesn't take the answers, and the task **Needs you**. With an external
backend, it needs Pinote 0.137.0+; until then, such tasks need you.

##### Expired cache

Once the prompt cache of a session has expired, its next request pays for the whole conversation again. Right before an agent
is sent back, Pinote reads from its session how large that is and when it was last used. It goes on as it is if it is smaller than **From size**
or was used within **Cache lifetime**. Otherwise **Expired cache** decides:

- **Compact first** (default): the session is compacted, then the agent gets the reason. This can take longer than
  five minutes. If it fails or you cancel it, the task **Needs you**, with the cause. If you type or send something
  meanwhile, that comes first and the reason is not sent.
- **Ask me:** the task **Needs you**. The reason names the tokens, the idle time and, if the session tells what its
  last write to the cache cost, the estimated price of the first request.
- **Continue anyway:** the agent goes on at full price.

A session whose model was changed since its last reply counts as expired, too. `app.log` has the size, idle time, limits
and choice each time. [Pi Cache Guard](https://github.com/kvidzibo/pi-cache-guard) 0.10.0+ does not ask about an agent
Pinote sent back, as these settings decided already. It still asks about watcher alerts. Conflicts and failed checks are
not part of this: see [Judge decides](#judge-decides).

Requires pi-note 0.150.0+ in the task's session and, with an external backend, Pinote 0.125.0+. With an
older pi-note, verdicts are only shown. Sending back needs pi-note 0.159.0+:
an older one doesn't take the reason, and the task **Needs you**. So it is with **Compact first** and a pi-note before 0.160.0, for a large expired session. Restart or `/reload` sessions opened before the
update. With an external backend, sending back needs Pinote 0.131.0+.

#### Suggested follow-ups

With **Finished**, the judge also lists up to five tasks that are worth doing next: what the task wants done later,
risks and defects left behind, and what the agent suggested. It ticks the important ones, which are those the
task itself asks for and what was left behind, but not ideas. It leaves out checking, measuring or trying something
later, unless you asked for that in the conversation, it is what the task is about, or the agent suggests it in a
report you have yet to read.

- The list stands in the judge's card on the page of a task that is [Agent complete](#when-everything-is-merged), or
  that you had [judged once](#one-check) with Judge off.
  Tick what you want. Your choice is saved at once, and stays when the judge suggests the same title again later.
- Completing the task creates what is ticked: **Accept & mark Done + 2 tasks** on its page, the ring in its row, its
  action menu, **Complete** in Multi-select, the phone or the command line. With **When finished** set to **Done**, Pinote
  creates the important ones as it completes the task.
- Each gets the same tag, the text you see and a line that names the task it follows. It is not started.
- With **Link follow-ups** on, those created together become a [chain](#task-chains): one step each, in the order the judge
  wants them done. A single one is not linked, nor is the task they follow. Counts for verdicts from after you turned it on. Needs
  Pinote 0.134.0+ with an external backend.
- A task the agent drafted in a code block is copied word for word, if the judge names it by the first line of the block.
  The list shows its beginning; the arrow beside it shows the rest.
- Local images and Markdown files the agent lists with such a draft come with it, also if the judge words the task itself.
  They are links or images with a path from `/` or `~` or a `file:///` address, below the draft or in an introduction that
  says they are attached. Pinote copies up to 20 images and 10 Markdown files as it saves the verdict, so they may be gone
  from `/tmp` when you accept. The list names them, and those it could not attach with the reason; the created task names
  these too. Needs Pinote 0.139.0+ with an external backend.
- Nothing is created twice. **Undo** brings the task back and keeps the created ones.
- The judge's card and the details in the [Archive](#archive) list them under **Follow-ups**. The judge log says what was
  suggested and created, and `app.log` the same by number.

What an agent only suggests no longer keeps its task open, also if it asks whether to save it. Its other
questions still do, and so does a plan, mockup or answer to look at. Needs Pinote 0.133.0+ with an external backend.

If all that is left is to read a report or review and to choose which of its tasks to create, the task is finished, too.
It then always becomes [Agent complete](#when-everything-is-merged), also with **When finished** set to **Done**, and
nothing is created before you accept it. The judge's reason says what to read. The list has up to ten tasks, and those the
agent recommends are ticked. Needs Pinote 0.135.0+ with an external backend.

#### Judge log

**Menu → Judge log** shows every judgement, live. The menu item is hidden while no judge model is set and nothing
was judged. **Show in Judge log** on the task page's verdict line and in the Archive's details goes straight to
one, and **Settings → Editor** can add a toolbar button.

- **Now** lists the agents that stopped and are being judged, come next, wait (with the reason) or are tried again. The
  judgement going on opens by itself and shows what the model thinks as it writes. Some models don't show their
  thoughts, or answer easy cases without any: then it says **Waiting for the answer**.
- Below are the earlier ones by day, newest first. Each try has its own entry, also failed ones and those of a
  verdict that was replaced later. The outcome stands before the reason, such as **Waits until you merge #415**,
  **Marked Done** or **Outdated**.
- **Show details** lists the steps with their times: when the agent stopped, what Pinote found out about its PRs and
  worktrees, what the judge got, thought and answered, and what Pinote did then. **Raw answer** is the answer as the model
  gave it. Details that could not be read have **Try again**; the other entries still open.
- **Instructions**, **Task**, **Saved fields**, **PRs and worktrees**, **Other tasks**, **Accepted for you** and **Messages** are exactly what the judge got. So
  the messages are without tool calls and progress notes, long ones are cut and old ones may be missing.
- The search covers tasks, tags, reasons and outcomes, not the texts the judge got. The list next to it shows one verdict only.
- The gear leads to the judge model.

Each try is saved as a Pi session of its own in `~/.local/share/pinote/judge-sessions/`, readable only by you, also
for local models that Pinote asks without Pi. **Copy session path** copies its path, for example for `pi --session`. The files hold
the task, messages and diffs in full and are never deleted by Pinote; deleting them leaves the entries without those texts.
Verdicts from before this show **Judged before sessions were saved**. An external backend needs Pinote 0.127.0+.

#### Merging approved PRs

**Settings → Pi → Judge → Merge approved PRs** is off by default, so **Finished** only tells you that
the task's PRs can be merged. With it on, Pinote merges them with a merge commit, one after the other in the
order saved on the task. It stops at the first one it cannot merge, or that was closed since the verdict. It
merges a PR only if:

- its latest commit and its diff are the ones the judge read, and a check since the verdict and since Pinote
  started found it green. After Pinote merged another PR into the same repository, it is checked once more first;
- it goes into the default branch, is not a draft, does not come from a fork, and no reviewer's latest
  review requests changes;
- GitHub or Forgejo allows it. Pinote never bypasses a rule, such as required reviews or open threads;
- nothing else speaks against acting on the verdict: you typed nothing, the task was not edited, and the alert
  session does not work on it. If you switch this or **Judge** off or quit Pinote, a merge that has not reached
  GitHub or Forgejo yet stops.

What speaks against the PR itself, such as a draft or requested changes, turns the verdict into **Needs you**
with the reason. So does GitHub or Forgejo if it still does not allow the merge after five minutes. A PR that turns
red after the verdict is left to its watcher. Only verdicts from after you turned this on count: merge the
PRs of earlier ones yourself.

- **GitHub** uses the account that `gh` is signed in with.
- **Forgejo** needs a token with write access to the repositories, separate from the one of the
  [watcher](../pi/FIELD_EVENTS.md#forgejo-pr), which should stay read-only. Save it in `~/.config/pinote/forgejo-merge-token`,
  readable only by you (`chmod 600`), with one line per instance: its URL, a space and the token. Pinote reads the
  file for each merge, sends a token only to its own instance and never passes it on to Pi or to watchers.

#### When everything is merged

**Settings → Pi → Judge → When finished** decides what a finished task becomes:

- **Agent complete** (default): the task stays in progress, with a green **Review** in its row. Its page shows
  [what the judge found](#tasks-finished-by-the-agent). **Accept & mark Done** there, on the ring in its row or in
  its action menu completes it, and so does **Complete** in Multi-select. That also creates the ticked
  [follow-ups](#suggested-follow-ups).
  **Settings → Pi → Sessions → Accept closes Pi** has it close the Pi session too. **Request changes** sends your
  text to its Pi session, as in the Archive. If you type in that session instead, the agent just goes on.
  If another task of its [chain](#task-chains) is in **Review**, **Needs you** or **Your turn**, accepting one from its page, ring or
  action menu then opens that task's page, unless another page or dialog is open.
  With **Start next before review** on, the next step of its [chain](#task-chains) starts without waiting for you,
  if its own **Judge** is on. Other tasks in the same step must be done or Agent complete, too. A next task that
  did not start waits for **Start next**. Requesting changes later does not stop the tasks already started.
  Needs Pinote 0.138.0+ with an external backend.
- **Done:** Except for a task with [a report to read](#suggested-follow-ups), Pinote completes the task and creates the [follow-ups](#suggested-follow-ups) the judge finds important, and the [Archive](#tasks-finished-by-the-agent) marks it until you have checked
  it. With **Start next chain step** on, the next step of its [chain](#task-chains) then starts if its own **Judge** is on. Its agent only begins by itself with
  a **Start command** or [autostart](#configuration); otherwise its tab waits for you.

A chain step you complete or accept yourself starts nothing. If the next step has not started yet, choose [**Start next**](#task-chains).

#### Tasks finished by the agent

With **When finished** set to **Done**, check afterwards what the judge completed. A blue dot marks these tasks in
the [Archive](#archive) until you have checked them, and the Archive button and menu item count them. The gavel next to the time range shows
only these tasks, unchecked ones first. It is hidden while no judge model is set and nothing was finished.

The details show why the task was judged finished, its merged PRs with their commits and checks, what was
sent back, follow-up tasks created by its agent or from the judge's suggestions, the chain steps started since, and the judge's model and cost.

- **Looks good** clears the dot. **Undo**, or **Checked** in the details, brings it back.
- **Request changes** reopens the task and sends your text to its Pi session once that is idle with an empty
  editor. A closed session is resumed in Kitty; if its file is gone, a new session starts with your text.
  Merged code stays: the fix is new work. Chain steps already started keep going.
- If nothing can be sent, for example because the session works on another task or the tag has no folder,
  the task stays in the archive and your text is kept.
- Tasks completed before this was added show only links to their PRs. So does a PR last checked by an older
  pi-note.

Requires pi-note 0.153.0+ in the task's session and, with an external backend, Pinote 0.123.0+.

### Resume in Kitty

**Resume in Kitty…** appears next to **Start in Kitty…** when the task has
recorded Pi sessions. One session opens directly. With several, pick a session
by ID, most recently linked first. The action runs `pi --session <id>` and
selects the task there, marking it in progress, if the session no longer has it selected (for example,
after completing it or switching tasks). This needs pi-note 0.116.2+. Resume applies no launch pickers and sends no prompt, unless you turn on **Continue resumed sessions** as below. A
watcher alert starts a turn only when you choose the task's own agent for it.

With backend 0.120.0+, Pi opens in the task's existing Kitty tab if one has nothing running, such as a
tab Kitty restored after a restart. The tab must still have the name **Start in Kitty** would give it. A
shell that has not run a command is replaced, so the tab closes with Pi; one that has stays underneath
and returns when Pi exits. A command typed but not run stays in its pane beside Pi. Detecting an idle
shell needs Kitty's shell integration, which is on by default. Otherwise a new tab opens. Resuming the
alert session works the same way.

Use the original project folder. Pinote uses the tag's saved folder or asks you
to choose one. If Pi finds the session in a different project, it may offer to
fork instead. Decline to avoid creating a separate conversation.

When no open Pi session has a started task selected, because Pi
was closed, crashed or moved to another task, its [status](#who-is-next) is **Your turn**, unless
something else comes first. Click it to resume the task's most
recently used session, without the picker, with `continue` drafted in an empty
editor: press Enter to send it. Resuming that session from **Resume in Kitty…**
drafts it too. This needs pi-note 0.131.0+. Turn on **Settings → Pi → Sessions →
Continue resumed sessions** to have Pi send it by itself. If a running Pi still has that session
open, on another task or none, the tooltip says so and asks before opening a second
copy; select the task in that Pi instead. Without a task, this needs pi-note
0.133.1+. That ends once a session has
the task again. An idle session still counts as open. This needs backend
0.79.0+ and pi-note 0.118.0+ and tracks interactive sessions only. Restart Pi
sessions opened before the update. Tasks never opened in a tracked session, and
reports waiting for **Review**, don't count as closed, nor do sessions last used before
the task was started again. A session closed before its
first reply can't be reopened, so it isn't offered.

When the tasks shown have two or more closed sessions between them, an amber plug
appears in the toolbar. It resumes them one after another, each in its own tab, with `continue`
drafted, or sent with **Continue resumed sessions** on. It skips sessions a running Pi still has open and, for a minute,
ones just resumed. A session that several tasks share opens once, for the task changed
last. If one fails, the others still open and a notice lists the failures. If it is
unclear whether Kitty opened a tab, saving pauses as usual and the rest are listed as
not resumed.

### Start in Kitty

**Start in Kitty…** is a [custom action](#custom-actions) that ships with
Pinote and runs `pi`, adding `--model` and `--thinking` for the
model and thinking level in the task's own, [its tag's](#launch-options-for-a-tag) or the global [launch options](#composer-and-editor). Without one Pi uses its default. To take
the model from a task field instead, edit the command to add
`--model {field:Name}`.

If you edited Start in Kitty and it runs `pi` directly, the pickers still
work. Pinote replaces each selected option or adds it if missing, before
any `--` separator. A selected model includes its provider, so it replaces
both `--provider` and `--model`. Unselected options and extra arguments
such as `{field:Child}` keep their usual behavior. The editor preview shows
the effective arguments. Neither the saved command nor the task is changed.

For wrappers and other custom actions, use `{launch:model}` and
`{launch:thinking}` explicitly where the command expects those values.

#### Launch options for a tag

**Launch options** in **Settings → Tags** sets a model and thinking level for the tasks
of one tag. Each value replaces Default for those tasks, including existing ones, from
their next start. A preset and the task's own launch options win over it. Right-click a
field to follow Default again; **Pi default** and **Model default** leave the choice to Pi.

With such a tag picked for new tasks, the editor's summary shows a tag icon and the
values the tag gives, or **Differs** if several picked tags disagree. Changing a task's
tag changes what it starts with. Renaming a tag in Pinote keeps its options, and deleting
it removes them; after a rename in another client or the CLI, set them again. They stay on
this computer. Resume doesn't use them.

#### Launch options for one task

**Launch options…** in a task's actions, or beside the tag in its editor, sets the
start command, model, thinking level and [Judge](#judge) for that task alone. Each option you set
wins over the tag's options and Default; the button is highlighted while there is one. A
[preset](#composer-and-editor) copies its overrides here.

Turn on **Preset** in **Settings → Actions** to see these options in the task list, by default as an
icon beside the button that starts or completes the task: that of the preset the task matches, or the launch icon if none does.
It stands close to whichever icon is right before it, so move **Preset** in the row to place it, such as after **Status** with **Icon only**.
Click it to change them. A preset matches
when every field it sets equals what the task launches with; of several, the one that sets
the most fields wins. Options that come only from the task's [tag](#launch-options-for-a-tag) show the
matching preset too, or a tag with a play sign if none matches. Tasks that only follow Default show
nothing, and neither do rows too narrow for it. It shows the saved options, not a model you switch to later inside Pi. You
can then uncheck **Row** for **Launch options**, which would show the same.

To choose them and start in one step, right-click the task's **Start in Kitty…**
button. They are saved when you click **Start in Kitty** (Ctrl+Enter); **Cancel**
changes nothing. **Save** keeps them without starting.

- **Use default**, the initial choice, follows Default and shows its current value. It is
  **Use tag default** where the task's tag sets that option.
- **None** (command), **Pi default** (model), **Model default** (thinking) or **Off** (Judge)
  ignores the corresponding default, also the tag's, for this task, leaving the choice to Pi.
- Right-click an option to return it to **Use default**.
- In a chain, turn on **Also apply to later steps** to copy this task's options to
  the listed number of active tasks in later steps. Options those
  tasks already set stay. While it is on, each option you pick also replaces
  theirs. Tasks in the same step stay as they were. The switch starts off each
  time. In the editor, changes wait for Save when Autosave is off.
- A start command set here runs whatever the
  [Start priority](../pi/README.md#start-priority) is (pi-note 0.142.0+; an external
  backend needs Pinote 0.109.0+).

They apply to every later Start in Kitty of the task, including **Start next** in a
[chain](#task-chains), and to `{launch:model}` and
`{launch:thinking}`; Resume never uses them. They stay on this computer, not in the
shared task, and a duplicate gets a copy. For chains, an
external backend needs Pinote 0.107.0+.

Start in Kitty uses the tag's project
folder, or opens a directory chooser. Electron marks the task in progress
before launching; on failure, progress is retained and the error names the
cause. A `pi` that exits with a non-zero status keeps its tab open until you
press **Enter**. If Kitty does not confirm the new tab, the task may or may not have started: Pinote locks
and [names it](#shared-tasks-separate-ui-state-and-recovery).

Requirements:

- `kitty` and `pi` in absolute `PATH` directories, the
  [pi-note extension](../pi/README.md), and the Pinote CLI using the same database.
- To reuse Kitty, enable `allow_remote_control socket-only` and point
  `KITTY_LISTEN_ON` at its socket; if that Kitty rejects the command, launch fails.
- Without `KITTY_LISTEN_ON`, or if nothing listens at its address (for example
  after Kitty restarts), Pinote searches same-user Kitty instances on the same
  X11 display at `unix:@mykitty-<pid>` (`listen_on unix:@mykitty`). If none is
  reachable, it opens a new window without restoring saved tabs.

#### Task chains

To link tasks that follow each other:

1. Choose **Link tasks…** in a task's actions, check the other tasks and choose
   **Link**. On a task already in a chain, **Link tasks…** opens that chain instead.
2. Arrange the steps. Each task starts with its own step: in-progress tasks
   first, then the lowest ID. Drag a task into another step so that one
   click starts both, or between steps for a new one. **↑/↓** on a task's handle does the
   same. Completed tasks stay in place.
3. Choose **Save**. Closing the panel instead changes nothing. **Unlink all**
   deletes a saved chain and keeps its tasks.

A task can be in one chain only; linking it again is refused with a notice.

The checklist shows the tasks of the current step. One line under them shows the
chain's progress and what comes next; click it to list every task as **done**,
**now**, **next** or **waiting**, with the tag of each open one. Waiting tasks have no row of their own, but
**Find** still shows them, and they are listed when the tag filter, Later or a
reminder hides the whole current step. The line disappears with the last task.

When the last open task of a [chain](usage.md#task-chains) step is completed, in any
client, nothing starts by itself. The task stays checked in the In progress group, first with
its usual **Undo**, then with **Undo completion**, **Link tasks…** and **Copy note** in its actions.
The cat button at the start of the chain's line, **Start next** (**Start both** or **Start all 3**,
shown as **×2** or **×3**, for several tasks), marks
each task of the next step in progress and starts it in its own Kitty tab; the completed
row then leaves. It uses the Start in Kitty command, its tag limit, tab name and handoff setting, in the tag's folder.
The task's own [launch options](#launch-options-for-one-task) apply, then the global ones.
Right-click the button to choose those options for every task and start them, and with
**Also apply to later steps** for the tasks after them. **Differs** marks an option
that is not the same in all of them; picking one replaces it in each.

- Each task starts once. Restoring a completed task neither stops nor restarts the tasks after it.
- If a tag has no usable folder or Kitty rejects the launch, the task stays not
  started and a notice names it; no folder chooser opens. Start it from its row. An
  uncertain launch stays in progress and enters [recovery](#shared-tasks-separate-ui-state-and-recovery).
- **Start next** leaves out tasks in Later or scheduled. The chain waits until you start and complete them.
- Removing a task drops it from its chain without starting anything; start the next step manually.

With a **Start command** in use, Pi runs the personal template or sends your
**Prompt** once instead of reading a command from the task, autostarting or
drafting a prompt. This works even with **Last-line command** off.
To let a last-line command or autostart win instead, change **Settings → Pi → Start priority**.
The task text stays intact. If the template is missing or shadowed, Pi warns
and sends nothing. Only Start in Kitty with a Kitty tab and task handoff uses
the selection, not Resume or other actions. Requires pi-note 0.113.0+;
older versions just select the task.

**Prompt** takes up to 4000 characters. Pi sends the text literally, including
leading slashes and placeholders. This needs pi-note 0.141.0+ and, if using an
external backend, Pinote 0.108.0+.

Otherwise the launch passes the task ID, revision and an optional draft prompt. Pi does not
select the task if the revision no longer matches. Launching never completes the
task. By default, if the task text ends with `?` (ignoring trailing whitespace),
Pi sends the autostart **Prompt** as your first message. If **Send a prompt**
is off, Pi starts that turn with the task context alone. When the autostart
condition does not match, Pi puts the **Draft prompt** in the editor without
sending it. A tab keeps its task: starting Pi again in it, or `/new`, selects
the task unless another Pi pane in the tab already holds it.

**Settings → Pi** has the tabs **Start in Kitty**, **Autostart**, **Sessions**, **Agent tasks**,
**Judge**, **Permissions** and **Footer layout**. They share one Save, and Pi reopens on the last one used until Pinote quits:

| Setting | Behavior |
| --- | --- |
| Tab name | Default `{tag}{title:30}`: a `[tag] ` prefix if tagged, then the first line without a heading marker, cut to 30 characters. `{title}` keeps the whole line; `{id}` adds the task number. Cut to 1024 characters. The chips under it and under the draft prompt insert a placeholder at the cursor. |
| Draft prompt | Default `is task clear?`. Placed in Pi's empty editor when not autostarting, but not sent. Leave empty for no draft. Takes the [custom action placeholders](#custom-actions), such as `{field:Name}`. Up to 4000 characters; tabs and newlines allowed, other terminal controls not. |
| Enter adds and starts | Off by default. **Enter** in the new-task editor also starts the task, like clicking **Enter adds and starts in Kitty** in the toolbar or double-clicking blank space in the editor. |
| Duplicate open tasks | Off by default. If a running Pi has the task selected in any Kitty Pinote can find, **Start in Kitty** leaves that task and session alone and starts a copy in a new tab. The copy has the same text, pictures and tag, and the fields only you set: those without **Agent instructions**. PRs, Worktrees and all other fields are left out. **Test run** in the action editor and a Start in Kitty changed to run in the background never copy. Pi in other terminals is not detected, and a tab still starting may not be. On macOS, a task with the same ID open from another Pinote database also counts. Requires pi-note's Kitty tab support and, with an external backend, Pinote 0.77.0+. |
| Prompt | Default `?`. Sent literally, without expanding placeholders. Same length and character limits as the draft. Leave blank to draft instead. Requires pi-note 0.69.0 or later; older versions send the draft. |
| When | Choose **Always** or **Never**, or check for endings on the whole task (default), the title (first line), the title or task, or any line. **If any line ends with** ignores trailing whitespace on each line and requires pi-note 0.86.0+. Enter one ending per line, e.g. `?` and `!` on separate lines. Default: `?`. Up to 100 endings of 1–100 characters each. The prompt is independent of which ending matches. Multiple endings require pi-note 0.78.0+; older versions draft instead. |
| Send a prompt | On by default. Off starts with just the task whenever the autostart condition matches and hides **Prompt**, which stays saved but is ignored, even if blank. If a turn has already started, Pi skips the automatic turn. Requires pi-note 0.77.0+; older versions still use the prompt. |
| Last-line command | Off by default. On **Start in Kitty**, run an available Pi command with its arguments only if it starts the last line, without indentation. Pi omits that line from the agent’s task text but keeps it in the note. Otherwise normal autostart applies. Only enable for trusted tasks. Requires pi-note 0.80.0+ for last-line behavior; 0.74.0–0.79.x run the first match anywhere. For command and autostart matching, pi-note 0.96.0+ ignores previews appended by the CLI, but not ordinary pasted images. |
| Command prefix | Default `/`. With prefix `!`, for example, `!audit security` runs `/audit security`. |
| Start priority | Drag to choose what runs when several apply: the **Start command** picker, the last-line command or autostart. Default: in that order. A last-line command that doesn’t win stays in the agent’s task text. With autostart set to **Always**, anything below it never runs. Requires pi-note 0.114.0+; older versions use the default order. |
| Text by title ending | Up to 20 rules, none by default; **Add rule** adds one, drag or ↑/↓ reorders them. When a task’s title ends with any of a rule’s endings (one per line), Pi adds its text just before giving the task to the agent and saves it in the task, unless it is already there. Every matching rule applies, top to bottom, so several can share an ending. **Prepend to task** goes at the start of the first line, after a heading marker; **Append to task** goes at the end, before CLI-appended previews. Nothing is added when a slash command starts the task: a last-line command that **Start priority** puts above autostart, or a **Start command** that ran. If autostart wins over the last-line command, the text goes before that line. The text cannot be a Pi command. If you remove it, the next prompt adds it again. Requires pi-note 0.139.0+; several rules and the command exception require 0.140.0+. |
| One task per tab | Selecting a task in Pi moves a split pane whose tab already shows another task to a new tab beside it. |
| Context updates | **Append only** (default) keeps earlier task snapshots in the prompt so updates can reuse the cache. **Latest only** sends just the newest snapshot, which can invalidate the cache. In both modes the newest snapshot determines the active task. Requires pi-note 0.75.0+. |
| When completed | **Keep Pi open**, **Close Pi** (default; also closes a Start in Kitty tab) or **Close Pi and its pane** (also ends the shell Pi ran in). |
| Accept closes Pi | Off by default. Accepting a task in Electron, with **Accept & mark Done** or Multi-select's **Complete**, also closes every running Pi that has the task selected, even with **Keep Pi open** above; with **Close Pi and its pane**, its pane too. A Pi that is working, waits for a background command has its Pinote menu open or has text in its editor stays open; `~/.local/state/pinote/pi.log` says why. **Undo** does not reopen it. Requires pi-note 0.155.0+ and, with an external backend, Pinote 0.126.0+. |
| Continue resumed sessions | Off by default: resuming a closed session leaves `continue` in Pi's editor. On: Pi sends it about a second after it opens, also for every session the toolbar's plug resumes. It stays a draft if a turn has started, the editor changed or another task was selected meanwhile; `~/.local/state/pinote/pi.log` says why. Nothing is sent where nothing would be drafted, such as with a waiting watcher alert or for an older session picked in **Resume in Kitty…**. With a [judge](#judge) verdict of **Needs you**, the session only gets the draft. Requires pi-note 0.171.0+ and, with an external backend, Pinote 0.141.0+; otherwise it is only drafted. |
| Alert session | Model and thinking level of the [alert session](#alert-session). None by default: the first alert you send asks for the model. Launch options don't apply. A change counts from the next alert. Requires pi-note 0.144.0+. |
| Alert tab name | Name of the alert session's Kitty tab, **Pinote alerts** by default. A change counts from the next time the tab opens. Reopening the session reuses an idle tab of this name, as [resuming a task](#start-in-kitty) does. With an external backend, requires Pinote 0.122.0+. |
| Watcher alerts | **Only mark** (default): they wait until you choose an agent. **Alert session**, called **Send all alerts** before: it gets every current and new alert without asking you, which costs money. **Judge decides**: [the cheaper agent](#judge-decides) gets it, for tasks with Judge on. Both need an alert session model, and the last one a judge model too. |
| Own agent up to | 200 thousand tokens by default. With **Judge decides**, a larger session of the task's own agent is not woken. |
| Tries a day | 3 by default. How often a task is sent to an agent in a day without you, to both together. |
| Alert prompt | Instructions sent with every watcher alert, to the alert session or the task's own agent. Pinote always adds the task number and the alert itself. Empty restores the default. Saved as `watcherPrompt` in `pi-note.json`; needs pi-note 0.135.0+. |
| Task summaries | Off by default; needs a summary model, and says so while none is chosen. See [agent time, cost and summary](#agent-time-cost-and-summary). |
| Summary model | None by default. Thinking defaults to low for hosted models and is always off for local models. A hosted model receives the task's text, its fields and your conversation with the agent. A local model is used only while llama.cpp has it loaded and needs no API key; Pinote never loads one. Models added by Pi extensions, such as `claude-bridge`, work; an external backend needs Pinote 0.129.1+. |
| Judge model | None by default, so no task is judged and **Judge** does nothing. Thinking defaults to low. Models added by Pi extensions, such as `claude-bridge`, work. See [judge](#judge). |
| Show judge status | On by default; needs a judge model. The [line above the editor](#judge) that says what the judge is doing, how many tasks wait for it and what it decided last. It also has the watcher alerts, unless the editor is at the top. |
| Reason length | **Long** by default: up to three sentences. **Short** is at most 15 words, **Medium** at most 30. When the agent can go on, the reason still names everything that is left. Needs a judge model and, with an external backend, Pinote 0.129.0+. |
| Merge approved PRs | Off by default; needs a judge model. Merges the PRs of a task the judge finds finished. See [what has to hold](#merging-approved-prs). |
| When finished | **Agent complete** (default) or **Done**: what a task becomes once the judge finds it finished and its PRs are merged. With **Done**, Pinote also creates the [follow-ups](#suggested-follow-ups) it finds important. See [the difference](#when-everything-is-merged). |
| Start next chain step | Off by default; needs **When finished** set to **Done**. Starts the next tasks of the chain that have Judge on. |
| Start next before review | Off by default. Does the same once a task becomes **Agent complete**, also one with a report to read, before you accept it. Needs Pinote 0.138.0+ with an external backend. |
| Send agent back | Off by default, also after an update: the judge only shows its verdict. On, an agent that can go on gets the reason in its Pi session. See [what Pinote may do](#what-pinote-may-do). |
| Accept suggestions | Off by default; needs **Send agent back**. Says yes for you when the agent asks and recommends an answer, except about tasks, evals and what it calls dangerous. See [accept suggestions](#accept-suggestions). |
| Resume closed session | Off by default; needs **Send agent back**. Resumes the Pi session in the background for that. |
| Most send-backs | 3 by default, 1–100. How often an agent is sent back without a message from you. |
| Expired cache, From size | **Compact first** (default), **Ask me** or **Continue anyway**, for a session of 100 thousand tokens or more that was unused for longer than **Cache lifetime**. Need **Send agent back**. See [expired cache](#expired-cache). |
| Cache lifetime | 60 minutes by default. A session unused for longer no longer counts as cached: **Expired cache** goes by it, and **Judge decides** under **Agent tasks** does not wake it. Needs a judge model. Pi's cache warming counts as use. |
| Permissions | What agents may do with the `pinote` command in a Pi session: **Start tasks** (also select; off by default), **Mark tasks Done** (off) and **Remove tasks** (on). What you do yourself, in Pi or Electron, and the judge are not affected. Saved as `agentPermissions` in `pi-note.json`. With an external backend, requires Pinote 0.130.0+; older versions never let agents start tasks and always let them complete and remove tasks. |
| Title width, Field width | Widths in Pi's footer, 3–1000 terminal cells. |
| Max fields | Most fields the bottom bar shows, 0–64. Empty values stay hidden. |
| Icons instead of labels | Off by default. Shows a field's icon in place of its label ([needs the Pinote Icons font](../pi/README.md#field-icons)). |
| Fields on a new line | Off by default. Shows the fields below the task title. |
| Custom bar order | Off by default: all fields in definition order. On, drag the fields or press **↑** / **↓** on a handle to order them; **Visible in Pi** in **Settings → Fields** adds one. |

**Start in Kitty** and the summary settings are saved with Electron's working state; the
rest are shared with Pi through `pi-note.json`.

On macOS, Pinote also looks for `kitty` in `/Applications/kitty.app` and
`~/Applications/kitty.app`, for `pi` in `~/.pi/agent/bin`, and for both, and
any other program a Kitty-tab action names, in `/opt/homebrew/bin` and
`/usr/local/bin`. Without a reachable `KITTY_LISTEN_ON`, it reuses
same-user Kitty sockets named `mykitty-<pid>` in the private per-user `$TMPDIR`;
configure `allow_remote_control socket-only` and `listen_on unix:mykitty`. New
windows also listen in `$TMPDIR`; a shared one, such as `/tmp`, is refused.
Pi tabs get Pinote's `PATH`, because Kitty opened from the Dock lacks `node`.

## Phone link

Pair in **Settings → Phone**. To send, **Ctrl/Cmd+click** a task title or use
**Menu → Select tasks…**, check the tasks and choose **Phone**. This turns
on the link if it’s off. The toolbar's phone button (**Allow phone connection**)
also turns the link on or off and is highlighted while it’s on. Open Pinote on the phone and keep the dialog open
until delivery is confirmed. The link starts off each time you launch Electron.

While the link is on, paired phones can request tag and personal Pi prompt
names for offline suggestions, without folders or template contents.

**Live tasks** is a separate permission. It keeps the link open without the
idle timeout and lets a paired phone start Pi in Kitty in configured tag
folders, see output and send prompts. See [Live tasks](phone-link.md#live-tasks)
before enabling it.

**Received from phone** lists new copies and lets you assign folders to new
tags. Stored images travel with selected tasks in both directions. Later changes stay local. See [Phone link](phone-link.md) for pairing,
limits, security and the protocol.

## Configuration

The Node backend reads `$XDG_CONFIG_HOME/pinote/config.toml` (default
`~/.config/pinote/config.toml`). The defaults are:

```toml
[gui]
max_visible_notes = 10
markdown_preview = true
```

- `max_visible_notes` (positive integer) caps the rows used to calculate the
  checklist's automatic height, at no fewer than two rows. It does not hide tasks or override
  a manually sized window.
- `markdown_preview = false` shows task text and agent field values literally in
  the preview and expanded Archive and Later entries.

Invalid configuration reports an error; Pinote never creates or overwrites the file.

## Shared tasks, separate UI state, and recovery

Electron, the CLI, and Pi share `notes.db` and the display lock. Electron shows
external changes within about a second and refuses stale saves. A closed Pi session,
a due reminder, an edited `config.toml`, or a missing tag folder can take up to
10 seconds to show.

Restarting restores the new-task tag, task templates, tag filters, task order, composer and edit drafts,
collapsed state, scroll positions, task-action and editor preferences (including Autosave), Kitty
settings, the tag base folder, the export folder, the last Settings tab, agent read cursors, and
window position and size. Dialogs, menu search text, unsaved settings, and pending deletion marks are not kept.

**Settings → Window** can instead start Pinote at a **Fixed** position and/or size (at
least 280×120), kept on screen, entered in the boxes that choice shows;
**Remember last** restores the previous ones. A
tiling window manager may still place the window itself.

| State | Location |
| --- | --- |
| Working state and drafts | `electron/state.json` beside `notes.db` |
| Window geometry | `electron/window.json` beside `notes.db` |
| Runtime profile, single-instance lock | `electron/profile/` beside `notes.db` |
| Pi sessions of the [judge](#judge-log) | `judge-sessions/` beside `notes.db` |
| Session data and `app.log` | `<state>/pinote/electron/<databasehash>/` |
| Early startup errors | `<state>/pinote/electron/app.log` |

`<state>` is an absolute `XDG_STATE_HOME` or `~/.local/state`. Draft content is capped at 1 MiB. Drafts and logs are local and
**not encrypted**. Include Electron state in
[database backups](usage.md#data-privacy-and-backup).

Recovery:

- **Unreadable or corrupt draft state** opens read-only and is not overwritten.
  Close Electron, back up the original `electron/state.json`, and repair it while
  preserving recoverable drafts; do not discard it as a generic reset.
- **An uncertain write** blocks further writes and is **never automatically
  retried**. Inspect saved tasks and any new Kitty tab first, then use
  “I checked, unlock Pinote”. After a start or resume that Kitty did not confirm, the warning names the task and what
  Kitty said, and **Go to Kitty tab** looks for it. `app.log` has the task number and the kind of failure. Until then the new-task field is locked;
  its text, including a task whose add was uncertain, can still be copied. Unlocking does not
  replay the operation.
- If the renderer fails and recovery cannot be saved, a native dialog keeps the
  app alive to retry or copy recovered state; quitting without saving requires an
  explicit choice.

## Unpacked Linux application

```sh
npm --prefix electron run package
electron/out/pinote-electron-linux-x64/pinote-electron
```

This creates an unpacked application for the host architecture, not an
installer. The backend is bundled, so the target needs no source files or
checkout dependencies, but still the [runtime requirements](#install-and-launch-from-a-checkout)
above, including external Node.js 22.19+. There is no auto-updater or
public publishing flow.

`npm --prefix electron run package:staged` packages into `electron/out.next`
instead, so the application in `electron/out` can keep running. An external
updater can then close it and swap the two folders.

The renderer uses a custom secure protocol, restrictive CSP, sandboxing, context
isolation, and a narrow preload API. Only the main process listens on the network,
and only with the [phone link](phone-link.md) turned on. Packaged fuses disable Node/debug-inspect
entrypoints. Keep Chromium's sandbox enabled: **never launch with `--no-sandbox`**.
See the [development guide](development.md#electron-frontend) for CI sandbox setup.
