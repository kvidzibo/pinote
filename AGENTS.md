# Target
- Electron is the default target. Make changes only for Electron unless the user explicitly specifies otherwise; do not update other clients by default.

# UI
- Prefer icons over text for action buttons; provide tooltips and accessible names.
- Keep UI icon assets in the repository and include them in the application package.

# Tests
- XDG paths do not isolate `pi-note.json`: tests that load it point `PI_CODING_AGENT_DIR` at a temporary directory and restore it, or personal handlers load.
- Electron e2e: after enabling writes, wait for `#draft` to reach `aria-readonly="false"` before opening task actions; the late task render closes open action bars.
- Fixed-size Electron screenshots: before launch, write `$XDG_DATA_HOME/pinote/electron/window.json` with the wanted `width` and `height`, which disables the content-height fit; an early `setBounds` is undone by it.

# CI
- PRs and pushes to `main` run affected jobs. Each pending publication on `main` also runs its full group (npm or Android); the weekly run covers both. The path table is in `docs/development.md#ci`, the rules in the `changes` job of `.github/workflows/tests.yml`.
- A job that starts reading files outside its paths (another package, `docs/`, a root file) → add that path to the `changes` job and the table in the same change. A new top-level path runs every job until it is classified there.
- New job → gate it with `needs: changes` and an `if:` on one of its outputs. Add it to `ci`'s `needs` only if it must block merging.
- `ci` is the only required status check. Never require a matrix job by name: a skipped matrix job reports no per-combination check, so the pull request waits forever.
- Do not rerun or wait for jobs skipped as unaffected.
- The `macos` job is disabled (`if: false`) since 2026-12-07 because it was flaky. Around 2026-12-21, re-enable it and check whether it is more stable.

# Android
- A change under `android/` other than tests, `scripts/` or Markdown → run `android/scripts/baseline-profile.sh` (about 8 minutes, starts its own emulator) and commit the profiles and `android/app/baseline-profile.sha256` it changes; the required `android-profile` check fails until then.
