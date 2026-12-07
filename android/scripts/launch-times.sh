#!/usr/bin/env bash
# Measures cold starts of Pinote for Android: the time from the launch to the first frame, as `am start -W` reports it;
# and the memory the app holds kept running in the background.
#
#   ANDROID_SERIAL=<serial> scripts/launch-times.sh [--rounds R] [--launches N] [--tasks N] OUT LABEL=APK...
#
# Each round installs every APK in turn over the one before, which keeps the app's data, compiles it with its startup
# profile as a phone does after installation, and launches it N times cold from the launcher's intent. Rounds take the
# APKs in turn so that a device getting slower or faster affects them alike. The times, in ms, are written to
# OUT/LABEL.txt, one per line, replacing earlier ones, and the APK's size in bytes to OUT/LABEL.size;
# scripts/launch-report.sh summarizes them.
#
# On an emulator under `adb root`, which alone can change the app's setting, each round also measures the memory once,
# into OUT/LABEL.memory in bytes: the proportional set size of the app with More → Keep running in background on,
# launched, then left for the home screen for 10 seconds. A version without that setting is measured as Android keeps
# it cached. The launches are then measured with the setting off, and it is left off; elsewhere, with the setting as
# it is. The app is left running after the last launch, which starts the service again if the setting is on.
#
# Nothing is uninstalled, so the tasks on a phone stay. A phone installs neither an APK signed with another key than
# the installed app nor, unless the app is a debug build, a lower version than the installed one: APKs compared on a
# phone need the same version code. --tasks replaces the app's tasks with N generated ones after each installation, as
# the `tasks.json` every version reads: one from 0.3 on takes it into its database at the launch that is not counted. It
# runs only on an emulator under `adb root`.
set -euo pipefail

package=io.github.kvidzibo.pinote
rounds=4 launches=5 tasks=
while [ $# -gt 0 ]; do
  case "$1" in
    --rounds) rounds=$2; shift 2 ;;
    --launches) launches=$2; shift 2 ;;
    --tasks) tasks=$2; shift 2 ;;
    *) break ;;
  esac
done
[ $# -ge 2 ] && [ -n "${ANDROID_SERIAL:-}" ] || { sed -n '2,/^set /s/^# \{0,1\}//p' "$0" >&2; exit 2; }
out=$1; shift
mkdir -p "$out"
root=$( [[ $ANDROID_SERIAL =~ ^emulator-[0-9]+$ ]] && [ "$(adb shell id -u | tr -d '\r')" = 0 ] && echo yes || true )
[ -z "$tasks" ] || [ -n "$root" ] || { echo "--tasks replaces the app's tasks: it runs only on an emulator under adb root" >&2; exit 2; }
for each in "$@"; do
  [ -f "${each#*=}" ] || { echo "No APK at ${each#*=}" >&2; exit 2; }
  stat -c %s "${each#*=}" > "$out/${each%%=*}.size"
  : > "$out/${each%%=*}.txt"
  : > "$out/${each%%=*}.memory"
done

shell() { adb shell "$@" | tr -d '\r'; }

# The launcher's intent, after stopping the app; prints TotalTime.
launch() {
  local time
  time=$(shell am start-activity -W -S -a android.intent.action.MAIN -c android.intent.category.LAUNCHER \
    -n "$package/.MainActivity" | sed -n 's/^TotalTime: //p')
  [ -n "$time" ] || { echo "The app did not report a launch time" >&2; return 1; }
  # What the app and the system still do after the first frame finishes before the next launch.
  sleep 2
  echo "$time"
}

install() {
  # -d: the base may have a lower version than the change, which an emulator, unlike a phone, allows.
  adb install -r -d "$1" > /dev/null || { echo "$1 did not install: see the version and key rules in $0" >&2; exit 1; }
  # What is installed under the app's name is this APK, and not another package's.
  local path
  path=$(shell pm path "$package" | sed -n '1s/^package://p')
  [ -n "$path" ] && [ "$(shell sha256sum "$path" | cut -d' ' -f1)" = "$(sha256sum "$1" | cut -d' ' -f1)" ] ||
    { echo "$1 is not $package" >&2; exit 1; }
  # The startup profile is installed as the app's first run would (1: installed, 2: already there), then compiled as
  # the device does when idle. An APK without a profile, such as a debug build, is compiled without one.
  local result
  result=$(shell am broadcast -a androidx.profileinstaller.action.INSTALL_PROFILE --include-stopped-packages \
    -n "$package/androidx.profileinstaller.ProfileInstallReceiver" | sed -n 's/.*result=\([0-9]*\).*/\1/p')
  shell cmd package compile -f -m speed-profile "$package" > /dev/null
  if unzip -l "$1" assets/dexopt/baseline.prof > /dev/null; then
    if ! { [ "$result" = 1 ] || [ "$result" = 2 ]; } || [[ $(shell dumpsys package "$package") != *status=speed-profile* ]]; then
      echo "The startup profile of $1 was not installed and compiled (result ${result:-none})" >&2; exit 1
    fi
  fi
}

# The setting is whether the receiver Boot is enabled, see KeepRunning.kt: `pm enable` turns it on, `pm default-state`
# off. Fails if the version has no setting, which is before 0.4.
keep() {
  local said
  said=$(shell pm "$1" "$package/.Boot" 2>&1) && return
  [[ $said == *"does not exist"* ]] || { echo "pm $1 failed: $said" >&2; exit 1; }
  return 1
}

memory() {
  local pss setting
  setting=
  if keep enable; then setting=yes; fi
  launch > /dev/null
  shell input keyevent KEYCODE_HOME
  sleep 10
  if [ -n "$setting" ] && [[ $(shell dumpsys activity services "$package/.KeepRunning") != *isForeground=true* ]]; then
    echo "The setting is on, but the app is not kept running" >&2; exit 1
  fi
  pss=$(shell dumpsys meminfo "$package" | sed -n 's/^ *TOTAL PSS: *\([0-9]*\).*/\1/p')
  [ -z "$setting" ] || keep default-state
  [ -n "$pss" ] || { echo "The app did not stay in memory" >&2; exit 1; }
  echo $((pss * 1024))
}

seed() {
  local file now i
  file=$(mktemp)
  now=$(date +%s)000
  {
    printf '{"lastTag":"work","tasks":['
    for ((i = 1; i <= tasks; i++)); do
      [ "$i" = 1 ] || printf ','
      # shellcheck disable=SC2016 # Markdown, not an expansion
      printf '{"id":"00000000-0000-4000-8000-%012d","text":"# Task %d: check the launch\\n- first point, with **bold** and `code`\\n- second point:\\n  - a nested one with [a link](https://example.com)\\n\\nA paragraph of plain text that runs over a line or two on the phone.","tag":%s,"state":"%s","created":%d,"updated":%d}' \
        "$i" "$i" "$( [ $((i % 3)) = 0 ] && echo null || echo "\"tag$((i % 5))\"")" \
        "$( case $((i % 4)) in 0) echo DONE ;; 1) echo IN_PROGRESS ;; *) echo OPEN ;; esac)" "$((now - i * 60000))" "$((now - i * 60000))"
    done
    printf ']}'
  } > "$file"
  adb push "$file" /data/local/tmp/pinote-tasks.json > /dev/null 2>&1
  rm "$file"
  # Owned and labelled as the app's own directory, whose SELinux categories restorecon does not set.
  shell am force-stop "$package"
  shell "set -e; cd /data/data/$package; rm -f files/tasks.db*; mkdir -p files; chown \$(stat -c %u:%g .) files; chcon \$(stat -c %C .) files
    mv /data/local/tmp/pinote-tasks.json files/tasks.json; chown \$(stat -c %u:%g .) files/tasks.json
    chmod 600 files/tasks.json; chcon \$(stat -c %C .) files/tasks.json"
}

for ((round = 1; round <= rounds; round++)); do
  for each in "$@"; do
    label=${each%%=*}
    install "${each#*=}"
    # The launches are measured with the setting off, as it is at first.
    if [ -n "$root" ]; then keep default-state || :; fi
    if [ -n "$tasks" ]; then seed; fi
    # The first launch after an installation does work later ones do not; it is not counted.
    launch > /dev/null
    for ((i = 1; i <= launches; i++)); do launch >> "$out/$label.txt"; done
    if [ -n "$root" ]; then memory >> "$out/$label.memory"; fi
    echo "Round $round/$rounds, $label: $(tail -n "$launches" "$out/$label.txt" | paste -sd ' ') ms${root:+, $(($(tail -n 1 "$out/$label.memory") / 1048576)) MiB}" >&2
  done
done
