# Pinote for Android

[Quickstart](../README.md) · [CLI and data](usage.md) · [Electron](electron.md) · [Development](development.md)

A task editor for the phone. Tasks are written and kept on the phone, and sync
with Pinote on the computer when you ask, over the local network. It is for
Android 15.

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

- **Saving** needs nothing from you. The first text after the `#` adds the task;
  what is typed after it is saved within a second, and at once when the app is
  left. Nothing is shown while that works. **Not saved**, with **Retry**, appears
  only when a save failed and stays until one succeeds; the tasks stay in the
  app meanwhile, so keep it open. A task written or erased down to nothing but markers is not kept.
- **+** saves what is in the editor and clears it for the next task.
- The **tag** button chooses, creates or clears the task's tag. A new task
  starts with the tag of the task that was in the editor before it, also after
  the app was closed.
- The text is Markdown **source**, styled as typed: headings, bold, italic,
  code and links, with their markers left visible.
- **Enter** follows the [desktop editor](electron.md#composer-and-editor): after
  the title or a bullet it starts a bullet, after a line ending in `:` it nests
  one level, on an empty nested bullet it steps out one level, and on an empty
  top-level bullet it ends the list. So do **#**, typed at the start of a line
  below the title or in an empty bullet to make it a heading, **-** in a heading
  without text, and **Backspace** at the start of a bullet's text or after a
  heading's marker, which steps one level out.
- The bar above the keyboard has what a phone keyboard lacks. **Outdent** and
  **Indent** move a bullet one level, or change the level of a heading below the
  title. **Heading** and **Bullet** turn the line into one, or back into text.
  **Bold**, **Italic** and **Code** put their markers around the selection, or
  around the caret; **Link** adds `[text](address)`.
- **Undo** takes back the last step; typing without a pause is one step.
- **More** has **Complete**, **Share**, **Copy** and **Delete**. Completing or
  deleting the task leaves the editor ready for a new one.

## Tasks

The list button opens the tasks on this phone, also those a sync brought, each with its title (the
first line) and tag, the one changed last on top. Tasks in progress come first.

- Tap a task to edit it; changes are saved to that task.
- Press and hold a task for **Start** or **Stop**, **Complete** or **Reopen**,
  and **Delete**.
- The filter button shows how many tasks are listed and limits them to one tag
  or to untagged ones. **Search** finds text anywhere in a task.
- **More → Show completed** lists completed tasks too.
- **More → Keep running in background** keeps the app open after you leave it,
  so that it is back at once from the launcher. After the phone restarts or the
  app is updated it starts again in the background, which makes the next
  launch faster too. It is off at first; **Stop running in background** turns
  it off. While on, Android lists Pinote among its active apps, where **Stop**
  ends it for now but leaves the setting on. It holds about 25 MB of memory and
  uses next to no battery while you are not using it.
- **+** starts a new task.

## Sync with the computer

The phone syncs with the Electron window through its
[phone link](phone-link.md), on the same Wi-Fi.

1. **Pair once:** on the computer open **Settings → Phone** and switch on
   **Allow a paired phone to connect**. On the phone open **Tasks → More → Pair
   with computer** and point the camera at the code. The camera is used only
   for this scan. **Pair again** replaces the pairing, for example after **New
   pairing code** on the computer.
2. **Sync:** with the link switched on, tap the **sync** button in the Tasks
   bar; its badge counts the tasks the next sync sends. Nothing can be changed
   until the sync ends; **Cancel** stops waiting, and the next sync makes up for
   it. Then the phone shows how many tasks it sent, received and removed, and
   how many the computer did not take, such as one with a character it
   refuses. The computer's window shows the details. The tasks the sync added
   or changed are tinted in the list until the next sync or until Android
   closes the app.

What a sync does is in [Phone link](phone-link.md#what-a-sync-does). In short:
the phone sends every task written on it, and receives the computer's open
tasks; after that, edits, tags, states and deletions pass both ways. A tag or
state changed on both sides keeps the computer's; a text edited on both sides
keeps the computer's, and the phone's becomes a new task titled `[phone] …` on
both. The tag lists offer the computer's tags too.

A sync that fails says why, with what to check, **Try again** and, where a new
code may help, **Pair again**. The phone keeps its changes for the next one.
What the computer took before the failure is not taken twice.

## Limits

- Tasks reach the computer only when you sync, with the link switched on in the
  open Electron window.
- A scheduled task on the computer is open on the phone; reminders stay on the
  computer.
- The tasks are not in any backup or device transfer, and uninstalling the app
  deletes them. **Share** and **Copy** take a task's text out.
- No images, templates, reminders or agent fields.
