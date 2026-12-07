# Phone link

[Quickstart](../README.md) · [CLI and data](usage.md) · [Electron](electron.md) · [Development](development.md)

The phone link lets one paired phone sync its tasks with Pinote over the local
network. It is **off by default** and off again whenever Pinote starts: you
switch it on when you want to sync. It is the only part of Pinote that accepts
network connections.

## Use

No phone app uses the link at present: [Pinote for Android](android.md) keeps
its tasks on the phone and does not connect yet. What follows is the computer's
side, for a client that speaks the [protocol](#protocol).

1. Open **Settings → Phone** in the Electron window and turn on **Allow a paired
   phone to connect**. Pinote asks for confirmation before it opens the port.
2. Scan the QR code with the phone. The code holds this computer's
   local addresses, the port and the pairing key. This is needed once: the
   phone stays paired while the link is off.
3. Sync from the phone. When the sync changed something, the window shows a
   **Phone sync** report; see [below](#the-report).
4. The link switches off when you turn it off, after 10 minutes without a
   request from the paired phone, and when Pinote closes. Turn it on again, and
   confirm, before syncing. A new pairing code starts the 10 minutes again, to
   leave time for the scan.
5. **New pairing code** replaces the key and the port. Phones paired before stop
   working until they scan the new code; what they synced stays linked.

## What a sync does

- **To the phone:** every `active` task the phone does not have yet. From then
  on the phone hears of every change to that task: its text, tag and state, and
  its removal. Tasks that are in progress, done or scheduled when first seen are
  not sent.
- **From the phone:** every task written there, with its tag and state, and
  every later change to a synced task. A task deleted on the phone is removed
  here; it stays in the archive and can be restored.
- **Tags:** the phone receives the names of all saved tags. A tag that exists
  only on the phone is saved here without a folder; a name that differs from a
  saved one only by case becomes the saved one.
- **Numbers:** each side numbers its tasks itself. The phone learns this
  computer's number for each task and names synced tasks by it.
- **Changes on one side** are taken by the other.
- **Changes on both sides:** for the tag and the state, the computer's value
  stays and the phone takes it. For the text, the computer's text stays and the
  phone's is added as a new task whose title starts with `[phone]`; both tasks
  are then on both sides.
- **Reminders** stay on the computer: the phone sees a scheduled task as open,
  and completing or starting it on the phone ends its reminder.
- Agent fields, Pi sessions, history and images are not transferred. A text
  with a pasted image keeps its image reference, which the phone cannot show.

### The report

The report lists, with each task's number and title (a task that could not be
taken has no number on the computer):

- **Needs attention:** tags that came from the phone, with a button to choose
  their folder; texts edited on both sides; and tasks the computer could not
  take, such as one without text.
- **Added from phone**, **Sent to phone**, **Changed** and **Removed on phone**.
  A removed task has a **Restore** button; restored, it returns to the phone
  with the next sync.

A task that is still open opens for editing when clicked. Closing the report
discards it: nothing in it is needed later. A sync that changed nothing shows
only a notice.

## Limits

- The link works only while it is switched on in the open Electron window, and
  only when the phone can reach this computer directly, normally on the same
  Wi-Fi. A firewall on the computer must allow the port shown under **Address**.
- A new address, for example after the router assigns another one, needs a new
  scan.
- The code lists this computer's private addresses (`10.*`, `172.16–31.*`,
  `192.168.*`), or its other IPv4 addresses when it has none.
- A phone whose changed tasks do not fit one request, 4 MiB or 20000 tasks,
  cannot sync: changes cannot be sent in parts.
- One phone at a time. A second phone, or the same phone after its data was
  cleared, starts over: its tasks are added again and it receives the open
  tasks again. So does the phone after `notes.db` was replaced by an older
  copy.
- While the window is read-only, shows a saved-state warning or is closing, a
  sync is refused and changes nothing; the phone keeps its changes for the next
  one.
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
or a body over 4 MiB gets no sealed reply: an empty `404`, another HTTP error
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

The only `op` is `sync`:

```json
{"v":2,"ts":1765000000000,"op":"sync","link":"5f0c…","last":3,
 "tasks":[{"id":12,"pc":null,"text":"# Milk","tag":"Home","state":"open"},
          {"id":4,"pc":7,"text":"","tag":null,"state":"deleted"}]}
```

| Member | Meaning |
| --- | --- |
| `link` | The `link` of the last reply that carried one, or `null` |
| `last` | The `seq` of the last reply received under this link, or `0` |
| `tasks` | Every task of the phone that changed since the last request that got a reply with `seq`; at most 20000, in a sealed request of at most 4 MiB |
| `id` | The phone's own number for the task: a positive integer of at most 2^53 − 1, never reused, once per request |
| `pc` | The computer's number for it, or `null` while the phone has not learnt one |
| `text`, `tag` | As on the phone; ignored for a deleted task |
| `state` | `open`, `in_progress`, `done` or `deleted` |

A request whose `link` is not the computer's current one, or whose `last` is
ahead of the computer's `seq` (its database is older than the phone's last
sync), changes no task. The computer forgets what it had agreed with the phone
before, takes a new `link` and tells the phone to start over:

```json
{"ok":true,"reset":true,"link":"9a1e…"}
```

The phone then forgets every `pc`, keeps the new `link`, sets `last` to `0`
and syncs again with all its tasks. Otherwise the reply is:

```json
{"ok":true,"seq":4,"ids":[[12,31]],
 "tasks":[{"pc":9,"text":"Call","tag":null,"state":"in_progress"},{"pc":8,"state":"deleted"}],
 "tags":["Home"],"refused":[]}
```

| Member | Meaning |
| --- | --- |
| `seq` | To send as `last` next time |
| `ids` | For each request task sent with `pc` `null` and taken: its `id` and its `pc` from now on |
| `tasks` | What the phone must now hold under each `pc`: a task it lacks is added, a `deleted` one deleted |
| `tags` | Every saved tag name |
| `refused` | The `id`s of request tasks whose text or tag cannot be saved |
| `more` | Present, and `true`, when further tasks wait that did not fit this reply, whose `tasks` take at most 32 MiB: the phone syncs again |

- The phone applies only the reply to the last request it sent: once it has
  sent another attempt, an earlier one's reply is discarded.
- The phone applies `ids` first, then `tasks`, and saves them together with
  `seq`: by naming a `seq` it confirms having everything that reply held. It
  must not let the user change tasks between building the request and applying
  the reply.
- A task in `tasks` that the phone lacks can be in any state but `deleted`.
- Text is saved with CRLF turned into LF and surrounding whitespace removed.
  What remains must not be empty, must have at most 32768 Unicode code points,
  and must contain no control characters other than tab and newline. A tag is
  one line of at most 64 characters. A new task that fails this is refused and
  stays only on the phone; for a synced one nothing the phone changed is taken,
  and it gets the computer's values back.
- A phone that got no reply sends the same request again, with what changed
  since: tasks already taken are recognised by their `id` and added once.
- Until a reply is confirmed by a later `last`, the computer takes the phone
  to hold what it held before that reply, and sends its tasks again.
- The title of a `[phone]` copy has the mark after any heading marks; a text at
  the length limit is cut at its end to make room.
- Pinote answers at most four requests at once and refuses further ones with a
  failure to retry. It accepts at most eight connections and drops further ones
  without a reply. It drops a connection that stops reading a reply for 30
  seconds.
