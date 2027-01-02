import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { codexHeaders, codexStream } from '../../../pi/extension/codex-limits.ts';
import { LocalStore } from '../../../pi/extension/local-store.ts';
import { accountUsage, claudeUsage, forecast } from '../../src/usage.ts';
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
  // A project folder can be a link.
  const linked = join(root, 'linked'); mkdirSync(linked); symlinkSync(linked, join(root, 'claude/projects/b'));
  writeFileSync(join(linked, 'y.jsonl'), reply('m1', 2 * HOUR, 200) + line({ type: 'user', timestamp: at(HOUR), quotaLimits: { rateLimitType: 'five_hour', resetsAt: Math.round(now / 1000) - 7200 } }));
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

test('Codex account readings, mixed Pi sessions and children remain independent of Claude', t => {
  const root = mkdtempSync(join(tmpdir(), 'pinote-codex-')), saved = { ...process.env };
  t.after(() => {
    for (const name of ['PI_CODING_AGENT_DIR', 'CLAUDE_CONFIG_DIR', 'XDG_STATE_HOME']) {
      if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name];
    }
    rmSync(root, { recursive: true });
  });
  process.env.PI_CODING_AGENT_DIR = root; process.env.CLAUDE_CONFIG_DIR = join(root, 'claude'); process.env.XDG_STATE_HOME = root;
  const paths = { data: root, state: join(root, 'state'), database: join(root, 'notes.db'), log: join(root, 'app.log') };
  const store = new Store(paths.database); store.create_tag('app'); const task = Number(store.add('Test', { tag: 'app' })); store.close();
  const now = Math.floor(Date.now() / 1000) * 1000;
  const sessions = join(root, 'sessions'), children = join(root, 'pi-child/sessions/one');
  for (const path of [sessions, children]) mkdirSync(path, { recursive: true });
  const file = join(sessions, '2026_one.jsonl');
  const reply = (id: string, ago: number, provider: string, model: string, input: number, cacheRead = 0) =>
    JSON.stringify({ type: 'message', id, timestamp: new Date(now - ago * MINUTE).toISOString(),
      message: { role: 'assistant', model, provider, content: 'private', usage: { input, cacheRead, cost: { total: 999 } } } }) + '\n';
  writeFileSync(file, reply('a', 9, 'anthropic', 'claude-sonnet-5', 100) + reply('b', 8, 'openai-codex', 'gpt-a', 25, 25));
  writeFileSync(join(children, 'child.jsonl'), reply('c', 7, 'openai-codex', 'gpt-b', 50));
  writeFileSync(join(sessions, 'two.jsonl'), reply('d', 6, 'openai', 'gpt-a', 500) + reply('e', 5, 'openai-codex', 'gpt-a', 100));
  LocalStore.openTask(paths.database, 'one', file, task);
  LocalStore.recordRun(paths.database, { id: 'r', task, file, started: now - 10 * MINUTE, finished: now, usd: null });
  const claude = claudeUsage(paths, now);
  assert.equal(claude.agents.length, 0);
  assert.deepEqual(claude.recent.models, [{ name: 'claude-sonnet-5', share: 100 }]);
  const read = (at = now) => accountUsage(paths, 'codex', at);
  const local = read();
  assert.deepEqual(local.limits, [], 'Even priced local tokens cannot imply a quota');
  assert.deepEqual(local.agents, [{ task, title: 'Test', state: 'idle', model: 'gpt-a', context: 50, share: 50 }]);
  assert.deepEqual(local.week!.models, [{ name: 'gpt-a', share: 75 }, { name: 'gpt-b', share: 25 }]);
  assert.deepEqual(local.week!.tags, [{ name: 'app', share: 50 }]);
  assert.equal(local.week!.cached, 12.5);
  assert.equal(local.week!.children, 25);
  appendFileSync(file, JSON.stringify({ type: 'model_change', id: 'f', timestamp: new Date(now).toISOString(), provider: 'anthropic', modelId: 'claude-opus-5' }) + '\n');
  assert.equal(read().agents.length, 0);
  assert.equal(claudeUsage(paths, now).agents[0].model, 'claude-opus-5');

  const reset = (now + 2 * HOUR) / 1000;
  const stream = (used_percent: number, seen: number) => codexStream({ type: 'codex.rate_limits', rate_limits: {
    primary: { used_percent, window_minutes: 10080, reset_at: reset } } }, seen);
  // Replies rarely land exactly five minutes apart. Prefer the recent surge to the full history.
  for (const [ago, used_percent] of [[120, 10], [6, 20], [4, 24], [0, 40]]) {
    codexStream({ type: 'codex.rate_limits', rate_limits: { primary: { used_percent, window_minutes: 300, reset_at: reset - 7200 } } }, now - 2 * HOUR - ago * MINUTE);
  }
  assert.equal(accountUsage(paths, 'codex', now - 2 * HOUR, 5).limits[0].forecast!.pace, 240);
  stream(90, now + HOUR); // Clock ahead, then corrected.
  stream(60, now - HOUR);
  assert.equal(read(now - HOUR).limits[0].forecast, null);
  stream(80, now);
  stream(101, now);
  const [weekly] = read().limits;
  assert.equal(weekly.reset - weekly.start, 7 * 24 * HOUR);
  assert.deepEqual(weekly.points, [[now - HOUR, 60], [now, 80]]);
  assert.equal(read(now + HOUR).limits[0].used, 80, 'No future sample reappears after the correction');
  assert.deepEqual([weekly.forecast!.pace, weekly.forecast!.safe, weekly.forecast!.runsOut], [20, 10, now + HOUR]);
  const stale = read(now + 16 * MINUTE).limits[0];
  assert.ok(stale.stale && !stale.forecast);
  assert.deepEqual(read(now + 2 * HOUR).limits, []);

  codexHeaders({ 'x-codex-primary-used-percent': '100', 'x-codex-primary-window-minutes': '120', 'x-codex-primary-reset-at': String(reset - 3600),
    'x-codex-secondary-used-percent': '81', 'x-codex-secondary-window-minutes': '10080', 'x-codex-secondary-reset-at': String(reset),
    authorization: 'private' }, now + MINUTE);
  const dual = read(now + MINUTE).limits;
  assert.deepEqual(dual.map(limit => [limit.reset - limit.start, limit.full]), [[2 * HOUR, true], [168 * HOUR, false]]);
  assert.equal(dual[1].points.length, 3);
  stream(82, now + 2 * MINUTE);
  assert.deepEqual(read(now + 2 * MINUTE).limits.map(limit => limit.used), [82]);
  stream(5, now + 3 * MINUTE);
  assert.deepEqual(read(now + 3 * MINUTE).limits[0].points, [[now + 3 * MINUTE, 5]]);
  for (const path of [join(root, 'pinote-codex-limits.db'), ...readdirSync(paths.state).map(name => join(paths.state, name))]) {
    assert.ok(!readFileSync(path).includes('private'), 'Neither message content nor raw headers enter usage storage');
  }
});

test('A forecast follows the recent pace and says when a limit runs out', () => {
  const uses = [{ at: 1 * HOUR, weight: 1 }, { at: 3.9 * HOUR, weight: 1 }], value = forecast(80, 0, 5 * HOUR, 4 * HOUR, uses, [HOUR / 2])!;
  assert.deepEqual([value.likely, value.low, value.high, value.pace, value.safe, value.runsOut], [160, 100, 160, 80, 20, 4.25 * HOUR]);
  assert.equal(forecast(2, 0, 5 * HOUR, 4 * HOUR, uses, []), null);
});
