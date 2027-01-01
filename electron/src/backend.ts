import { spawn } from 'node:child_process';
import { backendEnvironment } from './backend-command.ts';
import { PROTOCOL, type Operation, type Result } from './protocol.ts';
import { mutating, validEnvelope, validJudgeProgress, validManagerParams, validParams } from './security.ts';
import type { JudgeProgress } from '../../backend/src/judge-task.ts';

const TIMED_OUT = 'Backend response timed out.', OVERSIZED = 'Backend response exceeded the size limit.';

/** Where one call spent its time, in ms. The backend's own part is missing when it does not report one.
 * exitMs is what remains of runMs: mostly the backend process shutting down. */
export type CallTiming = { call: number; op: Operation; result: 'ok' | 'timeout' | 'oversized' | Extract<Result<unknown>, { ok: false }>['error']['code'];
  ms: number; queueMs: number; runMs: number; spawnMs: number; parseMs: number; bytes: number;
  startupMs?: number; lockMs?: number; dispatchMs?: number; writeMs?: number; exitMs?: number };
let calls = 0;

/** The timing line in the backend's stderr; see backend/src/timings.ts. */
function backendTiming(stderr: string, call: number): { readyAt: number; lockMs: number; dispatchMs: number; writeMs: number } | undefined {
  try {
    const value = JSON.parse(/^pinote-timing (\{.*\})$/m.exec(stderr)![1]);
    if (value.call === call && ['readyAt', 'lockMs', 'dispatchMs', 'writeMs'].every(key => Number.isFinite(value[key]) && value[key] >= 0)) return value;
  } catch { /* Not reported, or not by this call. */ }
}

export class Backend {
  private tail: Promise<unknown> = Promise.resolve();
  constructor(readonly executable: string, private env: NodeJS.ProcessEnv = process.env, private args: string[] = [], private timed?: (timing: CallTiming) => void) {}
  idle() { return this.tail; }
  /** A function supplies the parameters once the calls queued before this one have finished, or none to drop the call.
   * `priorWaitMs` accounts for time the caller spent in a separate queue. `signal` ends the call, also under way. `progress` hears how a judgement goes. */
  call(operation: Operation, params: unknown, priorWaitMs = 0, signal?: AbortSignal, progress?: (part: JudgeProgress) => void): Promise<Result<unknown>> {
    const invalid: Result<unknown> = { protocol: PROTOCOL, ok: false, error: { code: 'invalid', message: 'Invalid backend request.' } };
    if (typeof params !== 'function' && !validParams(operation, params)) return Promise.resolve(invalid);
    const queued = performance.now();
    const run = this.tail.then((): Result<unknown> | Promise<Result<unknown>> => {
      const queueMs = priorWaitMs + performance.now() - queued;
      const current = signal?.aborted ? undefined : typeof params === 'function' ? params() : params;
      if (current === undefined) return { protocol: PROTOCOL, ok: false, error: { code: 'conflict', message: 'This is no longer wanted.' } };
      return current === params || validParams(operation, current) ? this.run(operation, current, queueMs, signal, progress) : invalid;
    });
    this.tail = run.catch(() => {});
    return run;
  }
  private run(operation: Operation, params: unknown, queueMs: number, signal?: AbortSignal, progress?: (part: JudgeProgress) => void): Promise<Result<unknown>> {
    return new Promise(resolve => {
      const write = mutating(operation, params);
      const chunks: Buffer[] = []; let bytes = 0; let done = false; let stopping = '';
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const call = ++calls, started = performance.now(), startedAt = Date.now();
      let spawnMs = 0, parsing: number | undefined, diagnostics = '', partial = '';
      const report = (result: Result<unknown>) => {
        const now = performance.now(), runMs = now - started, parseMs = parsing === undefined ? 0 : now - parsing, own = backendTiming(diagnostics, call);
        const parts = own && { startupMs: Math.max(0, own.readyAt - startedAt), lockMs: own.lockMs, dispatchMs: own.dispatchMs, writeMs: own.writeMs };
        this.timed!({ call, op: operation, result: stopping === TIMED_OUT ? 'timeout' : stopping === OVERSIZED ? 'oversized' : result.ok ? 'ok' : result.error.code,
          ms: queueMs + runMs, queueMs, runMs, spawnMs, parseMs, bytes, ...parts,
          ...(parts && { exitMs: Math.max(0, runMs - parseMs - parts.startupMs - parts.lockMs - parts.dispatchMs - parts.writeMs) }) });
      };
      const finish = (result: Result<unknown>) => { if (!done) { done = true; clearTimeout(timer); clearTimeout(killTimer); try { if (this.timed) report(result); } catch { /* Diagnostics cannot strand the queue. */ } resolve(result); } };
      const failed = (message: string) => finish({ protocol: 1, ok: false, error: { code: write ? 'unknown' : 'internal', message: write ? `${message} The operation may have succeeded; check saved state before retrying.` : message } });
      const child = spawn(this.executable, this.args, { env: { ...backendEnvironment(this.env), ...(this.timed && { PINOTE_TIMING: String(call) }), ...(progress && { PINOTE_PROGRESS: '1' }) }, stdio: ['pipe','pipe','pipe'], shell: false });
      spawnMs = performance.now() - started;
      const hear = (line: string) => {
        try { const part: unknown = JSON.parse(line); if (!done && !stopping && validJudgeProgress(part)) progress!(part); }
        catch { /* A judgement does not depend on being watched. */ }
      };
      const closePipes = () => { child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy(); };
      const stop = (message: string) => {
        if (done || stopping) return;
        stopping = message;
        // exit can precede close when a descendant inherited the backend's output pipes.
        if (child.exitCode !== null || child.signalCode !== null) { closePipes(); return; }
        child.kill('SIGTERM'); killTimer = setTimeout(() => child.kill('SIGKILL'), 1000);
      };
      // Queuing an assignment can also reconnect the manager in Kitty.
      const kitty = operation === 'kitty' || operation === 'chain_start' || operation === 'request_changes' || operation === 'duplicate_open' || operation === 'focus_kitty' || operation === 'alert_session' || operation === 'manager' && validManagerParams(params) && (params.action === 'start' || params.action === 'focus') ||
        operation === 'add' && (params as { assign?: boolean }).assign ||
        operation === 'agent_action' && ['assign', 'changes', 'requeue'].includes((params as { action: string }).action);
      const timer = setTimeout(() => stop(TIMED_OUT), operation === 'judge' ? 160000 : operation === 'judge_merge' ? 120000 : operation === 'judge_done' ? 30000 : operation === 'summarize' ? 90000 : operation === 'claude_usage' || operation === 'codex_usage' ? 75000 : kitty ? 30000 : 10000);
      signal?.addEventListener('abort', () => stop('This is no longer wanted.'), { once: true });
      child.on('error', () => { if (child.pid) stop('Cannot stop the configured Pinote backend.'); else failed('Cannot start the configured Pinote backend.'); });
      child.on('exit', () => { if (stopping) closePipes(); });
      child.stdin.on('error', () => {});
      // Never send backend diagnostics or private paths into the renderer. Only the numbers of its timing line and the progress of a judgement are used.
      if (this.timed || progress) child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
        diagnostics = (diagnostics + chunk).slice(-4096);
        if (!progress) return;
        const lines = (partial + chunk).split('\n'); partial = lines.pop()!;
        for (const line of lines) if (line.startsWith('pinote-progress ')) hear(line.slice(16));
      }); else child.stderr.resume();
      child.stdout.on('data', chunk => {
        if (stopping || done) return;
        bytes += Buffer.byteLength(chunk);
        // Sized for full lists: note text grew eightfold from the 4096 characters the earlier 8 MiB allowed for.
        if (bytes > 64 * 1024 * 1024) stop(OVERSIZED);
        else chunks.push(chunk);
      });
      child.on('close', () => {
        if (done) return;
        if (stopping) { failed(stopping); return; }
        parsing = performance.now();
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
