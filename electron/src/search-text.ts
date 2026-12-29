/**
 * Lower case for searching. A dotted capital I, as one character (İ) or as two (I and U+0307), is an `i`; the second
 * makes the result shorter than the text, so `findFolded` gives the offsets in the text itself.
 */
export const folded = (text: string) => text.replace(/[Ii]\u0307|[A-HJ-Z]+|I|[^\x00-\x7f]/gu, found => {
  if (found === 'I\u0307' || found === 'i\u0307' || found === '\u0130') return 'i';
  const lower = found.toLocaleLowerCase(); // Lithuanian adds dots, which would move the offsets.
  return (lower.length === found.length ? lower : found.toLowerCase()).replace('ς', 'σ');
});
/** Where the text holds a folded search, as offsets into the text. */
export function findFolded(text: string, query: string): [start: number, end: number] | undefined {
  const at = folded(text).indexOf(query);
  if (at < 0) return;
  const original = (offset: number) => {
    for (const pair of text.matchAll(/[Ii]\u0307/g)) { if (pair.index >= offset) break; offset++; }
    return offset;
  };
  return [original(at), original(at + query.length)];
}
export type SearchLine = { text: string; links: string; search: string; heading: boolean };
/** Blocks of text as lines. A link's place is its number in `urls` between two NULs; `search` also holds its address. */
export function searchLines(blocks: { text: string; heading: boolean }[], urls: string[]): SearchLine[] {
  // Many lines can share one long address: only the first line kept holds all of it.
  const given = new Set<string>(), short = (url: string) => given.has(url) ? url.slice(0, 300) : (given.add(url), url);
  return blocks.flatMap(({ text: block, heading }) => block.split('\n').flatMap(line => {
    const links: string[] = [], text = line.replace(/\0(\d+)\0/g, (_, index: string) => { links.push(urls[Number(index)] ?? ''); return ''; }).replace(/\s+/g, ' ').trim();
    if (!text) return []; // A link without a label: its address stays for a line that shows it.
    const addresses = [...new Set(links)].map(short).join(' ');
    return [{ text, links: addresses, search: folded(text + ' ' + addresses), heading }];
  }));
}
