# Development and validation

[Quickstart](../README.md) · [CLI and data](usage.md) · [Electron](electron.md) · [Development](development.md)

Run checkout-relative commands from the repository root.

## Development and tests

```sh
npm --prefix backend ci --ignore-scripts
npm --prefix backend run check && npm --prefix backend run build
npm --prefix backend test
xvfb-run -a npm --prefix backend run test:desktop
npm --prefix pi ci --ignore-scripts && npm --prefix pi test
(cd pi && npm pack --dry-run)
npm --prefix backend run test:package
```

Backend tests use temporary databases and
[frozen reference fixtures](../backend/tests/fixtures/reference/README.md)
for migrations (schemas 0–8) and bridge snapshots.

The Dunst test (`test:desktop`) needs `dunst`, `dunstify`, `dunstctl`,
`dbus-send`, `dbus-daemon`, `xvfb-run`, and `xauth`. It starts a private D-Bus
session and refuses to run outside `xvfb-run`.

### CI

A pull request update runs only the jobs its changed files affect; a push to
`main` runs the full suite before publishing. The `changes` job in
`.github/workflows/tests.yml` decides, from the whole pull request diff:

| Changed path | Jobs |
| --- | --- |
| `backend/**` | `backend`, `desktop`, `pi`, `electron`, `macos` |
| `pi/**` | `pi`, `electron`, `macos` |
| `electron/**` | `electron`, `macos` |
| `electron/tests/phone-vectors.json` | `electron`, `macos`, `android` |
| `android/**` | `android` |
| `docs/**`, Markdown outside the packages, root `LICENSE`, `.gitignore` | none |
| anything else, such as `.github/**` | all |

`ci` is the one required status check: it fails when `changes`, `pi`,
`backend`, `desktop` or `electron` fails or is cancelled, and passes when they
pass or are skipped. `android` and `macos` are advisory.

| Job | Node | Runs |
| --- | --- | --- |
| `backend` | 22.19.0, 24 | Checks, build, unit and package tests |
| `desktop` | 24 | Real Dunst test |
| `pi` | 22.19.0, 24 | Type checks, package dry-run, tests in two shards |
| `electron` | 24 | E2E at 1280×900 and 800×600, in three concurrent parts |
| `macos` | 24 | Backend unit tests and two smoke tests |
| `android` | JDK 21 | Unit tests, lint, and the app and emulator-test APKs built |

To reproduce the `pi` shards (the long engine scenario, then everything else) in `pi/`:

```sh
node --test --experimental-strip-types tests/engine.test.ts
node --test --experimental-strip-types $(ls tests/*.test.ts test-load.ts | grep -vx tests/engine.test.ts)
```

Electron E2E parts each use their own Xvfb server and D-Bus session: `--part=1`
is lifecycle/recovery, `--part=2` the workflow checks and `--part=3` editor
autosave. CI runs `tests/images-e2e.mjs`, `tests/autosave-e2e.mjs` and `tests/custom-actions-e2e.mjs` before part 2 and
`tests/watchers-e2e.mjs`, `tests/fields-e2e.mjs` and `tests/phone-e2e.mjs` before part 3; the flags do not include them. Without
`--part`, `tests/e2e.mjs` runs all three parts in one application. Locally,
`npm run test:e2e` starts those servers itself and runs the three parts and the
other suites concurrently: `E2E_SCREEN` sets the screen (default `1280x900x24`)
and `E2E_JOBS` the number of concurrent suites (default one per CPU, at most one
per suite). Arguments after `--` run only `tests/e2e.mjs` with them. With
`E2E_LOG_DIR` set to an existing directory, each suite writes its Playwright
calls there with their times, selectors and outcomes (`<suite>.api.log`): what a
hung suite waited on and which waits were slow. A failed suite saves each
window's screenshot, focused element and visible text as `failure.png` and
`failure.txt` in its temporary directory. CI uploads the call logs and its
sequence logs for every run as `electron-e2e-logs-<screen>`, and a failed
suite's directory as `electron-e2e-<screen>`. Type/unit
checks run in the 800×600 job and packaged-app validation in the 1280×900 job.
Pass an unpacked app directory to `test:package` for relocation checks; CI tests
in place because copying its root-owned SUID sandbox helper would lose ownership.

### macOS

The `macos` job covers basic behavior only; the other suites run on Linux. It runs
the backend unit tests (skipping non-UTF-8 file-name checks, which macOS file
systems reject), `electron/tests/macos-smoke.mjs` (task list, composer and Start
in Kitty from a built app) and `backend/tests/desktop/kitty-macos.e2e.ts` (new
Kitty window, reuse, and a Kitty opened by Launch Services). Hosted runners lack
the OpenGL 3.3 Kitty needs, so CI installs `backend/tests/desktop/kitty-stub.mjs`
as `/Applications/kitty.app`; it implements only the remote-control commands
Pinote uses. Both tests start apps and refuse to run without `CI` set.

## Electron frontend

Use Node.js 22.19+ and Electron's runtime libraries: GTK 3 (`libgtk-3`), NSS,
ALSA, ATK/AT-SPI, CUPS, GBM/DRM, and X11 libraries. End-to-end tests also need
`xvfb-run`, `dbus-run-session`, `xauth`, `i3-wm`, `xdotool`, and ImageMagick's
`import` (`imagemagick` on Debian/Ubuntu). They make no model requests.

```sh
npm --prefix backend ci --ignore-scripts
npm --prefix pi ci --ignore-scripts
npm --prefix electron ci --ignore-scripts
npm --prefix electron run setup
npm --prefix electron run check && npm --prefix electron test
npm --prefix electron run test:e2e
E2E_SCREEN=800x600x24 npm --prefix electron run test:e2e
# Focused saved-fields/session-ID preview check; prints its /tmp screenshot path:
npm --prefix electron run test:e2e -- --handoff-only
npm --prefix electron run build
npm --prefix electron run package
xvfb-run -a -s '-screen 0 1280x900x24' dbus-run-session -- npm --prefix electron run test:package
```

`ci --ignore-scripts` installs locked npm packages without lifecycle scripts;
`setup` prepares the bundled backend and downloads Electron.

- Always use Xvfb and a private D-Bus session, never the actual desktop. The
  harness uses its own HOME/XDG directories and private i3 socket, and clears
  inherited i3/Kitty sockets.
- Test screenshots stay in temporary directories; do not commit them or attach
  them to PRs.
- **Sandboxing must stay enabled.** If Ubuntu AppArmor restricts unprivileged user
  namespaces, CI provisions `chrome-sandbox` as root-owned, mode 4755, on its
  **ephemeral runner**, including the packaged copy. This is not permission to use
  `--no-sandbox`, disable security sysctls, or modify a user's machine
  configuration as a test workaround.

## Android app

`android/` is the phone client of the [phone link](phone-link.md), protocol 1:
Kotlin, Jetpack Compose with Material 3, one activity. It is versioned on its
own, like `pi/`, and installed as a debug build; it is not published.

| Directory under `android/app/src` | Holds |
| --- | --- |
| `main/…/link` | Frames, requests and replies, the pairing code, the HTTP client, the Keystore key |
| `main/…/store` | Waiting notes, the pairing, the cached lists; **Send all** and refresh |
| `main/…/ui` | The screens, the scanner, the messages |
| `test` | JVM unit tests |
| `sharedTest` | A stand-in for the computer, used by both kinds of test |
| `androidTest` | Emulator tests |

### Toolchain

Nothing is on `PATH`. Every command below runs in `android/` with:

```sh
export JAVA_HOME=~/Android/jdk-21 ANDROID_HOME=~/Android/Sdk GRADLE_USER_HOME=~/Android/gradle
export PATH="$JAVA_HOME/bin:$ANDROID_HOME/platform-tools:$ANDROID_HOME/cmdline-tools/latest/bin:$ANDROID_HOME/emulator:$PATH"
```

- `./gradlew` is the only entry point; the wrapper downloads Gradle and the
  build its libraries and missing SDK packages. It needs JDK 21, which also
  compiles the app; no toolchain is downloaded.
- All versions are pinned in `gradle/libs.versions.toml`. The root build file
  pins Kotlin, because the Android plugin's own is too old for
  `kotlinx.serialization`.
- `minSdk` and `targetSdk` are 35, Android 15: the one phone the app is for.
  From `targetSdk` 37 Android asks for a runtime permission before local
  network access, which the app does not handle yet. `compileSdk` is newer only
  because the libraries require it.

### Tests

```sh
./gradlew testDebugUnitTest lintDebug assembleDebug assembleDebugAndroidTest   # as CI
avdmanager create avd -n pinote -k "system-images;android-35;google_apis;x86_64" -d pixel_8   # once
emulator -avd pinote -no-window -no-audio -no-boot-anim -no-snapshot -gpu swiftshader_indirect &
adb -s emulator-5554 wait-for-device
ANDROID_SERIAL=emulator-5554 ./gradlew connectedDebugAndroidTest
```

- The emulator tests drive the screens against the stand-in computer and use
  the real Keystore. They replace the pairing key, and Gradle removes the app
  afterwards, so the task refuses to run unless `ANDROID_SERIAL` names one
  emulator and no `--serial` is passed: a connected phone would lose its
  pairing and its waiting notes.
- Screenshots of each screen land in
  `app/build/outputs/connected_android_test_additional_output/`. Copy them to
  `/tmp` to look at them; do not commit them.
- The end-to-end test runs the app in the emulator against the real Electron
  window, which the emulator reaches at `10.0.2.2`. It pairs without the
  camera, which only the test APK can do, from the code the window draws,
  refreshes the tasks and sends a note; the
  script then checks the task in the window. From `electron/`, with the
  variables above and the emulator running:

  ```sh
  npm run build
  ANDROID_SERIAL=emulator-5554 xvfb-run -a dbus-run-session -- node tests/android-e2e.mjs
  ```

- `electron/tests/phone-vectors.json` holds fixed frames that the desktop tests
  and the Android unit tests both check, so the two implementations of the
  encryption cannot drift apart unnoticed.
- Not covered by anything automatic: the camera reading a code from a real
  screen. The emulator's camera shows a fixed scene. Check it on the phone.

### Install on the phone

1. On the phone, enable developer options and USB debugging, connect it by USB
   and accept the computer.
2. `./gradlew assembleDebug`, then `adb -s <serial> install -r
   app/build/outputs/apk/debug/app-debug.apk`.

Updates install the same way and keep the pairing and the notes, as long as the
APK is signed with the same key: the debug key in `~/.android/debug.keystore` of
the computer that built it. A build signed elsewhere needs an uninstall first,
which deletes the notes waiting on the phone.

A debug build can be inspected over `adb` by a computer the phone has accepted,
including the waiting notes; the pairing key still cannot be read out.

### Rules the app keeps

- It connects only to the addresses and port of the pairing code: no name is
  resolved, no redirect followed, no proxy used. Cleartext HTTP is allowed for
  the whole app because Android can allow it only per host name; every body is
  an encrypted frame. Permissions are `INTERNET` and `CAMERA`.
- No other application can start a pairing: the app handles no `pinote://`
  links, as a link from elsewhere could pair the phone with another computer.
- The scanner is CameraX with ZXing `core`, neither of which needs Google Play
  services.
- A note's ID never stands for two texts. A note that may have reached the
  computer is frozen; editing one that was refused gives it a new ID.
- "Sent, no reply" is saved before a request leaves, and a request is written
  once: the body is streamed at a fixed length, which `HttpURLConnection`
  cannot silently send again.
- Nothing is backed up: a restored copy would hold notes and addresses without
  the key.
- Action buttons are icons with a content description and a tooltip, drawn as
  vector drawables in `app/src/main/res`.

## Architecture and integration

- `backend/` is the only CLI and backend implementation: Node/TypeScript on
  `node:sqlite`, bundled into self-contained ES modules. Its schema, migrations
  and history format are frozen: existing databases depend on them.
- Writers are serialized by an exclusive transaction on the empty SQLite file
  `display.lock`, which the OS releases on close or process death. CLI/bridge work
  runs in a worker thread so signals stay responsive during SQLite waits and
  large imports. A cancellation flag is checked before work and commit; no
  uncertain mutation is replayed.
- Electron bundles the Node bridge outside ASAR and uses a separately installed
  Node runtime.
- `pi/` is the independently versioned `pi-note` npm package. It reads and writes
  tasks through `note`, never SQLite directly; watcher scheduling only reads the
  database's change counter. Tests use the checkout's `backend/bin/note` and real
  Pi loading against temporary data. See its
  [release workflow](../pi/README.md#development-and-releases).
