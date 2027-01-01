import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
// `npm test` builds first. Running one file directly must not depend on a possibly stale dist/.
export const entry = resolve(import.meta.dirname, process.env.PINOTE_TEST_WRAPPERS === '1' ? '../../bin/pinote' : '../../src/cli-entry.ts');
export function fixture(t: {after(fn:()=>void):void}) {
  const root = mkdtempSync(join(tmpdir(),'pinote-cli-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const bin = join(root,'bin'); mkdirSync(bin);
  const database = join(root,'data/pinote/notes.db');
  const capture = join(root,'render');
  writeFileSync(join(bin,'dunstify'), '#!/bin/sh\nprintf "%s\\n" "$@" > "$CAPTURE"\n', {mode:0o700});
  const env = {...process.env, HOME:root, PI_SESSION_ID:undefined as string | undefined, PI_CODING_AGENT_DIR:undefined as string | undefined,
    XDG_DATA_HOME:join(root,'data'), XDG_STATE_HOME:join(root,'state'), PATH:`${bin}:/usr/bin:/bin`, CAPTURE:capture, TZ:'UTC'};
  const cli = (...args:string[]) => {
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
  return {root,bin,database,capture,cli,ok,person,env};
}
