# pinote

Pinned desktop reminders with a small `pinote` CLI, stable IDs, and durable history.
Linux/i3 first, with Dunst notifications and an Electron desktop frontend for
editing, tags, progress, scheduled reminders, and archived tasks.

![Pinote Electron checklist: rows begin with Start, or a grey ring with a dot for the two started tasks, followed by tag, task title, Preview and Actions buttons; in-progress tasks sit above the add-task input and the tag, template, agent, Kitty, recent tags, Manager, usage, filter, menu and settings toolbar.](docs/images/electron-checklist.png)

*Tasks marked with a grey ring are started and sit above the composer (or below it with **Editor at top**); the blue dot on a document icon marks an unread
agent update.*

<details>
<summary>Inline task actions and the task editor</summary>

![420-pixel-wide checklist with an inline toolbar open under one task: Edit, Tag, Reminder, Pin, Complete, Start in Kitty, Launch options, Link, Assign to agent, Copy, Duplicate, Export and Delete.](docs/images/electron-actions.png)

*Right-click the task text or use its Actions button to open the inline toolbar.*

![Task editor with a tag picker, Markdown source styling for a heading, bullets, bold, italic and code, an agent field, and autosave status.](docs/images/electron-editor.png)

*The editor styles Markdown source, autosaves, and edits Pi handoff fields.*

</details>

## Install

Requires **Node.js 22.19+** and npm. From a checkout:

```sh
npm --prefix backend ci --ignore-scripts
npm --prefix backend run build
./backend/bin/pinote --help
npm install -g ./backend   # optional: put `pinote` and its `note` alias on PATH
```

Dunst (`dunstify`), a graphical session, and session D-Bus are needed only for
notifications. Installation never changes your shell, desktop configuration, or
existing reminders.

- **Electron:** see [installation, controls and limitations](docs/electron.md).
  It runs as a separate process, not a service, on the same task database. Only
  Linux/X11/i3 is a validation target.
- **Phone:** [Pinote for Android](docs/android.md) is a task editor that keeps its
  tasks on the phone and sends or receives selected copies through
  Electron's [phone link](docs/phone-link.md). With [live tasks](docs/phone-link.md#live-tasks)
  you can start Pi in Kitty on the PC and continue the conversation on Android.
  Both the link and Android’s
  [Google Drive backups](docs/android.md#google-drive-backups) are off by default.
- **Pi:** `pi install npm:pi-note`, then open **`/pinote`**. The
  [pi-note extension](pi/README.md) adds task menus, footer status
  and handoff fields. It needs Pi 1.4.0+ and uses the `note` alias on
  `PATH`. Completing a task from Pi closes Pi by default. Former HTTP-service users: follow the [migration steps](pi/README.md#migration).

## Use

```sh
pinote "check backups"                     # save and refresh the Dunst reminder
pinote                                     # list active notes
pinote list --json                         # machine-readable tasks for integrations
pinote edit 2 "check offsite backups"      # replace a task's text
pinote start 2                             # mark a task in progress
pinote done 2                              # complete a task
pinote rm 3                                # archive, never erase
pinote restore 3                           # restore a task or clear its progress
pinote schedule 2 "2030-09-18 14:30"       # use a future local date/time
pinote reminders                           # list scheduled tasks
pinote history 3                           # inspect retained history
pinote --no-notify "GUI-only reminder"     # save without refreshing Dunst
```

See the [CLI and data guide](docs/usage.md) for all commands, Markdown
import/export, and scheduling rules, and [Electron controls](docs/electron.md#controls)
for desktop actions.

## Important constraints

- **Reminders are not wake-up alarms.** Due tasks return while the GUI is open,
  when it next opens/resumes, or when a `pinote` command runs. There is no timer
  service or automatic Dunst notification. GUI changes do not refresh Dunst.
- IDs and history are retained; completion and deletion are recoverable. The
  checklist initially filters for tasks without a tag (`#`). Later launches restore
  your filter, so tagged tasks may be hidden until you change it.
- Data is saved before notification delivery. Do not repeat an add just because
  Dunst failed. Quote shell metacharacters; use `pinote add "done"` for reserved names.
- Notes default to `~/.local/share/pinote/notes.db`; logs to
  `~/.local/state/pinote/app.log` (XDG overrides supported). Desktop data stays local, apart
  from the phone link if you turn it on, but is **not encrypted**, and desktop notifications may remain in Dunst history.
- **Markdown exports are not backups:** they omit IDs, tags, schedules, agent
  fields, project selections, and history. Close Electron and stop CLI writes
  before copying `notes.db` and the `electron/` directory beside it; see
  [backup details](docs/usage.md#data-privacy-and-backup).
- Back up before upgrading, and update the CLI and Electron together. CLI
  versions before 0.86.0 cannot read schema 17; see the
  [upgrade guide](docs/usage.md#upgrading-for-scheduled-reminders).

## Development

See the [development guide](docs/development.md) for tests and architecture.
See the [judge results](eval/README.md#results) for how well models tell whether an
agent has finished a task, as the [judge](docs/electron.md#judge) does.

## License

[MIT](LICENSE).
