# Android app: plan for the first version

[Quickstart](../README.md) · [CLI and data](usage.md) · [Electron](electron.md) · [Development](development.md)

A plan, not a description of existing code: nothing under `android/` exists yet.
The app is a client of the [phone link](phone-link.md), protocol 1, and changes
nothing in that protocol or in the desktop application.

## Scope

The first version does:

- Pair by scanning the QR code from **Settings → Phone**.
- Write a note and pick an existing tag. Notes stay on the phone until sent.
- **Send all**, started by hand, after the link is switched on at the computer.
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
camera is needed and a button that asks again.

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

A valid code replaces the previous pairing. Notes waiting on the phone are kept;
the cached tags and tasks are cleared, as they belong to the previous computer.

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

A note gets its lowercase UUID when it is kept, and is checked then against the
protocol's text rules, so a note the computer must refuse never enters the list:
not empty after trimming, at most 32768 code points after CRLF becomes LF, at
most 65536 UTF-16 units as typed, no control characters except tab and newline.

The text being typed is saved as it changes, so it survives the app being closed.

A note is in one of three states:

| State | Meaning | Sent by Send all | Editable |
| --- | --- | --- | --- |
| To send | Never sent, or refused outright by the computer | Yes | Yes |
| Sent, no reply | A request went out and no valid reply came back | Yes, with the same ID | No |
| To check | The computer answered "may already be on the computer" | No | No |

The rule behind the table: **an ID never stands for two different texts.** The
state "sent, no reply" is saved before the request leaves, so it also holds after
the app is killed mid-request. Such a note is sent again unchanged under the same
ID, which the computer recognises. A note refused outright was not added, so
editing it is safe and gives it a new ID.

The tag chooser lists the tags from the last successful refresh, plus "no tag",
so a note can be tagged while the link is off. Before any refresh it offers only
"no tag".

### Send all

Notes go one at a time, oldest first, as the protocol advises.

1. Send `list`. It proves that the computer is reachable, the key is right and
   the clocks agree before any note leaves, and it refreshes tags and tasks. If
   it fails, nothing was sent and the reason is shown.
2. Mark notes whose tag is no longer in that list "This tag no longer exists on
   the computer" and skip them: the user picks another tag.
3. Send each remaining note with `add`:
   - `ok: true`, with or without `duplicate`: the note is deleted from the phone.
   - `ok: false` with `uncertain`: the note becomes "to check"; the run continues.
   - `ok: false` otherwise: the note stays "to send" and shows the computer's
     message; the run continues.
   - No valid reply: the note stays "sent, no reply" and the run stops, as the
     next request would fail the same way.
4. Send `list` again so the task list shows what was added, then report the
   counts: sent, refused, to check, not sent.

**Stop** ends the run after the note in progress. Leaving the app does not
cancel the request in progress, but nothing is scheduled: if Android kills the
app, the remaining notes wait for the next **Send all**.

Timeouts: 3 seconds to connect to each address, 30 seconds for a `list` reply and
150 seconds for an `add` reply, since the computer may take 90 seconds and longer
behind other notes. Addresses are tried in the order of the code, the one that
last worked first. A reply counts as valid only with status 200, a frame that
opens under the key and the request's nonce, and a JSON object with a boolean
`ok`. Reading stops at 32 MiB, far above any real task list.

### "May already be on the computer"

Such a note moves to its own group, **To check on the computer**, above the notes
to send. It shows the note, when it was sent and the computer's message. It is
never sent by **Send all**, because the same ID only gets the same reply, and
the task list does not settle it: the task may be completed, scheduled or saved a
moment later.

The user looks on the computer and picks one of two actions:

- **It is there**: deletes the note from the phone.
- **It is not there**: asks "If the task is on the computer after all, this adds
  it a second time", then gives the note a new ID and the state "to send".

The state survives restarts and a new pairing. The count beside **Send all**
names both groups, for example "3 to send · 1 to check".

### Link off or computer unreachable

The phone cannot ask the computer why it does not answer, so the message follows
from what the connection did:

| What happened | Shown |
| --- | --- |
| Every address refused the connection | "*Name* is reachable, but the phone link is off. On the computer open Settings → Phone, switch the link on, then try again." |
| No address answered in time, or no route | "Could not reach *name*. Check that the phone is on the same Wi-Fi and that the link is on in Settings → Phone. If the computer's address changed, scan the code again." |
| Connected, but status 404 or a reply that does not open | "*Name* did not accept this phone's pairing. Scan the code in Settings → Phone again." |
| Sealed failure from the computer | The computer's own message, for example the clock or busy message |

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
  gradlew, gradle/wrapper/, settings.gradle.kts, gradle/libs.versions.toml
  app/src/main/      manifest, UI, res
  app/src/main/…/link/   frames, protocol, pairing URI, HTTP client: no Android imports except the Keystore key
  app/src/main/…/store/  notes, pairing and cached lists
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
| JDK | OpenJDK 25 only. There is **no JDK 21** |
| Android SDK | `~/Android/Sdk`: platform `android-35`, build-tools 35.0.1, platform-tools, command-line tools, emulator |
| Emulator | Image `android-35` `google_apis` `x86_64`; `/dev/kvm` is writable; no virtual device yet |
| Gradle | Not installed; no `~/.gradle` |

### Toolchain

- Android Gradle plugin 9.5.0, which needs Gradle 9.6.0 or later and bundles
  Kotlin support; Gradle 9.9.3 is current. Gradle runs on Java 25 from 9.1.0.
  The plugin documents JDK 17 as its minimum and names no maximum; its release
  notes list a fixed JDK 25 issue. So the first step of the implementation is to prove that
  `./gradlew assembleDebug` works on JDK 25.
- If it does not: Gradle's toolchain support downloads JDK 21 into the Gradle
  home for the compile tasks. Nothing is installed system-wide either way.
- All versions are pinned in `gradle/libs.versions.toml`; no dynamic versions.
- Newer build-tools or a newer platform that the plugin or CameraX require are
  installed into the existing `~/Android/Sdk` with `sdkmanager`.

### Getting the wrapper without Gradle

1. Download the Gradle distribution to `/tmp` and compare its SHA-256 with the
   one Gradle publishes.
2. Run that copy once: `gradle wrapper --gradle-version <version>
   --distribution-sha256-sum <sum>` in `android/`.
3. Compare `gradle-wrapper.jar` with Gradle's published wrapper checksum, then
   commit `gradlew`, the jar and `gradle-wrapper.properties`.

After that, `./gradlew` is the only entry point.

### Tests

| Kind | Covers | Runs |
| --- | --- | --- |
| JVM unit | Frames against the fixed vectors; request and reply JSON; pairing URI checks; text rules; the note states above, including "killed mid-request" | CI and locally: `./gradlew testDebugUnitTest` |
| JVM unit with a local HTTP server | Refused, timeout, 404, unreadable reply, wrong reply nonce, oversized reply; **Send all** order and stop rules | Same |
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

The desktop tests hold no fixed frames today: they seal with random nonces and
open their own output, and `seal` cannot be given a nonce.

The plan adds one file, `electron/tests/phone-vectors.json`: a key, a request
payload as exact text, its nonce and frame, and a reply payload with its frame,
bound to the request's nonce. It is generated once with `node:crypto` using the
parameters of `seal`. No production code changes.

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
2. **Build and core**: the wrapper, the JDK 25 proof, `link/` and `store/` with
   their unit tests, an empty activity, the CI job.
3. **App**: scanner, the four screens, emulator tests and screenshots; the
   end-to-end script; this document replaced by a section in
   [Development](development.md) and updated use steps in
   [Phone link](phone-link.md).
4. **On the phone**: install, scan, send and refresh over Wi-Fi; fix what that
   shows.

## Open before the implementation starts

- Gradle keeps downloads and caches in `~/.gradle`, which does not exist. The
  alternative is `GRADLE_USER_HOME` under `~/Android`.
- The emulator needs a virtual device, created under the existing `~/.android`.
