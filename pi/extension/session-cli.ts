import { once } from 'node:events';
import { mkdtempSync, rmdirSync } from 'node:fs';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { PinoteSession } from './session.ts';
import { runCommand, type CommandField } from './tools.ts';

// Only the live session knows which task the model saw, the worker lease and
// which profile to use. Keep those checks and the write queue in this process.
export async function sessionCli(pi: ExtensionAPI, ctx: ExtensionContext, current: PinoteSession, fields: CommandField[]) {
  if (process.platform === 'win32' || !pi.getActiveTools().includes('bash') ||
    !pi.getAllTools?.().some(tool => tool.name === 'bash' && tool.sourceInfo.source === 'builtin')) return;
  const session = ctx.sessionManager.getSessionId();
  const client = fileURLToPath(new URL('./pinote.mjs', import.meta.url));
  if (!session || current.signal.aborted || /[\x00-\x1f\x7f]/.test(client)) return;
  const directory = mkdtempSync('/tmp/pinote-');
  const path = directory + '/cli';
  const server = createServer(socket => {
    socket.on('error', () => socket.destroy());
    socket.setTimeout(5000, () => socket.destroy());
    const closed = new AbortController();
    socket.on('close', () => closed.abort());
    let line = '', received = false;
    socket.setEncoding('utf8').on('data', async chunk => {
      if (received) return socket.destroy();
      line += chunk;
      if (line.length > 65_536) return socket.destroy();
      if (!line.includes('\n')) return;
      received = true;
      socket.setTimeout(90_000);
      try {
        const input = JSON.parse(line);
        const signal = ctx.signal;
        if (!signal || signal.aborted || !pi.getActiveTools().includes('bash') ||
          input.session !== session || !Array.isArray(input.args) || !input.args.every((v: unknown) => typeof v === 'string')) {
          throw new Error('Use this Pi session’s active bash tool.');
        }
        const result = await runCommand(current, ctx, fields, input.args, AbortSignal.any([signal, closed.signal]));
        socket.end(JSON.stringify({ result }));
      } catch (error) {
        socket.end(JSON.stringify({ error: error instanceof Error ? error.message : 'Pinote command failed.' }));
      }
    });
  });
  // The prompt only names the packaged client, so it stays identical across
  // reloads and resumes. Shell commands inherit the private socket path instead.
  const variable = 'PINOTE_CLI_' + Buffer.from(session).toString('hex');
  const close = () => {
    if (process.env[variable] === path) delete process.env[variable];
    server.close(() => {
      try { rmdirSync(directory); } catch { /* Never remove other files. */ }
    });
  };
  try {
    server.listen(path);
    await once(server, 'listening');
  } catch (error) { close(); throw error; }
  if (current.signal.aborted) { close(); return; }
  server.unref();
  process.env[variable] = path;
  current.signal.addEventListener('abort', close, { once: true });
  return `node '${client.replaceAll("'", "'\\''")}'`;
}
