// View contract between the task engine and the terminal UI.
import { z } from 'zod';

export const UI_CONTEXT = 'native-ui/context';
export const UI_FEATURES = 'native-ui/features';
const text = z.string().max(20_000);
const scalar = z.union([text, z.number().finite(), z.boolean(), z.null()]);
export const StateSchema = z.record(z.string(), z.unknown()).refine((state) => JSON.stringify(state).length <= 8192, 'UI state exceeds 8 KiB');
const control = z.object({
  id: z.string().min(1).max(256), label: text, icon: z.string().max(8).optional(), description: text.optional(),
  kind: z.enum(['action', 'text', 'number', 'toggle', 'select']),
  value: scalar.optional(), multiline: z.boolean().optional(),
  options: z.array(z.object({ label: text, value: scalar })).max(256).optional(),
  confirm: text.optional(), revision: z.string().min(1).max(256).optional(),
}).strict();
export const ViewSchema = z.object({
  version: z.literal(1), title: text, revision: z.string().min(1).max(256),
  state: StateSchema, reviewing: z.literal(true).optional(), body: text.optional(), retainOnNew: z.boolean().optional(),
  prStatus: z.enum(['failing', 'pending', 'passing', 'merged', 'unknown', 'closed']).optional(),
  controls: z.array(control).max(256),
  watcherDiagnostics: z.object({ logPath: z.string().min(1).max(4096), failures: z.array(z.object({
    watcherId: z.string().min(1).max(256), name: z.string().max(256), fields: z.array(z.string().max(128)).max(8), moreFields: z.number().int().nonnegative(),
  }).strict()).max(32) }).strict().optional(),
  fieldNotifications: z.array(z.object({ id: z.string().uuid(), receiptIds: z.array(z.string().uuid()).min(1).max(64).optional(), taskId: z.number().int().positive().safe(), field: z.string().min(1).max(128), message: z.string().min(1).max(1000), triggerWorker: z.literal(true).optional() }).strict().superRefine((notice, ctx) => {
    if (notice.receiptIds && (new Set(notice.receiptIds).size !== notice.receiptIds.length || !notice.receiptIds.includes(notice.id))) {
      ctx.addIssue({ code: 'custom', message: 'Receipt IDs must be unique and include the notice ID' });
    }
  })).max(64).optional(),
  footer: z.array(z.object({ text, compact: text.optional(), managed: text.optional(), openApp: z.literal(true).optional(), url: z.string().max(2048).optional(), action: z.string().min(1).max(256).optional(), secondaryAction: z.string().min(1).max(256).optional(), doubleAction: z.string().min(1).max(256).optional(), style: z.object({ italic: z.boolean().optional(), strikethrough: z.boolean().optional(), strikeFrom: z.number().int().nonnegative().optional(), color: z.enum(['accent', 'muted', 'text', 'warning', 'error', 'success']).optional() }).strict().optional(), width: z.number().int().min(3).max(1000).optional() }).strict()).max(128).optional(),
}).strict().superRefine((view, ctx) => {
  if (new Set(view.controls.map((c) => c.id)).size !== view.controls.length) ctx.addIssue({ code: 'custom', message: 'Duplicate control IDs' });
  for (const item of view.footer ?? []) {
    if (item.openApp && (item.url !== undefined || item.action || item.secondaryAction || item.doubleAction)) {
      ctx.addIssue({ code: 'custom', message: 'App launchers cannot also contain URLs or actions' });
    }
    if (item.secondaryAction && (!item.action || !view.controls.some((c) => c.id === item.secondaryAction && c.kind === 'action'))) {
      ctx.addIssue({ code: 'custom', message: 'Secondary footer actions require a primary action and an action control' });
    }
    if (item.doubleAction && (item.url !== undefined || !view.controls.some((c) => c.id === item.doubleAction && c.kind === 'action'))) {
      ctx.addIssue({ code: 'custom', message: 'Double footer actions must reference an action control and cannot have a URL' });
    }
    if (item.action && (item.url !== undefined || !view.controls.some((c) => c.id === item.action && c.kind === 'action'))) {
      ctx.addIssue({ code: 'custom', message: 'Footer actions must reference an action control and cannot have a URL' });
    }
  }
});
export const ActionResultSchema = z.object({ view: ViewSchema, draft: text.optional(), preview: text.optional() });
export type NativeView = z.infer<typeof ViewSchema>;
export type NativeControl = z.infer<typeof control>;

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
/** Make significant whitespace and controls explicit in operator disclosures. */
export const literal = (value: unknown) => (JSON.stringify(value) ?? '(unset)')
  .replace(/[^\x21-\x7e]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);

// Editors render their contents literally; do not silently alter editable data.
export function editorText(text: string): string {
  if (/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(text)) throw new Error('Unsupported terminal controls in editor text');
  return text;
}
/** Strike visible text from an offset, leaving the separator, field label and outer spaces plain. */
export function strikeText(text: string, style: { strikethrough?: boolean; strikeFrom?: number }, strike: (text: string) => string): string {
  if (!style.strikethrough) return text;
  const from = style.strikeFrom ?? 0;
  const cut = text.indexOf('\x1b'); // Clipping appends terminal codes; never split them.
  if (cut >= 0 && cut <= from) return text;
  return text.slice(0, from) + text.slice(from).replace(/\S(?:.*\S)?/, (part) => strike(part));
}
export function footerText(view: NativeView, clip: (text: string, width: number) => string = (text) => text, styleText: (text: string, style: NonNullable<NonNullable<NativeView['footer']>[number]['style']>) => string = (text) => text): string {
  return (view.footer ?? []).map(({ text, url, style, width }) => {
    const clipped = clip(clean(text).replace(/\n/g, ' '), width ?? 60);
    const label = style ? styleText(clipped, style) : clipped;
    if (!url || /[\s\u0000-\u001f\u007f-\u009f]/u.test(url)) return label;
    try {
      const target = new URL(url);
      if (!['https:', 'http:'].includes(target.protocol) || target.username || target.password) return label;
      return `\x1b]8;;${target.href}\x1b\\${label}\x1b]8;;\x1b\\`;
    } catch { return label; }
  }).join('');
}
