import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Store } from '../../src/store.ts';
import { LocalStore } from '../../../pi/extension/local-store.ts';
// `npm test` builds first. Running one file directly must not depend on a possibly stale dist/.
export const entry = resolve(import.meta.dirname, process.env.PINOTE_TEST_WRAPPERS === '1' ? '../../bin/pinote' : '../../src/cli-entry.ts');
export function fixture(t: {after(fn:()=>void):void}) {
  const root = mkdtempSync(join(tmpdir(),'pinote-cli-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const bin = join(root,'bin'); mkdirSync(bin);
  const database = join(root,'data/pinote/notes.db');
  const capture = join(root,'render');
  writeFileSync(join(bin,'dunstify'), '#!/bin/sh\nprintf "%s\\n" "$@" > "$CAPTURE"\n', {mode:0o700});
  const env = {...process.env, HOME:root, PI_SESSION_ID:undefined as string | undefined, PI_CODING_AGENT_DIR:undefined as string | undefined, PINOTE_MANAGER_LEASE:undefined as string | undefined,
    XDG_DATA_HOME:join(root,'data'), XDG_STATE_HOME:join(root,'state'), PATH:`${bin}:/usr/bin:/bin`, CAPTURE:capture, TZ:'UTC'};
  let inbox: LocalStore | undefined;
  const connectManager = (local: LocalStore, manager: string) => {
    const { token } = local.startManager();
    assert.ok(local.connectManager(token, manager));
    Object.assign(env, { PI_SESSION_ID: manager, PINOTE_MANAGER_LEASE: token });
    inbox = local;
    return token;
  };
  const cli = (...args:string[]) => {
    // Stand in for the Pi manager, whose lease would otherwise expire during slow CLI subprocesses.
    // Stopped, disconnected and superseded leases stay invalid.
    if (env.PINOTE_MANAGER_LEASE && env.PI_SESSION_ID) inbox?.heartbeat(env.PINOTE_MANAGER_LEASE, env.PI_SESSION_ID);
    // Without a limit, one stuck command blocks this file until CI cancels the job and drops its log.
    const result = spawnSync(process.execPath,['--experimental-strip-types',entry,...args],{env,encoding:'utf8',timeout:60_000,killSignal:'SIGKILL'});
    if (result.error) throw new Error(`pinote ${args.join(' ')}: ${result.error.message}\n${result.stdout}${result.stderr}`);
    return result;
  };
  const ok = (...args:string[]) => { const result=cli(...args); assert.equal(result.status,0, result.stdout+result.stderr); return result.stdout; };
  // The user's own command, outside the agent shell whose session ID env may carry.
  const person = (...args:string[]) => {
    const session = env.PI_SESSION_ID;
    env.PI_SESSION_ID = undefined;
    try { const output = ok(...args); return args[0] === 'done' ? output : JSON.parse(output); } finally { env.PI_SESSION_ID = session; }
  };
  return {root,bin,database,capture,cli,ok,person,env,connectManager};
}
export function managedReview(t: Parameters<typeof fixture>[0]) {
  const f = fixture(t), manager = 'review-owner';
  const store = new Store(f.database), local = LocalStore.open(f.database, true)!;
  t.after(() => { local.close(); store.close(); });
  const token = f.connectManager(local, manager);
  const id = store.add('Delivery', { assign: true }), rev = () => store.get(id).updated_at;
  const key = { launch_id: 'review-launch', worker_session: 'review-worker' };
  const command = (...args: string[]) => JSON.parse(f.ok(...args));
  const snapshot = () => command('agent', 'executions');
  store.executions(1);
  store.reserveDispatch(id, rev(), key.launch_id, manager);
  local.reserve(key.launch_id, Number(id), rev(), manager, true);
  assert.ok(local.bind(key, Number(id), rev()));
  command('agent', 'work', '1', '--expected-updated-at', rev(), '--launch-id', key.launch_id, '--pi-session-id', key.worker_session);
  const response = () => command('response', '1', '--json');
  const complete = () => {
    local.finish(key, 'response', 'Demo is ready', rev());
    const event: string = response().events.at(-1).event_id;
    const note = command('agent', 'complete', '1', '--expected-updated-at', rev(), '--message', 'Ready.\n\nPreview: Open the demo.');
    assert.equal(note.agent_status, 'complete');
    const { occupied, tasks: [task] } = snapshot();
    assert.equal(occupied, 0);
    assert.deepEqual([task.launch_id, task.pi_session_id, task.worker_state], [key.launch_id, key.worker_session, 'review']);
    assert.equal(local.beginWatcher(key), false);
    return { event, revision: note.updated_at as string };
  };
  const feedback = 'Also test macOS.\n\nKeep the existing  Linux coverage.';
  const reply = (event: string, revision: string, launch = key.launch_id) =>
    ['agent', 'reply', '1', '--launch-id', launch, '--reply-to', event, '--expected-updated-at', revision, '--message', feedback];
  const message = (event: string, revision = rev(), text = feedback) =>
    ['message', '1', text, '--reply-to', event, '--expected-updated-at', revision];
  const changes = (revision: string) => store.agentAction(id, 'changes', revision, feedback, { desktop: true });
  const wakes = () => local.queueNotices(f.database, manager, f.env.PINOTE_MANAGER_LEASE);
  const blocker = store.add('Other work');
  const block = () => {
    const assigned = f.person('agent', 'assign', String(blocker), '--expected-updated-at', store.get(blocker).updated_at);
    command('agent', 'work', String(blocker), '--expected-updated-at', assigned.updated_at);
  };
  const unblock = () => command('agent', 'unassign', String(blocker), '--expected-updated-at', store.get(blocker).updated_at);
  return { f, store, local, manager, token, id, key, rev, command, snapshot, response, complete, feedback, reply, message, changes, wakes, block, unblock };
}
