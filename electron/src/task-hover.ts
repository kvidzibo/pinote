/** What hovering over a task shows: its title and the list right under it, or the whole text without two items in a row there. */
export function taskHover(text: string): string {
  const [title, ...lines] = text.split('\n'), list = lines.join('\n').trim().split(/\n(?=\s*\n|#{1,6}\s)/)[0]!;
  return /^(?:[-*+]|\d+[.)])\s.*\n(?:[-*+]|\d+[.)])\s/s.test(list) ? `${title}\n${list}` : text;
}
