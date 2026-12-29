# Pinote for Android

[Quickstart](../README.md) · [CLI and data](usage.md) · [Electron](electron.md) · [Development](development.md)

A task editor for the phone. Keep tasks on Android 15 and send selected
copies to or from computers on the local network.

## Install and update

Each version is an APK on the repository's
[releases](https://github.com/kvidzibo/pinote/releases), named
`android-v<version>`. It is in no app store.

- **By hand:** download `pinote-<version>.apk` in the phone's browser and open
  it. Android asks once to let the browser install apps. A newer APK installs
  over the app and keeps the tasks.
- **[Obtainium](https://github.com/ImranR98/Obtainium):** add
  `https://github.com/kvidzibo/pinote` as an app. It then reports each new
  release and installs it.

An app built locally without the release key, as
[Development](development.md#install-on-the-phone) describes, is signed with
another key: uninstall it first, which deletes its tasks. **Share** or **Copy**
their text out before.

## Writing a task

The app opens on a new task that already holds `# `, with the keyboard up: type
the title. Opening the app from the launcher starts a new task each time; the
earlier ones are under **Tasks**. Coming back from another app keeps the task
being written.

Back in the editor saves and opens **Tasks**, or leaves the app when there are
no tasks. Back in **Tasks** leaves the app.

- **Saving** needs nothing from you. The first text after the `#` adds the task;
  what is typed after it is saved within a second, and at once when the app is
  left. Autosaves are silent. **Not saved**, with **Retry**, appears
  only when a save failed and stays until one succeeds; the tasks stay in the
  app meanwhile, so keep it open. A task written or erased down to nothing but markers is not kept.
- **+** saves what is in the editor and clears it for the next task.
  **Task added** appears briefly above the formatting bar when a new task is saved this way.
  Turn on **Tasks → More → Enter on empty line saves** to do the same by
  pressing **Enter** on an empty line. From a title, press **Enter** three
  times: start a bullet, leave the list, then save. This is off by default.
- The **tag** button chooses or clears the task's tag. **New tag…** saves
  the tag and applies it. A new task starts with the previous task's tag,
  even after you close the app.
- **Tag → New tag… → From PC** suggests tags from paired computers, even
  offline. It skips everything already in the tag menu, including **Other tags**.
  Type to filter, or tap a suggestion to fill in the name. Only **Use** saves
  and applies it. If nothing matches, you can still type a new tag.
- **Tag → Manage tags…** lets you add a tag with **+** without changing the
  current task. Checked tags stay in the list even when no task uses them.
  Uncheck a tag to remove it without changing any tasks. You can check it
  again before closing the dialog. Unsaved tags still in use or selected
  appear under **Other tags**.
- The text is Markdown **source**, styled as typed: headings, bold, italic,
  code and links, with their markers left visible.
- **Enter** follows the [desktop editor](electron.md#composer-and-editor): after
  the title or a bullet it starts a bullet, after a line ending in `:` it nests
  one level, on an empty nested bullet it steps out one level, and on an empty
  top-level bullet it ends the list. So do **#**, typed at the start of a line
  below the title or in an empty bullet to make it a heading, **-** in a heading
  without text, and **Backspace** at the start of a bullet's text or after a
  heading's marker, which steps one level out.
- On the first line (the title), typing `/` or tapping **Slash command** (`/`)
  inserts a slash at the cursor. Below the title, either starts a command on
  the last line, reusing an empty final line, bullet or heading. Slashes in
  HTTP(S) addresses, commands and fenced code stay literal, as do slashes
  when the task ends inside a fence.
- Swipe through the suggestions above the bar, or type to narrow them. Tap
  a name to insert it. **Enter** immediately after choosing a name at the
  end saves the task and starts the next one, like **+**. Otherwise, including
  after typing arguments, Enter works normally. Choosing a name never runs Pi.
  Suggestions come from paired computers over [Phone Link](phone-link.md).
  The phone keeps the names offline until you forget the computer. Without
  suggestions you can still type a command.
- The bar above the keyboard has what a phone keyboard lacks. **Outdent** and
  **Indent** move a bullet one level, or change the level of a heading below the
  title. **Heading** and **Bullet** turn the line into one, or back into text.
  **Bold**, **Italic** and **Code** put their markers around the selection, or
  around the caret; **Link** adds `[text](address)`.
- **Tasks → More → Customize bottom bar** changes the order of the buttons
  above the keyboard. Drag the handles and check the preview, then **Save**.
  **Reset** restores the default order in the preview; **Cancel** discards
  changes. The order is saved on this phone only.
- **Undo** takes back the last step; typing without a pause is one step.
- **More** has **Complete**, **Set reminder…**, **Share**, **Copy** and **Delete**. Completing or
  deleting the task leaves the editor ready for a new one.

## Images

Use **Attach image** in the bar above the keyboard to pick a photo, or
**Take photo** to use the camera. Pinote inserts a marker at the caret.
Tap a thumbnail to view or remove the attachment. **Undo** works here too.

The phone saves a WebP copy (up to 2560 pixels on the long side, 4 MiB per
image) in its private database, not a link to the original. Identical bytes
share one copy. Removing the last reference releases it once the editor no
longer needs it for Undo. **Copy** and **Share** send only Markdown text,
including the image references. Use Phone Link to send the images too.

## Tasks

The list button opens the tasks on this phone, including received copies, each with its title (the
first line) and tag, the one changed last on top. Tasks in progress come first.

- Tap a task to edit it; changes are saved to that task.
- Press and hold a task for **Start** or **Stop**, **Complete** or **Reopen**,
  and **Delete**. For unfinished tasks, the menu also lets you set, change
  or cancel a [reminder](#reminders).
- The filter button shows how many tasks are listed and limits them to one tag
  or to untagged ones. Turn off **More → Show tag filter** to hide the button
  and clear the tag filter. The app remembers this setting on this phone.
- **Search** finds text anywhere in a task.
- **More → Show completed** lists completed tasks too.
- Tap **Select tasks** (stacked checkmark next to Search), then tap rows to
  check or uncheck them. **Select all** checks every task matching the current
  tag, search and completed-task settings, including rows offscreen.
  **Clear all** unchecks everything without leaving selection mode.
  Tap **×** or press Back to return to the same list without a selection.
- **More → Keep running in background** keeps the app open after you leave it,
  so that it is back at once from the launcher. After the phone restarts or the
  app is updated it starts again in the background, which makes the next
  launch faster too. It is off at first; **Stop running in background** turns
  it off. While on, Android lists Pinote among its active apps, where **Stop**
  ends it for now but leaves the setting on. If you allow notifications for
  reminders, Android also shows **Pinote is ready** while the background
  service runs. It holds about 25 MB of memory and
  uses next to no battery while you are not using it.
- **+** starts a new task.

## Reminders

After typing a task, tap the bell next to the camera above the keyboard.
Allow notifications and pick a date and time. The bell turns blue. Tap the
bell or the time above it to change the reminder, or **×** to cancel it.

You can also use **More → Set reminder…** in the editor or press and hold an
unfinished task in the list. A blue bell and the scheduled date and time
appear below the task’s tag. Use the same menu to change or cancel the
reminder. Completing or deleting the task cancels it too.

Tap the notification to open the task, or expand it to snooze without opening
Pinote. **1 hour** and **3 hours** count from the tap. **Tomorrow** uses the
original scheduled time on the next local calendar day, even if the notification
arrived late. For example, snoozing a 14:30 reminder at 14:45 gives you
14:30 tomorrow. Each time you swipe the notification away, Pinote reminds
you again one hour later. A notification still showing when the phone restarts
appears again afterwards.

Reminders work without **Keep running in background**. For precise timing,
enable **Settings → Apps → Special app access → Alarms & reminders → Pinote**.
Without that access Android can delay delivery by up to an hour, or longer
under battery restrictions. Reminders stay on the device
where you set them; sending a task only sends a copy of the task.

## Send and receive

1. In Electron, turn on **Settings → Phone → Allow connection**. On
   Android, open **Tasks → More → Pair with computer** and scan the QR code.
   Repeat once per computer. **More → Paired computers** lets you forget a
   computer and its sent history without deleting tasks.
2. Tap **Select tasks**, check one or more tasks, then tap **Send to PC**
   (up arrow). Choose a computer by name, port and address. The rows show where
   they went and stay checked. The confirmation after sending offers **Delete
   from phone**, which deletes only the phone copies of the tasks just sent.
   Or tap **Done** to keep them, then send to another PC or tap **Delete
   selected**. Sending to the same PC again
   asks before making duplicates.

   To skip the choice, open **More → Paired computers** and tap the star next to
   a computer. **Send to PC** then goes straight to that default PC, except for
   repeats. Hold the arrow, or use **More → Send options…** in the editor, for
   another PC or a live task. Tap the star again to clear the default.
3. To receive, keep Pinote open. It checks the paired computers for tasks
   explicitly sent from Electron. Received rows are highlighted. **Keep
   running in background** does not enable background transfers.

### Live tasks

After pairing, turn on **Live tasks** in Electron's Phone settings. Use a tag
that already has a folder on the PC. Write a task and tap the cat icon next to
the bell above the keyboard. This opens **Send to PC** with **Live task** on.
Choose the computer and tap **Start in Kitty** to send the text as your first
Pi prompt.

**More → Send to PC** still sends a copy. You can also select
one unfinished task in the list, tap **Send to PC** (hold it if you set a
default PC) and turn on **Live task**.

**Task** shows the read-only original. Tapping a reminder for a live task
opens the conversation. Back returns to **Tasks**.

**Output** renders the conversation as Markdown. New output scrolls into
view automatically. Scroll up to pause and return to the bottom to resume.
Tap a tool row for previews; the time is the sum of reported tool durations,
including parallel calls.

Type a follow-up at the bottom. **Expand reply** opens a full-screen editor
with Undo and the Markdown bar in your chosen order. Enter adds a line,
not a new task. Collapse to read the conversation without losing your place
in the reply. Unsent drafts are saved on this phone per live session.

Tap **Attach image** to choose a screenshot or photo, or **Take photo** in
the expanded editor. Tap a thumbnail to preview or remove it. **Send reply**
queues the text and images together without changing the original task.
For images, use desktop 0.76.0+ and pi-note 0.73.0+ with a model that accepts
images. Start a new session after updating the PC.

While Pi works, **Stop Pi** interrupts only the current turn, not queued
replies. It does not undo completed work. Update Electron and the Pi extension
if the button is missing. The task list shows progress and new replies.
Reopen a live task to catch up. The phone checks while Pinote is visible.
When a live session ends, a task marked done on the PC also moves from
**In Progress** to **Completed** on the phone. Just quitting Pi or losing
the connection doesn't complete it. Use **Tasks → More → Show completed**
to read the saved output of a completed task.

If Pi exits while you’re composing, open **Output → Saved replies**. Long-press
to copy draft text, or tap a photo and choose **Save image**. A reply marked
**Reply not confirmed** may already have reached Pi. Check the PC before
reusing it. Neither viewing nor saving sends a reply or changes the original
task. Ended sessions no longer accept retries.

Completing or deleting the phone copy does not stop Pi on the PC.

See [Phone link](phone-link.md#live-tasks) for setup, privacy and retry details.

## Google Drive backups

Off by default. Requires Google Play services, a Google account and a build
[registered for Drive](development.md#google-drive-setup). No computer is needed.

1. Open **Tasks → More → Google Drive backups → Connect Google account**.
   Choose an account and grant access to Pinote's private app data.
2. Tap **Back up now**. Check **Last backup** before relying on it.
   Turn on **Back up daily when tasks change** for automatic backups. Android
   chooses the time when a network is available, including mobile data. Check
   this panel for errors; force-stopping Pinote can delay the job.
3. On this phone or a replacement, connect the same account and tap **Restore…**.
   Pick a timestamp and confirm. This **replaces** phone tasks, not a merge.
   Pinote first verifies the selected backup and saves the current tasks to
   Drive. If that fails or tasks change meanwhile, it won't replace them.
   **Before restore** lets you recover the previous tasks, not everything
   on the phone.

**Restoring permanently erases phone-only live conversations, pending replies,
unsent drafts and reply photos.** Neither regular Drive backups nor **Before
restore** include them. Cancel and save anything you need first.

Backups contain all tasks, including completed ones, their attached images, timestamps and
saved tags, not deleted tasks, reminders, computer pairings or settings. Restoring
cancels reminders for the tasks it replaces. Existing pairings on
the phone survive a restore, but sent history is cleared. Sending a restored
task can duplicate it on a computer. The desktop database isn't backed up.

Drive encrypts the data, not with a separate password. Pinote can't see
other Drive files. The snapshots are hidden from the Drive file list and
separate from Android device backups. Each snapshot is limited to 8 MiB,
including encoded images. If the snapshot is too large, backup fails rather
than skipping images. This also applies to the safety copy before restore.
Older, text-only backups still restore, but cannot supply missing images.
Pinote keeps the latest copy for seven distinct UTC days and four earlier
weeks, plus the previous copy if made the same day and the latest safety
copy. Each installation cleans up only its own history on regular backups.
**Disconnect account** stops daily backups and forgets the account locally.
It doesn't erase backups or revoke Google's permission. Deleting Pinote's
hidden app data in Drive removes the backups.

## Limits

- Tasks reach the computer only when you send them, with the link switched on in the
  open Electron window.
- A scheduled task on the computer is open on the phone; reminders stay on the
  computer.
- Android system backups and device transfer exclude Pinote. Uninstalling it
  deletes local tasks. **Share** and **Copy** take a task's text out.
- No templates or agent fields.
