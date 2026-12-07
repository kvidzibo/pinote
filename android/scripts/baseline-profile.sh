#!/usr/bin/env bash
# The app's startup profiles, in app/src/release/generated/baselineProfiles, and in app/baseline-profile.sha256 the
# hash of what they were generated from and the hash of the profiles themselves.
#
#   scripts/baseline-profile.sh           generates them on an emulator Gradle starts and removes, then writes the hashes
#   scripts/baseline-profile.sh --check   fails if anything under android/ that goes into the app changed since, or the
#                                         profiles are not the ones generated
#
# Run from android/ with the toolchain of docs/development.md. The generation takes a few minutes and needs KVM.
set -euo pipefail
cd "$(dirname "$0")/.."
# The same order of files on every computer.
export LC_ALL=C

stamp=app/baseline-profile.sha256
profiles=app/src/release/generated/baselineProfiles

# Paths with their contents as Git stores them, as one hash: an unchanged file counts as committed, whatever its line
# endings on this computer. Files changed or not yet added to Git count as they would be added.
digest() {
  local -A blob=()
  local line file
  while IFS= read -r -d '' line; do
    file=${line#*$'\t'} line=${line#* }
    blob[$file]=${line%% *}
  done < <(git ls-files -s -z -- "$@")
  while IFS= read -r -d '' file; do
    if [ -f "$file" ]; then blob[$file]=$(git hash-object -- "$file"); else unset "blob[$file]"; fi
  done < <(git ls-files -z --modified --others --exclude-standard -- "$@")
  [ ${#blob[@]} -gt 0 ] || { echo "No files in $*" >&2; return 1; }
  for file in "${!blob[@]}"; do printf '%s %s\n' "$file" "${blob[$file]}"; done | sort | sha256sum | cut -d' ' -f1
}

# Everything under android/ but the tests, the scripts and what the generation writes.
state() {
  local inputs generated
  inputs=$(digest . ":!$profiles" ":!$stamp" ':!app/src/test' ':!app/src/androidTest' ':!scripts' ':!*.md') || return 1
  generated=$(digest "$profiles") || return 1
  printf 'inputs %s\nprofiles %s\n' "$inputs" "$generated"
}

case "${1:-}" in
  --check)
    current=$(state) || exit 1
    # Without the carriage returns of a checkout with Windows line endings.
    if [ "$current" != "$(tr -d '\r' < "$stamp" 2>/dev/null)" ]; then
      echo "The startup profiles are out of date: run android/scripts/baseline-profile.sh and commit what it changes." >&2
      exit 1
    fi
    echo "The startup profiles are up to date." ;;
  "")
    ./gradlew :app:generateBaselineProfile
    current=$(state) || exit 1
    echo "$current" > "$stamp" ;;
  *) sed -n '2,/^set /s/^# \{0,1\}//p' "$0" >&2; exit 2 ;;
esac
