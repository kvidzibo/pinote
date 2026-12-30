import { spawn } from 'node:child_process';
import { backendEnvironment } from './backend-command.ts';
import { PROTOCOL, type Operation, type Result } from './protocol.ts';
import { mutating, validEnvelope, validManagerParams, validParams } from './security.ts';

export class Backend {
  private tail: Promise<unknown> = Promise.resolve();
  constructor(readonly executable: string, private env: NodeJS.ProcessEnv = process.env, private args: string[] = []) {}
  idle() { return this.tail; }
  /** A function supplies the parameters once the calls queued before this one have finished. */
  call(operation: Operation, params: unknown): Promise<Result<unknown>> {
    const invalid: Result<unknown> = { protocol: PROTOCOL, ok: false, error: { code: 'invalid', message: 'Invalid backend request.' } };
    if (typeof params !== 'function' && !validParams(operation, params)) return Promise.resolve(invalid);
    const run = this.tail.then(() => {
      const current = typeof params === 'function' ? params() : params;
      return current === params || validParams(operation, current) ? this.run(operation, current) : invalid;
    });
    this.tail = run.catch(() => {});
    return run;
  }
  private run(operation: Operation, params: unknown): Promise<Result<unknown>> {
    return new Promise(resolve => {
      const write = mutating(operation, params);
      const chunks: Buffer[] = []; let bytes = 0; let done = false; let stopping = '';
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const finish = (result: Result<unknown>) => { if (!done) { done = true; clearTimeout(timer); clearTimeout(killTimer); resolve(result); } };
      const failed = (message: string) => finish({ protocol: 1, ok: false, error: { code: write ? 'unknown' : 'internal', message: write ? `${message} The operation may have succeeded; check saved state before retrying.` : message } });
      const child = spawn(this.executable, this.args, { env: backendEnvironment(this.env), stdio: ['pipe','pipe','pipe'], shell: false });
      const closePipes = () => { child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy(); };
      const stop = (message: string) => {
        if (done || stopping) return;
        stopping = message;
        // exit can precede close when a descendant inherited the backend's output pipes.
        if (child.exitCode !== null || child.signalCode !== null) { closePipes(); return; }
        child.kill('SIGTERM'); killTimer = setTimeout(() => child.kill('SIGKILL'), 1000);
      };
      // Queuing an assignment can also reconnect the manager in Kitty.
      const kitty = operation === 'kitty' || operation === 'chain_start' || operation === 'duplicate_open' || operation === 'focus_kitty' || operation === 'alert_session' || operation === 'manager' && validManagerParams(params) && (params.action === 'start' || params.action === 'focus') ||
        operation === 'add' && (params as { assign?: boolean }).assign ||
        operation === 'agent_action' && ['assign', 'changes', 'requeue'].includes((params as { action: string }).action);
      const timer = setTimeout(() => stop('Backend response timed out.'), operation === 'summarize' || operation === 'claude_usage' || operation === 'codex_usage' ? 75000 : kitty ? 30000 : 10000);
      child.on('error', () => { if (child.pid) stop('Cannot stop the configured Pinote backend.'); else failed('Cannot start the configured Pinote backend.'); });
      child.on('exit', () => { if (stopping) closePipes(); });
      child.stdin.on('error', () => {});
      child.stderr.resume(); // Never send backend diagnostics or private paths into the renderer.
      child.stdout.on('data', chunk => {
        if (stopping || done) return;
        bytes += Buffer.byteLength(chunk);
        // Sized for full lists: note text grew eightfold from the 4096 characters the earlier 8 MiB allowed for.
        if (bytes > 64 * 1024 * 1024) stop('Backend response exceeded the size limit.');
        else chunks.push(chunk);
      });
      child.on('close', () => {
        if (done) return;
        if (stopping) { failed(stopping); return; }
        try {
          const response: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
          if (!validEnvelope(operation, response)) throw new Error('Invalid envelope');
          finish(response as Result<unknown>);
        } catch { failed('Backend returned an incomplete or invalid response.'); }
      });
      child.stdin.end(JSON.stringify({ protocol: PROTOCOL, operation, params }));
    });
  }
}
