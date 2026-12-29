// Used by run.ts and summaries.ts.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, globSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { json } from 'node:stream/consumers';
import { isDeepStrictEqual } from 'node:util';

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

// The rest is for summaries.ts, which evaluates single model requests.
export type Variant = 'old' | 'new';
export interface Setting { model: string; thinking: string; variant: Variant }
export interface Plan<C> { refs: string[]; old: string; new: string; pi: string; cases: C[] }
export interface LiveOptions { old: string; new: string; variants: string; models: string; cases?: string; reps: string; cap: string; parallel: string }
export const label = ({ model, thinking, variant }: Setting) => `${model}:${thinking} ${variant}`;
export function parseModel(name: string) {
  const [, model, thinking] = /^([^/]+\/.+):(off|minimal|low|medium|high|xhigh|max)$/.exec(name) ?? [];
  if (!model) throw new Error('Name models as provider/model:thinking.');
  return { model, thinking };
}
export const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
/** A pi that keeps its session, which holds the cost, and otherwise runs exactly as Pinote asked. */
export function keepSessions(dir: string, extra = '') {
  const pi = execFileSync('sh', ['-c', 'command -v pi'], { encoding: 'utf8' }).trim();
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'pi'), `#!/bin/sh
for arg do shift; [ "$arg" = --no-session ] || set -- "$@" "$arg"; done
exec ${quote(pi)} --session-dir "$EVAL_SESSIONS" "$@" ${extra}
`, { mode: 0o700 });
}
/** Runs "FILE ask VERSION" with a request on stdin. Its Pi sessions go to `root`. */
export async function askChild<T>(file: string, version: string, bin: string, root: string, request: object, env: NodeJS.ProcessEnv = {}): Promise<T> {
  mkdirSync(root, { recursive: true });
  const child = spawn(node, [file, 'ask', version], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, NODE_NO_WARNINGS: '1', PI_SKIP_VERSION_CHECK: '1', EVAL_SESSIONS: root, PATH: bin + delimiter + process.env.PATH, ...env },
  });
  child.stdin.end(JSON.stringify(request));
  return await json(child.stdout) as T;
}
/** What failed. As in Pinote's log, long tokens mixing letters and digits may be credentials. */
export const redact = (text: string) => text.replace(/(?=[\w~+=-]*\d)(?=[\w~+=-]*[a-z])[\w~+=-]{20,}/gi, '[redacted]').slice(-500);
/** A session's replies, thinking level and reported cost, which leaves something out for a killed or failed request. */
export function inspect(root: string) {
  const entries = globSync('*.jsonl', { cwd: root }).flatMap(file => read(join(root, file)).split('\n'))
    .flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
  const messages = entries.flatMap(({ message }) => message?.role === 'assistant' ? [message] : []), costs = messages.map(({ usage }): unknown => usage?.cost?.total);
  const known = costs.filter(cost => typeof cost === 'number');
  return { entries, messages, thinking: entries.findLast(({ type }) => type === 'thinking_level_change')?.thinkingLevel,
    cost: known.reduce((sum, cost) => sum + cost, 0), costKnown: known.length === costs.length && ['stop', 'length'].includes(messages.at(-1)?.stopReason) };
}
export function median(numbers: number[]) {
  const sorted = numbers.toSorted((a, b) => a - b), middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/** Reads the options and prepares --out, or resumes it when `setup` and the cases are still the same. */
export function prepare<C extends { name: string }>(out: string, options: LiveOptions, cases: C[], setup: object) {
  const variants = [...new Set(options.variants.split(','))] as Variant[], names = options.cases?.split(',');
  if (variants.some(variant => !['old', 'new'].includes(variant))) throw new Error('Use --variants old,new.');
  const settings = variants.flatMap(variant => [...new Set(options.models.split(','))].map((name): Setting => ({ ...parseModel(name), variant })));
  const selected = names ? cases.filter(({ name }) => names.includes(name)) : cases;
  const reps = Number(options.reps), cap = Number(options.cap), parallel = Number(options.parallel);
  if (names && selected.length !== new Set(names).size || !Number.isSafeInteger(reps) || reps < 1 || !(cap > 0) || !Number.isSafeInteger(parallel) || parallel < 1) throw new Error('Unknown case, or invalid --reps, --cap or --parallel.');
  const file = join(out, 'plan.json'), refs = [options.old, options.new], pi = execFileSync('pi', ['--version'], { encoding: 'utf8' }).trim();
  let plan: Plan<C>;
  if (existsSync(file)) {
    // Branches can move between runs. Keep the commits this one started with.
    plan = JSON.parse(read(file));
    if (!isDeepStrictEqual(plan, { ...plan, refs, pi, ...JSON.parse(JSON.stringify({ ...setup, cases })) })) throw new Error(out + ' holds a run with a different setup. Choose another --out.');
  } else {
    if (readdirSync(out).some(name => !name.startsWith('lock.db'))) throw new Error(out + ' is not empty and has no plan.json. Choose another --out.');
    plan = { refs, old: commit(options.old), new: commit(options.new), pi, ...setup, cases };
    save(file, plan);
  }
  const bin = join(out, 'bin');
  keepSessions(bin);
  for (const variant of variants) {
    const version = join(out, 'versions', variant);
    rmSync(version, { recursive: true, force: true });
    extract(plan[variant], version, ['pi', 'backend']);
    console.log(variant, plan[variant].slice(0, 8));
  }
  for (const dir of ['runs', 'interrupted']) mkdirSync(join(out, dir), { recursive: true });
  // Keep interrupted sessions: their cost still counts toward the cap.
  for (const name of readdirSync(join(out, 'runs'))) if (!existsSync(join(out, 'runs', name, 'run.json'))) renameSync(join(out, 'runs', name), join(out, 'interrupted', `${Date.now()}-${name}`));
  return { settings, selected, reps, cap, parallel, bin };
}
/** Counts every finished request toward --cap, from what `out` has already cost. */
export function budget(cost: number, cap: number) {
  let unknown = 0;
  return {
    add(request: { cost: number; costKnown: boolean }) { cost += request.cost; if (!request.costKnown) unknown++; },
    /** Why nothing new may start. */
    stop: () => cost >= cap ? `Stopped at $${cost.toFixed(2)}. Rerun with a higher --cap to continue.`
      : unknown >= 10 ? 'Stopped: 10 requests reported no cost. See the errors below, then rerun to continue.' : undefined,
  };
}
/** Runs every setting on every case until done or stopped. `run` skips work already done. */
export async function runAll<C extends { name: string }>(out: string, { settings, selected, reps, parallel }: ReturnType<typeof prepare<C>>, { stop }: ReturnType<typeof budget>,
  run: (root: string, version: string, setting: Setting, item: C, rep: number) => Promise<void>) {
  const queue = Array.from({ length: reps }, (_, i) => i + 1).flatMap(rep => selected.map(item => ({ item, rep })));
  // All settings answer the same case side by side, so provider load affects them alike.
  const lane = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const reason = stop();
      if (reason) {
        console.log(reason);
        queue.length = 0;
        return;
      }
      const { item, rep } = next;
      await Promise.all(settings.map(setting => run(join(out, 'runs', [setting.model, setting.thinking, setting.variant, item.name, rep].map(encodeURIComponent).join('+')),
        join(out, 'versions', setting.variant), setting, item, rep)));
    }
  };
  await Promise.all(Array.from({ length: parallel }, lane));
}
/** Prints and counts the checks of a "fixtures" command. */
export function check(name: string, ok: boolean, detail?: unknown) {
  console.log(ok ? 'ok    ' : 'BROKEN', name, ok ? '' : detail);
  if (!ok) process.exitCode = 1;
}
