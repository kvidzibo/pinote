# Phone link

[Quickstart](../README.md) · [CLI and data](usage.md) · [Electron](electron.md) · [Development](development.md)

The phone link lets one paired phone add tasks to Pinote and read the open task
list over the local network. It is **off by default** and off again whenever
Pinote starts: you switch it on when you want to send from the phone. It is the
only part of Pinote that accepts network connections.

## Use

The phone app is Pinote for Android 15. It is not published: build and install
it as [Development](development.md#android-app) describes. Without it, leave the
link off.

1. Open **Settings → Phone** in the Electron window and turn on **Allow a paired
   phone to connect**. Pinote asks for confirmation before it opens the port.
2. Scan the QR code with Pinote on the phone. The code holds this computer's
   local addresses, the port and the pairing key. This is needed once: the
   phone stays paired while the link is off.
3. The link switches off when you turn it off, after 10 minutes without a
   request from the paired phone, and when Pinote closes. Turn it on again, and
   confirm, before sending from the phone. A new pairing code starts the 10
   minutes again, to leave time for the scan.
4. **New pairing code** replaces the key and the port. Phones paired before stop
   working until they scan the new code.

### On the phone

1. **Scan the pairing code** opens the camera, which is used for nothing else.
   A code that cannot be used is explained and the camera keeps looking. A new
   scan, from **Computer**, replaces the pairing; **Unpair** there forgets it.
2. **Notes**: write a note, optionally pick a tag, and keep it with **+**. Notes
   wait on the phone, also while the link is off, and can be edited until they
   are sent. The tags offered are those of the last refresh.
3. Switch the link on at the computer, then **Send all**. Notes go one at a
   time, oldest first; **Stop**, or leaving the app, ends the run after the note
   in progress. Nothing is sent in the background or retried by itself.
4. A note the computer refuses stays, with the computer's message. When the
   computer cannot be reached the message lists what to check, the usual cause
   first.
5. **Sent, no reply** marks a note whose request left without an answer. **Send
   all** sends it again under the same ID, which adds nothing while the computer
   remembers that ID (see `add` below for when it does not). To be sure, look
   on the computer first and use the two actions of the next step.
6. **To check on the computer** holds notes that may already be there: the
   computer said so, or the phone was paired again before an answer came. They
   are never sent by themselves. Look on the computer, then choose **It is
   there**, which removes the note from the phone, or **It is not there**,
   which makes it a new note to send.
7. **Tasks** shows the open tasks as of the last refresh, read-only. It is
   refreshed after a complete **Send all** and by the refresh button. A long
   note or task is cut after six lines; tap it to read all of it.

## Limits

- The link works only while it is switched on in the open Electron window, and
  only when the phone can reach this computer directly, normally on the same
  Wi-Fi. A firewall on the computer must allow the port shown under **Address**.
- A new address, for example after the router assigns another one, needs a new
  scan.
- The code lists this computer's private addresses (`10.*`, `172.16–31.*`,
  `192.168.*`), or its other IPv4 addresses when it has none.
- The phone can add tasks and list open tasks and tags. It cannot edit, complete
  or delete tasks, and it cannot read archived or scheduled ones.
- Images are not transferred.
- A note from the phone is added as if typed in the window. While the window is
  read-only, shows a saved-state warning or is closing, notes are refused and
  stay on the phone. A note that the window refuses or cannot save is explained
  there; one refused before it reaches the window, such as empty text, is
  explained only to the phone.
- The link can always be switched off, also while the window is read-only.

## Security

- Anyone who sees the QR code can pair. Treat it like a password and create a
  new code if it was exposed.
- Every request and reply is encrypted and authenticated with the 256-bit
  pairing key. Without the key the port gives only an empty error or closes
  the connection, and reveals nothing.
- The key is stored unencrypted in `electron/phone.json` beside `notes.db`,
  readable only by your user. The phone keeps it in the Android Keystore, where
  the app can use it but neither the app nor a backup can read it back.
- A captured request cannot be read. It can be replayed only while its
  timestamp is within five minutes of the computer's clock, so for at most ten
  minutes. Replaying a note that was added, or whose outcome was reported as
  uncertain, adds nothing while its ID is remembered (see `add` below for when
  it is not). A replayed note that was refused outright is judged again, like a
  new one.

## Protocol

Version 1. A phone client needs only this section.

### Pairing code

The QR code holds a URI:

```
pinote://pair?v=1&h=192.168.1.20,10.0.0.5&p=51234&k=<key>&n=<computer name>
```

| Parameter | Meaning |
| --- | --- |
| `v` | Protocol version, `1` |
| `h` | Comma-separated IPv4 addresses to try, in order |
| `p` | TCP port |
| `k` | Pairing key: 32 random bytes, base64url without padding (43 characters) |
| `n` | Computer name, for display only |

### Transport

Each request is `POST http://<host>:<port>/v1` with a sealed frame as the body.
The reply is `200` with a sealed frame. Any other request, an unreadable frame,
or a body over 256 KiB gets no sealed reply: an empty `404`, another HTTP error
status, or a closed connection.

A frame is `nonce (12 bytes) | ciphertext | tag (16 bytes)`: AES-256-GCM under
the pairing key, with a fresh random nonce, over UTF-8 JSON. The additional
authenticated data is:

- request: the ASCII bytes `pinote-phone/1 request`
- reply: the ASCII bytes `pinote-phone/1 response` followed by the 12-byte nonce
  of the request it answers

### Requests

Every request is a JSON object with `v` (`1`), `ts` (the phone's clock in
milliseconds since the Unix epoch) and `op`. A request whose `ts` differs from
the computer's clock by more than five minutes is refused.

| `op` | Further members | Successful reply |
| --- | --- | --- |
| `list` | none | `{"ok":true,"tasks":[{"id":7,"text":"…","state":"active","tag":null}],"tags":["Work"]}` |
| `add` | `id`, `text`, `tag` | `{"ok":true,"task":7,"duplicate":false}` |

- `list` returns the open tasks, `active` or `in_progress`, once the saves in
  progress on the computer have finished.
- `add` takes `id`, a lowercase UUID chosen by the phone for this note; `text`;
  and `tag`, an existing tag name or `null`.
- `text` is saved with CRLF turned into LF and surrounding whitespace removed.
  What remains must not be empty, must have at most 32768 Unicode code points,
  and must contain no control characters other than tab and newline. The text
  as sent must not exceed 65536 UTF-16 code units. A client
  should check this itself: the reply to such a note may only say that the
  computer could not save it.
- Sending the same `id` again adds nothing and returns the same `task` with
  `"duplicate":true`. Pinote remembers the last 1000 IDs, so a phone can retry
  until it gets a reply. The IDs are saved after the task: if Pinote is
  interrupted in between, or cannot write `phone.json`, and is then restarted, a
  retry adds the note again.
- A `tag` that is not saved on the computer at that moment is refused; `list`
  returns the current ones. As with a task typed in the window, a tag deleted
  in the instant between that check and the add is created again.
- Pinote answers at most four requests at once and refuses further ones with a
  failure to retry. It accepts at most eight connections and drops further ones
  without a reply, so a client should send its notes one at a time. It drops a
  connection that stops reading a reply for 30 seconds.
- A failure is `{"ok":false,"error":"<message for the user>"}`.
- A failed `add` with `"uncertain":true` means the note was submitted and the
  computer could not confirm the outcome, or did not within 45 seconds: the
  task may exist. An `add` can take up to 90 seconds to be answered, longer
  behind other notes. Sending the same `id` again gets the same
  reply and adds nothing. The user checks for the task on the
  computer, then either discards the note or sends it under a new `id`. `list`
  cannot settle this: it omits a task already completed or scheduled, and a
  note unconfirmed after 45 seconds may still be saved a moment later.
