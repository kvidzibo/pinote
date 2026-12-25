import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { existsSync } from 'node:fs';
import { LocalStore, type Binding } from './local-store.ts';
import type { PinoteSession } from './session.ts';

const NOTICE = 'pinote-response';
const idle = (ctx: ExtensionContext) => ctx.isIdle() && !ctx.hasPendingMessages?.() && !ctx.ui.getEditorText?.();

export function localSessions(pi: ExtensionAPI) {
  type Worker = {
    store: LocalStore; key: Binding; session: PinoteSession; task: number; ctx: ExtensionContext;
    pending?: number; running?: boolean; expected?: string; final?: { text: string; reason: string };
  };
  let worker: Worker | undefined, listener: LocalStore | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let checking = false;

  function stop(outcome: 'interrupted' | 'exited' | 'error' = 'interrupted') {
    clearInterval(timer);
    listener?.close(); listener = undefined;
    const w = worker; worker = undefined;
    if (!w) return;
    try { w.store.finish(w.key, outcome); }
    catch { w.ctx.ui.notify('Pinote could not record the worker disconnect.', 'warning'); }
    finally { w.store.close(); }
  }

  function check() {
    if (worker && (worker.session.view?.state.selectedId !== worker.task ||
      worker.ctx.sessionManager.getSessionId() !== worker.key.worker_session)) stop();
  }

  async function current(w: Worker) {
    const task = await w.session.tool('get_current', {}) as { id: number; agent_status: string; updated_at: string } | null;
    check();
    if (worker !== w) return;
    if (task?.id !== w.task || task.agent_status !== 'working') { stop(); return; }
    return task.updated_at;
  }

  async function tick(w: Worker) {
    if (checking || worker !== w) return;
    checking = true;
    try {
      check();
      if (worker !== w || w.running) return;
      if (w.pending) {
        if (Date.now() - w.pending > 30000 && w.ctx.isIdle()) stop('error');
        return;
      }
      const message = w.store.queued(w.key);
      if (!message) return;
      // The task, editor or session may change while reading the CLI. Recheck
      // immediately before claiming, never enqueue into a busy Pi session.
      const revision = await current(w);
      if (worker !== w) return;
      if (revision !== message.revision || !idle(w.ctx) || !w.store.take(w.key, message.reply_to)) { stop(); return; }
      w.pending = Date.now();
      w.expected = message.reply;
      pi.sendUserMessage(message.reply, { deliverAs: 'followUp' });
    } catch { if (worker === w) stop('error'); }
    finally { checking = false; }
  }

  // A human taking over the tab revokes this execution, including replies
  // already queued by the manager. Never capture subsequent private turns.
  pi.on('input', event => {
    if (worker && (event.source !== 'extension' || event.text !== worker.expected)) stop();
  });
  pi.on('user_bash', () => { if (worker) stop(); });
  pi.on('agent_start', () => {
    if (!worker) return;
    if (!worker.pending && !worker.running) { stop(); return; }
    worker.pending = undefined;
    worker.running = true;
    worker.final = undefined;
  });
  pi.on('message_end', ({ message }) => {
    if (!worker) return;
    if (message.role === 'user') {
      if (worker.expected === undefined) stop();
      else worker.expected = undefined;
    }
    if (message.role === 'assistant' && worker?.running) {
      // Only the final attempt counts. Never persist a tool preamble,
      // thinking, arguments, results or provider diagnostics.
      worker.final = message.content.some(p => p.type === 'toolCall') ? undefined : {
        text: message.content.flatMap(p => p.type === 'text' ? [p.text] : []).join('\n'), reason: message.stopReason,
      };
    }
  });
  pi.on('agent_settled', async event => {
    const w = worker;
    if (!w?.running) return;
    w.running = false;
    const { reason, text } = w.final ?? {};
    const outcome = event.aborted || reason === 'aborted' ? 'interrupted' : reason === 'stop' ? 'response' : 'error';
    try {
      const revision = await current(w);
      if (worker !== w) return;
      w.store.finish(w.key, outcome, text, revision);
      w.final = undefined;
    } catch { if (worker === w) stop('error'); }
  });

  function bind(database: string, session: PinoteSession, ctx: ExtensionContext, task: number, revision: string, launch: string) {
    const store = LocalStore.open(database);
    if (!store) return; // Standalone CLI dispatch without a Pi manager.
    const key = { launch_id: launch, worker_session: ctx.sessionManager.getSessionId() };
    try {
      if (!store.bind(key, task, revision)) return;
      const w = worker = { store, key, session, ctx, task };
      timer = setInterval(() => void tick(w), 500).unref();
    } finally { if (worker?.store !== store) store.close(); }
  }

  function listen(database: string, ctx: ExtensionContext) {
    if (worker || ctx.mode !== 'tui') return;
    const manager = ctx.sessionManager.getSessionId();
    if (!manager) return;
    const pending = new Map<string, number>();
    timer = setInterval(() => {
      if (ctx.sessionManager.getSessionId() !== manager) { stop(); return; }
      try {
        if (!listener && existsSync(database)) listener = LocalStore.open(database);
        if (!listener || !idle(ctx)) return;
        listener.reap(manager);
        const events = listener.notifications(manager);
        if (!events.length) return;
        // Confirm delivery from Pi's durable custom messages, including
        // after a restart between dispatch and acknowledgement.
        const delivered = new Set(ctx.sessionManager.getBranch().flatMap(entry =>
          entry.type === 'custom_message' && entry.customType === NOTICE ? (entry.details as string[]) : []));
        for (const event of events) if (delivered.has(String(event.event_id))) listener.notified(manager, String(event.event_id));
        for (const id of pending.keys()) if (delivered.has(id) || !events.some(e => e.event_id === id)) pending.delete(id);
        const fresh = events.filter(e => !delivered.has(String(e.event_id)) && (pending.get(String(e.event_id)) ?? 0) < Date.now() - 30000);
        if (!fresh.length) return;
        for (const event of fresh) pending.set(String(event.event_id), Date.now());
        pi.sendMessage({ customType: NOTICE, display: true, details: fresh.map(e => e.event_id),
          content: 'Local Pi worker events (pinote response ID --json): ' + JSON.stringify(fresh),
        }, { triggerTurn: true, deliverAs: 'followUp' });
      } catch {
        stop();
        ctx.ui.notify('Pinote worker notifications unavailable. Check responses with the CLI.', 'warning');
      }
    }, 1000).unref();
  }

  return { bind, listen, stop, check,
    begin() {
      if (!worker) return true;
      if (!idle(worker.ctx)) { stop(); return false; }
      worker.pending = Date.now();
      return true;
    },
  };
}
