import { launchDescription } from './extension/task-images.ts';
import type { TaskAdditions } from './footer-config.ts';

const matching = (description: string, rules: TaskAdditions[]) => {
  const title = description.split('\n', 1)[0].trimEnd();
  return rules.filter(({ endings }) => endings.some(ending => title.endsWith(ending)));
};
const texts = (rules: TaskAdditions[], key: 'prepend' | 'append') => [...new Set(rules.map(rule => rule[key]).filter(Boolean))];
const longest = (found: string[]) => found.sort((a, b) => b.length - a.length)[0];
/** The heading marker, which of `prepends` already start the title, and the text after both. */
function splitTitle(body: string, prepends: string[]) {
  const marker = /^ {0,3}#{1,6}[ \t]+/.exec(body)?.[0] ?? '', rest = body.slice(marker.length), all = prepends.join(' ');
  if (body.startsWith(all) || rest.startsWith(all)) return { marker, found: prepends, rest };
  const strip = (text: string) => {
    const found: string[] = [];
    for (let next; (next = longest(prepends.filter(prepend => !found.includes(prepend) && text.startsWith(`${prepend} `))));) {
      found.push(next); text = text.slice(next.length + 1);
    }
    return { found, rest: text };
  };
  // A prepended text can itself start with a heading marker.
  const whole = strip(body);
  return whole.found.length ? { marker: '', ...whole } : { marker, ...strip(rest) };
}
const hasBlock = (body: string, block: string) => `\n${body}\n`.includes(`\n${block}\n`);
/** The task's text with the additions of every rule whose ending its title has, in rule order. Text already there is not repeated.
 * A possible last-line command (starting with `commandPrefix`) and previews appended by the CLI stay last. */
export function addToTask(text: string, rules: TaskAdditions[], commandPrefix?: string): string {
  const description = launchDescription(text), matched = matching(description, rules), prepends = texts(matched, 'prepend');
  let body = description;
  if (prepends.length) {
    // On the title line, so that the task keeps its title.
    const { marker, found, rest } = splitTitle(body, prepends);
    if (found.length < prepends.length) body = `${marker}${prepends.join(' ')} ${rest}`;
  }
  for (const append of texts(matched, 'append')) if (!hasBlock(body, append)) {
    const last = body.lastIndexOf('\n');
    body = commandPrefix && last >= 0 && body.startsWith(commandPrefix, last + 1)
      ? `${body.slice(0, last).trimEnd()}\n\n${append}${body.slice(last)}` : `${body.trimEnd()}\n\n${append}`;
  }
  return body === description ? text : body + text.slice(description.length);
}
/** The additions that `text` still lacks. */
export function missingAdditions(text: string, rules: TaskAdditions[]): string[] {
  const body = launchDescription(text), matched = matching(body, rules), prepends = texts(matched, 'prepend');
  const { found } = splitTitle(body, prepends);
  return [...prepends.filter(prepend => !found.includes(prepend)), ...texts(matched, 'append').filter(append => !hasBlock(body, append))];
}

/** The description without the texts addToTask appended, so a restarted task still starts the same way. */
export function withoutAppended(description: string, rules: TaskAdditions[], commandPrefix?: string): string {
  const appends = texts(matching(description, rules), 'append');
  const last = description.lastIndexOf('\n'), command = commandPrefix && last >= 0 && description.startsWith(commandPrefix, last + 1) ? description.slice(last) : '';
  const strip = (body: string) => {
    // Texts can overlap: try every one that ends where another began, each once, and keep the shortest rest.
    const ends = new Map<number, string[]>([[body.length, []]]);
    for (const [end, used] of ends) for (const append of appends) {
      const added = `\n\n${append}`, start = end - added.length;
      if (start >= 0 && !used.includes(append) && !ends.has(start) && body.startsWith(added, start)) ends.set(start, [...used, append]);
    }
    return body.slice(0, Math.min(...ends.keys()));
  };
  const whole = strip(description);
  return whole !== description || !command ? whole : strip(description.slice(0, last)) + command;
}
