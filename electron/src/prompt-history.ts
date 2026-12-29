/** Commands on their own line start that `after` has and `before` lacks, repeats included, in text order. */
export function addedCommands(before: string, after: string): string[] {
  const names = (text: string) => Array.from(text.matchAll(/^\/([^\s/]+)(?=\s|$)/gm), match => match[1]);
  const old = names(before);
  return names(after).filter(name => {
    const index = old.indexOf(name);
    if (index >= 0) old.splice(index, 1);
    return index < 0;
  });
}
