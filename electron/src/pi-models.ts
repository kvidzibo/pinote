import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { validLaunchModel } from '../../backend/src/launch.ts';

// Pi prints a table, not JSON. Don't present extension diagnostics or auth guidance as choices.
function modelNames(stdout: string): string[] {
  const names = new Set<string>();
  let table = false;
  for (const line of stdout.split(/\r?\n/)) {
    if (!table) { table = /^provider\s+model\s+context\s+max-out\s+thinking\s+images\s*$/.test(line); continue; }
    const row = /^(\S+)\s+(\S+)\s+\S+\s+\S+\s+(?:yes|no)\s+(?:yes|no)\s*$/.exec(line);
    if (!row) continue;
    const name = `${row[1]}/${row[2]}`;
    if (validLaunchModel(name)) names.add(name);
  }
  return [...names];
}

// Discover personal models on demand without launching a session in a task's project.
async function discover(): Promise<string[] | null> {
  const dirs = (process.env.PATH ?? '').split(delimiter).filter(isAbsolute);
  if (process.platform === 'darwin') dirs.push(join(homedir(), '.pi/agent/bin'), '/opt/homebrew/bin', '/usr/local/bin');
  if (!dirs.length) return null;
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: dirs.join(delimiter) };
  delete env.PINOTE_LAUNCH_TASK;
  try {
    const { stdout } = await promisify(execFile)('pi', ['--list-models'], {
      cwd: homedir(), env, timeout: 15000, killSignal: 'SIGKILL', maxBuffer: 2 * 1024 * 1024,
    });
    return modelNames(stdout);
  } catch { return null; }
}

let listing: Promise<string[] | null> | undefined;
export function piModels(): Promise<string[] | null> {
  return listing ??= discover().finally(() => { listing = undefined; });
}
