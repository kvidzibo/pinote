import { spawnSync } from 'node:child_process';

// Shows what a suite waits on. Outside CI without arguments: other programs' may be private.
export const processes = () => spawnSync('ps', ['-eo', `pid,ppid,pgid,user,stat,etime,${process.env.CI ? 'args' : 'comm'}`], { encoding: 'utf8' }).stdout;

// Playwright's close() has no time limit: it waits until every process holding Electron's output pipes has exited,
// so one left behind hangs the suite. Waits at most `ms`, then lists the processes, kills Electron's process group,
// closes those pipes and fails the suite. Playwright's own connections may still keep this process alive: it then
// exits shortly after the suite finishes. Returns whether Electron closed in time.
export async function closeApp(app, ms = 20000) {
  if (!app) return true;
  const child = app.process();
  let timer;
  const closed = await Promise.race([app.close().then(() => true, () => true), new Promise(resolve => { timer = setTimeout(resolve, ms, false); })]);
  clearTimeout(timer);
  if (closed) return true;
  console.error(`Electron did not close within ${ms / 1000} s; processes:\n${processes()}`);
  try { process.kill(-child.pid, 'SIGKILL'); } catch {}
  for (const stream of child.stdio) stream?.destroy();
  process.exitCode = 1;
  setTimeout(() => process.exit(1), 5000).unref();
  return false;
}
