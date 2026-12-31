// The desktop bundles this file without Pi's dependencies: import no npm packages here.
export function clean(text: string): string {
  return cleanUnbounded(text).slice(0, 20_000);
}

/** Preserve long generated preview lines while still stripping terminal controls. */
export function cleanUnbounded(text: string): string {
  return cleanMarkdown(text).replace(/\t/g, '');
}

/** Markdown indentation can include tabs; strip terminal controls before parsing. */
export function cleanMarkdown(text: string): string {
  return text.replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '');
}
