import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { Store } from '../../backend/src/store.ts';
import { FieldAutomation } from '../field-events.ts';
import { discoverFieldWatchers } from '../field-watchers.ts';

const exec = promisify(execFile);
/** Real Git repositories with pull requests, one started task per entry of `tasks`, and the desktop's routing of 'send all'. */
export async function fixture(t: TestContext, tasks: string[][]) {
  const dir = await mkdtemp(join(tmpdir(), 'pinote-conflicts-'));
  const names = ['XDG_DATA_HOME', 'XDG_STATE_HOME', 'PI_CODING_AGENT_DIR'], previous = names.map(name => process.env[name]);
  Object.assign(process.env, { XDG_DATA_HOME: dir, XDG_STATE_HOME: dir, PI_CODING_AGENT_DIR: dir });
  const url = (pr: string) => { const [repo, number] = pr.split('#'); return `https://github.com/example/${repo}/pull/${number}`; };
  const git = (repo: string, ...args: string[]) => execFileSync('git', ['-C', join(dir, 'work', repo), '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const items: Record<string, object> = {}, command = fileURLToPath(new URL('../../backend/bin/note', import.meta.url));
  const change = (repo: string, files: Record<string, string>) => {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, 'work', repo, name), `top\n${text}\nbottom\n`);
    git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'change');
  };
  const push = (pr: string) => { const [repo, number] = pr.split('#'); git(repo, 'push', '-qf', 'origin', `HEAD:refs/pull/${number}/head`); return git(repo, 'rev-parse', 'HEAD'); };
  const heads: Record<string, string> = {}, targets: Record<string, string> = {};
  /** `checks`: which of them failed, which the key names as GitHub's does. */
  const set = (pr: string, state: string, checks = '') => {
    items[url(pr)] = { state, observation: { head: heads[pr], target: targets[pr] ?? 'trunk' }, ...(['conflict', 'failed'].includes(state) && { notification: { key: `${state}:${heads[pr]}${checks}`, message: state } }) };
  };
  const repository = (repo: string) => {
    mkdirSync(join(dir, 'example', repo + '.git'), { recursive: true }); mkdirSync(join(dir, 'work', repo), { recursive: true });
    execFileSync('git', ['init', '-q', '--bare', join(dir, 'example', repo + '.git')]); git(repo, 'init', '-q', '-b', 'trunk');
    git(repo, 'remote', 'add', 'origin', join(dir, 'example', repo + '.git'));
    change(repo, { version: '1', first: 'x', second: 'x' }); git(repo, 'push', '-q', 'origin', 'trunk');
  };
  /** A pull request from the current main. */
  const open = (pr: string, files: Record<string, string>) => {
    const [repo] = pr.split('#'); git(repo, 'checkout', '-q', '--detach', 'trunk'); change(repo, files); heads[pr] = push(pr); set(pr, 'conflict');
  };
  const main = (repo: string, files: Record<string, string>) => { git(repo, 'checkout', '-q', 'trunk'); change(repo, files); git(repo, 'push', '-q', 'origin', 'trunk'); };
  /** What the agent does: takes main into the pull request, keeping its own side. */
  const fix = (pr: string) => {
    const [repo] = pr.split('#'); git(repo, 'checkout', '-q', '--detach', heads[pr]); git(repo, 'merge', '-q', '-X', 'ours', '-m', 'fix', 'trunk'); heads[pr] = push(pr); set(pr, 'passing');
  };
  const merge = (pr: string) => {
    const [repo] = pr.split('#'); git(repo, 'checkout', '-q', 'trunk'); git(repo, 'merge', '-q', '--no-ff', '-m', 'merged', heads[pr]); git(repo, 'push', '-q', 'origin', 'trunk'); set(pr, 'merged');
  };
  const path = join(dir, 'state.db'), handler = join(dir, 'handler.mjs'), states = join(dir, 'states.json'), log: string[] = [];
  await writeFile(handler, `#!/usr/bin/env node
import {readFileSync} from 'node:fs';
const {value}=JSON.parse(readFileSync(0,'utf8')), items=JSON.parse(readFileSync(${JSON.stringify(states)},'utf8'));
console.log(JSON.stringify({state:'multiple',items:value.split('\\n').map(url=>({url,...items[url]})),recheckAfterSeconds:10}));
`, { mode: 0o700 });
  const opened = () => FieldAutomation.open({ path, noteCommand: command, decided: line => log.push(line),
    watchers: () => discoverFieldWatchers({ fieldWatchers: [{ path: handler, enabled: true }] }).map(watcher => ({ ...watcher, bundled: true, name: 'GitHub PR' })) });
  let automation = await opened();
  t.after(async () => {
    await automation.close();
    names.forEach((name, index) => { if (previous[index] === undefined) delete process.env[name]; else process.env[name] = previous[index]; });
    await rm(dir, { recursive: true, force: true });
  });
  const store = new Store(join(dir, 'pinote/notes.db')); t.after(() => store.close());
  const repos = [...new Set(tasks.flat().map(pr => pr.split('#')[0]))]; repos.forEach(repository);
  for (const repo of repos) store.create_tag(repo, { folder: join(dir, 'work', repo) });
  const note = async (...args: string[]) => JSON.parse((await exec(command, ['--no-notify', ...args])).stdout), ids: number[] = [];
  for (const prs of tasks) {
    let task = await note('add', '--json', '--tag', prs[0].split('#')[0], '--', prs.join());
    task = await note('agent', 'start', String(task.id), '--expected-updated-at', task.updated_at);
    await note('agent', 'update', String(task.id), '--expected-updated-at', task.updated_at, '--set-json', JSON.stringify({ PRs: prs.map(url) })); ids.push(task.id);
  }
  const sql = (text: string) => { const db = new DatabaseSync(path); db.exec(text); db.close(); };
  const register = () => automation.queue.mine() || automation.queue.register(true, undefined, false);
  return { database: join(dir, 'pinote/notes.db'), dir, url, ids, open, main, fix, merge, set, heads, targets, git, log,
    get automation() { return automation; },
    restart: async () => { await automation.close(); automation = await opened(); register(); },
    check: async () => {
      await writeFile(states, JSON.stringify(items)); await automation.tick();
      sql("UPDATE fw_jobs SET job=json_set(job, '$.due', 0)");
      for (let index = 0; index < tasks.length + 2; index++) await automation.tick();
      register();
    },
    sql, closeSession: () => sql('UPDATE fw_alert_session SET pid=2147483647'),
    /** As the desktop does every few seconds. Returns the PRs that went out. */
    route: async (auto = true) => {
      const before = new Set(automation.queue.conflicts().filter(({ waits }) => !waits).map(entry => entry.id));
      const due = await automation.dueConflicts(() => auto);
      for (const alert of automation.alerts()) {
        const { taskId } = alert, held = due.get(taskId), ids = auto ? alert.ids : held;
        if (!held && (!auto || alert.session || alert.waiting || alert.waitsFor || alert.returned)) continue;
        await automation.compareConflicts(ids!, auto); automation.sendToSession(taskId, ids!, auto ? 'auto' : 'all', { due: !auto });
      }
      return automation.queue.conflicts().filter(({ id, waits }) => !waits && !before.has(id)).map(entry => entry.url.replace(/.*example\/(.*)\/pull\//, '$1#'));
    },
    waits: () => Object.fromEntries(automation.alerts().flatMap(({ taskId, waitsFor }) => waitsFor ? [[ids.indexOf(taskId) + 1, waitsFor.join()]] : [])),
    /** The session's next job ends like this. */
    work: (outcome: 'fixed' | 'unsolved' | 'needs_you') => { const job = automation.nextForSession(); assert.ok(job); automation.sessionResult(job.taskId, outcome); return ids.indexOf(job.taskId) + 1; } };
}
