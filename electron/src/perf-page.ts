// Measures the page. Main writes the records to perf.log and accepts only fixed names, numbers and booleans.
import type { PerfRecord } from './protocol';

let records: PerfRecord[] = [], timer: ReturnType<typeof setTimeout> | undefined;
export function sendPerf(): void {
  clearTimeout(timer); timer = undefined;
  const batch = records; records = [];
  if (batch.length) try { window.pinote.perf(batch); } catch { /* The window may be closing. */ }
}
/** `ended` is on the performance.now() clock, which stops while the computer sleeps, so it is converted here. */
export function addPerf(event: PerfRecord['event'], fields: PerfRecord['fields'], name?: string, ended = performance.now()): void {
  if (records.length < 5000) records.push({ event, time: Date.now() - (performance.now() - ended), name, fields });
  timer ??= setTimeout(sendPerf, 10_000);
}
export function timeDraw(name: 'tasks' | 'toolbar', draw: () => void): void {
  const started = performance.now();
  try { draw(); } finally { addPerf('draw', { ms: performance.now() - started }, name); }
}
/** Long tasks and slow input responses, as Chromium itself measures them. */
export function watchPage(): void {
  if (PerformanceObserver.supportedEntryTypes.includes('longtask')) new PerformanceObserver(list => {
    for (const { startTime, duration } of list.getEntries()) addPerf('longtask', { ms: duration }, undefined, startTime + duration);
  }).observe({ type: 'longtask', buffered: true });
  if (PerformanceObserver.supportedEntryTypes.includes('event')) new PerformanceObserver(list => {
    for (const { name, startTime, duration, processingStart, processingEnd, interactionId } of list.getEntries() as (PerformanceEventTiming & { interactionId?: number })[]) {
      // Others, such as pointer moves, are not a click, tap or key press.
      if (interactionId) addPerf('input', { ms: duration, delayMs: processingStart - startTime, handlerMs: processingEnd - processingStart }, name, startTime + duration);
    }
  }).observe({ type: 'event', buffered: true, durationThreshold: 104 } as PerformanceObserverInit);
}
