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

# Paths with their contents as Git stores them, so that line-ending conversion does not count, as one hash. Files not
# yet added to Git count too.
digest() {
  local list
  list=$(git ls-files -z --cached --others --exclude-standard -- "$@" | sort -zu |
    while IFS= read -r -d '' file; do [ -f "$file" ] && printf '%s\n' "$file"; done)
  [ -n "$list" ] || { echo "No files in $*" >&2; return 1; }
  # git hash-object reads the paths from the top of the repository.
  paste -d ' ' <(printf '%s\n' "$list") <(printf '%s\n' "$list" | sed "s|^|$(git rev-parse --show-prefix)|" |
    git -C "$(git rev-parse --show-toplevel)" hash-object --stdin-paths) | sha256sum | cut -d' ' -f1
}

# Everything under android/ but the tests, the scripts and what the generation writes.
state() {
  printf 'inputs %s\n' "$(digest . ":!$profiles" ":!$stamp" ':!app/src/test' ':!app/src/androidTest' ':!scripts' ':!*.md')"
  printf 'profiles %s\n' "$(digest "$profiles")"
}

case "${1:-}" in
  --check)
    if [ "$(state)" != "$(cat "$stamp" 2>/dev/null)" ]; then
      echo "The startup profiles are out of date: run android/scripts/baseline-profile.sh and commit what it changes." >&2
      exit 1
    fi
    echo "The startup profiles are up to date." ;;
  "")
    ./gradlew :app:generateBaselineProfile
    state > "$stamp" ;;
  *) sed -n '2,/^set /s/^# \{0,1\}//p' "$0" >&2; exit 2 ;;
esac
