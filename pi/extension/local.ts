import type { ExtensionAPI, ExtensionContext, SessionEntry } from '@earendil-works/pi-coding-agent';
import type { ChildReport } from './local-store.ts';

// Match Pi's session stats, including compacted history and nested usage.
export function sessionCost(entries: SessionEntry[]): number | null {
  let total = 0, recorded = false;
  for (const entry of entries) {
    let usage;
    if (entry.type === 'message' && entry.message.role === 'assistant') usage = entry.message.usage;
    else if (entry.type === 'usage') usage = entry.usage;
    else if (entry.type === 'message' && entry.message.role === 'toolResult' && entry.message.usage) usage = entry.message.usage;
    else if ((entry.type === 'compaction' || entry.type === 'branch_summary') && entry.usage) usage = entry.usage;
    else continue;
    const cost = usage?.cost?.total;
    if (!Number.isFinite(cost) || cost < 0) return null;
    total += cost;
    // A zeroed placeholder alone isn't evidence of a free model call.
    if (cost > 0 || usage.totalTokens > 0) recorded = true;
  }
  return recorded && Number.isFinite(total) ? total : null;
}

/** The Pi Child tasks reported since `from`. Their price is not in the session's own usage. */
export function childReports(entries: SessionEntry[], from: number): ChildReport[] {
  return entries.slice(from).flatMap(entry => {
    const tasks = entry.type === 'custom' && entry.customType === 'pi-child-stats' && (entry.data as { tasks?: unknown } | undefined)?.tasks;
    return (Array.isArray(tasks) ? tasks : []).filter(task => Number.isSafeInteger(task?.taskId)).map(({ taskId, cost, partial }) => {
      const usd = Number.isFinite(cost) && cost >= 0 ? cost : null;
      return { child: taskId, usd, partial: usd === null || partial === true };
    });
  });
}

/** Tells whether a turn has ended while pi-job or pi-delegate will still wake Pi. */
export function backgroundWork(pi: ExtensionAPI, onWaited: (ctx: ExtensionContext) => void) {
  let held: ReturnType<typeof setInterval> | undefined;
  // They answer synchronously while they still owe Pi a wake-up.
  function pending() {
    let busy = false;
    pi.events.emit('delegate:query-busy', { reply: (value: unknown) => { busy ||= value === true; } });
    return busy;
  }
  function release() {
    clearInterval(held);
    held = undefined;
  }
  // Background work can also end without waking Pi.
  function hold(ctx: ExtensionContext, after = 0) {
    release();
    held = setInterval(() => {
      if (Date.now() < after || !ctx.isIdle() || ctx.hasPendingMessages?.() || pending()) return;
      release();
      onWaited(ctx);
    }, 500).unref();
  }
  pi.on('agent_start', release);
  pi.on('agent_settled', (event, ctx) => {
    release();
    if (!event.aborted && pending()) hold(ctx);
  });
  return { hold, stop: release,
    /** Whether the turn has ended, but background work will wake Pi again. */
    get waiting() { return !!held; } };
}
