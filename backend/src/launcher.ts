import { readFileSync } from 'node:fs';
import { extname } from 'node:path';
import { Worker } from 'node:worker_threads';
import { decodeIdentity, nulFields } from './runtime.ts';

function standaloneArgs(): string[] {
  const args = process.argv.slice(2);
  if (!args.some(arg => arg.includes('\ufffd'))) return args;
  // For both shebang wrappers and direct Node entry points, script arguments
  // are the unchanged suffix of execve's argv, not the Node flags or script name.
  const raw = Array.from(nulFields(readFileSync('/proc/self/cmdline'))).slice(-args.length);
  if (raw.length !== args.length) throw new Error('Cannot verify arguments.');
  const decoded = raw.map(arg => decodeIdentity(arg, 'Command-line argument'));
  if (decoded.some((arg, i) => arg !== args[i])) throw new Error('Cannot verify arguments.');
  return decoded;
}

// These write nothing, except that they activate due reminders, migrate an old
// database or recover abandoned edits. Each is one transaction, which SQLite
// undoes when a signal ends the process.
const READS = {
  cli: new Set(['list', 'events', 'field-events', 'task-events']),
  agent: new Set(['get', 'tags']),
  bridge: new Set(['snapshot', 'handshake', 'completions']),
};
function isRead(command: 'cli' | 'bridge', argv: string[], input: Buffer | undefined): boolean {
  if (command === 'bridge') {
    // Requests to read are short. The worker checks how deeply others are nested before parsing them.
    if (!input || input.length > 64 * 1024) return false;
    try { return READS.bridge.has(JSON.parse(String(input)).operation); }
    catch { return false; } // The worker reports what is wrong with it.
  }
  const [name = 'list', action] = argv.filter(arg => arg !== '--no-notify');
  return name === 'agent' ? READS.agent.has(action) : READS.cli.has(name);
}

// Reads run in this thread, which starts faster. They have no signal handlers:
// those could not run while SQLite blocks, and nothing needs to be cancelled.
// For the rest, keep signal handling responsive while node:sqlite, parsing or
// filesystem calls block the worker. SQLite and display.lock still belong to this
// one process. Import no command code here: every other call would load it twice.
export async function launch(command: 'cli' | 'bridge', inputLimit?: number): Promise<number> {
  let argv: string[];
  try { argv = standaloneArgs(); }
  catch {
    process.stderr.write('Pinote could not verify command-line arguments as UTF-8.\n');
    return 2;
  }
  let input: Buffer | undefined;
  if (inputLimit !== undefined) {
    const chunks: Buffer[] = []; let size = 0;
    for await (const chunk of process.stdin) {
      const bytes = Buffer.from(chunk); size += bytes.length;
      if (size > inputLimit) { input = Buffer.alloc(inputLimit + 1); break; }
      chunks.push(bytes);
    }
    input ??= Buffer.concat(chunks);
  }
  // The worker is beside this file, as source (.ts) and when bundled (.mjs).
  const url = new URL(`./${command}-worker${extname(import.meta.url)}`, import.meta.url);
  const crashed = () => { process.stderr.write('Pinote backend failed. Check saved state before retrying.\n'); return 1; };
  if (isRead(command, argv, input)) {
    try { return await (await import(url.href)).main(argv, input); }
    catch { return crashed(); }
  }
  const state = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(url, {
    workerData: { pinoteCancellation: state.buffer, pinoteInput: input }, argv,
    stdout: true, stderr: true,
  });
  worker.stdout.pipe(process.stdout, { end: false }); worker.stderr.pipe(process.stderr, { end: false });
  const stop = (code: number) => {
    Atomics.store(state, 0, code);
    worker.postMessage('cancel');
  };
  const interrupt = () => stop(130), terminate = () => stop(143);
  process.once('SIGINT', interrupt); process.once('SIGTERM', terminate);
  let failed = 0;
  worker.once('error', () => { failed = crashed(); });
  try {
    const code = await new Promise<number>(resolve => worker.once('exit', resolve));
    return Atomics.load(state, 0) || failed || code;
  } finally {
    process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', terminate);
  }
}
