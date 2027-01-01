// Ask one Pi model a single question, without tools or project context, and without a session unless a caller wants a record.
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { getAgentDir } from '../../pi/config-path.js';
import { cancellationSignal, findExecutable, jsonStringify } from './runtime.ts';

const PROBE_MS = 2000;
/** What happens while a model answers: it was `sent` the text with this thinking level, its `session` has this ID, or more of its `thinking` or `text` arrived. `again`: it starts over after an error. */
export type AskProgress = { sent?: string; session?: string; again?: true; thinking?: string; text?: string };
/** Tells how a request goes, and keeps it as a Pi session in `directory`, if there is one. */
export type AskRecord = { directory?: string; progress: (part: AskProgress) => void };
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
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
  const providers = isRecord(config) && isRecord(config.providers) ? config.providers : {}, provider = providers[model.slice(0, slash)];
  if (!isRecord(provider)) return undefined;
  const entry = Array.isArray(provider.models) ? provider.models.find(item => isRecord(item) && item.id === id && (item.type ?? 'chat') === 'chat') : undefined;
  const override = isRecord(provider.modelOverrides) ? provider.modelOverrides[id] : undefined;
  const url = [entry, override, provider].map(item => isRecord(item) ? item.baseUrl : undefined).find(item => item !== undefined);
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
  const list = await read(`${root}/v1/models`, signal), models: unknown[] = isRecord(list) && Array.isArray(list.data) ? list.data : [];
  const item = models.find(entry => isRecord(entry) && entry.id === id);
  if (!isRecord(item) || item.owned_by !== 'llamacpp') return false;
  // Only a router reports a status; a single-model server lists just the model it runs.
  if (item.status === undefined ? models.length !== 1 : !isRecord(item.status) || item.status.value !== 'loaded') return false;
  const props = await read(`${root}/props?${new URLSearchParams({ model: id, autoload: 'false' })}`, signal);
  return isRecord(props) && props.is_sleeping === false;
}
/** Asks llama.cpp directly: Pi cannot send autoload=false, which rejects the request if the model was unloaded meanwhile. */
async function askLocal(base: string, provider: string, id: string, prompt: string, input: string, maxTokens: number, signal: AbortSignal, record?: AskRecord): Promise<string> {
  const root = base.replace(/\/+$/, '').replace(/\/v1$/, '');
  if (!await loaded(root, id, signal)) throw new Error('The local model is not loaded.');
  record?.progress({ sent: 'off' });
  const answered = record?.directory ? writeSession(record.directory, record.progress, provider, id, prompt, input) : undefined;
  const reply = await read(`${root}/v1/chat/completions?autoload=false`, signal, { model: id, temperature: 0, max_tokens: maxTokens,
    reasoning_effort: 'none', chat_template_kwargs: { enable_thinking: false },
    messages: [{ role: 'system', content: prompt }, { role: 'user', content: input }] });
  const choice: unknown = isRecord(reply) && Array.isArray(reply.choices) ? reply.choices[0] : undefined;
  if (!isRecord(choice) || !isRecord(choice.message) || typeof choice.message.content !== 'string') throw new Error('Invalid answer.');
  answered?.(choice.message.content, isRecord(reply) ? reply.usage : undefined);
  return choice.message.content;
}
/** Writes the session Pi would for a request it does not see. The result adds the answer. */
function writeSession(directory: string, progress: AskRecord['progress'], provider: string, model: string, prompt: string, input: string): (text: string, usage: unknown) => void {
  const session = randomUUID(), started = new Date(), file = join(directory, `${started.toISOString().replace(/[:.]/g, '-')}_${session}.jsonl`);
  let parentId: string | null = null;
  const write = (entry: object) => { try { appendFileSync(file, JSON.stringify(entry) + '\n', { mode: 0o600 }); } catch { /* The answer matters more than its record. */ } };
  const add = (entry: object) => { const id = randomBytes(4).toString('hex'); write({ ...entry, id, parentId, timestamp: new Date().toISOString() }); parentId = id; };
  const message = (role: string, content: unknown, more = {}) => add({ type: 'message', message: { role, content, ...more, timestamp: Date.now() } });
  write({ type: 'session', version: 3, id: session, timestamp: started.toISOString(), cwd: '/' });
  add({ type: 'model_change', provider, modelId: model }); add({ type: 'thinking_level_change', thinkingLevel: 'off' });
  message('system', prompt); message('user', [{ type: 'text', text: input }]);
  progress({ session });
  return (text, usage) => {
    const tokens = (name: string) => { const value = isRecord(usage) ? usage[name] : undefined; return typeof value === 'number' && value >= 0 ? value : 0; }, inTokens = tokens('prompt_tokens'), outTokens = tokens('completion_tokens');
    message('assistant', [{ type: 'text', text }], { api: 'openai-completions', provider, model, stopReason: 'stop',
      usage: { input: inTokens, output: outTokens, cacheRead: 0, cacheWrite: 0, totalTokens: inTokens + outTokens, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
  };
}
/** Reads Pi's events as they are printed. */
function follow(stdout: NodeJS.ReadableStream, progress: AskRecord['progress']): void {
  let rest: string[] = [], answers = 0;
  stdout.on('data', chunk => {
    const lines = String(chunk).split('\n');
    if (lines.length === 1) { rest.push(lines[0]); return; } // The input comes back in one long line.
    lines[0] = rest.join('') + lines[0]; rest = [lines.pop()!];
    for (const line of lines) {
      let event: any;
      try { event = JSON.parse(line); } catch { continue; }
      if (event?.type === 'session' && typeof event.id === 'string') progress({ session: event.id });
      else if (event?.type === 'message_start' && event.message?.role === 'assistant') { if (answers++) progress({ again: true }); }
      else if (event?.type === 'message_update') {
        const { type, delta = '' } = event.assistantMessageEvent ?? {}, kind = /^(thinking|text)_(?:start|delta)$/.exec(type)?.[1];
        if (kind && typeof delta === 'string') progress({ [kind]: delta });
      }
    }
  });
}
/** Why a model did not answer. The provider's own message can quote the input, so only `reason` may be shown or logged. */
export class ModelError extends Error {
  readonly reason: string; readonly retryAt?: number;
  constructor(message: string, now = Date.now()) {
    super(message);
    const limit = /quota|rate.?limit|usage limit|(?:hit|reached) your .*limit|out of extra usage|\b429\b/i.test(message), status = /\b[45]\d\d\b/.exec(message)?.[0];
    this.reason = limit ? 'usage limit reached' : /log ?in|authenticat|unauthori[sz]ed|api key|credential|\b40[13]\b/i.test(message) ? 'not signed in'
      : /unknown provider|no models match|model .*not (?:found|supported)|not on PATH/i.test(message) ? 'model not available' : 'the request failed';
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
  if (!pi) return undefined; // A local model does not need it.
  const stdout = await promisify(execFile)(pi, ['--no-session', '--no-extensions', '-e', join(import.meta.dirname, 'provider-probe.mjs'), '--no-skills', '--no-prompt-templates', '--no-context-files', '--no-approve', '--offline', '--list-models'],
    { cwd: '/', env: { ...piEnvironment(), PINOTE_PROBE_MODEL: model }, timeout: 15_000, killSignal: 'SIGKILL', signal: cancellationSignal, maxBuffer: 4 * 1024 * 1024 }).then(result => result.stdout, () => { cancellationSignal.throwIfAborted(); return ''; });
  const found: unknown = JSON.parse(/^pinote-provider (.*)$/m.exec(stdout)?.[1] ?? 'null');
  return typeof found === 'string' ? found : undefined;
}
/** One isolated request to a Pi model, with its price in USD if known and the thinking level asked for. Any failure throws. `extension` is the path of the one that provides the model, if Pi does not. */
export async function askPriced(model: string, prompt: string, input: string, { timeout, maxTokens, thinking = 'low', extension, record }: { timeout: number; maxTokens: number; thinking?: string; extension?: string; record?: AskRecord }): Promise<{ text: string; usd: number | null; thinking: string }> {
  const url = configuredUrl(model), slash = model.indexOf('/'), id = model.slice(slash + 1);
  // One deadline for the lookup, the probes and the answer.
  const signal = AbortSignal.any([cancellationSignal, AbortSignal.timeout(timeout)]);
  if (url !== undefined && await isLocal(new URL(url).hostname, signal)) return { text: await askLocal(url, model.slice(0, slash), id, prompt, input, maxTokens, signal, record), usd: 0, thinking: 'off' };
  const pi = findExecutable('pi');
  if (!pi) throw new ModelError('Pi is not on PATH.');
  // A single request never reads the prompt cache, but Claude Code pays extra to write one.
  const env = piEnvironment(); env.DISABLE_PROMPT_CACHING ??= '1';
  // One request from an empty Pi: no tools, project settings or context, and no other extensions. The text goes through stdin, not the process list.
  // Name the provider apart: "provider/id" could match another provider's model once this one is gone, and send it the text.
  const run = promisify(execFile)(pi, ['--mode', 'json', '--provider', model.slice(0, slash), '--model', id, '--thinking', thinking, ...record?.directory ? ['--session-dir', record.directory] : ['--no-session'], '--no-tools', '--no-extensions', ...extension ? ['-e', extension] : [], '--no-mcp',
    '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-approve', '--offline', '--system-prompt', prompt, '--append-system-prompt', ''],
  { cwd: '/', env, killSignal: 'SIGKILL', signal, maxBuffer: 16 * 1024 * 1024 });
  if (record) { record.progress({ sent: thinking }); follow(run.child.stdout!, record.progress); }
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
