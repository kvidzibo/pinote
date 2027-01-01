# Target
- Electron is the default target. Make changes only for Electron unless the user explicitly specifies otherwise; do not update other clients by default.

# Versions
- Never bump `electron/package.json` or its lock file: the build derives the version from Git. Bump `backend` and `pi` as usual.

# UI
- Prefer icons over text for action buttons; provide tooltips and accessible names.
- Keep UI icon assets in the repository and include them in the application package.
- New settings are marked in Settings automatically. When you change or rename one, or add a dropdown option, add a line to `electron/src/setting-notes.ts`.

# Tests
- XDG paths do not isolate `pi-note.json`: tests that load it point `PI_CODING_AGENT_DIR` at a temporary directory and restore it, or personal handlers load.
- Before Electron E2E work or screenshots, read [Electron frontend](docs/development.md#electron-frontend).
- When testing several packages, build `backend` first, then run their `npm test` in parallel with separate logs. Check every exit status.
- Measured `test-slot --tokens` counts: 2 for one E2E suite (or `--part=`) or one test file, 20 for the full `npm run test:e2e`.
- After the review loop, fetch and merge `origin/main`, then run only the tests your change affects. This replaces the final full suite: PR CI runs it. Run all E2E suites locally only after changing what they share, such as `run-e2e.mjs` or `launch.mjs`.
- If `main` moves after that, merge it again only for a conflict, a version clash or a change you depend on. Then rerun only the tests covering files that conflicted or that both sides changed.

# CI
- For new jobs, top-level paths or job inputs, follow [CI](docs/development.md#ci). Update the `changes` job and path table together.
- Do not rerun or wait for jobs skipped as unaffected.
