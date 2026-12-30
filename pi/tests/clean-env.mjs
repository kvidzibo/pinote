// Preloaded into each test file by the test scripts.
import { mkdtempSync, rmSync, statfsSync } from 'node:fs';

// A Pi session's variables make the CLI treat tests as agent commands. Tests set the ones they need afterwards.
for (const name of Object.keys(process.env)) if (/^(PI_|PINOTE)/.test(name)) delete process.env[name];

// Temporary files stay in memory where there is room: a database write waits for the disk, for seconds while other
// programs keep it busy.
const roomy = () => { try { const { bavail, bsize } = statfsSync('/dev/shm'); return bavail * bsize > 2 ** 30; } catch { return false; } };
if (roomy()) {
  const directory = process.env.TMPDIR = mkdtempSync('/dev/shm/pinote-pi-test-');
  process.on('exit', () => rmSync(directory, { recursive: true, force: true }));
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => process.exit(1));
}
