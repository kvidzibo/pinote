// Ask one Pi model a single question, without tools, a session or project context.
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { getAgentDir } from '../../pi/config-path.js';
import { cancellationSignal, findExecutable, jsonStringify } from './runtime.ts';

const PROBE_MS = 2000;
const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
/** The endpoint models.json sets for a model; undefined for Pi's built-in hosted ones. */
function configuredUrl(model: string): string | undefined {
  let raw: string;
  try { raw = readFileSync(join(getAgentDir(), 'models.json'), 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
  // Like Pi, allow // comments and trailing commas.
  let config: unknown;
  try {
    config = JSON.parse(raw.replace(/^\uFEFF/, '')
      .replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*/g, part => part[0] === '"' ? part : '')
      .replace(/"(?:\\.|[^"\\])*"|,(\s*[}\]])/g, (part, tail) => tail ?? (part[0] === '"' ? part : '')));
  } catch { throw new Error('Invalid models.json.'); } // The parser's message can quote an API key.
  const slash = model.indexOf('/'), id = model.slice(slash + 1);
  const providers = record(config) && record(config.providers) ? config.providers : {}, provider = providers[model.slice(0, slash)];
  if (!record(provider)) return undefined;
  const entry = Array.isArray(provider.models) ? provider.models.find(item => record(item) && item.id === id && (item.type ?? 'chat') === 'chat') : undefined;
  const override = record(provider.modelOverrides) ? provider.modelOverrides[id] : undefined;
  const url = [entry, override, provider].map(item => record(item) ? item.baseUrl : undefined).find(item => item !== undefined);
  if (url !== undefined && typeof url !== 'string') throw new Error('Invalid baseUrl in models.json.');
  return url;
}
/** Whether a host is this computer or on its private network, where a request could make a server load a model. */
async function isLocal(host: string, signal: AbortSignal): Promise<boolean> {
  const name = host.replace(/^\[|\]$|\.$/g, '');
  // A lookup cannot be cancelled and would keep this process alive, so a name is resolved in one that can be killed.
  const addresses: string[] = isIP(name) ? [name] : JSON.parse((await promisify(execFile)(process.execPath,
    ['-e', "require('node:dns').lookup(process.argv[1], { all: true }, (error, found) => { if (error) throw error; console.log(JSON.stringify(found.map(item => item.address))); })", '--', name],
    { timeout: PROBE_MS, killSignal: 'SIGKILL', signal })).stdout);
  const own = Object.values(networkInterfaces()).flatMap(items => items ?? []).map(item => item.address);
  return addresses.some(address => own.includes(address) || /^(0|10|127|169\.254|192\.168|172\.(1[6-9]|2\d|3[01])|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\./.test(address) || /^(::|f[cde])/i.test(address));
}
async function read(url: string, signal: AbortSignal, body?: object): Promise<unknown> {
  const response = await fetch(url, { redirect: 'error', signal: body ? signal : AbortSignal.any([signal, AbortSignal.timeout(PROBE_MS)]),
    ...body && { method: 'POST', headers: { 'content-type': 'application/json' }, body: jsonStringify(body) } });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}
/** Whether llama.cpp already has the model in memory. Its model list and properties never load or wake one.
 * Other servers list models they would load on demand, so they never count as loaded. */
async function loaded(root: string, id: string, signal: AbortSignal): Promise<boolean> {
  const list = await read(`${root}/v1/models`, signal), models: unknown[] = record(list) && Array.isArray(list.data) ? list.data : [];
  const item = models.find(entry => record(entry) && entry.id === id);
  if (!record(item) || item.owned_by !== 'llamacpp') return false;
  // Only a router reports a status; a single-model server lists just the model it runs.
  if (item.status === undefined ? models.length !== 1 : !record(item.status) || item.status.value !== 'loaded') return false;
  const props = await read(`${root}/props?${new URLSearchParams({ model: id, autoload: 'false' })}`, signal);
  return record(props) && props.is_sleeping === false;
}
/** Asks llama.cpp directly: Pi cannot send autoload=false, which rejects the request if the model was unloaded meanwhile. */
async function askLocal(base: string, id: string, prompt: string, input: string, maxTokens: number, signal: AbortSignal): Promise<string> {
  const root = base.replace(/\/+$/, '').replace(/\/v1$/, '');
  if (!await loaded(root, id, signal)) throw new Error('The local model is not loaded.');
  const reply = await read(`${root}/v1/chat/completions?autoload=false`, signal, { model: id, temperature: 0, max_tokens: maxTokens,
    reasoning_effort: 'none', chat_template_kwargs: { enable_thinking: false },
    messages: [{ role: 'system', content: prompt }, { role: 'user', content: input }] });
  const choice: unknown = record(reply) && Array.isArray(reply.choices) ? reply.choices[0] : undefined;
  if (!record(choice) || !record(choice.message) || typeof choice.message.content !== 'string') throw new Error('Invalid answer.');
  return choice.message.content;
}
/** Why a model did not answer. The provider's own message can quote the input, so only `reason` may be shown or logged. */
export class ModelError extends Error {
  readonly reason: string; readonly retryAt?: number;
  constructor(message: string, now = Date.now()) {
    super(message);
    const limit = /quota|rate.?limit|usage limit|(?:hit|reached) your .*limit|out of extra usage|\b429\b/i.test(message), status = /\b[45]\d\d\b/.exec(message)?.[0];
    this.reason = limit ? 'usage limit reached' : /log ?in|authenticat|unauthori[sz]ed|api key|credential|\b40[13]\b/i.test(message) ? 'not signed in'
      : /unknown provider|no models match|model .*not found|not on PATH/i.test(message) ? 'model not available' : 'the request failed';
    if (status) this.reason += ` (${status})`;
    if (limit) this.retryAt = resetTime(message, now);
  }
}
/** When a limit ends. Providers name only the time of day, so a weekly limit is asked about once a day. Otherwise in half an hour. */
function resetTime(message: string, now: number): number {
  const [, hour, minute, half] = /resets?(?: at)? (\d{1,2}):(\d\d)(?::\d\d)?\s*([ap])?/i.exec(message) ?? [];
  if (hour === undefined) return now + 30 * 60_000;
  const at = new Date(now); at.setHours(half ? Number(hour) % 12 + (half.toLowerCase() === 'p' ? 12 : 0) : Number(hour), Number(minute) + 1, 0, 0);
  if (at.getTime() <= now) at.setDate(at.getDate() + 1);
  return at.getTime();
}
function piEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (/^(PINOTE_|PI_SESSION_)/.test(name)) delete env[name];
  return env;
}
/** The path of the extension that provides a model, if Pi does not. Without an answer, asking the model tells what is wrong. */
export async function providerExtension(model: string): Promise<string | undefined> {
  const pi = findExecutable('pi');
  if (!pi) throw new ModelError('Pi is not on PATH.');
  const stdout = await promisify(execFile)(pi, ['--no-session', '--no-extensions', '-e', join(import.meta.dirname, 'provider-probe.mjs'), '--no-skills', '--no-prompt-templates', '--no-context-files', '--no-approve', '--offline', '--list-models'],
    { cwd: '/', env: { ...piEnvironment(), PINOTE_PROBE_MODEL: model }, timeout: 15_000, killSignal: 'SIGKILL', signal: cancellationSignal, maxBuffer: 4 * 1024 * 1024 }).then(result => result.stdout, () => { cancellationSignal.throwIfAborted(); return ''; });
  const found: unknown = JSON.parse(/^pinote-provider (.*)$/m.exec(stdout)?.[1] ?? 'null');
  return typeof found === 'string' ? found : undefined;
}
/** One isolated request to a Pi model, with its price in USD if known and the thinking level asked for. Any failure throws. `extension` is the path of the one that provides the model, if Pi does not. */
export async function askPriced(model: string, prompt: string, input: string, { timeout, maxTokens, thinking = 'low', extension }: { timeout: number; maxTokens: number; thinking?: string; extension?: string }): Promise<{ text: string; usd: number | null; thinking: string }> {
  const url = configuredUrl(model), slash = model.indexOf('/'), id = model.slice(slash + 1);
  // One deadline for the lookup, the probes and the answer.
  const signal = AbortSignal.any([cancellationSignal, AbortSignal.timeout(timeout)]);
  if (url !== undefined && await isLocal(new URL(url).hostname, signal)) return { text: await askLocal(url, id, prompt, input, maxTokens, signal), usd: 0, thinking: 'off' };
  const pi = findExecutable('pi');
  if (!pi) throw new ModelError('Pi is not on PATH.');
  // A single request never reads the prompt cache, but Claude Code pays extra to write one.
  const env = piEnvironment(); env.DISABLE_PROMPT_CACHING ??= '1';
  // One request from an empty Pi: no tools, session, project settings or context, and no other extensions. The text goes through stdin, not the process list.
  // Name the provider apart: "provider/id" could match another provider's model once this one is gone, and send it the text.
  const run = promisify(execFile)(pi, ['--mode', 'json', '--provider', model.slice(0, slash), '--model', id, '--thinking', thinking, '--no-session', '--no-tools', '--no-extensions', ...extension ? ['-e', extension] : [], '--no-mcp',
    '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-approve', '--offline', '--system-prompt', prompt, '--append-system-prompt', ''],
  { cwd: '/', env, killSignal: 'SIGKILL', signal, maxBuffer: 16 * 1024 * 1024 });
  let stdout: string;
  try { [{ stdout }] = await Promise.all([run, pipeline([input], run.child.stdin!)]); }
  catch (error) {
    if (signal.aborted || typeof (error as { stderr?: unknown }).stderr !== 'string') throw error;
    throw new ModelError((error as { stderr: string }).stderr);
  }
  // Pi may ask again after an error: every answer is paid, the last one counts.
  const answers = stdout.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line)).filter(event => event.type === 'message_end' && event.message?.role === 'assistant').map(event => event.message);
  const answer = answers.at(-1);
  if (answer?.stopReason !== 'stop') throw new ModelError(String(answer?.errorMessage ?? 'No complete answer.'));
  const prices: unknown[] = answers.map(({ usage }) => usage?.cost?.total);
  return { text: (Array.isArray(answer.content) ? answer.content : []).filter((part: any) => part?.type === 'text').map((part: any) => part.text).join('\n'),
    usd: prices.every(price => typeof price === 'number' && Number.isFinite(price) && price >= 0) ? (prices as number[]).reduce((sum, price) => sum + price, 0) : null, thinking };
}
export const askModel = async (...request: Parameters<typeof askPriced>): Promise<string> => (await askPriced(...request)).text;
