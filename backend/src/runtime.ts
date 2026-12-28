import { appendFileSync, closeSync, constants, existsSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, accessSync } from 'node:fs';
import { userInfo } from 'node:os';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { delimiter, isAbsolute, join } from 'node:path';
import { resolveAbsolutePath } from '../../pi/notes-version.ts';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';

export const VERSION = '0.94.1';
export type Paths = { data: string; state: string; database: string; log: string };
export class InputEncodingError extends Error {}
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
export function decodeIdentity(bytes: Uint8Array, source: string): string {
  try { return utf8.decode(bytes); }
  catch { throw new InputEncodingError(`${source} is not valid UTF-8.`); }
}
export function* nulFields(bytes: Buffer): Iterable<Buffer> {
  for (let start = 0; start < bytes.length;) {
    const end = bytes.indexOf(0, start);
    if (end < 0) { yield bytes.subarray(start); break; }
    yield bytes.subarray(start, end); start = end + 1;
  }
}
// Node exposes lossy strings for inherited env entries (also in workers). Consult
// Linux's exec-time bytes only for an ambiguous, used value. Never decode or
// report other entries, and allow values supplied programmatically after exec.
export function checkedEnv(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = env[name];
  if (env !== process.env || !value?.includes('\ufffd')) return value;
  let bytes: Buffer;
  try { bytes = readFileSync('/proc/self/environ'); }
  catch { throw new InputEncodingError(`Cannot verify the encoding of ${name}.`); }
  const key = Buffer.from(name + '=');
  for (const field of nulFields(bytes)) {
    if (!field.subarray(0, key.length).equals(key)) continue;
    const raw = field.subarray(key.length);
    if (raw.toString('utf8') === value) decodeIdentity(raw, name);
  }
  return value;
}
export function expandHome(path: string, env: NodeJS.ProcessEnv = process.env): string {
  if (path !== '~' && !path.startsWith('~/')) return path;
  const home = (env.HOME === undefined ? checkedEnv('HOME') : checkedEnv('HOME', env))
    ?? decodeIdentity(userInfo({ encoding: 'buffer' }).homedir, 'Home directory');
  return home + path.slice(1);
}
// Reject invalid filename bytes rather than resolving to a different path containing U+FFFD.
export function realpathUtf8(path: string): string {
  return decodeIdentity(realpathSync.native(path, { encoding: 'buffer' }), 'Canonical path');
}
export function xdgPath(variable: string, fallback: string, env: NodeJS.ProcessEnv = process.env): string {
  const value = env[variable];
  const home = value && isAbsolute(value) ? checkedEnv(variable, env)! : expandHome(`~/${fallback}`, env);
  const components = home.split('/');
  const parent = components.lastIndexOf('..');
  // A '..' after a symlink must be resolved by the filesystem:
  // resolve through the last '..' before join() can erase it. Require that
  // prefix to be traversable, but allow a not-yet-created profile after it.
  const prefix = components.slice(0, parent + 1).join('/');
  return parent < 0 ? (isAbsolute(home) ? home : `${realpathUtf8('.')}/${home}`) : join(
    realpathUtf8(prefix + '/'), components.slice(parent + 1).join('/'),
  );
}
export function discoverPaths(env: NodeJS.ProcessEnv = process.env): Paths {
  const data = join(xdgPath('XDG_DATA_HOME', '.local/share', env), 'pinote');
  const state = join(xdgPath('XDG_STATE_HOME', '.local/state', env), 'pinote');
  return { data, state, database: join(data, 'notes.db'), log: join(state, 'app.log') };
}
export function privateDirectory(path: string): void { mkdirSync(path, { recursive: true, mode: 0o700 }); }
export function privateFile(path: string): void {
  try { closeSync(openSync(path, 'wx', 0o600)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
}
// Match pathlib.resolve(strict=False), including symlinks preceding '..' and missing tails.
export function resolvePath(path: string): string {
  const absolute = isAbsolute(path) ? path : `${realpathUtf8('.')}/${path}`;
  return resolveAbsolutePath(absolute, decodeIdentity);
}
export function checkProfileIdentity(paths: Paths): void {
  // Don't create a second, unusable profile or touch logging/SQLite before
  // confirming that the database and log destinations can be identified.
  resolvePath(paths.database); resolvePath(paths.log);
}
export function findExecutable(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const paths = isAbsolute(name) ? [name] : name.includes('/') ? [] : (checkedEnv('PATH', env) || '').split(delimiter).filter(isAbsolute).map(p => `${p}/${name}`); // As written: join() would fold `..` before a symlink is followed.
  return paths.find(path => { try { accessSync(path, constants.X_OK); return statSync(path).isFile(); } catch { return false; } });
}
export function jsonStringify(value: unknown): string {
  const raw = (JSON as typeof JSON & { rawJSON(value: string): unknown }).rawJSON;
  return JSON.stringify(value, (_key, item) => typeof item === 'bigint' ? raw(item.toString()) : item);
}
export class BusyError extends Error {}
const cancellation = new AbortController();
export const cancellationSignal = cancellation.signal;
const sharedCancellation = !isMainThread && workerData?.pinoteCancellation instanceof SharedArrayBuffer
  ? new Int32Array(workerData.pinoteCancellation) : undefined;
const abort = (code: number) => { cancellation.abort(); process.exitCode = code; };
export function installCancellation(): void {
  if (sharedCancellation) {
    parentPort!.on('message', message => { if (message === 'cancel') abort(Atomics.load(sharedCancellation, 0)); });
    parentPort!.unref();
  } else for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => abort(signal === 'SIGINT' ? 130 : 143));
}
export function checkCancelled(): void {
  if (sharedCancellation) { const code = Atomics.load(sharedCancellation, 0); if (code) abort(code); }
  cancellation.signal.throwIfAborted();
}
// Strong references: garbage collection of a pending action must not close a held lock.
const heldLocks = new Set<DatabaseSync>();
export async function withDisplayLock<T>(paths: Paths, blocking: boolean, action: () => Promise<T> | T): Promise<T> {
  checkCancelled();
  privateDirectory(paths.data);
  const path = join(paths.data, 'display.lock'); privateFile(path);
  // An exclusive transaction on this empty SQLite file takes an OS file lock
  // (fcntl on POSIX, LockFileEx on Windows); closing or process death releases it.
  const lock = new DatabaseSync(path);
  try {
    for (;;) {
      checkCancelled();
      try { lock.exec('BEGIN EXCLUSIVE'); heldLocks.add(lock); break; }
      catch (error) { if ((error as { errcode?: number }).errcode !== 5) throw new Error('Cannot acquire Pinote display lock.'); }
      if (!blocking) throw new BusyError('Pinote is busy. Please try again.');
      await delay(25, undefined, { signal: cancellation.signal });
    }
    checkCancelled();
    return await action();
  } finally { heldLocks.delete(lock); lock.close(); }
}
let logPaths: Paths | undefined; let stderr = false;
export function configureLogging(paths: Paths, options: { stderr?: boolean } = {}): void {
  privateDirectory(paths.state); privateFile(paths.log); logPaths = paths; stderr = options.stderr ?? false;
}
export function log(level: string, message: string): void {
  const upper = level.toUpperCase();
  (stderr ? process.stderr : process.stdout).write(`${upper}: ${message}\n`);
  if (logPaths) appendRotated(logPaths.log, `${new Date().toISOString()} ${upper} ${message}\n`, 1_000_000);
}
function appendRotated(path: string, line: string, limit: number): void {
  if (statSync(path).size >= limit) {
    if (existsSync(`${path}.3`)) unlinkSync(`${path}.3`);
    for (let index = 2; index >= 1; index--) if (existsSync(`${path}.${index}`)) renameSync(`${path}.${index}`, `${path}.${index + 1}`);
    renameSync(path, `${path}.1`); privateFile(path);
  }
  appendFileSync(path, line, { mode: 0o600 });
}
/** Keeps an automated decision with its input and result for debugging and evals. Unlike app.log, it holds task text. */
export function logDecision(decision: object): void {
  if (!logPaths) return;
  let lock: DatabaseSync | undefined;
  try {
    const path = join(logPaths.state, 'decisions.jsonl'), lockPath = join(logPaths.state, 'decisions.lock');
    // Agents check in parallel without the display lock; two rotations at once would lose lines.
    privateFile(lockPath); lock = new DatabaseSync(lockPath); lock.exec('PRAGMA busy_timeout=2000; BEGIN EXCLUSIVE');
    privateFile(path); appendRotated(path, `${jsonStringify({ time: new Date().toISOString(), ...decision })}\n`, 10_000_000);
  } catch (error) {
    // The note may be saved already, so this must not fail the command; app.log may be unwritable for the same reason.
    process.stderr.write(`WARNING: Could not log a decision: ${(error as Error).message}\n`);
  } finally { lock?.close(); }
}
