import { launchDescription } from './extension/task-images.ts';
import type { TaskAdditions } from './footer-config.ts';

const matches = (description: string, endings: string[]) => {
  const title = description.split('\n', 1)[0].trimEnd();
  return endings.some(ending => title.endsWith(ending));
};
/** The task's text with the configured additions, when its title has a configured ending. Text already there is not repeated.
 * A possible last-line command (starting with `commandPrefix`) and previews appended by the CLI stay last;
 * a task that is only such a command stays as it is. */
export function addToTask(text: string, { endings, prepend, append }: TaskAdditions, commandPrefix?: string): string {
  if (!prepend && !append) return text;
  const description = launchDescription(text);
  if (!matches(description, endings) || commandPrefix && description.startsWith(commandPrefix) && !description.includes('\n')) return text;
  let body = description;
  if (prepend) {
    // On the title line, so that the task keeps its title.
    const marker = /^ {0,3}#{1,6}[ \t]+/.exec(body)?.[0] ?? '', rest = body.slice(marker.length);
    if (!rest.startsWith(prepend)) body = `${marker}${prepend} ${rest}`;
  }
  if (append && !`\n${body}\n`.includes(`\n${append}\n`)) {
    const last = body.lastIndexOf('\n');
    body = commandPrefix && body.startsWith(commandPrefix, last + 1)
      ? `${body.slice(0, last).trimEnd()}\n\n${append}${body.slice(last)}` : `${body.trimEnd()}\n\n${append}`;
  }
  return body + text.slice(description.length);
}

/** The description without the text addToTask appended, so a restarted task still starts the same way. */
export function withoutAppended(description: string, { endings, append }: TaskAdditions): string {
  if (!append || !matches(description, endings)) return description;
  const added = `\n\n${append}`, last = description.lastIndexOf('\n');
  if (description.endsWith(added)) return description.slice(0, -added.length);
  return description.slice(0, last).endsWith(added) ? description.slice(0, last - added.length) + description.slice(last) : description;
}
