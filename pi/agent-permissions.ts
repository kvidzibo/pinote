/** What agents may do to tasks with the `pinote` command, as saved in pi-note.json. The user's own actions never need these. */
export const AGENT_PERMISSIONS = { start: false, done: false, remove: true };
export type AgentPermissions = typeof AGENT_PERMISSIONS;
export const validAgentPermissions = (value: unknown): value is AgentPermissions => !!value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(AGENT_PERMISSIONS).every((key) => typeof (value as Record<string, unknown>)[key] === 'boolean');
/** A missing permission has its default. */
export function parseAgentPermissions(root: Record<string, unknown>): AgentPermissions {
  if (!root || typeof root !== 'object' || Array.isArray(root)) throw new Error('pi-note.json must be an object.');
  const saved = Object.hasOwn(root, 'agentPermissions') ? root.agentPermissions : {};
  const permissions = { ...AGENT_PERMISSIONS, ...(saved as AgentPermissions) };
  if (!saved || typeof saved !== 'object' || Array.isArray(saved) || !validAgentPermissions(permissions))
    throw new Error('agentPermissions in pi-note.json must be an object whose start, done and remove are true or false.');
  return { start: permissions.start, done: permissions.done, remove: permissions.remove };
}
