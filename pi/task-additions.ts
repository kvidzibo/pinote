import { launchDescription } from './extension/task-images.ts';
import type { TaskAdditions } from './footer-config.ts';

/** The task's text with the configured additions, when its title has a configured ending. Text already there is not repeated.
 * A possible last-line command (starting with `commandPrefix`) and previews appended by the CLI stay last. */
export function addToTask(text: string, { endings, prepend, append }: TaskAdditions, commandPrefix?: string): string {
  if (!prepend && !append) return text;
  const description = launchDescription(text), title = description.split('\n', 1)[0].trimEnd();
  if (!endings.some(ending => title.endsWith(ending))) return text;
  let body = description;
  if (prepend) {
    // On the title line, so that the task keeps its title.
    const marker = /^ {0,3}#{1,6}[ \t]+/.exec(body)?.[0] ?? '', rest = body.slice(marker.length);
    if (!rest.startsWith(prepend)) body = `${marker}${prepend} ${rest}`;
  }
  if (append && !`\n${body}\n`.includes(`\n${append}\n`)) {
    const last = body.lastIndexOf('\n');
    body = commandPrefix && last >= 0 && body.startsWith(commandPrefix, last + 1)
      ? `${body.slice(0, last).trimEnd()}\n\n${append}${body.slice(last)}` : `${body.trimEnd()}\n\n${append}`;
  }
  return body + text.slice(description.length);
}

/** The description as written by the user, so a restarted task still matches its ending. */
export function withoutAppended(description: string, { append }: TaskAdditions): string {
  return append && description.endsWith(`\n\n${append}`) ? description.slice(0, -append.length).trimEnd() : description;
}
