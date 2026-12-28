// Replays a script instead of calling a model, so fixtures run the real Pi and Pinote offline.
import { readFileSync } from 'node:fs';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai/compat';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type { Step } from './cases.ts';

const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
export default function (pi: ExtensionAPI) {
  const steps: Step[] = JSON.parse(readFileSync(process.env.EVAL_SCRIPT ?? '/script.json', 'utf8'));
  pi.registerProvider('scripted', {
    baseUrl: 'http://scripted.invalid', apiKey: 'none', api: 'scripted-api',
    models: [{ id: 'scripted', name: 'Scripted', reasoning: true, input: ['text'], cost: zero, contextWindow: 200_000, maxTokens: 8192 }],
    streamSimple(model, { messages }) {
      const stream = createAssistantMessageEventStream();
      const step = steps[messages.filter(message => message.role === 'assistant').length] ?? { say: 'Out of steps.' };
      // The advertised commands, exactly as a model would copy them.
      const guide = JSON.stringify(messages.filter(message => message.role === 'system'));
      const cli = guide.match(/node '[^']+pinote\.mjs'(?: \/tmp\/pinote-\w+\/cli)?(?= COMMAND)/g)?.at(-1);
      const fill = (command: string) => command.replaceAll('PINOTE', cli ?? 'missing-session-cli');
      const block = 'say' in step ? { type: 'text' as const, text: step.say }
        : { type: 'toolCall' as const, id: `call_${messages.length}`, name: 'bash', arguments: { command: fill(step.run) } };
      const reason = 'say' in step ? 'stop' as const : 'toolUse' as const;
      const message = { role: 'assistant' as const, content: [block], api: model.api, provider: model.provider, model: model.id,
        usage: { ...zero, totalTokens: 0, cost: { ...zero, total: 0 } }, stopReason: reason, timestamp: Date.now() };
      stream.push({ type: 'start', partial: message });
      stream.push({ type: 'done', reason, message });
      stream.end();
      return stream;
    },
  });
}
