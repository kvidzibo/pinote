// One request per invocation. Never fall back to a cwd selection or replay a lost reply.
import { lstatSync } from 'node:fs';
import { connect } from 'node:net';
import { dirname } from 'node:path';

const args = process.argv.slice(2);
const session = process.env.PI_SESSION_ID;
// Pi gives shell commands the path of its private socket.
const path = process.env['PINOTE_CLI_' + Buffer.from(session ?? '').toString('hex')];
try {
  const dir = lstatSync(dirname(path));
  if (!session || !dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o077)) throw new Error();
  const socket = connect(path);
  socket.setTimeout(90_000, () => socket.destroy(new Error()));
  socket.on('connect', () => socket.write(JSON.stringify({ session, args }) + '\n'));
  let data = '';
  for await (const chunk of socket.setEncoding('utf8')) data += chunk;
  const { result, error } = JSON.parse(data);
  if (error) {
    console.error(error);
    process.exitCode = 1;
  } else console.log(typeof result === 'string' ? result : JSON.stringify(result));
} catch {
  console.error('Pinote session unavailable or reply lost. After an update, run /reload. Check the task before retrying a write.');
  process.exitCode = 1;
}
