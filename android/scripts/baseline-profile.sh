#!/usr/bin/env bash
# The app's startup profiles, in app/src/release/generated/baselineProfiles, and the hash of what they were generated
# from, in app/baseline-profile.sha256.
#
#   scripts/baseline-profile.sh           generates them on an emulator Gradle starts and removes, then writes the hash
#   scripts/baseline-profile.sh --check   fails if the app's code, its build or the generator changed since
#
# Run from android/ with the toolchain of docs/development.md. The generation takes a few minutes and needs KVM.
set -euo pipefail
cd "$(dirname "$0")/.."

stamp=app/baseline-profile.sha256

# Every file the profiles depend on, with its path, as one hash. Files not yet added to Git count too.
inputs() {
  git ls-files -z --cached --others --exclude-standard -- app/src/main app/build.gradle.kts gradle/libs.versions.toml \
    baselineprofile | sort -zu | while IFS= read -r -d '' file; do
    [ -f "$file" ] && sha256sum "$file"
  done | sha256sum | cut -d' ' -f1
}

case "${1:-}" in
  --check)
    if [ "$(inputs)" != "$(cat "$stamp" 2>/dev/null)" ]; then
      echo "The startup profiles are out of date: run android/scripts/baseline-profile.sh and commit what it changes." >&2
      exit 1
    fi
    echo "The startup profiles are up to date." ;;
  "")
    ./gradlew :app:generateBaselineProfile
    inputs > "$stamp" ;;
  *) sed -n '2,/^set /s/^# \{0,1\}//p' "$0" >&2; exit 2 ;;
esac
