#!/usr/bin/env bash
# Builds the app and runs its emulator tests on up to five of android-local's disposable emulators. The end-to-end tests
# are separate, see docs/development.md.
#
#   scripts/emulator-tests.sh [PART...]
#
# A part is a test class, for example StoreTest, or one test of ScreensTest by its name; without any, everything runs.
# Each emulator takes the next part whenever it finishes one, and every part starts with the app's data cleared. The
# screenshots and the output of each part go to a new directory under /tmp.
set -euo pipefail
cd "$(dirname "$0")/.."
tests=app/src/androidTest/kotlin/io/github/kvidzibo/pinote
apk=app/build/outputs/apk
package=io.github.kvidzibo.pinote

if [[ -z ${PARTS:-} ]]; then
  all=()
  for file in "$tests"/*.kt; do
    class=$(basename "$file" .kt)
    case $class in
      *EndToEndTest) ;;
      ScreensTest) mapfile -t -O "${#all[@]}" all < <(sed -n 's/.*@Test fun \([A-Za-z0-9_]*\)(.*/\1/p' "$file") ;;
      *) if grep -q '@Test' "$file"; then all+=("$class"); fi ;;
    esac
  done
  (( $# )) || set -- "${all[@]}"
  out=$(mktemp -d /tmp/pinote-tests.XXXXXXXX)
  export OUT=$out PARTS=$out/parts
  mkdir "$PARTS" "$out/screenshots"
  for part; do
    [[ $part != *" "* && " ${all[*]} " == *" $part "* ]] || { echo "No part called $part. Parts: ${all[*]}" >&2; exit 2; }
    touch "$PARTS/$part"
  done
  count=$(find "$PARTS" -type f | wc -l)
  android-local build -q assembleDebug assembleDebugAndroidTest
  echo "Running $count parts. Output: $out"
  declare -A log
  trap 'kill "${!log[@]}" 2>/dev/null || :; wait' EXIT
  for (( i = 1; i <= 5 && i <= count; i++ )); do
    android-local test scripts/emulator-tests.sh >"$out/emulator-$i.txt" 2>&1 &
    log[$!]=$out/emulator-$i.txt
  done
  failed=
  while (( ${#log[@]} )); do
    status=0
    wait -n -p pid "${!log[@]}" || status=$?
    if (( status )); then
      failed=1
      echo "Failed: ${log[$pid]}" >&2
      grep '^FAIL' "${log[$pid]}" >&2 || tail -5 "${log[$pid]}" >&2
    fi
    unset "log[$pid]"
    # Nothing is left for one that is still waiting for an emulator.
    [[ -n $(ls "$PARTS") ]] || for pid in "${!log[@]}"; do
      grep -q '^Started' "${log[$pid]}" || { kill "$pid" 2>/dev/null || :; wait "$pid" || :; unset "log[$pid]"; }
    done
  done
  passed=$(cat "$out"/emulator-*.txt | grep -c '^ok ' || :)
  echo "$passed of $count parts passed"
  [[ -z $failed && $passed == "$count" ]]
  exit
fi

# The data is cleared before each part: never on a phone. The tests themselves also refuse real hardware.
[[ ${ANDROID_SERIAL:-} =~ ^emulator-[0-9]+$ && ${ANDROID_AVD_HOME:-} == /tmp/android-local.*/avds ]] || exit 2
echo "Started $ANDROID_SERIAL"
[[ -n $(ls "$PARTS") ]] || exit 0
adb install "$apk/debug/app-debug.apk" >/dev/null
adb install "$apk/androidTest/debug/app-debug-androidTest.apk" >/dev/null
shots=/sdcard/Android/media/$package
failed=
for file in "$PARTS"/*; do
  part=${file##*/}
  # Unless another emulator has it.
  mv "$file" "$OUT/.$ANDROID_SERIAL" 2>/dev/null || continue
  began=$SECONDS class=$package.ScreensTest#$part count=1
  if [[ -f $tests/$part.kt ]]; then class=$package.$part count=$(grep -c '@Test' "$tests/$part.kt"); fi
  adb shell pm clear "$package" >/dev/null
  adb shell mkdir -p "$shots"
  timeout 120 adb shell am instrument -w -e class "$class" -e additionalTestOutputDir "$shots" \
    "$package.test/androidx.test.runner.AndroidJUnitRunner" >"$OUT/$part.txt" 2>&1 || :
  # `am instrument` succeeds even when tests fail.
  if grep -Eq "^OK \($count tests?\)" "$OUT/$part.txt"; then
    echo "ok   $part $((SECONDS - began))s"
  else
    echo "FAIL $part, see $OUT/$part.txt"
    failed=1
  fi
  adb pull "$shots/." "$OUT/screenshots" >/dev/null
done
[[ -z $failed ]]
