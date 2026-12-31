import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { cleanMarkdown } from './protocol.ts';
import { LiveStore } from './live-store.ts';

function plain(content: string | readonly { type: string; text?: string }[]) {
  return cleanMarkdown(typeof content === 'string' ? content :
    content.flatMap(part => part.type === 'text' && part.text ? [part.text] : []).join('\n'));
}

/** Only a one-shot desktop handoff can attach a phone. Never restore this authority from
 * a saved task, session entry, branch, or other session selecting the same task. */
export function liveSession(pi: ExtensionAPI, onSubmit: (ctx: ExtensionContext) => void) {
  type Link = { store: LiveStore; token: string; current: () => boolean; ctx: ExtensionContext };
  let link: Link | undefined, timer: ReturnType<typeof setInterval> | undefined;
  let draft = '', pending = 0, lastWrite = 0;
  const tools = new Map<string, string>();
  const running = new Map<string, string>();
  function stop() {
    clearInterval(timer);
    const previous = link;
    link = undefined; draft = ''; pending = 0; tools.clear(); running.clear();
    if (!previous) return;
    try { previous.store.end(previous.token); } catch { /* A missing heartbeat also blocks replies. */ }
    previous.store.close();
  }
  function check() { if (link && !link.current()) stop(); }
  function withLink(action: (l: Link) => void) {
    check();
    if (!link) return;
    const { ctx } = link;
    try { action(link); } catch {
      stop();
      ctx.ui.notify('Pinote live sharing stopped. Check the task on this computer.', 'warning');
    }
  }
  function submit(content: Parameters<ExtensionAPI['sendUserMessage']>[0], ctx: ExtensionContext) {
    pending = Date.now(); onSubmit(ctx);
    // User input, not a template, slash command, or terminal keystrokes.
    pi.sendUserMessage(content, { deliverAs: 'followUp' });
  }
  function tick() {
    withLink(l => {
      const { store, token, ctx } = l, idle = ctx.isIdle();
      if (pending && Date.now() - pending > 30000 && idle) {
        store.append(token, 'error', 'Pi did not confirm a turn. Check Kitty before retrying.');
        stop(); return;
      }
      if (!store.beat(token, !idle || pending ? 'working' : 'idle', draft)) { stop(); return; }
      if (!idle && store.takeStop(token)) {
        // In Pi's TUI abort also dequeues local follow-ups into the editor. Leave those alone.
        // Phone replies are separate: they wait in the live inbox until Pi is idle.
        if (ctx.hasPendingMessages()) {
          store.finishTurn(token);
          store.append(token, 'notice', 'Pi has queued input in Kitty. Stop this turn on the computer.');
        } else ctx.abort();
        return;
      }
      if (!idle || pending || ctx.hasPendingMessages?.()) return;
      // Wait in the durable inbox, not Pi's follow-up queue: selection can change while busy.
      const reply = store.take(token);
      // Keep the references in the text echoed to the phone and send each image to Pi as native content.
      if (reply) submit(reply.images.length ? [{ type: 'text', text: reply.body }, ...reply.images.map(({ mime, bytes }) => ({
        type: 'image' as const, mimeType: mime, data: Buffer.from(bytes).toString('base64'),
      }))] : reply.body, ctx);
    });
  }

  pi.on('agent_start', () => withLink(({ store, token }) => {
    pending = 0;
    store.startTurn(token);
  }));
  pi.on('agent_end', () => withLink(({ store, token }) => {
    store.finishTurn(token);
    tools.clear(); running.clear();
  }));
  // Only publish names already visible in the transcript, never arguments or nested tool calls.
  pi.on('tool_execution_start', event => withLink(({ store, token }) => {
    const name = tools.get(event.toolCallId);
    if (!name || event.parentToolCallId) return;
    running.set(event.toolCallId, name);
    store.activity(token, name);
  }));
  pi.on('tool_execution_end', event => withLink(({ store, token }) => {
    if (running.delete(event.toolCallId)) store.activity(token, [...running.values()].at(-1) ?? '');
  }));
  pi.on('message_update', event => withLink(l => {
    if (event.message.role !== 'assistant' || event.assistantMessageEvent.type !== 'text_delta') return;
    draft = (draft + cleanMarkdown(event.assistantMessageEvent.delta)).slice(-16384);
    if (Date.now() - lastWrite < 300) return;
    lastWrite = Date.now();
    if (!l.store.beat(l.token, 'working', draft)) stop();
  }));
  pi.on('message_end', ({ message }) => withLink(({ store, token }) => {
    if (message.role === 'user') {
      // Local follow-ups can start another prompt inside the same agent_start / agent_end pair.
      store.append(token, 'you', plain(message.content));
      store.startTurn(token);
    }
    if (message.role === 'assistant') {
      draft = '';
      if (!store.beat(token, 'working', '')) { stop(); return; }
      store.append(token, 'pi', plain(message.content));
      if (message.stopReason === 'aborted') store.append(token, 'notice', 'Run interrupted.');
      if (message.stopReason === 'error') store.append(token, 'error', 'Pi reported an error. Check Kitty.');
      for (const part of message.content) if (part.type === 'toolCall') {
        const path = part.arguments?.path;
        const summary = typeof path === 'string' ? ' ' + path.split('/').at(-1) : '';
        tools.set(part.id, cleanMarkdown(part.name + summary).slice(0, 180));
      }
    }
    if (message.role === 'toolResult') {
      const name = tools.get(message.toolCallId) ?? cleanMarkdown(message.toolName);
      tools.delete(message.toolCallId);
      const result = plain(message.content);
      store.append(token, 'tool', (message.isError ? 'Failed: ' : '') + name,
        result.length > 2000 ? result.slice(0, 2000) + '\n… (preview)' : result, message.durationMs);
    }
  }));

  return {
    stop, check,
    async start(database: string, task: number, revision: string, token: string, ctx: ExtensionContext, current: () => boolean) {
      const store = await LiveStore.open(database);
      try {
        if (!current() || link || !ctx.isIdle()) throw new Error('Stale live launch');
        const prompt = store.claim(token, task, revision, ctx.sessionManager.getSessionId());
        if (!prompt) throw new Error('No pending live task');
        link = { store, token, ctx, current };
        timer = setInterval(tick, 1000); timer.unref();
        ctx.ui.notify('Live task: the paired phone can see this conversation, send prompts and stop active turns.', 'info');
        withLink(() => submit(prompt, ctx));
      } catch (error) {
        if (link?.store === store) stop(); else store.close();
        throw error;
      }
    },
  };
}
