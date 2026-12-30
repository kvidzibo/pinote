/** What hovering over a task shows: its title and the list right under it, or the whole text without such a list. */
export function taskHover(text: string): string {
  const [title, ...lines] = text.split('\n'), list = lines.join('\n').trim().split(/\n\s*\n/)[0]!;
  return /^(?:[-*+]|\d+[.)])\s/.test(list) ? `${title}\n${list}` : text;
}
