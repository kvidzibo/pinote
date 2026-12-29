// A fenced block, up to the end of the text when unclosed.
const FENCED = /^ {0,3}(`{3,}|~{3,}).*\r?\n(?:[\s\S]*?^ {0,3}\1[`~]*[ \t]*\r?$|[\s\S]*)/gm;

/** Commands on their own line start that `after` has and `before` lacks, outside fenced code, repeats included, in text order. */
export function addedCommands(before: string, after: string): string[] {
  const names = (text: string) => Array.from(text.replace(FENCED, '').matchAll(/^\/([^\s/]+)(?=\s|$)/gm), match => match[1]);
  const old = names(before);
  return names(after).filter(name => {
    const index = old.indexOf(name);
    if (index >= 0) old.splice(index, 1);
    return index < 0;
  });
}
