# Android app: plan for the first version

[Quickstart](../README.md) · [CLI and data](usage.md) · [Electron](electron.md) · [Development](development.md)

A plan, partly built: `android/` holds the build, the link and the stores with
their unit tests, and an empty activity ([Steps](#steps) 1 and 2). The screens
and the scanner do not exist yet.
The app is a client of the [phone link](phone-link.md), protocol 1, and changes
nothing in that protocol or in the desktop application.

## Scope

The first version does:

- Pair by scanning the QR code from **Settings → Phone**.
- Write a note and pick an existing tag. Notes stay on the phone until sent.
- **Send all**, started by hand, after the link is switched on at the computer.
  The link is off whenever Pinote starts and switches itself off after 10
  minutes without a request, so this is needed before most sends. The pairing
  is kept: switching on again needs no new scan.
- Show the open task list, read-only, refreshed by hand while the link is on.

It does not:

- Edit, complete or delete tasks, or transfer images.
- Work in the background, retry by itself, or work away from the home network.
- Ship through the Play Store.

## Decisions

| Question | Decision |
| --- | --- |
| Toolkit | Kotlin, Jetpack Compose with Material 3, one activity, no navigation library |
| Android version | `minSdk` 35 and `targetSdk` 35: Android 15, the one phone it is for |
| QR scanner | CameraX for the preview and frames, ZXing `core` to decode: neither needs Google Play services |
| Pairing key | Imported into the Android Keystore as a non-exportable AES-GCM key |
| Notes and cached lists | One JSON file per kind in the app's private storage, replaced atomically |
| HTTP | `HttpURLConnection`; cleartext allowed for the whole app, which talks only to the paired computer |
| Build | Gradle wrapper committed in `android/`; no Gradle installation |
| Tests | JVM unit tests in CI; emulator tests and screenshots locally |
| Delivery | Debug-signed APK installed with `adb install -r` |
| Crypto check | Fixed frames in the repository, checked by both the desktop tests and the Android tests |

### Toolkit and Android version

Compose keeps a four-screen app in a few files and is the toolkit Android
documents first. The alternative, XML views, needs no extra libraries but more
code for the same lists and state.

`minSdk` 35 claims only what is tested: the phone runs Android 15, and
`android-35` is the only platform and emulator image installed here. Lowering it
later costs a retest, not a redesign. `targetSdk` stays at 35 for the first
version: from `targetSdk` 37 Android blocks local network access until the
`ACCESS_LOCAL_NETWORK` runtime permission is granted, which belongs to a later
version.

Android 15 draws apps that target 35 edge to edge, so every screen pads for the
system bars and the keyboard.

### QR scanner

CameraX (`camera-camera2`, `camera-lifecycle`, `camera-view`) delivers frames to
ZXing `core`, a pure Java decoder restricted to QR codes. Both are Apache-2.0 and
ship inside the APK.

- Rejected: ML Kit and the Google code scanner. One needs Play services, the
  other adds a large proprietary model.
- Rejected: `zxing-android-embedded`. It wraps the same decoder in an old camera
  API and its own activity.
- Fallback: the `zxing-cpp` Android wrapper, also free of Play services, if the
  real phone reads the code poorly. It decodes better but is native code that JVM
  unit tests cannot load.

The scanner asks for the camera permission when it opens. A refusal shows why the
camera is needed and a button that asks again. Android stops showing its dialog
after a second refusal, so the button then opens the app's page in the system
settings instead, where the permission can be granted.

### Pairing

The scanned text must be a `pinote://pair` URI that passes all of these, or the
app says which one failed and stays as it was:

- `v` is `1`. Another number is reported as "update Pinote on the phone or the
  computer".
- `h` is one or more dotted IPv4 addresses. Host names are refused: the app never
  resolves names.
- `p` is a port from 1024 to 65535.
- `k` is 43 base64url characters that decode to 32 bytes.
- `n` is shown only, cut to 64 characters.

A valid code replaces the previous pairing. The cached tags and tasks are
cleared, as they belong to the previous computer, and a `list` reply is kept
only if the pairing is still the one it was requested under. Notes waiting on the phone are
kept, and those already sent without an answer change state, as described under
[Notes on the phone](#notes-on-the-phone).

No other application can start pairing: the app registers no handler for
`pinote://` links, because a link from elsewhere could pair the phone with
someone else's computer.

### Pairing key storage

The key is imported into the Android Keystore (`KeyProtection`, AES, GCM, no
padding, encrypt and decrypt) and the scanned bytes are then dropped. The app can
use the key but cannot read it back, and neither can a backup or a file copy.
Addresses, port and computer name are not secret and go into a private file.

- The Keystore chooses the 12-byte nonce of each request itself, which is the
  fresh random nonce the protocol asks for.
- `android:allowBackup="false"`, with data extraction rules that exclude
  everything: a restored copy would hold notes and addresses without the key.
- **Unpair** deletes the Keystore entry and the pairing file.
- If Android loses the key, for example after a factory reset, the app shows "not
  paired" and the code is scanned again.
- Rejected: `EncryptedSharedPreferences`, which is deprecated and still leaves the
  key readable by the app.

### Notes on the phone

A note gets its lowercase UUID when it is kept. The phone then normalises the
text the way the computer does (`validate_text` in `backend/src/compat.ts`):
CRLF becomes LF and surrounding whitespace is removed, using the same character
set as `strip` there. It keeps, shows and sends the normalised text, and keeps
it only if the computer would accept it:

1. It is not empty, also by the link's own check, JavaScript `trim()` in
   `parsePhoneRequest`. Its whitespace set is ECMAScript's, which includes
   U+FEFF: for example U+FEFF, space, U+FEFF is refused.
2. It has at most 32768 code points. That also keeps it under the protocol's
   65536 UTF-16 units and the sealed request under 256 KiB.
3. It holds no control character other than tab and newline and no unpaired
   surrogate.

The text being typed is saved as it changes, in the same file as the notes, so it
survives the app being closed and is emptied in the same write that keeps it.

A note is in one of three states:

| State | Meaning | Sent by Send all | Editable |
| --- | --- | --- | --- |
| To send | Every request sent for this ID, if any, was refused outright | Yes | Yes, see below |
| Sent, no reply | A request for this ID went out and its outcome is unknown | Yes, unchanged, with the same ID | No |
| To check | The computer answered "may already be on the computer", or the phone was paired again after "sent, no reply" | No | No |

Rules behind the table:

- **An ID never stands for two different texts.** A note that may have reached
  the computer is frozen: text, tag and ID.
- Editing a "to send" note that was sent before, and refused, gives it a new
  ID. The refused request could still be accepted if it were replayed, and the
  computer would then answer the old ID as a duplicate while holding the old
  text. Such a replay, by someone who captured the request within the ten
  minutes [Phone link](phone-link.md) describes, would add the old text as a
  task of its own; the phone cannot learn of it.
- "Sent, no reply" is saved before each request leaves, so it also holds after
  the app is killed mid-request.
- While a request for a note is under way, the note shows "Sending" and offers
  no action at all: neither editing nor the two actions below. They return when
  the request has ended, with or without a reply. Otherwise a note that is
  merely slow could be declared missing, sent under a new ID, and then be added
  twice.
- A refusal outright returns the note to the state it had before that request.
  So does a request for which no connection was made.
  A note that was "to send" is "to send" again: every request the phone
  sent for its ID was answered and none added it, however many there were. A note that was
  already "sent, no reply" stays so: the refusal, for example a busy or clock
  message that the computer sends before it looks at the ID, proves nothing
  about the earlier request whose answer never came.
- Notes in "sent, no reply" and "to check" remember when they were sent and to
  which pairing: the computer's name and a random number that each scan stores
  with the pairing. A "sent, no reply" note of another pairing than the current
  one counts as "to check": only the computer that received a note remembers
  its ID, and the phone cannot tell a new code from the same computer apart
  from another computer. This is read from the note each time, not rewritten
  when the code is scanned, so an interrupted scan cannot leave such a note
  ready to send.
- Both of these states offer the two actions described under
  ["May already be on the computer"](#may-already-be-on-the-computer), the only
  way to edit such a note or to drop it.

Sending "sent, no reply" notes again under the same ID is what the protocol
provides the ID for. It has the gaps that [Phone link](phone-link.md) names: the
computer remembers the last 1000 IDs, and it forgets an ID when Pinote restarts
after it could not write `phone.json` or was interrupted between saving the task
and saving the ID. In those cases the retry adds the task a second time. The
first needs 1000 other notes in between; the others are accepted for this
version, and the note's "Sent, no reply" label with its time lets the user check
on the computer first.

The tag chooser lists the tags from the last successful refresh, plus "no tag",
so a note can be tagged while the link is off. Before any refresh it offers only
"no tag". A tag deleted on the computer since is refused there when the note is
sent; the note then shows the computer's message and the user picks another tag
or none.

### Send all

Notes go one at a time, oldest first, as the protocol advises. Nothing is sent
ahead of the notes: an unreachable computer, a wrong key, clocks that disagree
or a deleted tag show in the answer to a note, as described below.

1. Send each "to send" and "sent, no reply" note with `add`:
   - `ok: true`, with or without `duplicate`: the note is deleted from the phone.
   - `ok: false` with `uncertain`: the note becomes "to check"; the run continues.
   - `ok: false` otherwise: the note shows the computer's message and returns
     to the state it had before this request; the run continues.
   - No address accepted a connection: nothing left the phone, so the note
     returns to the state it had before this request. The run stops, as the
     next request would fail the same way.
   - Connected, but no valid reply: the note stays "sent, no reply" and the run
     stops. This includes an error status such as 404: the computer sends it for
     what it could not open, but the phone does not rely on that.
2. Report the counts: sent, refused, to check, not sent.
3. If the run was not stopped, send `list` so that the task list and the tags
   are current. Its failure is shown and changes no note.

A "sent, no reply" note that the computer keeps refusing, for example because
its tag was deleted, is resolved by hand with the two actions below.

**Stop** ends the run after the note in progress, and so does the app leaving
the screen: the request in progress is not cancelled, but no further note and no
`list` is sent until the user starts **Send all** again. Nothing is scheduled.

Transport rules:

- Timeouts: 3 seconds to connect to each address, 30 seconds for a `list` reply
  and 150 seconds for an `add` reply, since the computer may take 90 seconds and
  longer behind other notes.
- Addresses are tried in the order of the code, the one that last worked first.
- Redirects are not followed and no proxy is used, so a request goes only to an
  address and port from the pairing code.
- A request is written once. `HttpURLConnection` can silently send a POST again
  when the connection drops before an answer; the body is therefore sent in
  fixed-length streaming mode, which cannot be replayed, and a test with a
  server that drops the first connection checks that no second request
  arrives.
- A reply counts as valid only with status 200, a frame that opens under the key
  and the request's nonce, and a JSON object with a boolean `ok`.
- Reading a reply stops at 64 MiB, the most the computer's backend hands the
  window for a task list (`electron/src/backend.ts`); a longer one is no valid
  reply. A `list` reply that the phone cannot hold in memory is caught and
  shown as "The task list is too large for this phone". It affects only the
  task list and the tag chooser: sending notes needs no `list`.

### "May already be on the computer"

Such a note moves to its own group, **To check on the computer**, above the notes
to send. It shows the note, when it was sent, the name of the computer it was
sent to, and why it is there: the computer's message, or "No answer came before
this phone was paired again". It is never sent by **Send all**. After the
computer's message the same ID only gets the same reply; after a new pairing the
phone may be talking to another computer. The task list does not settle either:
the task may be completed, scheduled or saved a moment later.

The user looks on that computer and picks one of two actions:

- **It is there**: deletes the note from the phone.
- **It is not there**: asks "If the task is on the computer after all, this adds
  it a second time", then makes it a new note: a new ID, the state "to send",
  editable again.

"Sent, no reply" notes show the same two actions, for the user who would rather
check than send again.

Both states survive restarts. "To check" also survives a new pairing, which
turns "sent, no reply" into "to check". The count beside **Send all**
names the groups, for example "3 to send · 1 to check".

### Link off or computer unreachable

The phone cannot ask the computer why it does not answer, and the same signal
has several causes: a refused connection means the link is off, a new pairing
code moved the port, or the address now belongs to another device; an empty 404 means a wrong key, or a link that reached its
10 idle minutes a moment ago. So each message says what happened and lists the
remedies, the usual one first, without naming one cause as fact.

| What happened | Shown |
| --- | --- |
| Every address refused the connection | "The connection to *name* was refused. The phone link is off when Pinote starts and after 10 minutes without use: on the computer open Settings → Phone and switch it on, then try again. If a new pairing code was created there or the computer's address changed, scan the code again." |
| No address answered in time, or no route | "Could not reach *name*. Check that the phone is on the same Wi-Fi as the computer and that the link is on in Settings → Phone. If the computer's address changed, scan the code again." |
| Connected, but no answer in time, status 404 or another error status, or a reply that does not open | "*Name* gave no usable answer. Switch the link off and on in Settings → Phone and try again. If this repeats, scan the code again." |
| Sealed failure from the computer | The computer's own message, for example the clock or busy message |

When an `add` connected and got no valid reply, the message ends with "The note may have been added; it stays marked Sent, no
reply."

The same messages answer a failed refresh of the task list.

The message stays above the list until the next attempt. Writing notes, the note
list and the last task list keep working throughout: the task list shows
"As of *time*" and is never cleared by a failed refresh. Nothing retries by
itself.

### Plain HTTP

Android refuses cleartext HTTP for apps that target API 28 or later. The app sets
`android:usesCleartextTraffic="true"`.

- A network security configuration cannot do it more narrowly: it allows
  cleartext per domain name, not per address range, and the addresses are known
  only after pairing.
- It costs no confidentiality: every body is an AES-256-GCM frame, and the app
  makes no other request. It has no web view, no analytics and no update check,
  and connects only to the addresses and port from the pairing code.
- Rejected: a raw socket, which the cleartext policy does not cover but which
  means writing an HTTP client by hand.

Permissions: `INTERNET` and `CAMERA`, nothing else.

### Screens

1. **Not paired**: one explanation and a scan button.
2. **Notes**: the editor with the tag chooser and a keep button, the "to check"
   group, the notes to send, and **Send all** with its counts.
3. **Tasks**: open tasks with their tag, in-progress ones marked, "As of *time*"
   and a refresh button.
4. **Computer**: its name and addresses, scan a new code, unpair.

Action buttons are icons with a content description and a tooltip. The icons are
vector drawables kept in `android/app/src/main/res`, not an icon library.

## Layout

```
android/
  gradlew, gradle/wrapper/, settings.gradle.kts, build.gradle.kts, gradle/libs.versions.toml
  app/src/main/      manifest, UI, res
  app/src/main/…/link/   frames, protocol, pairing URI, HTTP client: no Android imports except the Keystore key
  app/src/main/…/store/  notes, pairing and cached lists; Send all and refresh
  app/src/test/      JVM unit tests
  app/src/androidTest/   emulator tests
```

Application ID `io.github.kvidzibo.pinote`, version `0.1.0`, versioned on its
own like `pi/`. JSON through `kotlinx.serialization`, as Android's built-in
`org.json` does not run in JVM unit tests.

## Build and test

### What is on this machine

| Needed | Found |
| --- | --- |
| JDK | Temurin 21 in `~/Android/jdk-21`. The system Java is an OpenJDK 25 runtime without a compiler and is not used |
| Android SDK | `~/Android/Sdk`: platform `android-35`, build-tools 35.0.1 and 36.0.0, which the plugin installed for itself, platform-tools, command-line tools, emulator |
| Emulator | Image `android-35` `google_apis` `x86_64`; `/dev/kvm` is writable; no virtual device yet |
| Gradle | Not installed: the wrapper downloads it. Downloads and caches are kept in `~/Android/gradle`, not `~/.gradle` |

Neither JDK 21 nor the SDK tools are on `PATH`. Every command below runs with:

```sh
export JAVA_HOME=~/Android/jdk-21 ANDROID_HOME=~/Android/Sdk GRADLE_USER_HOME=~/Android/gradle
export PATH="$JAVA_HOME/bin:$ANDROID_HOME/platform-tools:$ANDROID_HOME/cmdline-tools/latest/bin:$ANDROID_HOME/emulator:$PATH"
```

### Toolchain

- Android Gradle plugin 9.5.3, which needs Gradle 9.6.0 or later and JDK 17 or
  later, and bundles Kotlin support; the wrapper runs Gradle 9.9.3. The plugin's
  own Kotlin is 2.2.10, too old to read `kotlinx.serialization` 1.13.0, so the
  root build file pins the Kotlin plugin to 2.5.0.
- Gradle and the compile tasks both run on JDK 21 from `JAVA_HOME`. No toolchain
  download is configured; CI installs JDK 21 with `actions/setup-java`.
- All versions are pinned in `gradle/libs.versions.toml`; no dynamic versions.
- Newer build-tools or a newer platform that the plugin or CameraX require are
  installed into the existing `~/Android/Sdk` with `sdkmanager`.

### Getting the wrapper without Gradle

1. Download the Gradle distribution to `/tmp` and compare its SHA-256 with the
   one Gradle publishes.
2. Run that copy once: `gradle wrapper --gradle-version <version>
   --gradle-distribution-sha256-sum <sum>` in `android/`.
3. Compare `gradle-wrapper.jar` with Gradle's published wrapper checksum, then
   commit `gradlew`, the jar and `gradle-wrapper.properties`.

After that, `./gradlew` is the only entry point.

### Tests

| Kind | Covers | Runs |
| --- | --- | --- |
| JVM unit | Frames against the fixed vectors; request and reply JSON; pairing URI checks; text rules; the note states above, including "killed mid-request", a refused retry, an edit after a refusal and a new pairing | CI and locally: `./gradlew testDebugUnitTest` |
| JVM unit with a local HTTP server | Refused, timeout, 404, redirect, unreadable reply, wrong reply nonce, oversized reply; **Send all** order and stop rules | Same |
| QR decoding | A generated QR image of a pairing URI through the same decoder | Same |
| Emulator | The screens, driven by Compose tests; screenshots with `adb exec-out screencap` into `/tmp` | Locally: headless emulator (`-no-window`) |
| End to end | The app in the emulator against the real Electron window | Locally, one script |
| Real phone | Camera scan, install, a note sent over Wi-Fi | By hand |

The end-to-end script starts Electron the way `electron/tests/phone-e2e.mjs`
does, switches the link on and reads the pairing URI. The listener binds
`0.0.0.0`, so the emulator reaches it at `10.0.2.2`. The script passes the URI
with that address to an instrumented test, which pairs without the camera,
writes a note, sends it and refreshes; the script then checks the task in the
Electron window. Pairing without the camera exists only in the test APK.

CI gets one job for `android/`: `./gradlew testDebugUnitTest lintDebug
assembleDebug`. Emulator and end-to-end tests stay local.

Not covered by anything automatic: the camera reading a real screen. The
emulator's virtual camera is not a substitute, so this is checked on the phone.

### Crypto against the desktop

Apart from the vectors, the desktop tests seal with random nonces and open their
own output, and `seal` cannot be given a nonce.

`electron/tests/phone-vectors.json` holds a key, a request payload as exact
text, its nonce and frame, and a reply payload with its frame, bound to the
request's nonce. It was generated once with `node:crypto` using the parameters
of `seal`, without a change to production code.

- The desktop unit tests open both frames with the real `unseal` and compare the
  payloads, and check that the reply does not open as a request or under another
  nonce. That makes the file the desktop's own statement of the format.
- The Android unit tests read the same file by relative path. Sealing the request
  text with the given nonce must give the frame byte for byte, and the reply must
  open to its payload. Only tests pass a nonce; the app lets the Keystore pick.
- The vectors compare bytes of sealed text, not JSON objects, because two JSON
  writers need not order or escape alike.

The end-to-end script is the second check, against the running application.

## Delivery

1. On the phone, enable developer options and USB debugging, connect it by USB
   and accept the computer.
2. `./gradlew assembleDebug`, then `adb install -r
   app/build/outputs/apk/debug/app-debug.apk`.

Updates install the same way and keep the pairing and the notes, as long as the
APK is signed with the same key: the debug key in `~/.android/debug.keystore` on
this computer. A build signed elsewhere needs an uninstall first, which deletes
the notes waiting on the phone.

A debug build can be inspected over `adb` by a computer the phone has accepted,
including the waiting notes; the pairing key still cannot be read out. A release build with
its own signing key removes that and is left for the version that is published.

## Steps

Each step is one pull request.

1. **Vectors**: `electron/tests/phone-vectors.json` and the desktop test.
2. **Build and core**: the wrapper, `link/` and `store/` with
   their unit tests, an empty activity, the CI job.
3. **App**: scanner, the four screens, emulator tests and screenshots; the
   end-to-end script; this document replaced by a section in
   [Development](development.md) and updated use steps in
   [Phone link](phone-link.md).
4. **On the phone**: install, scan, send and refresh over Wi-Fi; fix what that
   shows.

## Still to set up

- The emulator needs a virtual device, created under the existing `~/.android`
  with step 3.
