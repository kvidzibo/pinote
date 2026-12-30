// Node 24.24 can spawn children with the original environment even after process.env
// is replaced. Restore its contents in place so the next test's changes reach children.
export function restoreEnv(saved: NodeJS.ProcessEnv) {
  for (const key of Object.keys(process.env)) if (!Object.hasOwn(saved, key)) delete process.env[key];
  Object.assign(process.env, saved);
}

/** A shell command that prints what `pi --mode json` does for one answer. */
export function piSays(text: string, { usd = 0, error }: { usd?: number; error?: string } = {}): string {
  const message = { role: 'assistant', content: [{ type: 'text', text }], usage: { cost: { total: usd } }, stopReason: error ? 'error' : 'stop', ...(error && { errorMessage: error }) };
  return `cat <<'END'\n${[{ type: 'session' }, { type: 'message_end', message: { role: 'user' } }, { type: 'message_end', message }].map(event => JSON.stringify(event)).join('\n')}\nEND`;
}
