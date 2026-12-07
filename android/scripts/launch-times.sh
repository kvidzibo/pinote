#!/usr/bin/env bash
# Measures cold starts of Pinote for Android: the time from the launch to the first frame, as `am start -W` reports it.
#
#   ANDROID_SERIAL=<serial> scripts/launch-times.sh [--rounds R] [--launches N] [--tasks N] OUT LABEL=APK...
#
# Each round installs every APK in turn over the one before, which keeps the app's data, compiles it with its startup
# profile as a phone does after installation, and launches it N times cold from the launcher's intent. Rounds take the
# APKs in turn so that a device getting slower or faster affects them alike. The times, in ms, are appended to
# OUT/LABEL.txt, one per line, and the APK's size in bytes is written to OUT/LABEL.size; scripts/launch-report.sh
# summarizes them.
#
# Nothing is uninstalled, so the tasks on a phone stay; an APK signed with another key than the installed app fails
# to install. --tasks replaces the app's tasks with N generated ones and needs `adb root`: emulators only.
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
for each in "$@"; do
  [ -f "${each#*=}" ] || { echo "No APK at ${each#*=}" >&2; exit 2; }
  stat -c %s "${each#*=}" > "$out/${each%%=*}.size"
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
  # -d: the base may have a lower version than the change.
  adb install -r -d "$1" > /dev/null
  # The startup profile is installed as the app's first run would, then compiled as the device does when idle. An
  # APK without one, such as a debug build, is compiled without it.
  shell am broadcast -a androidx.profileinstaller.action.INSTALL_PROFILE --include-stopped-packages \
    -n "$package/androidx.profileinstaller.ProfileInstallReceiver" > /dev/null
  shell cmd package compile -f -m speed-profile "$package" > /dev/null
}

seed() {
  [ "$(shell id -u)" = 0 ] || { echo "--tasks needs adb root" >&2; exit 2; }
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
  shell "set -e; cd /data/data/$package; mkdir -p files; chown \$(stat -c %u:%g .) files; chcon \$(stat -c %C .) files
    mv /data/local/tmp/pinote-tasks.json files/tasks.json; chown \$(stat -c %u:%g .) files/tasks.json
    chmod 600 files/tasks.json; chcon \$(stat -c %C .) files/tasks.json"
}

for ((round = 1; round <= rounds; round++)); do
  for each in "$@"; do
    label=${each%%=*}
    install "${each#*=}"
    if [ -n "$tasks" ] && [ "$round" = 1 ] && [ "$each" = "$1" ]; then seed; fi
    # The first launch after an installation does work later ones do not; it is not counted.
    launch > /dev/null
    for ((i = 1; i <= launches; i++)); do launch >> "$out/$label.txt"; done
    echo "Round $round/$rounds, $label: $(tail -n "$launches" "$out/$label.txt" | paste -sd ' ') ms" >&2
  done
done
shell am force-stop "$package"
