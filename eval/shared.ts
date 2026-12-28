// Used by run.ts and duplicates.ts.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const repo = resolve(import.meta.dirname, '..');
export const node = realpathSync(process.execPath);
export const read = (path: string) => readFileSync(path, 'utf8');
// An interrupted write must not look finished when resuming.
export function save(file: string, data: unknown) {
  writeFileSync(file + '.tmp', JSON.stringify(data, null, 2) + '\n');
  renameSync(file + '.tmp', file);
}
export const commit = (ref: string) => execFileSync('git', ['rev-parse', '--verify', ref + '^{commit}'], { cwd: repo, encoding: 'utf8' }).trim();
/** Copies files as committed. */
export function extract(ref: string, dir: string, paths: string[]) {
  mkdirSync(dir, { recursive: true });
  execFileSync('tar', ['-xf', '-'], { cwd: dir, input: execFileSync('git', ['archive', ref, ...paths], { cwd: repo, maxBuffer: 1e9 }) });
}
/** Opens --out for one command at a time: another would treat its running sessions as interrupted. */
export function openOut(path: string) {
  mkdirSync(path, { recursive: true });
  const out = realpathSync(path), lock = new DatabaseSync(join(out, 'lock.db'));
  lock.exec('BEGIN EXCLUSIVE');
  return { out, close: () => lock.close() };
}
