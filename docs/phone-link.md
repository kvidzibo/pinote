# Phone link

[Quickstart](../README.md) · [CLI and data](usage.md) · [Electron](electron.md) · [Development](development.md)

Send selected tasks as **independent copies** between [Android](android.md)
and one or more Electron instances on the same network. Optionally start a
[live Pi conversation](#live-tasks) from the phone. Ordinary copies never sync.
Update both apps to transfer images; existing pairings and tasks stay in place.
Text transfers still work with earlier protocol-2 apps. Older desktops send
only image references. If the receiving app is too old for image transfers,
the updated sender asks you to update it rather than dropping attachments.

## Use

The phone side is [Pinote for Android](android.md).

1. Open **Settings → Phone** in the Electron window and turn on **Allow
   connection**. Pinote starts listening on the local network. The phone button
   in the toolbar is the same switch.
2. In the app on the phone, open **Tasks → More → Pair with computer** and scan
   the QR code. The code holds this computer's local addresses, the port and
   the pairing key. This is needed once: the phone stays paired while the link
   is off.
3. **Phone → PC:** tap **Select tasks**, check tasks, tap the up arrow
   and choose the computer. A [default PC](android.md#send-and-receive) skips
   the choice.
   The phone remembers successful sends by destination, warns on a repeat
   and keeps the selection. The PC lists the new tasks and any new tags,
   which have no folder until you choose one.
4. **PC → phone:** Ctrl/Cmd+click a title, select tasks and click **Phone**.
   This turns on the link if it’s off. Open Pinote on the phone and leave
   both apps open until the PC confirms delivery. No incoming phone port
   or background service is needed.
5. The link switches off when you turn it off, when Electron closes or
   after 10 minutes without a request unless **Live tasks** is on. To allow one
   transfer at a time, turn on **Turn off after receiving**: the link then
   switches off a few seconds after tasks from the phone are saved, and
   refuses other transfers until then. It stays on while a **Send to Phone**
   is waiting or **Live tasks** is on. The choice is
   remembered; the phone stays paired. **New code** replaces the
   key and port. Forget the old entry on Android and scan the new code.

Copies carry text, tag, state and stored images referenced by the selected
tasks. Both devices reuse images they already have by SHA-256. References to
unavailable images remain text. Attached Markdown files are not sent: the task
keeps its link, and the PC says how many files were left out. Existing tag spelling wins on the PC.
Reminders, agent fields, Pi sessions and history stay behind. Later edits,
completion and deletion never propagate. Cancel stops waiting but cannot
recall a copy already delivered. Check the destination if unsure.

## Tag suggestions

When Pinote comes to the foreground or reconnects, the phone automatically
requests each paired computer's tag names. **Tag → New tag…** lists names
missing from the phone's tag menu under **From PC**. Sync alone never adds,
renames or removes a local tag. Forgetting a computer clears its offline
suggestions, not tags you saved.

**Anyone with the pairing code can request tag names while the link is on,
even with Live tasks off.** Tag folders and tasks are not part of the reply.
Older computers without this feature still transfer tasks.

## Slash suggestions

When the phone connects, it requests personal Pi prompt names from the
paired computer. Type `/` in the [Android task editor](android.md#writing-a-task)
to see suggestions, even offline. Forgetting the computer removes its cached
names. **Anyone with the
pairing code can request these names even when Live tasks is off.** Names
can reveal private project details. Electron shares the same suggestions as
its editor, not file paths or template contents. Looking up names does not
run Pi or transfer tasks.

## Live tasks

1. Update Android, Electron, its backend and the Pinote Pi extension. Make sure
   `pi` is on Electron's PATH, Kitty works and Pi can start in the project's
   folder without interactive setup. The folder must be assigned to an existing
   desktop tag. No folder or command supplied by Android is run.
2. Pair normally. On the PC, turn on **Settings → Phone → Live tasks**.
   **Anyone with the pairing code can now run Pi
   with your permissions in any configured project, read live output, send
   prompts and interrupt active turns.** Trust the phone and everyone with the code. This permission keeps
   the listener open until disabled or Electron quits. It is off at startup.
3. On Android, write a task with that exact tag. Tap the cat icon above the
   keyboard, choose the computer and tap **Start in Kitty**. The PC
   imports an in-progress task, opens a new Kitty tab or window and sends your
   text to Pi. The command is always `pi`, not a custom desktop action.
4. In **Output**, read replies, expand tool previews, and send more instructions.
   **Stop Pi** requests an interruption of the displayed turn only. It cannot
   undo changes, cancel queued phone replies or end sharing. If Kitty has
   locally queued messages, stop the turn there instead.
   A reply is queued on the computer until Pi is idle. A delivery receipt means
   accepted by the PC, not that a model turn succeeded. Entering text in Kitty
   also shares it. Connection loss does not stop the run. Reopen the phone app
   to catch up. No phone background service is required.
5. Stop sharing by disabling live tasks or the link, changing the pairing,
   quitting Electron, or leaving this task/session in Pi. This does not undo
   instructions already delivered. The phone can still read cached output.
   A closed session cannot be restarted from its history.

If a launch response is lost, send the **same unchanged live task** to the
same computer. Pinote reuses its launch ID. If interrupted between import and
launch, it will not risk starting twice; check the task and Kitty on the PC.
If the desktop cannot confirm the import or launch, it pauses writes and
keeps your drafts. After checking, use the desktop notice to enable writes.
Acknowledging the notice does not retry the import or launch.

While the session is open, **Retry reply** uses the same reply ID.
**Edit reply** returns the text and
photos to the composer so you can fix a rejected reply. Editing or dismissing
an uncertain reply does not cancel delivery. Check Kitty before sending an
edited copy: it will have a new ID.

Reply images are sent to Pi as model input. The desktop caches them in
`electron/live.db` for the run, separate from task attachments. Like other
model input, they can remain in Pi's session or with the model provider.
Unsent drafts, including their photos, stay on the phone. After a session
ends, **Output → Saved replies** lets you copy draft and unconfirmed reply
text and save photos without sending anything.

Only live sessions publish visible user and assistant text and tool previews,
not hidden reasoning, system prompts or the saved Pi session file. Output may
include secrets. It is stored unencrypted in `electron/live.db` beside the
desktop task database (beside the target if `notes.db` is a symlink) and
cached in Android app storage. The cache is not
included in Drive backups. Delete a phone task to remove its local history;
the PC and Pi keep their own records.

## Limits

- The link works only while it is switched on in the open Electron window, and
  only when the phone can reach this computer directly, normally on the same
  Wi-Fi. A firewall on the computer must allow the port shown under **Address**.
- A new address, for example after the router assigns another one, needs a new
  scan.
- The code lists this computer's private addresses (`10.*`, `172.16–31.*`,
  `192.168.*`), or its other IPv4 addresses when it has none.
- Up to 20,000 tasks, 4 MiB of task data and 8 MiB of encoded image data
  (about 6 MiB of images) per transfer. If a task is invalid, the
  PC refuses the whole batch. Select fewer tasks or correct the problem.
- One receiving phone per PC pairing key. Do not share a code across phones.
- A read-only, closing or recovering window does not transfer tasks.
- The link can always be switched off, also while the window is read-only.

## Security

- Anyone who sees the QR code can pair. Treat it like a password and create a
  new code if it was exposed.
- Every request and reply is encrypted and authenticated with the 256-bit
  pairing key. Without the key the port gives only an empty error or closes
  the connection, and reveals nothing.
- The key is stored unencrypted, with the timestamp of the last request taken, in `electron/phone.json` beside `notes.db`,
  readable only by your user.
- A captured request cannot be read, and is refused when sent again: requests
  are taken in the order of their timestamps, and the last one taken is saved
  with the pairing.

## Protocol

Version 2. A phone client needs only this section.

### Pairing code

The QR code holds a URI:

```
pinote://pair?v=2&h=192.168.1.20,10.0.0.5&p=51234&k=<key>&n=<computer name>
```

| Parameter | Meaning |
| --- | --- |
| `v` | Protocol version, `2` |
| `h` | Comma-separated IPv4 addresses to try, in order |
| `p` | TCP port |
| `k` | Pairing key: 32 random bytes, base64url without padding (43 characters) |
| `n` | Computer name, for display only |

### Transport

Each request is `POST http://<host>:<port>/v1` with a sealed frame as the body.
The reply is `200` with a sealed frame. Any other request, an unreadable frame,
or a body over 12 MiB gets no sealed reply: an empty `404`, another HTTP error
status, or a closed connection.

A frame is `nonce (12 bytes) | ciphertext | tag (16 bytes)`: AES-256-GCM under
the pairing key, with a fresh random nonce, over UTF-8 JSON. The additional
authenticated data is:

- request: the ASCII bytes `pinote-phone/2 request`
- reply: the ASCII bytes `pinote-phone/2 response` followed by the 12-byte nonce
  of the request it answers

### Requests

Every request is a JSON object with `v` (`2`), `ts` (the phone's clock in
milliseconds since the Unix epoch) and `op`. A request whose `ts` differs from
the computer's clock by more than five minutes is refused, and so is one whose
`ts` is not greater than that of the last request taken: a later attempt must
carry a later `ts`, so that an earlier one arriving after it changes nothing. A failure is
`{"ok":false,"error":"<message for the user>"}`.

For tag suggestions send exactly `{"v":2,"ts":1765000000000,"op":"tags"}`.
The reply, for example `{"ok":true,"tags":["Home","Work"]}`, contains up to
4096 sorted tag names. An empty list clears this computer's cached names.
A failed request leaves the previous list intact.

For slash suggestions send exactly `{"v":2,"ts":1765000000000,"op":"prompts"}`.
No other fields are accepted. The reply is, for example,
`{"ok":true,"prompts":["check.v2","review"]}`: up to 4096 sorted, distinct
names without the leading slash or file extension. The list may be empty.
Filter on the phone; do not send the draft or typed prefix.

The copy operation is `transfer`. An explicit phone send includes a batch
UUID and a nonempty list of tasks with distinct positive safe integer IDs:

```json
{"v":2,"ts":1765000000000,"op":"transfer","batch":"5f0c2c0e-8f0e-4a43-9d0b-0d0c4b8d2f11",
 "tasks":[{"id":12,"text":"# Milk","tag":"Home","state":"open"}]}
```

The tag may be null. State is `open`, `in_progress` or `done`. IDs are
local: the recipient assigns new ones. The PC replies `{"ok":true}` after
import. Retrying the same batch has no further effect.

For attached images the phone includes an `images` object keyed by SHA-256,
initially with null values. If any are missing, the PC returns
`{"ok":true,"missing":[…]}` without importing. The phone sends the same
batch with a fresh timestamp and base64 values for just those hashes.
The PC checks references, hashes and image limits before committing.

While visible, Android checks each saved PC about every four seconds with
`tasks:[]`, `attachments:true`, no batch and optionally `ack` naming the last batch saved from
that PC. An idle PC replies `{"ok":true}`. Otherwise it includes
`delivery: {batch, tasks, hashes}`. The phone can request missing images
with `tasks:[]`, `attachments:true`, the delivery's `batch` and a `fetch`
array of hashes. The PC returns an `images` object only for hashes in that
pending delivery. The phone verifies them before saving. The PC
holds one batch in memory until acknowledged, cancelled or disconnected.
It repeats the same batch until acknowledged. The phone saves a batch only
once, then acknowledges it in a subsequent check.

### Live requests

Use `op:"live"`, a stable `run` UUID for this task and pairing, and `after`
(the last saved event sequence, initially 0). Include one of:

- `start:{id,text,tag}` for a launch, optionally with the same top-level image
  manifest and missing-image exchange as a transfer;
- `reply:{id,text}` for a follow-up (fresh UUID per message, reused on retry,
  at most 16,384 UTF-16 code units). Optional top-level `images` uses the
  same offer and missing-image exchange as a launch, scoped to this run.
  Use Markdown references `![image](pinote:sha256-<hash>)` in the text.
  The PC verifies the image bytes and hashes before queuing the reply
  (6 MiB total). Never retry an image reply as text alone;
- neither for a poll.

A successful page is `{ok:true,live:{run,status,queued,draft,events,more}}`.
Status is `starting`, `working`, `idle`, `offline`, `closed` or `failed`.
The draft is temporary streaming text. Save up to 32 ordered
`{seq,kind,text,detail,at}` events (kinds: `you`, `pi`, `tool`, `notice`,
`error`; times in Unix milliseconds) before advancing the cursor. If `more`
is true, poll again immediately, even if the session has ended.
On the last `closed` page, `taskDone:true` means the imported PC task is
marked done. Only then does Android complete the linked in-progress task.
Older desktops omit this flag; closing a session alone is not completion.
