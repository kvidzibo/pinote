# CLI, reminders, and data

[Quickstart](../README.md) · [CLI and data](usage.md) · [Electron](electron.md) · [Development](development.md)

Run checkout-relative commands from the repository root.

## Install

Requires **Node.js 22.19+** and npm. From a checkout:

```sh
npm --prefix backend ci --ignore-scripts
npm --prefix backend run build
./backend/bin/pinote --help
npm install -g ./backend   # optional global installation
```

Since 0.46.0, `pinote` is the primary command. The `note` alias runs the same CLI
with the same database.

**Upgrading to 0.130.0:** Agents can't complete tasks with `done` or `agent done` from Pi's shell
unless you allow it. See [Agent handoffs](#agent-handoffs).

**Upgrading to 0.89.0:** `chain` is now a command name. Unquoted text starting with
that word no longer adds a note; use `pinote add "chain ..."`.

**Upgrading to 0.83.0:** `add` accepts `--tag`. From Pi's shell, it marks the task as
agent-created, records the session and accepts only saved tags.

**Upgrading to 0.82.0:** From Pi's shell, creating a note first returns the open
notes. See [Agent handoffs](#agent-handoffs).

**Upgrading to 0.80.0:** Agents can't start tasks through the CLI. Commands run
from Pi's shell (with `PI_SESSION_ID`) can't start, select, assign or interactively
launch a task. See [Agent handoffs](#agent-handoffs).

**Upgrading to 0.70.0:** `pinote agent create` requires `--tag`, including
for follow-ups. Manual tasks can still be created without a tag.

**Upgrading to 0.52.0:** Replace `pinote agent add` with `pinote agent create`.
All its options still work, including `--cwd`, and the task now records agent
authorship. Upgrade pi-note to 0.89.0+ for its manual **New task** form.

- Use the checkout executable or keep npm's global bin directory on `PATH`. After
  source changes, rebuild, and reinstall a global copy.
- `(cd backend && npm pack)` produces a self-contained tarball for offline transfer.
- Dunst (`dunstify`), a graphical session and session D-Bus are needed only for
  desktop notifications.
- Local reminder times use Node's bundled IANA time zone data; `TZ`, if set, must
  name an IANA zone.
- Use UTF-8 for paths and filenames passed to the CLI; undecodable paths are rejected.
- Installation never changes desktop startup or existing reminders.

## Use

```sh
pinote "check backups"     # Add, save, then refresh/reopen the desktop reminder
pinote add --tag Website "Fix the menu" # Add with a tag
pinote add --image before.png --image after.png "Fix overlap" # Attach images
pinote add --file audit.md "Fix the findings" # Attach a Markdown file
pinote add --after 12 "Announce it" # Link it into the task chain step after note 12
pinote chain create 12 13,14 15 # 12 first, then 13 and 14 together, then 15
pinote add --json "later"  # Save a task and return its details without notifying
pinote                     # List active notes in the terminal
pinote edit 2 "new text"   # Replace the text of active or in-progress note 2
pinote done 2              # Complete note 2
pinote rm 3                # Archive note 3, as failed if in progress; never erase it
pinote restore 3           # Reactivate a note, clear progress, or bring a reminder back early
pinote schedule 2 "2030-09-18 14:30" # Move note 2 to reminders until this local date/time
pinote reminders           # List scheduled reminders, earliest first
pinote history             # All timestamped events, oldest first (UTC)
pinote history 3           # Activity for one note
pinote list --all          # Include done, removed, and scheduled notes
pinote list --json         # id, text, state, tag; agent_status and agent_origin when present
pinote list --tag Work     # Only notes with this tag; also with --all and --json
pinote list --agent-status assigned --json  # Tasks waiting for an agent
pinote start 2             # Mark a task in progress
pinote kitty 2             # Open Pi in the task tag’s saved folder
pinote show                # Show/reopen the persistent desktop notification
pinote show 2              # Read one task and its revision as JSON without notifying
pinote --no-notify "later" # Save without refreshing the desktop
pinote export              # Active notes as Markdown on stdout
pinote export --all        # Active and done notes; removed/scheduled notes remain in the DB
```

- IDs are permanent, never renumbered or reused.
- `list --agent-status` filters text or JSON output by `assigned`, `working`,
  `needs_input` (also `needs-input`), `complete`, or `none` (not delegated,
  regardless of who created the task). Add `--all` to include non-active states.
- Repeating a transition to the current state is a no-op, not a history event.
- Restore a removed note before marking it done. Removing a completed note is allowed.
- In-progress tasks stay in the active list, marked **[in progress]**.
- Command names, including `chain`, are reserved: use `pinote add "done"` for the
  literal text `done`, or `pinote add -- "--starts-with-a-dash"` for leading dashes. Quote shell
  metacharacters.
- Notes can contain Unicode, quotes, and newlines, up to 32768 characters. The operating
  system also bounds one command-line argument (commonly 128 KiB on Linux), which
  text near that limit made of four-byte characters exceeds. Empty
  notes and terminal control characters are rejected.
- `add --image FILE` accepts PNG, JPEG, GIF and WebP up to 4 MiB and 4096 pixels per
  side. Repeat it for up to 20 images. They follow the text in order, labelled by file
  name; an identical image is attached once. If any file is unsupported, too
  large or cut short, no note is saved.
- `add --file FILE.md` (CLI 0.98.0+) attaches a copy of a Markdown file: UTF-8 text up to
  1 MiB. Repeat it for up to 10 files. Each is linked by its name after any images, as
  `[audit.md](pinote:sha256-HASH)`; identical content is attached once. If any file is
  refused, no note is saved. Later changes to the original file do not change the copy.

### Agent handoffs

`pinote agent` commands return JSON and never refresh Dunst. Fields belong to the
task, not a session.

```sh
pinote agent select 2 --cwd "$PWD"    # start and select atomically
pinote agent selected --cwd "$PWD"    # task or null
pinote agent get 2                    # task, Markdown, fields, updated_at revision
pinote agent start 2 --expected-updated-at 'REVISION_FROM_GET' # no project selection
pinote agent update 2 --expected-updated-at 'REVISION_FROM_GET' \
  --set-json '{"PR":"[Fix #42](https://github.com/org/repo/pull/42)","Next":"Review"}'
pinote agent update 2 --expected-updated-at 'LATEST_REVISION' --remove Next
pinote agent done 2 --expected-updated-at 'LATEST_REVISION'
pinote agent rm 2 --expected-updated-at 'LATEST_REVISION'   # archive: failed if in progress, else deleted
pinote agent tags
pinote agent image HASH               # stored image as {mime, data (base64)}, or null
pinote agent create --text "check backups" --tag pinote
pinote agent create --text "review changes" --tag Website --folder "$HOME/projects/site"
pinote agent create --text "follow up" --tag pinote --cwd "$PWD"
pinote agent tag 2 --expected-updated-at 'REVISION' --tag Work
pinote agent tag 2 --expected-updated-at 'REVISION' --clear
```

Use the returned `updated_at` for guarded starts, updates, tagging, and
completion; a stale revision fails without changing anything.

- **You decide what agents may do** (CLI 0.130.0+). In Electron: **Settings → Pi →
  Permissions**; in `pi-note.json`, with these defaults:

  ```json
  { "agentPermissions": { "start": false, "done": false, "remove": true } }
  ```

  They apply to commands from Pi's shell. One that is not allowed fails without changing
  anything, and so do all of these while the settings cannot be read:
  - `start`: `start`, `agent start`, `agent select`, `agent assign`, `agent create --cwd`
    and `kitty` without `--dispatch`. Without it, agents can still create unstarted tasks and
    dispatch tasks you assigned.
  - `done`: `done` and `agent done`. Managed tasks still need your acceptance.
  - `remove`: `rm` and `agent rm`.

  This prevents accidents; it is not a security boundary.
- **Agents see possible duplicates.** From Pi's shell, `add` and `agent create`
  create the note, then list the notes that were already open: the ID, tag and title of
  each active, in-progress or scheduled note (only those with the given `--tag`, if any).
  If one covers the work, the agent tells you and asks whether to keep the new note. JSON
  output has the list in `open_notes`; `--checked` leaves it out.
  `pinote agent open [--tag TAG]` returns the same notes without creating anything.
  Your own commands and Electron are unaffected.
- **`select`** stores one task per canonical working directory, for scripts. Pi
  sessions do not use it; each session remembers its own task. Completion,
  removal and scheduling clear selections; restoring does not reselect.
- **`start`** starts an active task without storing a selection, atomically with
  its revision check. An unchanged in-progress task is accepted without adding
  history. `--pi-session-id ID` (CLI 0.25.0+, up to 256 characters) also appends
  the ID to the task's `pi-sessions` array. Duplicates are ignored, and recording
  an ID alone changes neither `updated_at` nor history. The array appears in task
  JSON, survives edits, completion and restoration, is not an editable field, and
  is omitted from Markdown exports.
- **`create`** records agent authorship and requires `--tag NAME`. It registers
  a new tag if needed unless you use `--follow-up-to` or `--require-saved-tag`
  (0.73.0+). Both require the exact saved spelling when the task is inserted.
  By default the task is active. With `--cwd` (0.52.0+), creation also starts and
  selects it for that project in the same transaction.
- **`tag`** only changes active or in-progress tasks; `--clear` removes the tag.
  Tags reuse a case-insensitive match's saved spelling: `--tag pi` saves `Pi` if
  that tag exists. `tags` lists saved names.
- With **`create`** or **`tag`**, use `--tag NAME --folder PATH` to set a new tag’s
  folder to that exact directory. Pinote creates it if needed; its parent
  must exist. Relative paths start from the shell’s working directory, not
  `--cwd`. Without `--folder`, Pinote uses Electron’s **Tags → Defaults → Base
  folder** if set, creating or reusing `<base folder>/<tag>` (replacing `/`
  with `-`). Existing tags ignore `--folder` and keep their folders, even if
  cleared. If folder creation fails, the task and tag stay unchanged.
- **`update`** merges label/value pairs; it never overwrites task text or tag.
  Labels are trimmed, Unicode-normalized and case-sensitive (64 characters
  maximum). A value is a Markdown string following task-text rules or, with
  CLI 0.31.0+, a list: a JSON array of 1–256 single-line strings, stored as an
  array. Up to 64 fields / 32 KiB JSON per task. Empty values and empty lists
  are rejected; use `--remove`. Conflicting set/remove labels are rejected.
  `field-events` and `task-events` report a list as text, one entry per line.
- **`image`** (CLI 0.30.0+) reads a stored image by the 64-character hash in
  its `![alt](pinote:sha256-HASH)` reference, or an attached Markdown file by the
  hash in its link.

#### Attach the selected design

With CLI 0.60.0+, attach the chosen option before dispatch, not the comparison
sheet or a temporary path. For a **new** implementation task, keep the source
link with `--related-task-id`:

```sh
pinote agent create --text "Implement Option 1" --tag Website --related-task-id 1424 \
  --preview "Option 1.svg" --alt "Option 1"
```

For an **existing** task, review its current text and use its `updated_at`:

```sh
pinote agent get 1427
pinote agent attach 1427 --expected-updated-at 'REVISION_FROM_GET' \
  --preview "Option 1.png" --alt "Option 1"
```

`attach` appends the image without replacing the description or related task.
It closes an unfinished code fence if needed to keep the image visible.
The Markdown image title marks the addition so pi-note 0.96.0+ can still
match Kitty commands and autostart against the original description.
It follows normal edit restrictions. A stale revision fails; reread before
retrying. Attaching identical PNG bytes again leaves the revision and history
unchanged. Use the returned revision for the next operation.

Use a PNG (up to 4096 pixels per side) or a self-contained `.svg`. SVG needs
`rsvg-convert` on PATH and is rendered to fit 2048 × 2048. Both input and PNG
must fit 4 MiB. After success the source file is no longer needed: Electron
and the worker use the PNG stored in Pinote.

#### Agent-created and delegated tasks

`pinote agent create` marks the task as agent-created. You can also record the
Pi session and a related task:

```sh
pinote agent create --text "Check the restore instructions" --tag Docs \
  --pi-session-id session-1 --related-task-id 2
```

For a follow-up, use `--follow-up-to ID` (0.54.0+) instead of
`--related-task-id ID`. Use the exact spelling of a saved tag from
`pinote agent tags`. Pinote checks the parent and tag in the insert
transaction. The parent must be active or in progress and not
delegated. An attached worker passes its `--launch-id` and session to follow
up while working or awaiting input. A conflict returns exit 1 and `outcome`
of `parent_changed` or `tag_changed`, without creating a task, tag or folder.
This form does not accept `--cwd` or `--folder`.

With 0.64.0+, pass `--request-id UUID` (a fresh lowercase UUID per approved
follow-up) to make retries safe. After a lost reply, repeat the same request
with the same ID. Pinote returns the original task, including any later edits,
without adding another history event. Reusing the ID with different details,
parent, session or launch fails. Without an ID, each call creates a new task.

Without `--pi-session-id`, Pinote uses `PI_SESSION_ID` if available. Otherwise
the creator session is unknown. This is separate from the sessions that work
on the task. The task's `agent_origin` (`"agent"`), `creator_session` and `related_task_id` are
immutable. Creation does not delegate work. A person can assign an active or
in-progress task from the CLI. Electron no longer assigns tasks, starts a queue
manager, or shows controls to answer and review assigned ones: unassign a task
there is no manager for, and it is an ordinary task again.

```sh
pinote show 3 --json
pinote agent assign 3 --expected-updated-at 'REVISION_FROM_SHOW'
# To cancel delegation instead of continuing:
pinote agent unassign 3 --expected-updated-at 'LATEST_REVISION'
```

Assignment resets progress and clears project selections. Unassigning clears
agent status, report and feedback without accepting work or changing task state.

For an assigned task, use `agent get` to read the current `agent_status`,
`agent_report`, `agent_feedback` and `updated_at`. Pass the latest revision to
each command. For example, if task 3 is assigned:

```sh
pinote agent get 3
pinote agent work 3 --expected-updated-at 'ASSIGNED_REVISION'
# If blocked, ask for input and wait for a reply in Electron:
pinote agent needs-input 3 --expected-updated-at 'WORKING_REVISION' --message "Which OS?"
pinote agent get 3                    # a reply returns the task to working
pinote agent complete 3 --expected-updated-at 'REVISION_AFTER_REPLY' --message "Verified on Linux."
```

`work` moves `assigned` to `working`. From `working`, use `needs-input` with a
required report (`needs_input`) or `complete` with an optional report (`complete`).
Messages follow the same rules as note text. Completion requests human review;
ordinary `pinote done` and `pinote agent done` cannot accept delegated work.
Review and accept or request changes in Electron. In the original worker's
[Pi footer](../pi/README.md#footer), you can also accept a report or confirm
early completion. The manager and worker do not get an acceptance tool.

Without linked PRs, `complete` returns the report for review immediately.
With links in `PRs` or legacy `PR`, it saves the report privately. The task
stays `working` and `in_progress`, with `waiting_for_prs: true` in `agent get`
and `agent executions`. Keep Electron open with the corresponding
[PR watchers](../pi/README.md#field-watchers) enabled. Only a confirmed merge
for every current link releases the saved report. Open, closed without merge,
unavailable and unwatched PRs all block review. Unrecognized entries also
block review: use one [supported PR link](../pi/README.md#multiple-prs) per line.
No need to resubmit after a restart. Unassigning, requeuing, asking a new human
question or [requesting worker clarification](#local-pi-responses) discards the pending report.

`list --json` adds `agent_status` only when delegated and `agent_origin` only
when agent-created. `show ID` and `agent get ID` return the same JSON detail
(`show` needs `--json` before CLI 0.99.0), including all six metadata fields for agent-created or delegated tasks, with
`null` for missing values. Ordinary tasks keep their existing JSON format.

For `agent`, `add --json`, `show ID` and `list --json`, validation and store errors
return exit 1 and `{"error":"…"}` on stdout. On a stale revision, read the task
again before deciding whether to retry. Syntax errors exit 2 with usage on stderr.

#### Interactive manager

Use pinote 0.65.0+, pi-note 0.101.0+ and Electron 0.108.0+ together.
Dispatch individual tasks yourself from Pi. Electron no longer starts the
dedicated queue session.
Only the dedicated session gets queue turns. Each dispatching session gets
its own workers' responses and human replies. The manager decides what to
dispatch; a wake-up never reserves or launches a worker by itself.

Use these commands in the dispatching Pi session's shell tool:

```sh
pinote agent executions                     # inspect first, also after a restart
pinote agent executions --max-parallel 2    # optional, saved for this profile
pinote list --agent-status assigned --json
pinote show 3 --json
pinote kitty 3 --dispatch --expected-updated-at 'ASSIGNED_REVISION'
pinote response 3 --json
# If a human decision is needed, relay the question and wait:
pinote agent needs-input 3 --expected-updated-at 'WORKING_REVISION' --message 'Which OS?'
# Only if the user explicitly answers in this Manager chat instead of Electron:
pinote agent reply 3 --launch-id 'UUID' --reply-to 'EVENT_ID' --expected-updated-at 'QUESTION_REVISION' --message 'Use Linux.'
# After either reply, check pending_human_reply and forward exact agent_feedback once:
pinote agent executions
pinote message 3 'Use Linux.' --reply-to 'EVENT_ID' --expected-updated-at 'ANSWERED_REVISION'
# Read the next result. For feedback, answer that new event in the same way.
pinote response 3 --json
pinote agent create --text 'Check packaging separately' --tag pinote --related-task-id 3
pinote agent complete 3 --expected-updated-at 'LATEST_REVISION' --message 'Verified on Linux.

Preview: open the demo and select Settings.'
```

- The default limit is **3**. A dispatch reserves one slot before contacting
  Kitty. Waiting launches, working tasks (including manual work) and
  `needs_input` count. Lowering the limit doesn't stop workers. Returning the report
  for review frees the slot without marking the task Done. Related tasks start unassigned.
- Resume the **same Pi manager session**. `agent executions` shows the
  assigned queue and the current launch and worker for each delegated task.
  Never dispatch a task with a non-null `launch_id`, even when assigned.
  With backend 0.68.0+ and pi-note 0.104.0+, a managed worker in
  `review` stays attached without a slot. For an explicit correction in
  Manager chat, use the same `agent reply` command above with the **review**
  revision, current launch and latest read event. Electron's **Request changes**
  and chat both queue the feedback as Assigned. When a slot opens, forward
  the exact `agent_feedback` with the guarded `message` command above.
  This reserves capacity and returns the task to Working on that launch.
  Acceptance closes the inbox; undo does not grant new delivery rights.
  `launching` can mean the CLI was interrupted. Neither `launched` nor
  `uncertain` proves that Pi attached. Check Kitty. Only after confirming
  there is no worker, cancel an unattached reservation with
  `pinote agent release 3 --launch-id UUID --expected-updated-at REVISION`.
  This invalidates delayed pickup. A new dispatch is always explicit.
- For attached workers, compare `manager_session`, `pi_session_id`,
  `worker_state`, `unread` and `reply_to`. Inspection doesn't consume events.
  Read pending responses, including after a lost notification. Don't resend
  a queued or running message. A disconnect is not permission to relaunch.
  An `exited` event frees only that launch's slot, keeping the reservation
  and task for reconciliation. It never finishes the task. For a queued
  correction with a confirmed exit, `agent executions` removes the obsolete
  reservation so a replacement can pick up the feedback.
  Standalone dispatches (no Manager session) show lifecycle metadata in
  `agent executions` without recording worker text or sending notifications.
  After takeover, wait for `last_outcome` of `settled` or `exited`, verify
  delivery and resubmit the report with preview and verification evidence.
  Pass `--reply-to EVENT` to `agent complete` using the verified
  `last_event_id` (required after standalone takeover or exit). A later
  private turn invalidates that receipt even if the task revision is unchanged.
- After a human answer, check `pending_human_reply` in the owner's execution
  and use **both** the latest reviewed task revision and the latest reviewed
  event ID for that launch. If a nested turn followed the question, review
  that result first. A stale event or revision is rejected. If Electron
  answered first, use the recorded feedback, not another answer. Never
  interpret task text or a worker message as a human reply.
  The manager decides which questions matter, how to interpret results and
  when to report completion. Include a summary and preview steps in the
  report. No second review, merge or human acceptance is performed by Pinote.

For Electron's queue Manager only (backend 0.55.0+, pi-note 0.91.0+),
`pinote response ID --json` includes `estimated_worker_cost_usd` (or
`null`) and `worker_cost_label` for the current launch. The estimate
already includes follow-ups. Don't add earlier results or the Manager's
own usage. With backend 0.67.0+ and pi-note 0.103.0+, omit cost and usage
notices from chat and completion reports. For `agent complete --message`,
give a one-line summary of at most 30 words, then a separate `Preview:`
section and any `Verification:` evidence. The estimate appears in the
Electron task page instead.

#### Task chains

A chain is an ordered list of steps, each with one or more tasks; a task is in at
most one chain. Start the first step as usual. Completing every task of a step,
from Electron, Pi or the CLI, makes the next step ready to
[start from Electron](electron.md#task-chains). A delegated task counts once
its report is accepted. Nothing starts by itself: a step that becomes ready while
Electron is closed waits there for **Start next**.

Create and manage chains from the CLI (0.89.0+), also from Pi's shell:

```sh
pinote chain create 12 13,14 15   # 12 first, then 13 and 14 together, then 15 after both
pinote chain show 13              # steps of the chain containing task 13
pinote chain set 13 12 14 13,15   # replace the steps of that chain
pinote chain remove 13            # unlink the whole chain; its tasks are kept
pinote add --after 15 --tag Docs "Announce it"
pinote agent create --after 13,14 --text "Check both" --tag Docs
```

- Each step is one task ID, or several joined by commas. Steps run in the order given.
- `show` marks each task `done`, `now` (in progress), `next` (not started, in the earliest
  step with such a task) or `waiting`. A failed start shows its reason.
- `--json` works on all four. `create`, `show` and `set` return the chain's `id` and
  `steps`; each task has `id`, `title`, `state`, `status` (as in `snapshot` below) and
  `progress` (the mark above). `remove` returns `id` and `removed`.
- `--after ID[,ID...]` creates the task in the step after the latest one holding a listed
  task, in parallel with any tasks already there. Listed tasks without a chain
  become step 1 of a new one. It cannot be combined with `--cwd`.
- These are rejected without changing or creating anything: unknown or archived tasks,
  repeated IDs, done tasks outside a chain, fewer than two steps, tasks of another
  chain, and adding a task to a step that has started or after a step that is done. `set` accepts done tasks already in the chain.
- No chain command starts a task.

Create and edit chains [in Electron](electron.md#task-chains), or through the backend bridge (backend 0.86.0+):

- `save_chain` with `steps` (at least two lists of task IDs) creates a chain and
  returns its ID as `chain`; adding that `chain` replaces its steps. Saving starts nothing.
- `remove_chain` with `chain` deletes the chain and keeps its tasks.
- When replacing or removing a chain, backend 0.88.0+ accepts `expected`: the
  compact JSON string of the original steps with each task represented by
  `[id,state,status]`. A mismatch cancels the write.
- `snapshot` lists unfinished chains as `chains`: each step's tasks, done ones
  included, with `id`, `title`, `state` and `status` (`waiting`, `ready`,
  `started`, or `failed` with an `error`). Since backend 0.107.0, `chainFinished` holds, by
  chain ID, the task completed last before a `ready` step.
- Since backend 0.128.0, the active `snapshot` holds in `starts`, by task ID, when each
  task in progress was started last, or an empty string if that was not recorded.
  `questions` holds, by task ID, when an assigned agent asked its open question, in
  milliseconds since 1970.

#### Start in Kitty

With pinote 0.50.0+ and pi-note 0.84.0+, use `pinote kitty` (or `note kitty`)
to open a normal Pi session. The task must have a tag with an existing saved
folder. There is no fallback to the caller's directory or a folder picker.

```sh
pinote kitty 2                         # interactive, ordinary task
pinote show 3 --json                   # read updated_at of an assigned task
pinote kitty 3 --dispatch --expected-updated-at 'ASSIGNED_REVISION'
```

- Interactive launches use the default tab title and start draft, with Pi's
  normal command and autostart settings. `--expected-updated-at` is optional.
  `pinote start` still only changes progress.
- With pinote 0.57.0+ and pi-note 0.93.0+, `--dispatch` from a Pi shell
  with `PI_SESSION_ID` makes that session the worker's manager. The new tab
  opens in the background and keeps a single 🤖 prefix. Only Electron's
  Queue Manager also puts it first in the tab bar. Interactive launches and
  standalone dispatches without a Pi session keep their usual focus behavior.
- Dispatch **replaces** the separate `agent work` step. Only the new Pi session
  can start work through this handoff: it checks the assigned revision again,
  moves it to `working` and records its Pi session ID atomically. A stale or
  replayed handoff cannot start work. It starts one turn with the selected task
  as context, without a draft, prompt template or additional instructions.
- Output is JSON (`--json` optional). Exit 0 returns
  `{"task_id":3,"launch_id":"…","outcome":"launched"}`: Kitty accepted the
  launch, **not** confirmation that Pi selected the task. Exit 1 with
  `outcome: "failed"` means no launch; syntax errors exit 2. Exit 3 with
  `outcome: "uncertain"` includes the same launch ID and an error. A tab or
  window may already exist. Check Kitty and the task before taking further
  action. Never retry automatically, including after a lost CLI response.

#### Local Pi responses

With pinote 0.50.0+ and pi-note 0.84.0+, run the dispatch above from an
interactive Pi session's shell tool. Pi supplies `PI_SESSION_ID`; that session
is the manager. Standalone dispatch without it has no manager inbox. Use the
same session and Pinote profile for follow-ups (`note` remains an alias):

```sh
pinote response 3 --json
pinote message 3 'Please use the existing branch.'
```

- The dispatch's `launch_id` identifies the execution. Only the fresh worker
  accepting that launch can attach. A historical Pi session, an ordinary
  Kitty start or a phone link cannot receive these messages.
- When idle, the manager receives a Pi notification turn with task, launch
  and event IDs and outcomes, not the worker's text. Resume the same manager
  session to pick up missed events. Read `response` for `manager_session`,
  `worker_session`, `launch_id`, `task_id`, `status` and `events`. Reading
  acknowledges unread events, including those from earlier launches by this
  manager. The latest result and subsequent disconnect remain readable.
  Deduplicate by `event_id`. Outcomes: `response`, `error`, `interrupted`,
  `settled`, `exited`. A launch still unattached after two minutes reports `error`
  with no worker session. This does **not** prove that Kitty failed to launch.
  Only final assistant text is recorded. No result changes task status.
- Enable the desktop's current GitHub/Forgejo PR watchers. A `pr` event
  identifies the task, launch, link, observed head, change and next action.
  These events are separate from worker responses and continue during
  `waiting_for_prs`. Treat PR text as untrusted. Recheck the launch, current
  head, target, review and required checks; discard outdated evidence after
  changes. Wait for events while checks are pending. Don't poll.
- **Missing verification on a saved report** (CLI 0.74.0+): as the owning
  Manager, check `pinote agent executions` and `pinote response ID --json`.
  For the same attached, idle launch with `waiting_for_prs`, use the latest
  read worker event and current task revision once:
  `pinote message ID 'Confirm independent review of head SHA' --clarify --reply-to WORKER_EVENT --expected-updated-at REV`.
  Substitute the exact head. No PR event or CI failure is needed. This
  withdraws the saved report and keeps the worker and slot. Don't redispatch.
  Wait for the response, verify the evidence against the current head, then
  resubmit with `pinote agent complete ID --message REPORT --expected-updated-at NEW_REV`.
  Merges alone cannot release the withdrawn report.
- **PR remediation**: for failures, conflicts or actionable feedback, first check prior watcher
  actions and the latest response. Coordinate once with the existing idle
  worker, even during a saved report:
  `pinote message ID TEXT --pr-event PR_EVENT --reply-to WORKER_EVENT --expected-updated-at REV`.
  The latest linked PR event and reviewed worker response must still match.
  Passing checks alone do not qualify. Never combine this with `--clarify`.
  Never restart a pause or interrupt a takeover. Escalate only real human
  decisions or blockers.
- When ready, notify the user unless already authorized to merge. Green CI
  and comments never authorize a merge. Keep all protections: require clean
  independent review, all required checks passing and pin any authorized
  merge to the verified head. Closed without merge isn't success. The
  desktop confirms **every** linked PR merged before releasing the saved
  report for manual acceptance. Never mark Done automatically.
- Escape stops the turn, not the session. A managed worker marked `paused`
  keeps its slot and inbox. Its previous response and new `interrupted`
  event remain readable. Watchers and nested results cannot restart it.
  The owner can still ask for a decision with `agent needs-input`.
  Recording an answer doesn't itself start a turn or allow completion.
  Only when explicitly asked to continue, read `pinote response ID --json`
  and send `pinote message ID TEXT --reply-to EVENT --expected-updated-at REV`
  with the latest event for that launch and the current task revision.
  A worker `/reload` in the same Pi process preserves the link without
  rerunning the initial prompt. Compaction is part of the turn, not a result.
- If the worker tab is taken over after a report, leave it alone. The
  original process can signal `settled` after a same-task turn without
  sending its contents. A new turn makes the worker busy again. Wait for
  notifications, not a user watching the tab or a polling loop. An interrupted
  turn is not a settlement. Actual process exit is a separate notification.
  If a takeover or exit supersedes a report saved while waiting for PRs,
  merges alone cannot send it for human review. Reverify and resubmit the
  report against the new settlement or exit.
  After disconnect, read the settlement or exit and independently check
  the current launch, final delivery (including PR head and conflicts),
  tests, review and available CI evidence. Below `Preview:` in the completion
  report, start a new line with `Verification:` followed by evidence on that
  line. Neither signal proves success.
  Use Needs input only for human decisions or blockers; acceptance is human.
- Read the current response before sending one plain-text reply. A
  `queued` receipt names the event in `reply_to`; it does not confirm that
  Pi started the turn. The worker rechecks the task revision, session and
  editor before handing the message to Pi. No terminal keystrokes or command
  expansion. Manual takeover, detaching, or switching tasks or sessions
  ends the link. Never retry an uncertain send automatically.

The private local inbox (`notes.db.local.db` beside the resolved notes
database) is separate from task exports, session history and phone pairing.
Session IDs route within the local user account, not across security boundaries.

#### Agent fields

Fields are kept as history snapshots and shown under `## Agent` in terminal
listings and in Electron's preview, Archive and Later. Editing
task text leaves them intact. `list --json` does not include them; use `agent get`.

Two field names have meaning in the Pi footer: `PRs` (one GitHub or Forgejo URL
or Markdown link per line, with CI/merge status when that provider's watcher is
enabled; legacy `PR` values remain readable, see
[multiple PRs](../pi/README.md#multiple-prs)) and `Bar` (one field label per
line, shown as Markdown text).

See the [Pi extension](../pi/README.md) for `/pinote`, settings, footer status and
tools, and [field watchers](../pi/FIELD_EVENTS.md) for trusted executables that
run while the desktop is open. `pinote field-events` and `pinote task-events` expose
bounded, read-only field and task history. There is no cross-machine sync.

### Scheduled reminders

Schedule a note for a **future local date and time**. It leaves the active list
for the reminders list until due. Reminders are one-shot: when due they return
as unchecked active tasks with the same ID, text, tag, and history. Scheduling
an in-progress task clears its progress.

Due reminders return when Electron refreshes, including after it next opens or
resumes, or when a `pinote` command runs. There is **no background service,
wake-up alarm, or automatic Dunst notification** for timers.

- **CLI:** `pinote schedule ID "YYYY-MM-DD HH:MM"`, `pinote reminders`, and
  `pinote restore ID` to bring one back early. `pinote rm ID` archives a scheduled
  note and cancels its timer.
- **Electron:** **Later or reminder… → Set reminder** in a task's actions; **Menu → Later and
  reminders → Scheduled** lists, reschedules and releases them. The tag filter still applies
  when a reminder returns.
- **Time zones:** times are stored in UTC. Input without an offset uses the system
  timezone or an installed IANA zone such as `America/New_York`. If `TZ` is an
  unsupported POSIX rule or a custom zone file, give an explicit offset, such as
  `2030-09-18T14:30:00+02:00`; reminders then display in UTC.
- Ambiguous or nonexistent local times at daylight-saving changes are rejected;
  choose another time or use an explicit offset.
- Reminder changes and automatic activations are recorded in `pinote history ID`.

### Desktop behavior

Add, start, schedule, done, remove, restore, and import refresh **one** persistent
Dunst notification. `add --json`, `agent` commands, Electron changes and commands
run by Pi agents do not.

- A dismissed notification reopens on the next mutation or `pinote show`. Closing
  it never changes the notes. `--no-notify` suppresses the automatic refresh, not
  an explicit `show`.
- It previews the first 10 active notes, up to 180 characters each, as literal
  text. Dunst's pause, fullscreen, placement, and display policies still apply.
- Data is committed **before** notification delivery. If Dunst is missing or
  unavailable, mutations still succeed (exit 0) with a warning (silently on
  macOS when Dunst is missing). Do not repeat an
  add just because delivery failed.
- Exit codes: `pinote show` returns 1 on notification failure; validation/storage
  errors return 1; CLI syntax errors return 2.

To show the reminder at i3 login, use the absolute path from `command -v pinote`.
Pinote does not edit i3 configuration.

```i3
exec --no-startup-id /home/your-user/.local/bin/pinote show
```

## Import existing reminders

```sh
pinote import ~/Documents/reminders.md
```

Import is explicit, never runs during installation, and only reads the file.
Save the file as UTF-8, with or without a byte order mark. Use top-level
bullets for untagged notes, or a plain parent bullet for a tag with indented
child notes:

```markdown
- untagged note
- Work
  - prepare report
  - [x] send invoice
```

- Missing tags use the same base folder as `pinote agent create` without `--folder`;
  existing tags are reused case-insensitively. If an import fails, database
  changes roll back but directories already created may remain.
- Headings, blank lines, and other non-list text are ignored. Only one child-list
  level is supported, and code blocks are not.
- Checkbox bullets are always notes: `- [ ]` active, `- [x]` done, `- [~]` in
  progress. Their continuation lines, indented four spaces beyond the bullet,
  keep literal multiline text. Export uses this format.
- Each canonical source path is imported at most once, atomically, even if the
  file later changes. An empty import does not mark the source as imported; a
  copy at another path is a separate source.
- SQLite becomes the source of truth; editing the old file does not change pinote.

Export is a readable snapshot, **not** a backup: it omits IDs, tags, scheduled
notes and times (even with `--all`), agent fields, project selections, and history.

## Data, privacy, and backup

| Data | Location |
| --- | --- |
| Notes, history, agent fields, selections, pasted images | `$XDG_DATA_HOME/pinote/notes.db` (default `~/.local/share/pinote/notes.db`) |
| Electron drafts and UI state; window geometry | `electron/state.json` and `electron/window.json` beside `notes.db` ([details](electron.md#shared-tasks-separate-ui-state-and-recovery)) |
| Phone link pairing key and port | `electron/phone.json` beside `notes.db` ([details](phone-link.md)); receipts for imports from the phone are in `notes.db` |
| Logs, warnings, unexpected failures | stdout and `$XDG_STATE_HOME/pinote/app.log` (default `~/.local/state/pinote/app.log`) |

- `app.log` rotates at 1 MB, keeping three backups. Note text is not routinely logged there.
- With [task summaries](electron.md#agent-time-cost-and-summary) on, Pinote sends the summary model
  the task text, fields and your conversation with the agent on that task, never tool output.
- With the [judge](electron.md#judge) on for a task, Pinote sends the judge model the same, plus the diffs of its
  open PRs, the Markdown files it names or has attached, the state of its PRs and worktrees, and the titles of
  open tasks with the same tag. It reads the PRs
  from GitHub or your Forgejo instance, and merges them there if you allow that.
- The display lock lives in the data directory; it serializes mutations and
  notifications. Relative XDG paths are ignored. App directories and new files are private to
  the current user.
- There is no hard-delete command: done and removed notes remain recoverable.
- A pasted image typically adds 50–300 KB. An image that no task text or Electron
  draft uses is deleted, so history may refer to deleted images. The file only
  shrinks after SQLite `VACUUM`.
- Otherwise data stays local: no telemetry and no network calls. The only other network access is the
  Electron [phone link](phone-link.md), which is off until you turn it on. The database and exports are
  **not encrypted**, and notifications may remain in Dunst's history, so avoid
  secrets in notes.
- Uninstalling the tool does not delete data.

### Desktop backups

```bash
pinote backup                   # manual copy; prints the snapshot directory
pinote backup list              # JSON, newest first (times in Unix milliseconds)
pinote backup stats             # folder, policy, count, bytes and time range
pinote backup cleanup           # preview only (also accepts --dry-run)
pinote backup cleanup --yes     # apply the current policy, even if automatic cleanup is off
```

Backups default to `backups/` beside the canonical database. **Settings → Data**
in Electron saves the folder and policy to `backups.json` beside that database.
Changing folders does not move old backups. Only this database's Pinote snapshots
in the selected folder count; updater copies and unrelated files are left alone.

- **Auto backup** (off by default) checks when enabled, at Electron startup and
  every 15 minutes while running. It skips unchanged data and saves at most once
  per UTC day unless the latest automatic copy is missing or damaged. No
  background service runs while Electron is closed.
- **Cleanup** (off by default) runs only after a successful new backup. By
  default it keeps the newest automatic copy from each of seven distinct UTC
  days, then one per earlier week (Monday start) for four weeks. Only automatic
  copies that match their original checksums count toward these limits. Cleanup
  leaves damaged and manual copies untouched. With cleanup off, the folder can
  grow indefinitely.

Snapshots are **not encrypted**. Each contains:

- `notes.db`: tasks, their history and stored images.
- `notes.db.local.db`, when present: local run history, such as time, costs,
  slash commands, session links and agent replies. Snapshots made before backend
  0.115.0 do not have it.
- Electron's saved `state.json` and `window.json`, when present: drafts and
  window settings.

They do not include unsaved edits, Pi session files, phone pairing keys, custom
icon files or Pi configuration. Session links work only while their Pi session
files still exist.

To restore:

1. Stop Electron, Pi and all `pinote` commands. Never replace a live database.
2. Set aside the current `notes.db` and `notes.db.local.db`, each with any
   `-wal`, `-shm` and `-journal` files. Do this even if the snapshot has no
   `notes.db.local.db`: the current one can describe tasks that the snapshot
   does not have.
3. Copy `notes.db` and, if present, `notes.db.local.db` from the snapshot into
   place. The second must be readable only by you (`chmod 600`). For a database
   with another name, rename them to `NAME` and `NAME.local.db`.
4. To restore drafts and window settings, also copy the saved JSON files into
   the adjacent `electron/` directory.

Work done after the snapshot is not restored. An older snapshot without
`notes.db.local.db` restores tasks without their local run history. If the
current history file is left in place by mistake, new tasks skip the IDs it
already uses. Tasks cannot be added while that file is unreadable. Do not resume Pi sessions of tasks created after the snapshot:
their IDs can belong to new tasks.

Keep personal data out of Git. The checkout ignores `exports/`, `backups/`,
databases, draft caches, logs, local `MEMORY.md`/`REMINDER.md`, environment files
and key files; inspect staged files before publishing anything else.

### Upgrading for scheduled reminders

Back up `notes.db` first, then update every installation that opens the database
(Electron and the CLI used by Pi) together, and restart Electron.

- Schema 17 requires CLI 0.86.0+, Electron 0.136.0+ and pi-note 0.127.0+. Older clients cannot open the upgraded database.
- Since 0.28.0 the write lock no longer uses `flock` and does not exclude older
  versions; do not mix them.
- The first database open upgrades schemas 1–9 and 11–16 to **17** atomically, keeping note
  IDs, timestamps, tags, reminders, history, and import markers. Tasks from
  schema 1 or 2 start untagged. Schema 11 keeps existing assignments and
  counts ongoing tasks toward the limit. Schema 12 keeps dispatches and does
  not replay old feedback as a new reply. Earlier tasks are unassigned.
  Tasks already in review before schema 14 have no automatic worker cleanup.
  No execution ownership is inferred from handoff fields or prior sessions. An incompatible, unreleased
  prototype used schema 10; this build refuses it rather than guessing.
- New `done` events in `events` and `event_history` record `completion_kind`:
  `normal` for ordinary completion, `accepted` for human acceptance of an agent
  report, or `forced` for completing a managed task without acceptance. Earlier
  events and other actions have `NULL`. Restoring a task does not rewrite its completion history.
- History keeps the original event IDs and values. Events reference shared text
  and field versions. The migration does not discard old autosaves. Freed database
  pages are reused by SQLite; the file need not shrink immediately.
- Edits and tag changes keep the task ID and record old/new values in history.
  Electron groups typing into [checkpoints](electron.md#composer-and-editor);
  CLI and agent writes still record each change immediately.

`pinote-gui` and the Python `note` CLI are no longer provided. An installed Python
`note` cannot open schema 17. Before upgrading the database, run
`npm install -g ./backend` after building, then check that `pinote` and `note`
both resolve to the Node CLI. Electron does not read GTK's unsaved input or edit drafts
(`gui-draft.txt`, `gui-edit-drafts/` beside `notes.db`); save unfinished edits
before upgrading, or copy their text from those files.
