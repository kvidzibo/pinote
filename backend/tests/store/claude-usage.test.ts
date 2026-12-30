import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { LocalStore } from '../../../pi/extension/local-store.ts';
import { claudeUsage, forecast } from '../../src/claude-usage.ts';
import { Store } from '../../src/store.ts';

const MINUTE = 60_000, HOUR = 60 * MINUTE;
test('Claude usage joins the limits with the tokens of each session and reads only what was added', t => {
  const root = mkdtempSync(join(tmpdir(), 'pinote-usage-')), agent = join(root, 'agent'), saved = { ...process.env };
  t.after(() => { rmSync(root, { recursive: true }); for (const name of ['PI_CODING_AGENT_DIR', 'CLAUDE_CONFIG_DIR']) if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name]; });
  process.env.PI_CODING_AGENT_DIR = agent; process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
  const paths = { data: root, state: join(root, 'state'), database: join(root, 'notes.db'), log: join(root, 'app.log') };
  const store = new Store(paths.database); store.create_tag('app'); const task = Number(store.add('Fix login\n\nDetails', { tag: 'app' })); store.close();
  const now = Date.now(), claude = join(root, 'claude/projects/a'), sessions = join(agent, 'sessions/a'), children = join(agent, 'pi-child/sessions/one/b');
  for (const path of [claude, sessions, children]) mkdirSync(path, { recursive: true });
  const line = (value: object) => JSON.stringify(value) + '\n', at = (ago: number) => new Date(now - ago).toISOString();
  const reply = (id: string, ago: number, output: number) => line({ type: 'assistant', timestamp: at(ago), message: { id, model: 'claude-opus-5-6[1m]', usage: { input_tokens: 0, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } });
  const piReply = (id: string, ago: number, output: number, provider = 'claude-bridge') => line({ type: 'message', id, timestamp: at(ago), message: { role: 'assistant', provider, model: 'claude-opus-5-6', usage: { input: 0, output, cacheRead: 0, cacheWrite: 0 } } });
  // One reply is logged once for each of its parts, and again in a resumed session.
  const log = join(claude, 'x.jsonl'); writeFileSync(log, reply('m1', 2 * HOUR, 200) + reply('m2', 10 * MINUTE, 100) + reply('m2', 10 * MINUTE, 100) + reply('m4', 9 * MINUTE, 50) + reply('m5', 8 * MINUTE, 50));
  writeFileSync(join(claude, 'y.jsonl'), reply('m1', 2 * HOUR, 200) + line({ type: 'user', timestamp: at(HOUR), quotaLimits: { rateLimitType: 'five_hour', resetsAt: Math.round(now / 1000) - 7200 } }));
  const file = join(sessions, '2026_one.jsonl'); writeFileSync(file, piReply('p1', 10 * MINUTE, 100));
  writeFileSync(join(children, '2026_child.jsonl'), piReply('p2', 9 * MINUTE, 50));
  LocalStore.openTask(paths.database, 'one', file, task);
  const reading = (key: string, used: number, reset: number) => writeFileSync(join(agent, `review-usage-${key}.json`), JSON.stringify({ used, reset: Math.round((now + reset) / 1000), seen: Math.floor(now / 1000) }));
  reading('5h', 0.3, 2 * HOUR); reading('7d', 0.5, -HOUR);

  const usage = claudeUsage(paths, now);
  assert.equal(usage.five!.used, 30); assert.equal(usage.seven, null, 'An ended window is not a reading');
  assert.equal(Math.round(usage.five!.forecast!.pace), 30, 'Half of the tokens, so 15%, fell in the last half hour');
  assert.deepEqual(usage.agents, [{ task, title: 'Fix login', state: 'idle', model: 'claude-opus-5-6', context: 100, share: 75 }], 'A child counts for its session');
  assert.deepEqual([usage.week!.hits, usage.week!.tags, usage.week!.untracked], [1, [], 100], 'Only work during a run counts for a tag');

  assert.deepEqual(usage.recent, { minutes: 30, models: [{ name: 'claude-opus-5-6', share: 100 }] });
  const recent = claudeUsage(paths, now, 9.5);
  assert.deepEqual([recent.recent.minutes, recent.agents[0].share], [9.5, 50], 'Only the last minutes count');
  appendFileSync(file, piReply('p0', 2 * MINUTE, 0));
  assert.deepEqual(claudeUsage(paths, now, 5).recent.models, [], 'A failed reply without tokens has no share');

  appendFileSync(log, reply('m3', MINUTE, 100).slice(0, -1));
  assert.equal(claudeUsage(paths, now).agents[0].share, 75, 'An unfinished line waits');
  appendFileSync(log, '\n');
  assert.equal(claudeUsage(paths, now).agents[0].share, 50);
  // Replies Claude did not log itself add to its use, and those outside a run have no task.
  LocalStore.recordRun(paths.database, { id: 'r', task, file, started: now - 15 * MINUTE, finished: now - 5 * MINUTE, usd: null });
  appendFileSync(file, piReply('p3', 2 * MINUTE, 100, 'anthropic'));
  const later = claudeUsage(paths, now);
  assert.deepEqual([later.agents[0].share, later.week!.tags, later.week!.untracked], [62.5, [{ name: 'app', share: 25 }], 75]);
  // A reply missing from Claude's files counts once, whatever else those hold.
  appendFileSync(file, piReply('p4', 30_000, 333));
  assert.equal(Math.round(claudeUsage(paths, now).agents[0].share), 80);
  // An assigned agent's session keeps its task after the review is accepted.
  const db = new DatabaseSync(paths.database + '.local.db');
  db.exec('DELETE FROM task_runs'); db.prepare("INSERT INTO executions(launch_id,task_id,manager_session,worker_session,revision,status,started) VALUES('l',?,'m','one','r','done',1)").run(task); db.close();
  assert.equal(claudeUsage(paths, now).week!.tags[0].name, 'app');
  // Another configuration may be another account. Without Claude's files, Pi's own replies are all there is.
  process.env.CLAUDE_CONFIG_DIR = join(root, 'none');
  const other = claudeUsage(paths, now);
  assert.deepEqual([other.week!.hits, other.week!.untracked, other.agents[0].share], [0, 0, 100]);
});

test('A forecast follows the recent pace and says when a limit runs out', () => {
  const uses = [{ at: 1 * HOUR, weight: 1 }, { at: 3.9 * HOUR, weight: 1 }], value = forecast(80, 0, 5 * HOUR, 4 * HOUR, uses, [HOUR / 2])!;
  assert.deepEqual([value.likely, value.low, value.high, value.pace, value.safe, value.runsOut], [160, 100, 160, 80, 20, 4.25 * HOUR]);
  assert.equal(forecast(2, 0, 5 * HOUR, 4 * HOUR, uses, []), null);
});
