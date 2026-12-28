const LOCATION = /^\s+at (?:.*[/\\( ])?((?:node:[\w/]+|[\w.@+-]+\.[cm]?[jt]s):\d+:\d+)\)?$/;

/** One error without its cause. Messages can hold task text, field values, command output or tokens: only
 * the class, machine-readable codes and file positions are used, each limited to its expected form. */
function describe(error: unknown): string {
  if (!(error instanceof Error)) return `non-Error ${typeof error}`;
  const { code, errcode, signal, killed } = error as { code?: unknown; errcode?: unknown; signal?: unknown; killed?: unknown };
  const name = error.constructor.name;
  const parts = [/^\w{1,64}$/.test(name) ? name : 'Error'];
  if (typeof code === 'number' || typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(code)) parts.push(`code=${code}`);
  if (typeof errcode === 'number') parts.push(`errcode=${errcode}`); // SQLite's own result code.
  if (typeof signal === 'string' && /^SIG[A-Z0-9]{1,16}$/.test(signal)) parts.push(`signal=${signal}`);
  if (killed === true) parts.push('killed'); // By exec: its time or output limit.
  // The stack starts with the message, whose own lines can look like positions.
  const stack = String(error.stack ?? ''), start = stack.indexOf(error.message);
  const all = start < 0 ? [] : stack.slice(start + error.message.length).split('\n').flatMap((line) => LOCATION.exec(line)?.[1] ?? []);
  const own = all.filter((location) => !location.startsWith('node:'));
  const locations = (own.length ? own : all).slice(0, 5);
  if (locations.length) parts.push(`at ${locations.join(' < ')}`);
  return parts.join(' ');
}

/** Why something failed, safe to log. Never throws: crash handlers use it. */
export function describeFailure(error: unknown): string {
  try {
    const chain: string[] = [];
    for (let current = error; chain.length < 3 && (current !== undefined || !chain.length); current = current instanceof Error ? current.cause : undefined) chain.push(describe(current));
    return chain.join('; caused by ');
  } catch { return 'unreadable error'; }
}

/** Writes a line once, then how often it was repeated: every `windowMs` while it recurs, and on close.
 * After a window without repeats, the line is new again. */
export function countRepeats(write: (line: string) => void, windowMs = 60 * 60 * 1000) {
  const seen = new Map<string, { count: number; timer: ReturnType<typeof setInterval> }>();
  const report = (line: string, count: number) => write(`${line} (repeated ${count} more time${count === 1 ? '' : 's'})`);
  return {
    log(line: string): void {
      const known = seen.get(line);
      if (known) { known.count++; return; }
      const entry = { count: 0, timer: setInterval(() => {
        if (!entry.count) { clearInterval(entry.timer); seen.delete(line); return; }
        report(line, entry.count); entry.count = 0;
      }, windowMs) };
      entry.timer.unref();
      seen.set(line, entry);
      write(line);
    },
    close(): void {
      for (const [line, { count, timer }] of seen) { clearInterval(timer); if (count) report(line, count); }
      seen.clear();
    },
  };
}
