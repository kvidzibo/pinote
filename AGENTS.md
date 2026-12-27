# Target
- Electron is the default target. Make changes only for Electron unless the user explicitly specifies otherwise; do not update other clients by default.

# UI
- Prefer icons over text for action buttons; provide tooltips and accessible names.
- Keep UI icon assets in the repository and include them in the application package.

# Tests
- XDG paths do not isolate `pi-note.json`: tests that load it point `PI_CODING_AGENT_DIR` at a temporary directory and restore it, or personal handlers load.
- Before Electron E2E work or screenshots, read [Electron frontend](docs/development.md#electron-frontend).
- When testing several packages, build `backend` first, then run their `npm test` in parallel with separate logs. Check every exit status.

# CI
- For new jobs, top-level paths or job inputs, follow [CI](docs/development.md#ci). Update the `changes` job and path table together.
- Do not rerun or wait for jobs skipped as unaffected.

# Android
- For changes under `android/` outside tests, `scripts/` and Markdown, [regenerate and commit the profiles and checksum](docs/development.md#startup-profiles).
