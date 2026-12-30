// Only the bridge worker enables timing; the CLI and protocol 1 are unchanged.
let locking: { ms: number } | undefined;

export const lockStarted = () => locking ? performance.now() : 0;
export function lockEnded(started: number) {
  if (locking) locking.ms += performance.now() - started;
}

/** Reports only timings and the parent's call ID. Ignore this line unless opted in. */
export function startTimings(): { finish(response: () => string): Promise<void> } | undefined {
  const call = process.env.PINOTE_TIMING;
  delete process.env.PINOTE_TIMING; // Not for programs launched by the bridge.
  if (!call || !/^\d{1,15}$/.test(call)) return;
  const readyAt = Date.now(), ready = performance.now(), locks = locking = { ms: 0 };
  return {
    async finish(response) {
      const answered = performance.now();
      const output = response();
      await new Promise<void>(done => process.stdout.write(output, () => done()));
      process.stderr.write(`pinote-timing ${JSON.stringify({ call: Number(call), readyAt, lockMs: locks.ms, dispatchMs: answered - ready - locks.ms, writeMs: performance.now() - answered })}\n`);
    },
  };
}
