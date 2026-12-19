// Node 24.24 can spawn children with the original environment even after process.env
// is replaced. Restore its contents in place so the next test's changes reach children.
export function restoreEnv(saved: NodeJS.ProcessEnv) {
  for (const key of Object.keys(process.env)) if (!Object.hasOwn(saved, key)) delete process.env[key];
  Object.assign(process.env, saved);
}
