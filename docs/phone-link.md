# Phone link

[Quickstart](../README.md) · [CLI and data](usage.md) · [Electron](electron.md) · [Development](development.md)

Send selected tasks as **independent copies** between [Android](android.md)
and one or more Electron instances on the same network. There is no sync.
Update both apps to transfer images; existing pairings and tasks stay in place.
Text transfers still work with earlier protocol-2 apps. Older desktops send
only image references. If the receiving app is too old for image transfers,
the updated sender asks you to update it rather than dropping attachments.

## Use

The phone side is [Pinote for Android](android.md).

1. Open **Settings → Phone** in the Electron window and turn on **Allow a paired
   phone to connect**. Pinote asks for confirmation before it opens the port.
2. In the app on the phone, open **Tasks → More → Pair with computer** and scan
   the QR code. The code holds this computer's local addresses, the port and
   the pairing key. This is needed once: the phone stays paired while the link
   is off.
3. **Phone → PC:** check tasks, tap the up arrow and choose the computer.
   The phone remembers successful sends by destination, warns on a repeat
   and keeps the selection. The PC lists the new tasks and any new tags,
   which have no folder until you choose one.
4. **PC → phone:** Ctrl/Cmd+click a title, select tasks and click **Phone**.
   Allow the connection if prompted. Open Pinote on the phone and leave
   both apps open until the PC confirms delivery. No incoming phone port
   or background service is needed.
5. The link switches off when you turn it off, when Electron closes or
   after 10 minutes without a request. **New pairing code** replaces the
   key and port. Forget the old entry on Android and scan the new code.

Copies carry text, tag, state and stored images referenced by the selected
tasks. Both devices reuse images they already have by SHA-256. References to
unavailable images remain text. Existing tag spelling wins on the PC.
Reminders, agent fields, Pi sessions and history stay behind. Later edits,
completion and deletion never propagate. Cancel stops waiting but cannot
recall a copy already delivered. Check the destination if unsure.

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

The only operation is `transfer`. An explicit phone send includes a batch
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
