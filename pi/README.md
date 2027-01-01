# pi-note

[npm](https://www.npmjs.com/package/pi-note) · [Pi package directory](https://pi.dev/packages/pi-note)

[Pinote](https://github.com/kvidzibo/pinote) tasks and Markdown handoffs in Pi:
a task footer, the `/pinote` menu, agent tools and fresh task context for every
run. The extension reads and writes this machine's notes through the `note` CLI.
There is no service, token or network listener.

Tasks, tags, progress and handoff fields are shared with the Pinote desktop, the
CLI and other Pi sessions. Selection belongs to each Pi conversation/branch.

## Install

Requires **Pi 1.4.0+**, **Node.js 22.19+** and the Node **note 0.26.0+** CLI on
`PATH` ([CLI install](../docs/usage.md#install)). Viewing task images needs note 0.30.0+;
field tools need note 0.31.0+.

```sh
pi install npm:pi-note
# Or, from a checkout:
pi install ./pi
```

- `PINOTE_NOTE_COMMAND` selects another `note` executable.
- Notes live in `$XDG_DATA_HOME/pinote/notes.db` (default `~/.local/share`).
- Pi on another machine or in a VM uses that machine's own notes: nothing is
  synchronized.
- Load the package once per Pi process. Installation never edits personal Pi,
  shell, systemd or desktop configuration.

After updating pi-note, run **`/reload`** in each existing Pi session when
you’re ready. The session keeps its loaded instructions and command handlers
until then. Starting with pi-note 0.123.1, a running session warns once per
changed package version while idle or when a run settles. Older sessions
cannot show this warning. For example, if you still see the session commands
`tags`, `propose` and `follow-up`, reload to pick up the 0.123.0 interface
(`note add --tag` and `note agent tags`).

## Use

Open **`/pinote`** for the searchable task list, newest first, with **+ New task**
at the top. All search terms must match the title, description, tag or numeric ID.

| Key or action | Effect |
| --- | --- |
| Select a task | Starts it and returns to the unchanged prompt |
| **F1** | Reads a result's full text without selecting it |
| **Tab** | Opens **Settings**; **Tab** or **Escape** returns with the search kept |
| **Escape** / **Ctrl+R** | Back / refresh |
| **Clear selection** | Deselects; progress is unchanged |
| **Preview** | Scrollable read-only document; above 20,000 characters it says to read through the CLI instead |
| **Insert task prompt…** | Reviews, then inserts into an empty editor only; never submits |

In the menu, creation and shared settings other than
**Agent interface** need a review and a separate Cancel-first confirmation.
Completing or failing a task asks explicitly.
Footer double-clicks and the task title's list act **without confirmation**. Failed or uncertain writes offer
refresh/verification, **never automatic replay**: a failed write may already have
committed, so read fresh state before retrying.

### Footer

Regular mode shows status only. In fullscreen the footer is clickable:

- **Pinned note** opens Pinote. Local Kitty sessions use the custom icon when
  the [Pinote Icons font](#field-icons) is installed and visible to `fc-list`.
  Other terminals and older fonts show **📌** instead.
- **Task title:** on an ordinary task, single-click opens a list above it:
  complete the task, **Mark as failed**, or **Preview full task** with any agent report.
  Click an entry, or use the arrow keys and **Enter**; **Esc** or a click elsewhere closes it.
  Double-click completes the task immediately. On a managed task, single-click previews it.
- **Managed task** (pi-note 0.94.0+, backend 0.58.0+): a network icon
  appears before the title. Without the custom font, Kitty draws 🖧 across
  two cells. Hover for the status.
  While **Working** (accent) or **Needs input** (warning), double-click the
  title and choose **Force complete** to mark Done without waiting for a report.
  This frees the slot and runs enabled completion handlers, including worktree
  cleanup. It does not stop Pi or prevent further file edits. **Cancel** and
  Esc leave the task alone. When **Ready for review** (green), double-click
  the title to accept and mark Done without another prompt.

Compact titles hide leading Markdown heading markers; saved text is unchanged.

#### Field icons

**Field icons** in **Footer layout** (**Icons instead of labels** in the
desktop's **Settings → Pi**) shows a field's [icon](#field-types) in place of its label; a
field without an icon keeps its label. The icons are glyphs of the bundled
**Pinote Icons** font at U+100100 onwards, so the terminal needs that font:
without it they show as empty boxes. Install `fonts/PinoteIcons.ttf` from the
installed package, or `pi/fonts/` in a checkout:

```sh
mkdir -p ~/.local/share/fonts
ln -sfn /path/to/pi-note/fonts/PinoteIcons.ttf ~/.local/share/fonts/
fc-cache -f ~/.local/share/fonts
```

Kitty finds the font by itself; this line in `kitty.conf` pins it:

```conf
symbol_map U+100100-U+1001FF Pinote Icons
```

Kitty draws each icon over the space after it, two cells wide. Restart Kitty
after installing or updating the font. The launcher uses the pinned note even
when **Field icons** is off.

### Settings

Pinote stores shared settings in `pi-note.json` under `PI_CODING_AGENT_DIR`
(default `~/.pi/agent`). A malformed file fails closed: fix it rather than
replacing it with defaults.

**Agent interface** (`agentInterface`, pi-note 0.112.0+) selects **CLI**
(`"cli"`, default) or **Direct tools** (`"tools"`). Choosing a value saves it
immediately. Use `/reload` or start a new Pi session to apply it. Other
settings still require review and confirmation.

**Footer layout** sets widths and which fields appear in the bottom bar. Select a
field to show it next; select it again to hide it. Empty values stay hidden and
**Max fields** caps the bar. Until an order is saved, all saved fields appear in
definition order. **Field icons** shows [icons](#field-icons) instead of labels.
The desktop's **Fields on a new line** (`footer.fieldsOnNewLine`, pi-note 0.127.0+)
shows the fields on their own line below the task title.
This does not change agent instructions.

### Kitty

These need local Kitty with remote control enabled, `kitty` on `PATH`, and
`KITTY_LISTEN_ON` / `KITTY_WINDOW_ID`. SSH and other terminals are unchanged.

- **Tab name:** selecting or creating a task renames
  the current tab to `[tag] task title` (`Task #<id>` without a title). A rename
  failure warns without undoing selection. Completion and deselection leave the
  name unchanged. A manager-launched worker tab keeps its 🤖 prefix even
  after takeover or selection of another task in that tab.
- **One task per Kitty tab** (off by default; also in Electron's **Kitty…**):
  each Pi records its task in its window's `pinote_task` user variable. When
  another pane in the tab holds a different task, selecting one first moves this
  pane to a new tab. A pane that is not focused within its OS window stays put,
  with a warning; focus it and select again. Verified with Kitty 0.48.
- **Continuing a tab's task:** a new conversation (starting `pi`, or `/new`
  without a selection) in a tab named after a task selects that task and shows
  it. It does not when another Pi pane in the tab already holds the task, or the
  task is completed or archived. Resume and reload never pick up a task. This
  needs `KITTY_PID` and a Pi in the pane's foreground (not through tmux); state
  is kept in `$XDG_RUNTIME_DIR/pinote/kitty-tabs` (`$TMPDIR` on macOS), which must
  be yours and writable by no one else. A killed Pi can leave `pinote_task`
  behind; other panes then do not pick up until that pane is closed or reused.
- **`pinote_pr`** user variable: the selected task's most urgent current PR
  status, for a custom `tab_bar.py`: `failing`, `pending`, `passing`, `merged`,
  `unknown` (no current status: not checked yet, outdated or unavailable) or
  `closed`, in that order. Unset without a PR.
- **`pinote_alerts`** user variable: marks the pane of the
  [alert session](../docs/electron.md#alert-session), for a custom `tab_bar.py`.
  `2` means two queued alerts, `2:7` that task 7 is in work too, or waits for your
  answer. Cleared when Pi quits; a killed Pi leaves it behind.

Electron's **Start in Kitty…** opens a named tab with the task selected and
prefills an empty editor with its **Draft prompt**, or sends the separate
[autostart **Prompt**](#autostart) as your first message. The
one-shot `PINOTE_LAUNCH_TASK` handoff carries the task ID, revision and optional
prompt: no pairing key, and task text only where the prompt's placeholders put it. Only a fresh session consumes it, or
for **Resume in Kitty…** the exact resumed session, without a turn; a task whose Pi was closed drafts `continue`. A missing
or stale revision selects nothing; a resumed session that still has the task selected
keeps it and gets the draft. See
[Start in Kitty](../docs/electron.md#start-in-kitty).

Pinote waits one second before showing a launched or `/new`-carried task in
the transcript to let other extensions print startup messages. Autostart
follows the task. Up to eight stored images appear inline, following
Pi's image settings; otherwise `[image]` is shown. Displayed images are saved
in the session file.

[CLI Kitty launches](../docs/usage.md#start-in-kitty) also carry a UUID
`launch_id`. After selection, a `pinote-launch` custom entry associates it
with `task_id` and the actual `pi_session_id`, outside model context.
An explicit `--dispatch` handoff is for an assigned task only. It consumes the
assigned revision with `agent work`, then uses promptless autostart once,
regardless of the interactive draft, command or autostart settings. Reloading
or resuming never repeats that turn. **Agent complete** leaves Pi open
for review. Only the original worker session retains the task in its footer.
**Unassign** (backend 0.69.0+ and pi-note 0.105.0+) ends management but keeps
that worker's selection as an ordinary task, even if the session resumes later.
Acceptance in Electron or the footer lets the original idle worker check
its session, launch and dedicated
Kitty tab before exiting normally. Taking over the
worker, switching sessions or splitting its tab prevents automatic closure.

When dispatched from Pi's shell tool, the [local response inbox](../docs/usage.md#local-pi-responses)
notifies the dispatching session on settlement. Resume that manager session
to recover pending events. Escape pauses a managed turn without releasing
its slot. The same Pi worker stays connected through `/reload` and waits
for an explicit Manager reply; neither operation replays the launch.
With pi-note 0.122.0+, a worker that ends its turn while a
[pi-job](https://github.com/kvidzibo/pi-job) command or pi-delegate child runs
stays running until it has been woken and settles again.
With pi-note 0.101.0+, desktop 0.108.0+ and CLI 0.65.0+, enable the
[current bundled PR watchers](FIELD_EVENTS.md#github-pr) for the providers
you use. On managed tasks the owner receives PR changes directly, even
while a report awaits merges. No worker turn or selected task is required.
For missing verification on a saved report, use `pinote message --clarify`
(CLI 0.74.0+), not a passing PR event. See
[clarification and PR remediation](../docs/usage.md#local-pi-responses).
Manual input in the worker tab ends the link;
ordinary sessions have no new tools or worker instructions.

Only **Start manager** or **Resume manager** in [Electron](../docs/electron.md#agent-tasks)
opts a session into queue wake-ups. The manager wakes when idle with an empty
editor for unreserved assignments with capacity, including newly freed slots.
An Electron reply wakes the original dispatching session, not a different
queue manager. The notification carries identifiers, not feedback text.
Review the latest revision and response before continuing the same worker.
With pi-note 0.97.0+ and backend 0.62.0+, an explicit answer in the owning
Manager chat uses the same reply path. After manual takeover following a
report, only settlement and exit metadata can reach the owner, never private
turn contents. Exit releases the slot without redispatching the task.
[Verify the delivery](../docs/usage.md#interactive-manager) before reporting completion.

With pi-note 0.103.0+ and backend 0.67.0+, new and resumed queue managers
keep each task summary to 30 words without cost or usage notices. Preview
steps and verification details go below the summary. The local inbox stores
one cumulative estimate per launch from Pi's recorded session usage for
the Electron task preview and `pinote response ID --json`. A follow-up
replaces the estimate; a replacement worker starts fresh.

With pi-note 0.104.0+ and backend 0.68.0+, Agent complete releases the
slot, not the Manager inbox. Request changes and explicit corrections in
Manager chat wait for capacity, then reach the original session as a
follow-up. If that worker exited, a replacement gets the feedback as
`requestChangesFeedback` in its initial task context.

For [live tasks](../docs/phone-link.md#live-tasks) the handoff has a one-use
local session identifier instead of a draft. Only the matching new TUI session
can claim it. The phone's explicit start submits the initial prompt even when
ordinary Kitty autostart is off. Changing the task, branch or session, reloading
or quitting ends sharing. A carried or resumed selection never reattaches.

### Sessions

- Reload/resume restores the active branch's selection. Electron's **Resume in
  Kitty…** then selects its task if the session has none or another. Unsaved Pi sessions
  cannot guarantee selection persistence.
- With a selected task and an empty editor, **Ctrl+D** (or your exit key) offers
  Cancel, Exit without completing, Complete task and exit, or Mark as failed and exit.
  **`/new`** offers the same choices for a new session; not completing keeps the selection.
  `/quit` exits without completing.
- **Mark as failed** moves the selected task to the archive as failed. It runs no completion
  handlers, such as worktree cleanup, and a linked task leaves its chain without starting the
  next step. It needs backend 0.118.0+ and a task in progress.
- Completing or failing a task requires idle Pi and a current revision; if that goes wrong, the session stays open.
- Selecting a task appends the Pi session ID to its persistent `pi-sessions`
  array. Reads, previews, reload, restored and carried selections do not. IDs are
  metadata only, not agent context. Selecting a task never enables live sharing.

### Autostart

`autostart` in `pi-note.json` (Electron: **Settings → Pi → Autostart**)
decides when Pi starts a turn instead of inserting the draft:

- `text-ends-with` (default): when the task text ends with any configured ending.
- `title-ends-with`: when the task's first line does.
- `title-or-text-ends-with`: when either does.
- `any-line-ends-with`: when any line does, ignoring trailing whitespace on each line.
- `always` or `never`.

`autostartSuffix` accepts a single string (default `"?"`) or an array of 1 to
100 strings. For example, `"autostartSuffix": ["?", "!"]` matches either
ending, while `"autostartSuffix": "?!"` matches only the literal pair.
In Electron, enter one ending per line. Each ending takes 1 to 100 characters
on one line without surrounding spaces. Trailing whitespace in the task is ignored.
Autostart and command matching ignore previews appended by the CLI (marked
with the Markdown title `pinote:preview` or `pinote:preview:fence`), not
ordinary pasted images. The task and startup card keep the previews.

`autostartPrompt` defaults to `?` independently of the ending. It is literal
text (up to 4000 characters, tabs and newlines allowed). By default, a blank
autostart prompt leaves Pi in draft mode. Set `autostartWithoutPrompt` to
`true` to start with just the task context whenever autostart matches.
The saved prompt is ignored, even if blank. Invalid settings still draft.
An empty draft does not
disable autostart. A handoff that omits `prompt` only selects the task.

### Text added to tasks

`taskAdditions` in `pi-note.json` (Electron: **Settings → Pi → Agent tasks**)
is a list of rules. Each adds text to tasks whose title ends with any of its
`endings` (default `"?"`):

```json
{ "taskAdditions": [
  { "endings": ["?"], "prepend": "READ ONLY" },
  { "endings": ["?", "(research)"], "append": "Report findings only." }
] }
```

Every matching rule applies, in order; several can share an ending. A list needs
pi-note 0.140.0+; a single rule can be an object instead, which 0.139.0 also reads.

Pi adds the text just before giving the selected task to the agent, and saves it in the
task. Text already there is not repeated; if you remove it, the next prompt adds
it again. `prepend` is one line, placed at the start of the title after a heading
marker. `append` goes at the end, before CLI-appended previews. A task started by a slash
command gets no additions: a last-line command (when enabled) that `startPriority`
puts above autostart, or a Start command that ran. If autostart wins over the
last-line command, the text goes before that line. Neither `prepend` nor the last line of `append` can start with `commandPrefix`.
Up to 20 rules; each text takes at most 4000 characters, and all rules together 8000.
Autostart ignores appended text while the title still matches.
If the text cannot be saved (backends before 0.106.0 cannot save it), only the agent
gets it, above the task text. Results are logged to `~/.local/state/pinote/pi.log`, without task text.

### Start with a Pi command

Electron’s **Start command** picker (desktop 0.118.0+, pi-note 0.113.0+)
overrides the last-line command, autostart and draft on every fresh **Start in
Kitty**, including tasks started with **Enter adds and starts in Kitty**, unless you change the [Start priority](#start-priority). A start command set in the task's own launch options always wins. It runs the selected personal prompt template without arguments
and keeps the full task text. If the template is unavailable or shadowed,
Pi warns instead of running a different command. Right-click the picker or
choose **None** to return to the behavior below.

With **Prompt…** instead of a template, Pi sends your text as a user message
at the same priority, without interpreting commands or placeholders (desktop
0.178.0+, pi-note 0.141.0+). Resume never sends it again.

In **Settings → Pi → Autostart**, enable **Last-line command**
(`"commandOnStart": true` in `pi-note.json`). It is off by default.
`commandPrefix` defaults to `/`.

On an explicit desktop **Start in Kitty**, Pi checks only the **last line**
of the description before any CLI-appended previews. The prefix must start in column one. For example,
with prefix `!`, a final line `!audit security` invokes `/audit security`,
even when ordinary autostart is **Never**. Pi must list the name as an
extension command, prompt template or skill (e.g. `skill:review`).

Pi omits the invoked line from the agent’s task text, not from the saved
note or startup card. Earlier lines stay as written. If the last line
doesn’t match, the agent gets the full text and normal autostart or draft
behavior applies. Resuming or reloading does not run the command again.
A new conversation (`/new`) gets the full text without invoking the command.

Only enable this for trusted tasks. A command can take arguments from the
task, even inside a code block. Lines over 4000 UTF-16 code units or
containing control characters other than tabs are skipped.

### Start priority

When several of these apply to a **Start in Kitty**, only the highest runs.
A start command set in a task's own launch options always goes first, whatever
the order (desktop 0.181.0+, pi-note 0.142.0+). For the rest:

Reorder them in **Settings → Pi → Start priority** (desktop 0.120.0+,
pi-note 0.114.0+), or list all three in `startPriority` in `pi-note.json`,
highest first. The default is:

```json
"startPriority": ["start-command", "last-line-command", "autostart"]
```

- `start-command`: a template or a typed prompt is selected in the **Start command** picker.
- `last-line-command`: **Last-line command** is on and the last line is
  an available command. If something else wins, the line stays in the agent’s
  task text.
- `autostart`: the [autostart](#autostart) condition matches. With **Always**,
  anything below it never runs.

If none applies, Pi drafts the start prompt. An unavailable Start command that
wins still only warns.

### After completing a task

`onTaskComplete` in `pi-note.json` (Electron: **Kitty… → When a task is completed
in Pi**) applies after you complete an ordinary task, or mark it as failed, from the menu or footer:

- `close-pi` (default): exit Pi. A **Start in Kitty…** tab closes with it.
- `close-pane`: exit Pi, then close its Kitty pane, ending the shell Pi ran in.
  **Complete task and exit** and **Mark as failed and exit** close the pane too. Both need local Kitty remote
  control to identify the pane; otherwise only Pi exits.
- `keep-open`: keep the conversation and editor.

**Settings → Pi → Sessions → Accept closes Pi** in Electron also closes Pi after **Accept & mark Done** there,
with its pane for `close-pane`.

Outside that setting and the dispatched worker acceptance described above, external completion
and failed or uncertain completion never close Pi. Completion itself runs
no Git commands, but an enabled watcher such as
[Worktree cleanup](FIELD_EVENTS.md#worktree-cleanup) can.

### Agent tools and context

As of pi-note 0.108.0, **Startup** in pi-context can preview Pinote’s
instructions for the preset’s tools. This requires
pi-context’s `promptGuidelines` preview support. Previewing does not refresh
the task or start a CLI. Dispatch ownership not yet known to the session is
checked on the real request.

Since 0.109.0, pi-note answers `context:sources-v1` synchronously with labels
for Pinote’s custom messages, prompt sections and rules, including the live
session CLI guideline. This adds no model input, reads no task data and
requires no pi-context dependency.

The selected task arrives automatically in both modes. In **CLI** mode,
Pinote uses Pi's built-in Bash on Linux or macOS to run session commands.
**Direct tools** exposes native tools instead, without starting the session CLI
or adding command instructions to the prompt. Both modes use the local
`note` backend. Custom-field tools stay native in both modes.

| CLI command | Direct tool |
| --- | --- |
| `pr ID URL` | `pinote_add_prs` |
| `worktree ID ROOT` | `pinote_add_worktrees` |

The CLI prefix runs the packaged Node client through a private Unix socket in
a temporary directory, which Pi's shell passes on in its environment. The
prefix stays the same after a reload or resume, so the prompt cache survives.
Pi closes the socket when the session stops. Commands require the matching Pi session ID during a run. Writes to a selected task require
its ID and use the same checks and queue as the direct tools. Do not reuse
another session's command or substitute a directory-wide selection. If a
reply is lost, check the task before retrying. Run it without arguments or with
`--help` to list the enabled commands, with or without a selected task.

The **PRs** unique list accepts only [supported PR links](#multiple-prs) from
the CLI and the direct tool.

Since pi-note 0.123.0, the instructions and tools stay the same whether or not a
task is selected, so selecting or clearing one doesn't change the system prompt.
Commands and tools say they need a selected task and are rejected without one.
Changing settings, such as hiding a field, can still change them.

In **CLI** mode with Bash, the prompt also gives the regular
[`add`](../docs/usage.md) command, for use only when you ask for a task.
It works with or without a selected task and creates an unstarted task with a saved
tag. If open notes already have that tag, note 0.105.0+ lists them after creating the task, so the agent can point out overlaps. It needs note 0.83.0+, or 0.85.0+ to attach images with `--image`.
Since pi-note 0.134.0, the prompt also offers `--file`, which attaches Markdown files and needs note 0.98.0+.
The agent working on a task gets a private, readable copy of up to 20 images and 10 Markdown files.
With note 0.89.0+, agents can also link tasks into [chains](../docs/usage.md#task-chains):
`pinote add --after ID` creates a task in the step after another, and `pinote chain`
creates, shows, changes or removes a chain. Neither starts a task. Since pi-note
0.128.1, the CLI prompt includes `--after` and points to `pinote chain --help`.
Since 0.143.0, it also tells the agent to offer a chain whenever it suggests several tasks.
Since 0.146.0, it asks for 2-3 very short bullets under the title on what the task will do;
desktop 0.200.0+ shows them when you hover over the task.
Since 0.147.0, it tells the agent to attach the images and Markdown files a task relies on, except files in the repository, and to list them in the draft.

In **CLI** mode, if Bash or the socket is unavailable, Pi falls back to
`pinote_add_prs` and `pinote_add_worktrees`.

Tasks entered in **New task** are always ordinary tasks. With note 0.52.0+, use
pi-note 0.89.0+ for this form.
Assigning a task to an agent in Electron makes it unavailable for ordinary
Pi selection and completion, including if it was already selected. It does
not stop Pi.

If the task text or launch command arguments reference a
[stored image](../docs/usage.md#attach-the-selected-design), the task message
says where to `read` it. Pinote copies the first 20 images to a
`pinote-images-…` folder in the system temporary directory, readable only by
you. It leaves cleanup to the system and restores missing files on the next
context read.
Added **PRs** and **Worktrees** unique lists with **Agent instructions**
use `pr` and `worktree`. Other [fields](#field-types) with instructions
keep their tools:
`pinote_add_<name>` appends one entry to a list field, `pinote_set_<name>`
replaces text. `<name>` is the field name in lowercase, with other
characters replaced by `_`. A field without instructions gets no tool, so
field names taken from task data never become tools. Fields without a
distinct name of at most 64 characters get no tool; Pi warns once.
Writes use the task's current revision; one rejected by a concurrent edit is
retried once on a fresh read. Pi rechecks the field’s type
after each read. A write goes only to the task in the latest
context message the model has seen: if the selection changed since, it is
refused until the model has the new context message.

Field commands, tools and instructions are read at session start; changes
apply to new, resumed or reloaded sessions. After a type change, writes are
refused until Pi reloads.

Selecting a task or changing its instructions sends the full task in a hidden
conversation message. Updates to the tag, state, fields or [checks needing attention](FIELD_EVENTS.md#delivery-and-reliability)
send only the task ID and current metadata. After compaction Pinote restores
missing metadata without repeating the original request over your follow-ups.
The summary carries the earlier instructions.

Since pi-note 0.129.0, tasks recorded as created by an agent include
`"createdBy": "agent"`. Pi tells the model to verify their diagnosis, look for a
better approach, and ask before changing the outcome or scope. Without the
marker, the author is a person or unknown.

By default (`taskContextUpdates`: `"append-only"` in `pi-note.json`), model
requests keep all Pinote messages still in context. Set `"latest-only"` in
**Electron → Settings → Pi → Context updates** to keep only the newest
metadata and the current instructions at their original position, if still in
context. Deselection or an unavailable notice replaces both. Changes apply at
the start of the next run. Neither mode edits session history.
The message is at most 64,000
characters as sent, with markup characters escaped: watcher results are
omitted first, then task text is cut from its end, with a `textTruncated` note
naming its save time and the `note agent get` command that prints all of it. Field values too
large on their own are reported as unavailable context.
Deselecting stores `"task": null` once; an unselected new session gets nothing.
Pi treats the active task text as your request, so review it before selecting
a task. Task content cannot override higher-priority instructions, expand
permissions, or bypass required approvals. Embedded third-party content, tags,
field values and images remain untrusted data. These rules apply regardless
of the active tools unless a custom `SYSTEM.md` replaces Pi's rules.
Tool results and context can reach your configured model: do not put secrets
in tasks.

External edits refresh the footer and open menus within about a second. New
watcher results or settings alone refresh them without running `note`. If the
`note` CLI is missing, outdated or failing, the footer shows **Pinote unavailable
· retrying…** and reads retry after 1 second, doubling up to 30 seconds. Failed
reads report unavailable context before every run, selected or not; they never
reuse a cached task.

### Automatic field updates

Open **Settings → Fields → Worktrees / PRs** and choose **Add**; both presets
start off. **Add field** creates a definition, not a task value.

Each saved field's **Agent instructions** become the rule for its command or tool.
Worktrees appends each worktree root, PRs
appends each created PR URL.
This is model guidance, not a guaranteed hook. It creates no worktrees or PRs and
authorizes nothing beyond the user's request.

### Field types

Each definition has a `type`, edited in the desktop's **Fields** settings (or
`footer.fields[].type` in `pi-note.json`):

| Type | Stored as | Agent tool |
|---|---|---|
| `text` (default) | Markdown string | `pinote_set_<name>` replaces the value |
| `list` | JSON array | `pinote_add_<name>` appends one single-line entry |
| `unique-list` (default for `PRs`, `Worktrees`) | JSON array | `pinote_add_<name>` appends an entry, skipping one already present |

- Definitions saved by earlier versions still load: `choice` and `checkbox`
  become `text`. Task values are unchanged.
- pi-note 0.124.0 removed **Hide from agents** (`"internal"`, `"disabled"`) and
  **Maintained by agents** (`"enabled"`). While a field still has `"internal": true`,
  `"disabled": true` or `"enabled": false`, Pi names it in a warning and sends agents
  no task. Delete that setting or the field; agents then see its saved values.
  Values already in a session's earlier messages stay there.
- `"taskList": true` shows a read-only value beside the desktop task title.
  Set `"taskListIcon": true` to include the field icon or `"taskListSmall": false`
  for normal-size text. Use pi-note 0.70.0+ and desktop 0.61.0+: older versions
  drop these settings when saving field definitions.
- `"icon"` names one of the desktop's shipped icons (such as `"sparkles"`),
  shown before the field name there (pi-note 0.67.0+; an
  earlier version drops it when it saves the settings). With
  [Field icons](#field-icons) on, Pi's footer shows it instead of the label
  (pi-note 0.68.0+ and desktop 0.57.0+; an earlier one turns the setting off
  when it saves the settings).

- Agents cannot remove fields or entries; edit them in the desktop app or CLI.
- Text saved before a field became a list is split into lines on the next write.
- Field tools need `note` 0.31.0+: an earlier CLI drops lists when it rewrites a
  task, so update every `note` and restart older Pi sessions before the first
  list is saved. The footer and watchers still see a list as text, one entry per
  line.

Clearing the instructions removes the field's tool from the next session; saved values stay visible in Electron's preview.
Removing a preset turns it off; removing another definition
keeps saved values. At most 64 definitions; presets not added do not count.

### Multiple PRs

Set `PRs` to GitHub or Forgejo PR URLs or Markdown links, **one per entry**. Each PR
number is its own footer link: green for passing CI, red for failures/conflicts,
amber for pending checks, dimmed and struck through once merged, neutral when
closed or unavailable.

- To show lines added and deleted in Pi, set the **PRs** field's **Format** to
  `#<number> <diff>`. Each linked PR keeps its status colour, followed by
  italic green additions and red deletions (e.g. `#342 +128 −43`). The counts
  come from the same watcher check, not local changes or a separate command.
  They are omitted when merged, unavailable, stale or too wide. GitHub supplies both
  counts; Forgejo support depends on the server returning them. Remove `<diff>`
  to go back to the number alone.
- Status needs the corresponding enabled [watcher](#field-watchers) and, for
  Forgejo, a trusted instance. Unwatched links work but stay neutral; display
  recognition never authorizes network access.
- Legacy `PR` values remain readable and are combined with `PRs`; task data is
  not rewritten.
- The footer shows up to 64 distinct URLs; narrow layouts can truncate later
  links. Watchers check the entire field. Invalid lines are hidden but block review.
- Alerts are acknowledged per PR.

### Field watchers

Open **Settings → Fields → Watchers** to enable bundled watchers or add a trusted
executable. Pi never runs watchers itself: the
[Pinote desktop](../docs/electron.md#field-watchers) runs them while it is open,
shows their alerts on tasks, and Pi shows their results.

- **GitHub PR** needs authenticated `gh` and Node on the desktop's `PATH`.
- **Forgejo PR** uses configured HTTPS instances and API tokens from the
  desktop's environment.
- Both trigger the owning Pi worker to investigate and fix failed CI or merge
  conflicts. Unchanged failures are deduplicated, also while GitHub recalculates
  mergeability, and busy workers wait until
  idle. Polling normally stops once every PR is closed or merged. If an
  [agent report](../docs/usage.md#interactive-manager) is waiting, closed PRs
  are rechecked in case they reopen. Only confirmed merges release the report;
  acceptance is manual.
- Execution failures appear as one terminal-only notice with the log path; they
  never enter model context.

See [setup, configuration, script contract and safeguards](FIELD_EVENTS.md).

### Local completion event

Trusted sibling extensions can listen on `pi.events` for `pinote:task-completed`
(pi-note 0.35.0+):

```ts
pi.events.on('pinote:task-completed', (event) => {
  const { taskId, signal, waitUntil } = event as {
    taskId: number;
    signal: AbortSignal;
    waitUntil(work: Promise<unknown>): void;
  };
  waitUntil(Promise.resolve().then(() => doLocalWork(taskId, signal))); // Register before any await.
});
```

- It fires exactly once, only after this session's acknowledged **Done** clears a
  selected task. External completions, clear-selection and failed Done attempts
  do not emit it. No model prompt is submitted.
- Pi's event bus is fire-and-forget: call `waitUntil` during dispatch, with
  throwing work inside the registered promise. Late registrations are ignored.
- Registered work is awaited before Done returns or Pi exits, within one
  **25-second deadline shared by all listeners**. Listeners must honor `signal`
  and avoid blocking synchronous work.
- On teardown, `signal.reason` is Pi's shutdown reason (`quit`, `reload`, `new`,
  `resume` or `fork`).
- Rejection, timeout or cancellation never undo the completion or retry writes.
  Rejection and timeout produce only a generic warning when UI is available. An exception thrown before `waitUntil`
  registers goes to Pi's own logger, which may print its raw text.

This is a trusted local extension API, not task instructions or authorization to
run models or external actions.

## Migration

pi-note **0.123.0** removes the agent's `tags`, `propose` and `follow-up` commands
and their direct tools, task suggestions, and the **Task offers** setting.
When asked, agents create tasks directly with `pinote add`, without a
suggestion to accept. `taskOfferPolicy` in
`pi-note.json` is ignored; pending suggestions in saved conversations are dropped.

pi-note **0.62.0** replaces the agent tools with the two sets above and drops the
agent guidance setting and future-task suggestions. An `agentGuidance` key in
`pi-note.json` is ignored; pending future-task or existing-task suggestions in
saved conversations are dropped.

pi-note **0.47.0** removes the MCP Streamable HTTP service and client. Update,
then `/reload` or restart Pi.

1. Install the Node `note` CLI on the machine running Pi; it must use the notes
   database the service used.
2. Remove `PINOTE_URL`, `PINOTE_TOKEN`, `PINOTE_TOKEN_FILE` and `PINOTE_ALLOW_HTTP`
   from Pi's environment, and delete the unused token file.
3. Stop and disable any standalone `pinote.service`. Programs reading its
   `/events` stream should poll `note events --after CURSOR` instead.
4. For field watchers, update the Pinote desktop to Electron 0.15.0+ and keep it
   open; a watcher's tokens and `PATH` now come from the desktop's environment.
5. A custom loader must import the package's `index.ts`; `remote.ts` is gone.

A selection saved by the former client is kept when the task records that Pi
session in `pi-sessions`; otherwise select the task again in `/pinote`. Pi in a VM
or on another machine no longer shares the host's tasks.

The separate local-only extension (own footer, `pinote_add` tool, CLI installer)
is removed; delete its Kitty preview handler (`pi-note-preview`) from
`open-actions.conf`. Extensions listening to `pinote:query-current` and
`pinote:task-completed` are unaffected.

## Development and releases

From the repository root:

```sh
npm --prefix backend ci --ignore-scripts
npm --prefix backend run build
npm --prefix pi ci --ignore-scripts && npm --prefix pi test
(cd pi && npm pack --dry-run)
```

Tests use the checkout's `backend/bin/note` and temporary storage. UI validation
must use Xvfb, a private D-Bus session and temporary app data.

`fonts/PinoteIcons.ttf` is built from `fonts/pinned-note.svg` and the desktop's
shipped icons. After editing the launcher or adding an icon to `electron/icons/`
and `CUSTOM_ACTION_ICONS`, rebuild it from the
repository root and commit the font with `fonts/icons.json`, which keeps each
icon's code point:

```sh
uv run --with picosvg --with fonttools pi/fonts/build.py
```

To release, run `npm version patch|minor|major --no-git-tag-version` inside `pi/`
and commit the manifest and lockfile together. CI tests `main`, then publishes
new versions to npm through OIDC trusted publishing (publisher `kvidzibo/pinote`,
workflow `publish.yml`, no environment).
