#!/usr/bin/env bash
# Generates the app's startup profiles, in app/src/release/generated/baselineProfiles, on an emulator Gradle starts and
# removes. When to run it: docs/development.md, Startup profiles.
#
# Run from android/ with the toolchain of docs/development.md. The generation takes a few minutes and needs KVM.
set -euo pipefail
cd "$(dirname "$0")/.."
./gradlew :app:generateBaselineProfile
