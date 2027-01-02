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
for migrations (schemas 0–8) and bridge snapshots. Store tests also cover
the v9 → v11 agent-task migration; v10 was an incompatible prototype.

`npm test` in `backend/` stops a test file after 10 minutes, and a CLI command run
through `tests/cli/fixture.ts` after 60 seconds, so a hang fails with a log instead
of running into the CI job limit.

The Dunst test (`test:desktop`) needs `dunst`, `dunstify`, `dunstctl`,
`dbus-send`, `dbus-daemon`, `xvfb-run`, and `xauth`. It starts a private D-Bus
session and refuses to run outside `xvfb-run`.

### CI

Each pull request update cancels the previous run and tests the whole PR diff.
On `main`, `.github/workflows/publish.yml` calls the same workflow twice, in
parallel: once for npm (backend, desktop, Pi and Electron) and once for Android.
Each checks for an unpublished version even on unrelated pushes. A pending release
runs all checks in its group, including any advisory Android build, before
publishing. The npm publisher rechecks the version after validation because
a previous release may have become visible during the tests. A failure in one
group doesn't block the other. Without a pending release, only the jobs affected
by the push run. An unavailable base commit means all checks for that group.
Mondays at 03:23 UTC the full Linux suite runs without publishing.

The `changes` job in `.github/workflows/tests.yml` uses these paths:

| Changed path | Jobs |
| --- | --- |
| `backend/**`, `pi/config-path.js`, `pi/extension/changes-message.ts`, `pi/extension/codex-limits.ts`, `pi/extension/local-store.ts`, `pi/field-values.ts`, `pi/forgejo-instances.js`, `pi/notes-version.ts`, `pi/pull-requests.js`, `pi/pr-url.js`, `pi/task-title.ts` | `backend`, `desktop`, `pi`, `electron`, `macos` |
| Other `pi/**` | `pi`, `electron`, `macos` |
| `electron/**` | `electron`, `macos` |
| `electron/tests/phone-vectors.json` | `electron`, `macos`, `android`, `android-launch`, `android-launch-comment` |
| `android/**` | `android`, `android-launch`, `android-launch-comment` |
| `docs/**`, `eval/**`, root Markdown, `LICENSE`, `.gitignore` | none |
| anything else, such as `.github/**` | all |

[`macos`](#macos) is paused; when enabled, it runs only on pushes to `main` that affect `electron`, in a
separate run of `tests.yml` so neither publisher waits for a Mac. The launch
benchmark and comment are [opt-in](#launch-time) on PRs only.

`ci` is the one required status check: it fails when `changes`, `pi`,
`backend`, `desktop` or `electron` fails or is cancelled, and passes when they
pass or are skipped. `android`, `android-launch`, `android-launch-comment` and
`macos` are advisory.

When changing CI:
- If a job starts reading files outside its paths, update both `changes` and
  the table above. Classify new top-level paths or they trigger every job.
- Give each new job `needs: changes` and an `if:` on a `changes` output.
  Add it to `ci`'s `needs` only if it must block merging.
- Never require a matrix job by name. A skipped matrix reports no
  per-combination check, so the pull request would wait forever.

| Job | Node | Runs |
| --- | --- | --- |
| `backend` | 22.19.0, 24 | Checks, build, unit and package tests |
| `desktop` | 24 | Real Dunst test |
| `pi` | 22.19.0, 24 | Tests in two shards per Node version; type check and package dry-run once on Node 24 |
| `electron` | 24 | E2E split between 1280×900 and 800×600 |
| `macos` ([paused](#macos)) | 24 | [Backend unit tests and two smoke tests](#macos) on affected pushes to `main` only |
| `android` | JDK 21 | Unit tests, lint, and the debug, release and emulator-test APKs built |
| `android-launch` | JDK 21 | Pull requests only: [launch time and memory](#launch-time) against the base, in the run's summary |
| `android-launch-comment` | | The `android-launch` table as a comment on a pull request from this repository |

`npm test` in `backend/` builds first and sets `PINOTE_TEST_WRAPPERS=1`. CLI and
identity tests then use the shipped wrappers instead of loading TypeScript on
every call. A test file run directly uses the source, so it never picks up a stale
build. The build replaces `backend/dist` one file at a time, so commands using it
keep working. In CI, Node's compile cache is shared by subprocesses within a test
job, not between runners.

In `pi/`, shard 1 runs `node --import ./tests/clean-env.mjs --test --experimental-strip-types tests/{engine,kitty-*}.test.ts`
in Bash. Shard 2 uses the same command with the other `tests/*.test.ts` files
and `test-load.ts`. When the two `Test shard` steps drift more than 20 seconds
apart, move files between them in `tests.yml`. The import drops inherited `PI_*`
and `PINOTE*` variables, so keep it when running single files inside a Pi
session. `npm test` in `electron/` uses the same file: there, pass
`--import ../pi/tests/clean-env.mjs`. Only files run in parallel, five at a time
in CI, and nearly all of their time is spent in `note` processes: keep a file
below about 30 seconds.

`electron/tests/run-e2e.mjs` lists the Electron E2E suites, longest first, and
runs each on its own Xvfb server and D-Bus session. Add a new suite there: CI
runs the same list, each suite once, on the screen named beside it. The
smaller screen exercises window bounds and viewer fit. Keep a suite below about
45 seconds and split longer ones by `--part=`, as `tests/e2e.mjs` is: `rows`,
`settings`, `review`, `tasks`, `editor`, `tags` and `recovery`
(lifecycle and recovery). The parts of `tests/custom-actions-e2e.mjs` are `actions`
(custom actions, an edited Start in Kitty and resuming), `composer` (global launch
options, presets, and adding tasks that start at once) and `launch` (launch options
of tasks and tags, their history, and tasks already open in Kitty). Locally, `npm run test:e2e` runs all of them, as both CI
jobs together do. `E2E_SCREEN` (`1280x900x24` or `800x600x24`) runs every suite on
that screen, and `E2E_JOBS` sets the number of concurrent suites (default one per
CPU, at most one per suite). Arguments after `--` run only `tests/e2e.mjs` with
them.

Start the app with `launchApp` from `tests/launch.mjs`. It checks for a waited
element more often than Playwright does, and for changes made outside the app
every 200 ms instead of every second. After several such changes to a task, wait
for something only the last one shows before acting on the task in the app: an
action on an older version is refused. `skipUndo` ends the 5 seconds for which a
finished task keeps its row, except where a check is about that time.

With `E2E_LOG_DIR` set to an existing directory, each suite writes its output
(`<suite>.log`) and its Playwright calls with their times, selectors and
outcomes (`<suite>.api.log`) there: what a hung suite waited on and which waits
were slow. A failed suite saves each window's screenshot, focused element and
visible text as `failure.png` and `failure.txt` in its temporary directory. CI
uploads the logs of every run as `electron-e2e-logs-<screen>`, and a failed
suite's directory as `electron-e2e-<screen>`. Type/unit
checks run in the 800×600 job and packaged-app validation in the 1280×900 job.
Pass an unpacked app directory to `test:package` for relocation checks; CI tests
in place because copying its root-owned SUID sandbox helper would lose ownership.

### Agent eval

[`eval/`](../eval/README.md) checks how real models use the Pi extension's
guidance and commands. It costs model quota, so CI never runs it. Run its
offline `fixtures` command after changing `eval/`, the session CLI or the
agent instructions.

[Task summaries](../eval/README.md#task-summaries) measures the summary model.
Run `node eval/summaries.ts fixtures` after changing `backend/src/task-summary.ts`,
`eval/shared.ts` or its cases.

[Judge](../eval/README.md#judge) measures how well a model decides whether a
task's agent is finished. Run `node eval/judge.ts fixtures` after changing
`backend/src/judge.ts` or `backend/src/task-summary.ts`.

### macOS

The `macos` job is paused (`if: false` in `tests.yml`) because `Backend tests`
sometimes [hung until the job limit](https://github.com/kvidzibo/pinote/actions/runs/52381407339).
Nothing tests macOS until it resumes; the rest of this section describes the job
when enabled.

On 2026-12-24, [three isolated macos-26 runners](https://github.com/kvidzibo/pinote/actions/runs/51473655665)
passed both smoke tests but failed the same backend backup test. With a symlink
in `TMPDIR`, the fixture and CLI derived different backup names from the same
database. After the fixture started using the CLI's canonical path,
[two fresh runners](https://github.com/kvidzibo/pinote/actions/runs/51474231751)
passed all three checks on Node 24.24.0 (80 backend passes, six platform skips).
The third job was queued when results were collected and is not counted.

The job uses `macos-26-intel` (x64) because [ARM64 runner shortages](https://github.com/kvidzibo/pinote/actions/runs/51880995279/job/160400110754)
repeatedly prevented tests from starting. Keep `macos` advisory and separate
from publishing: [hosted jobs can expire before acquiring a runner](https://github.com/kvidzibo/pinote/actions/runs/51831582698/job/160241477387).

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
`xvfb-run`, `dbus-run-session`, `xauth`, `i3-wm`, `xdotool`, ImageMagick's
`import` (`imagemagick` on Debian/Ubuntu), and `rsvg-convert` (`librsvg2-bin`)
for SVG previews. They make no model requests.

```sh
npm --prefix backend ci --ignore-scripts
npm --prefix electron ci --ignore-scripts
npm --prefix electron run setup
npm --prefix electron run check && npm --prefix electron test
npm --prefix electron run test:e2e
# Focused saved-fields/session-ID preview check; prints its /tmp screenshot path:
npm --prefix electron run test:e2e -- --handoff-only
npm --prefix electron run build
npm --prefix electron run package
xvfb-run -a -s '-screen 0 1280x900x24' dbus-run-session -- npm --prefix electron run test:package
```

`ci --ignore-scripts` installs locked npm packages without lifecycle scripts;
`setup` prepares the bundled backend, installs `pi/` and downloads Electron.
It updates `pi/` with `npm install --no-save`, because `npm ci` would first delete
the modules a starting Pi session loads from this checkout.

`test:e2e` builds, then runs every suite once, on the screen CI uses for it; that
takes about a minute. On constrained hosts, set `E2E_JOBS`. Never run it twice at
a time in one checkout: both builds replace `electron/dist`.

- Always use Xvfb and a private D-Bus session, never the actual desktop. The
  harness uses its own HOME/XDG directories and private i3 socket, and clears
  inherited i3/Kitty sockets.
- After enabling writes, wait for `#draft[aria-readonly="false"]` before opening
  task actions. The final task render closes any open action bar.
- For fixed-size screenshots, write `width` and `height` to
  `$XDG_DATA_HOME/pinote/electron/window.json` before launch. This disables
  the content-height fit that would undo an early `setBounds`.
- Test screenshots stay in temporary directories; do not commit them or attach
  them to PRs.
- **Sandboxing must stay enabled.** If Ubuntu AppArmor restricts unprivileged user
  namespaces, CI provisions `chrome-sandbox` as root-owned, mode 4755, on its
  **ephemeral runner**, including the packaged copy. This is not permission to use
  `--no-sandbox`, disable security sysctls, or modify a user's machine
  configuration as a test workaround.

### New settings

Settings marks what is new since the user last saw it. The build lists all
settings from the calls that draw them (`settings-list.mjs`) and fails on one it
cannot name. New settings, list items and choices of a button group need nothing
else. Describe any other change, or give the earlier name of a renamed setting,
in `src/setting-notes.ts`.

### Version

`electron/build.mjs` derives the desktop's version from Git: `0.2435.0+573a2df0`
is the build of commit `573a2df0`, which has 2435 commits in its history, so every
merge increases it. `-dirty` marks uncommitted changes. Without Git it is `0.0.0`,
and a shallow clone counts only the commits it has. The build prints it, and the
performance log records it. The `0.0.0` in `electron/package.json` is a
placeholder: never bump it.

### Performance log

Electron records timings by default in
`~/.local/state/pinote/electron/<database-hash>/perf.log`, beside `app.log`
(under an absolute `XDG_STATE_HOME` if set). These are local JSON lines with
UTC `time`, app `version`, a per-launch `run` ID, and `event`. They contain
no task content, paths, arguments, or error messages. Writes are batched
asynchronously and flushed on normal quit. Rotation keeps the active file and
three backups of up to 5 MB each. A process kill or disk failure may lose
buffered entries.

| Event | What it measures |
| --- | --- |
| `startup` | Milliseconds from process creation to backend handshake, Electron ready, window shown, and the first task list drawn. A run that quits before drawing the first list can have only some milestones. The file becomes available after the handshake identifies the database. |
| `backend` | Each process-backed call: operation, queue wait (including the main process task queue), elapsed runtime, response bytes, and `ok`, a bridge error code, `timeout`, or `oversized`. The `run` and numeric `call` identify one call. |
| `refresh` | Each task-list refresh: snapshot and version/alert wait, processing, optional completion lookup, drawing (including open dialogs), task count, number of read attempts, and success. |
| `draw` | Synchronous task-list or toolbar drawing. Slow cases: 50 ms or more. |
| `ipc` | Elapsed time by handler name. This includes any time waiting for a user decision, a backend call, or another async operation. Slow cases: 500 ms or more. |
| `longtask` | Chromium Long Tasks entries (50 ms or more) in the task-list renderer. |
| `input` | Chromium Event Timing entries for interactions taking about 104 ms or more, including input delay before the handler, handler time, and total through the next paint. One interaction can produce multiple entries. |
| `event-loop` | Main process timer lateness, sampled every 250 ms. Slow samples: 100 ms or more late. |
| `process` | Every minute: each Electron process's type, PID, CPU percent (100% is one core), and resident memory in KiB. |
| `live` | LiveStore operations by method: reads such as `page` and `find`, writes such as `reserve`, `enqueue`, and `requestStop`, and lifecycle operations. Time spent inside another measured method counts toward the outer call only. Slow cases: 50 ms or more. |

Drawing, IPC, event-loop, and LiveStore entries have one summary per minute plus
individual slow cases. A final summary covers the partial minute before quit.
The summary includes count, p50, p95, max, total, and a compact histogram for
combining percentiles across minutes. A `dropped` entry flags an overfull write
buffer.

Protocol 1 request and response JSON are unchanged. The bundled bridge puts its
timings on a separate, opt-in stderr line matched to the parent's call ID. In a
`backend` entry, `startupMs` includes spawning, reading the request and loading
the bridge worker; `spawnMs` is the portion spent inside the parent's spawn
call. `lockMs` measures acquiring the display lock and the primary SQLite
store's initial read and write-transaction locks. `dispatchMs` is the remaining
bridge work before writing, `writeMs` includes serialization and writing from
the worker, `parseMs` is response decoding and validation in Electron, and
`exitMs` is the unaccounted remainder (including process shutdown).
No other stderr content is logged. Older or external backends, and children
that die before reporting, can omit the internal breakdown.

From the repository root:

```sh
node electron/perf-report.mjs --since 2h
node electron/perf-report.mjs --since 2026-12-30T09:00 --until 2026-12-30T10:00 /path/to/perf.log
node electron/perf-report.mjs --compare 0.2430.0+7b4eba6c 0.2435.0+573a2df0 /path/to/perf.log
```

The report defaults to the most recently written profile's log, includes
rotations, and shows count, p50, p95, max, total, and the 20 slowest individual
cases. It groups by operation or handler where available and does not add slow
cases to counts or totals already covered by summaries. Percentiles combined
from histograms are approximate. The time filter uses each entry's timestamp,
so a summary at the boundary can include activity from before the range.

### Use log

Electron writes one line to `app.log` for each page or Settings tab the user
opens and each task action they use, such as `Used page review`,
`Used settings usage` or `Used action start`. The names are fixed in
`electron/src/use-log.ts`, and the main process drops any other, so no task
content gets in. Every custom action counts as `custom`. What the app opens by
itself, such as the report of tasks received from a phone or the tab Settings
opens on, is not logged. Opening a page through a task action writes both lines.

`app.log` is not rotated. To rank everything by use:

```sh
grep -hoE 'Used (page|settings|action) [a-z-]+$' ~/.local/state/pinote/electron/*/app.log | sort | uniq -c | sort -rn
```

## Android app

`android/` is [Pinote for Android](android.md), a task editor that keeps its
tasks on the phone: Kotlin, Jetpack Compose with Material 3, one activity. It is
versioned on its own, like `pi/`, and [released](#release) as an APK on GitHub.

| Directory under `android/app/src` | Holds |
| --- | --- |
| `main/…/backup` | Optional Drive authorization, snapshot history and scheduled backup job |
| `main/…/editor` | The editing rules and the styling of Markdown source, ported from `electron/src/markdown-editor.ts` |
| `main/…/link` | The [phone link](phone-link.md#protocol) client: pairing code, sealed frames, requests and replies |
| `main/…/store` | Tasks, the last tag, saved tags and pairings in SQLite |
| `main/…/ui` | The screens, the scanner and their state |
| `release/generated/baselineProfiles` | The startup profiles, generated |
| `test` | JVM unit tests |
| `androidTest` | Emulator tests |
| `sharedTest` | A stand-in computer for both |

`android/baselineprofile` holds what generates the startup profiles.

### Toolchain

Nothing is on `PATH`. Every command below runs in `android/` with:

```sh
export JAVA_HOME=~/Android/jdk-21 ANDROID_HOME=~/Android/Sdk GRADLE_USER_HOME=~/Android/gradle
export PATH="$JAVA_HOME/bin:$ANDROID_HOME/platform-tools:$ANDROID_HOME/cmdline-tools/latest/bin:$ANDROID_HOME/emulator:$PATH"
```

- Where the `android-local` launcher is installed, use `android-local build` in
  place of `./gradlew` and `android-local test` for a disposable emulator: they
  limit how many run at once. Elsewhere use `./gradlew` directly.
- `./gradlew` is the only build entry point; the wrapper downloads Gradle and the
  build its libraries and missing SDK packages. It needs JDK 21, which also
  compiles the app; no toolchain is downloaded.
- All versions are pinned in `gradle/libs.versions.toml`. The root build file
  pins Kotlin, because the Android plugin's own is too old for
  `kotlinx.serialization`.
- `minSdk` and `targetSdk` are 35, Android 15: the one phone the app is for.
  `compileSdk` is newer only because the libraries require it.

### Tests

With `android-local`:

```sh
android-local build --build-cache testDebugUnitTest lintDebug assembleDebug assembleDebugAndroidTest assembleRelease   # as CI
scripts/emulator-tests.sh   # emulator tests; name parts to run only those, for example StoreTest
```

`scripts/emulator-tests.sh` builds the APKs, then up to five disposable
emulators share the tests. Each part, a test class or one test of `ScreensTest`,
starts with the app's data cleared. Output and screenshots go to a new directory
under `/tmp`.

Without it:

```sh
./gradlew --build-cache testDebugUnitTest lintDebug assembleDebug assembleDebugAndroidTest assembleRelease   # as CI
avdmanager create avd -n pinote -k "system-images;android-35;google_apis;x86_64" -d pixel_8   # once
emulator -avd pinote -no-window -no-audio -no-boot-anim -no-snapshot -gpu swiftshader_indirect &
adb -s emulator-5554 wait-for-device
ANDROID_SERIAL=emulator-5554 ./gradlew connectedDebugAndroidTest
```

- The emulator tests drive the screens with their own directory of tasks,
  against the stand-in computer, and test the database, which the JVM tests
  cannot open. CI builds them and does not run them: run them before a change
  to `store`, `link` or `ui`. They replace the pairing key in the Keystore, and
  Gradle removes the app afterwards, so the task refuses to run unless
  `ANDROID_SERIAL` names one emulator and no `--serial` is passed: a connected
  phone would lose its tasks and its pairing.
- Without `scripts/emulator-tests.sh`, screenshots of each screen land in
  `app/build/outputs/connected_android_test_additional_output/`. Copy them to
  `/tmp` to look at them; do not commit them.
- The end-to-end test runs the app in the emulator against the real Electron
  window, which the emulator reaches at `10.0.2.2`. It pairs from the code's
  modules as the window computes them, without the camera, which only the test APK can do, and transfers copies with images: a task with a new tag goes to the computer, the computer's task comes
  back and is completed only on the phone. The script then checks the computer's
  tasks and the window's report. From `electron/`, with the variables above
  and the emulator running:

  ```sh
  npm run build
  ANDROID_SERIAL=emulator-5554 xvfb-run -a dbus-run-session -- node tests/android-e2e.mjs
  # Include live launch and reply (requires Kitty on PATH). Real Pi with an isolated loopback model.
  ANDROID_SERIAL=emulator-5554 xvfb-run -a dbus-run-session -- node tests/android-e2e.mjs --live
  ```

- `electron/tests/phone-vectors.json` holds fixed frames that the desktop tests
  and the Android unit tests both check, so the two implementations of the
  encryption cannot drift apart unnoticed.
- Not covered by anything automatic: typing on a real keyboard, whose
  suggestions and corrections reach the editor differently from the tests'
  input. Check Enter after a corrected word on the phone. Nor is the camera
  reading a code from a real screen: the emulator's camera shows nothing.

### Startup profiles

The release build carries the app's profiles: the baseline profile lists the
classes and methods the start and the writing of a task run, which the phone
compiles ahead of time instead of interpreting them at first; the startup
profile lists those of the start alone, which R8 puts first in the APK.
`scripts/baseline-profile.sh` generates them, and they are committed:

```sh
scripts/baseline-profile.sh   # needs KVM
```

- The generator, `baselineprofile/…/Generator.kt`, opens the app and writes a
  task on an emulator Gradle creates and removes itself. It never uses a
  connected device: it installs and removes the app, which on the phone would
  delete the tasks.
- Regenerate them after large changes to startup or the editor, or when
  [launch times](#launch-time) get worse. Other changes do not need it: rules
  for code that no longer exists are ignored, and new code is only not compiled
  ahead of time.
- GitHub marks both profiles as generated. Local Git diffs
  show only that they changed. Use `git diff --text` to inspect their contents.

### Launch time

The app should be ready to type in at once. `scripts/launch-times.sh` measures
cold starts, from the launcher's intent to the first frame, of one or more APKs:
each is installed in turn over the other, which keeps the tasks, compiled with
its startup profile as a phone does after installation, and launched five times
per round, in four rounds. On an emulator under `adb root`, which alone can
change the app's setting, each round then measures the memory the app holds
with **Keep running in background** on, 10 seconds after it was left for the
home screen; a version without that setting is measured as Android keeps it
cached. `scripts/launch-report.sh` turns the times and memory into a table.

```sh
ANDROID_SERIAL=<serial> scripts/launch-times.sh /tmp/launch debug=app/build/outputs/apk/debug/app-debug.apk release=app/build/outputs/apk/release/app-release.apk
scripts/launch-report.sh /tmp/launch debug release
```

- To opt in, apply the `android-launch` label before the next push to a PR
  affecting Android. Adding the label alone does not start a run. The job measures
  the release builds of the base and of the pull request in turn on one
  emulator, with 200 generated tasks (`--tasks`, emulators under `adb root`
  only), and posts the table as a comment, updated on each push; a newer push
  cancels the run before it. A pull request from a fork gets no comment: its
  table is in the run's summary. A change under 5% in time or 1% in size is
  marked as noise: two runs of the same APK differ by up to about 3%.
- Emulator times show whether a change made the start slower; the phone's own
  times differ. Measure on the phone with its screen on and unlocked. The
  script does not uninstall, so the tasks stay; for the same reason the APKs
  compared on a phone need the same version code, since a phone does not go
  back to a lower version of a release build.

On the phone, Android 15 on a MediaTek MT6835 with one task, 20 cold starts of
each build of 0.2.1:

| | debug | release |
|---|---:|---:|
| Cold start, median | 934 ms | 336 ms |
| Cold start, 90th percentile | 1009 ms | 396 ms |
| Cold start, fastest | 853 ms | 307 ms |
| APK size | 31.94 MiB | 2.17 MiB |

### Install on the phone

1. On the phone, enable developer options and USB debugging, connect it by USB
   and accept the computer.
2. `./gradlew assembleRelease`, then `adb -s <serial> install -r
   app/build/outputs/apk/release/app-release.apk`.

The release build is shrunk and optimized by R8 and carries the libraries' and
the app's startup profiles; it starts faster than a debug build. Built this way
it is signed with the debug key, as the debug builds are, so either installs
over the other.

Updates install the same way and keep the tasks, as long as the APK is signed
with the same key: the debug key in `~/.android/debug.keystore` of the computer
that built it. A build signed with another key, such as a [released](#release)
one, needs an uninstall first, which deletes the tasks on the phone.

A debug build can be inspected over `adb` by a computer the phone has accepted,
including its tasks; a release build cannot. Leave the app first, which
saves what is being typed, then stop it, so that it writes nothing between the
two files:

```sh
adb -s <serial> shell am force-stop io.github.kvidzibo.pinote
for each in tasks.db tasks.db-wal; do adb -s <serial> exec-out run-as io.github.kvidzibo.pinote cat files/$each > $each; done
sqlite3 tasks.db "SELECT text FROM tasks WHERE deleted IS NULL"
```

### Release

For a new `versionName` on `main`, the Android validation job uploads its
release APK. The `android` job in `.github/workflows/publish.yml` replaces the
debug signature with the release signature using `apksigner` and attaches
`pinote-<version>.apk` to a new GitHub release tagged
`android-v<version>`. To release, raise `versionName` and `versionCode` in
`app/build.gradle.kts`: Android refuses an update with a lower `versionCode`.
A tag of that name without a release fails the job.

- The release key is `~/Android/pinote-release.jks`, alias `pinote`, with its
  password in `~/Android/pinote-release.password`; neither is in the repository.
  The job has them as the secrets `ANDROID_KEYSTORE` (the file in base64) and
  `ANDROID_KEYSTORE_PASSWORD`. Keep a copy elsewhere: without the key no update
  can install over a released app, and every phone has to uninstall it.
- The job refuses an APK whose certificate is not the SHA-256 digest written in
  it, so a replaced secret cannot publish one.
- To build a released APK locally, for example to update the phone over `adb`:
  `PINOTE_KEYSTORE=~/Android/pinote-release.jks PINOTE_KEYSTORE_PASSWORD=$(cat
  ~/Android/pinote-release.password) ./gradlew assembleRelease`.

### Google Drive setup

GitHub Pages serves `docs/` from `main` as static files (`.nojekyll`).
For Google Auth Platform → Branding, use the public
[home page](https://kvidzibo.github.io/pinote/) and
[privacy policy](https://kvidzibo.github.io/pinote/privacy/).
Add `kvidzibo.github.io` under authorised domains. Keep both pages current
when changing how the app handles data.

The Android OAuth client is matched by package and signing certificate.
No API key, client secret, backend or Firebase configuration goes in the APK.

1. In one [Google Cloud project](https://console.cloud.google.com/), enable
   **Google Drive API**. In Google Auth Platform set branding and audience,
   adding your Google account as a test user while in testing. Under Data
   Access add only `https://www.googleapis.com/auth/drive.appdata`.
2. [Create an Android client](https://console.cloud.google.com/auth/clients)
   for `io.github.kvidzibo.pinote` with the SHA-1 of the APK signer.
   For a published APK this is
   `2F:F3:51:DE:74:DC:07:87:38:9D:4C:6A:9F:A4:26:A5:F8:65:EC:AA`.
   Use `./gradlew :app:signingReport` for a local build. Each trusted
   signing key needs its own client. Use a separate test project and account
   for debug builds so they cannot access real backups.
3. On a disposable device with Google Play services, [back up](android.md#google-drive-backups)
   a sample task, edit it, restore the first copy and then the safety copy.
   Check both after restarting. With daily backups on, run
   `adb shell cmd jobscheduler run -f io.github.kvidzibo.pinote 773` on the
   test device and check that unchanged data creates no new version.

### Rules the app keeps

- The camera is used for pairing codes and user-initiated photo capture.
  The system picker grants access to selected images. The phone link connects only to the
  addresses and port of that code, on send and while the app is visible: plain HTTP, with no
  proxy or redirect, carrying frames sealed with the pairing key. The key is in
  the Android Keystore and cannot be read back.
- Setting a reminder asks for notification permission. Local reminder times
  live in private preferences, separate from the task transfer format.
  `ReminderReceiver` restores pending AlarmManager alarms at boot, on update
  and when the user enables exact alarm access. An inexact alarm stays armed
  in case access is revoked. Delivery posts the notification before marking
  it fired and disarming both alarms. After an interruption, restore or the
  second alarm adopts a visible notice for that task and due time rather
  than posting it again. Dismissing it schedules another alarm one hour later.
- Optional backups use Google Play services for authorization and HTTPS to
  Drive's app data folder. The persisted daily job requires network state
  and boot permission. **Keep running in background** uses boot permission
  too, and a foreground service.
- **Keep running in background** is whether the receiver `Boot` is enabled,
  which Android keeps through updates; no file holds it. While it is, the
  service `KeepRunning` keeps the process, started by every launch, by the
  phone's start and by an update. Granting notification permission
  for reminders also lets Android show the service's notification.
- The tasks are in `files/tasks.db`, SQLite as Android has it, without a
  library. A save writes the tasks that changed in one transaction, which is on
  disk before the save returns: the tasks are the old ones or the new ones, also
  after a crash. A database that cannot be read, or that a newer version made,
  is never replaced; the app then shows and changes nothing.
- The schema is numbered in `PRAGMA user_version`; a change to it adds a step
  from the number before, since installed apps hold their tasks in it. Version
  1, of app 0.3, numbered tasks by UUID; the step to 2 numbers them from 1 in
  their order and drops the deleted ones, which no computer knew. Version 3
  adds the images table keyed by SHA-256. Image bytes and changes to tasks
  commit together. Reads use slices smaller than the Android cursor window.
- A task's number is never given out again: a deleted task keeps its row,
  without its text and with the time in `deleted`, and nothing removes those
  rows. The older `pc` and `rev` columns no longer drive transfers.
- The settings store a list of computers, falling back to the old single
  pairing on upgrade. Each holds a Keystore alias, sent receipts by local
  task and the last received batch. The phone saves copies and the receipt
  together. Only the committed receipt goes back to the computer.
- Versions before 0.3 kept the tasks in `files/tasks.json`. The first start
  takes them into the database in the transaction that makes its tables, then
  deletes the file; one that cannot be read is kept and the app shows nothing.
  The file is read as those versions read it, with `kotlinx.serialization`,
  which also writes and reads the transfer JSON.
  A file that appears beside a database already made, as after going back to
  such a version and forward again, is neither read nor deleted.
- The state is changed on the main thread only and holds every change at once.
  The database is written on one other thread, in the order asked; after a
  failed write, **Retry** or the next change writes what it lacks.
- The text field reports the text after a change, not the key: one `#`, `-` or
  line break put in at the caret follows the rules whether typed or pasted, and
  Enter sent together with a correction that only lengthens the word is taken
  for pasted text and left as it is.
- The editing rules work on plain lines, without a Markdown parser: unlike the
  desktop editor they do not see a heading inside a quote, and take a `##` line
  inside an HTML block for one.
- Styling preserves Markdown source. Image references display as single markers.
- Android system backups and device transfer are disabled. Only explicit Phone
  Link transfers and optional Drive backups include attachments.
- Action buttons are icons or letters with a content description and a tooltip;
  the icons are vector drawables in `app/src/main/res`.

## Architecture and integration

- `backend/` is the only CLI and backend implementation: Node/TypeScript on
  `node:sqlite`, bundled without runtime dependencies. Keep released migrations
  intact. Schema 9 stores event text and fields by reference; read
  `event_history` for the original snapshot columns. One temporary
  `pending_edits` row per edited task holds its pre-autosave values until
  the next checkpoint. Only published events advance watcher cursors.
- Writers are serialized by an exclusive transaction on the empty SQLite file
  `display.lock`, which the OS releases on close or process death. CLI/bridge
  writes run in a worker thread so signals stay responsive during SQLite waits
  and large imports. A cancellation flag is checked before work and commit; no
  uncertain mutation is replayed. The frequent reads (`READS` in `launcher.ts`)
  run in the main thread, which starts faster. They have no signal handlers, so
  a signal ends the process at once and SQLite undoes an open transaction.
- Every call starts a new process, so little may load at startup. The launcher
  (`cli.mjs`, `bridge.mjs`) has no command code; `cli-worker.mjs` and
  `bridge-worker.mjs` have it all, and run as its worker or, for reads, in the
  main thread. The Temporal polyfill
  (`temporal.cjs`) loads only for reminder times and unusual revision times.
- Electron bundles the Node bridge outside ASAR and uses a separately installed
  Node runtime.
- `pi/` is the independently versioned `pi-note` npm package. It reads and writes
  tasks through `note`, never SQLite directly; watcher scheduling only reads the
  database's change counter. Tests use the checkout's `backend/bin/note` and real
  Pi loading against temporary data. See its
  [release workflow](../pi/README.md#development-and-releases).
