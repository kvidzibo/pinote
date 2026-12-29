/** What a Markdown export holds of a task: its text and the front matter values. */
export type ExportNote = { id: number; text: string; tag: string | null; state: string; created_at: string; updated_at: string };
const text = (value: unknown, max: number): value is string => typeof value === 'string' && value.length <= max;
export function validExportNote(value: unknown): value is ExportNote {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const note = value as Record<string, unknown>, keys = ['id', 'text', 'tag', 'state', 'created_at', 'updated_at'];
  return Object.keys(note).length === keys.length && keys.every(key => Object.hasOwn(note, key)) && Number.isSafeInteger(note.id) && (note.id as number) > 0 &&
    text(note.text, 65536) && (note.tag === null || text(note.tag, 256)) && text(note.state, 128) && text(note.created_at, 128) && text(note.updated_at, 128);
}
/** `<id>-<first line as a slug>.md`, or `<id>.md` when the first line has no letter or digit. */
export function exportFileName(note: Pick<ExportNote, 'id' | 'text'>): string {
  const line = note.text.split('\n').find(line => line.trim()) ?? '';
  const slug = Array.from(line.replace(/pinote:sha256-[0-9a-f]{64}/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-/, '')).slice(0, 40).join('').replace(/-$/, '');
  return slug ? `${note.id}-${slug}.md` : `${note.id}.md`;
}
// A plain word stays bare; anything YAML could read differently is a JSON string, which YAML accepts.
const scalar = (value: string) => /^[A-Za-z][\w-]*$/.test(value) && !/^(true|false|null|yes|no|on|off|y|n)$/i.test(value) ? value : JSON.stringify(value);
// Only the task's own times are written as YAML timestamps.
const time = (value: string) => /^\d{4}-\d\d-\d\d[T ][\d:.]+(Z|[+-]\d\d:\d\d)?$/.test(value) ? value : JSON.stringify(value);
/** The task text, unchanged, under YAML front matter; an untagged task has no `tag` line. */
export function exportMarkdown(note: ExportNote): string {
  const front = [`id: ${note.id}`, ...(note.tag === null ? [] : [`tag: ${scalar(note.tag)}`]), `state: ${scalar(note.state)}`,
    `created: ${time(note.created_at)}`, `updated: ${time(note.updated_at)}`];
  return `---\n${front.join('\n')}\n---\n\n${note.text}`;
}
const EXTENSIONS: Record<string, string> = { 'text/markdown': 'md', 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
/** The file an exported image or attached file is written to inside the assets folder. */
export const exportAssetName = (hash: string, mime: string) => `${hash.slice(0, 16)}.${EXTENSIONS[mime] ?? 'bin'}`;
/** Points each stored image and attached file at its exported file inside `folder`, beside the Markdown file; one without a file keeps its reference. */
export function linkExportedAssets(markdown: string, folder: string, files: ReadonlyMap<string, string>): string {
  const base = encodeURIComponent(folder).replace(/[()]/g, c => `%${c.charCodeAt(0).toString(16)}`);
  return markdown.replace(/pinote:sha256-([0-9a-f]{64})/g, (reference, hash: string) => files.has(hash) ? `${base}/${files.get(hash)}` : reference);
}
