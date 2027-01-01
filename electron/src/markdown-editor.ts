import { Compartment, EditorSelection, EditorState, RangeSetBuilder, StateEffect, StateField, Transaction, type ChangeDesc, type Text, type TransactionSpec } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, WidgetType, keymap, placeholder, type DecorationSet } from '@codemirror/view';
import { IMAGE_REF, imageElement, imageHashes } from './image-refs';
import { defaultKeymap, history, historyKeymap, isolateHistory } from '@codemirror/commands';
import { acceptCompletion, autocompletion, closeCompletion, completionStatus, moveCompletionSelection, startCompletion, type Completion, type CompletionContext } from '@codemirror/autocomplete';
import { markdown } from '@codemirror/lang-markdown';
import { HighlightStyle, ensureSyntaxTree, syntaxHighlighting } from '@codemirror/language';
import { tags } from '@lezer/highlight';

// Only explicit editing commands transform source; loading, paste and copy never do.
function sourceBulletIndent(view: EditorView, backspace: boolean): boolean {
  if (view.composing || view.state.readOnly) return false;
  const { state } = view;
  const range = state.selection.main;
  if (!range.empty || state.selection.ranges.length !== 1) return false;
  const line = state.doc.lineAt(range.from);
  const bullet = /^([ \t]*)-([ \t]+|$)/.exec(line.text);
  if (!bullet || (backspace && range.from !== line.from + bullet[0].length)) return false;
  const indent = bullet[1].replace(/\t/g, '  ');
  const removeMarker = backspace && !indent;
  const to = line.from + (removeMarker ? bullet[0].length : bullet[1].length);
  const insert = backspace ? indent.slice(0, -2) : indent + '  ';
  view.dispatch({
    changes: { from: line.from, to, insert },
    selection: EditorSelection.cursor(range.from + insert.length - (to - line.from)),
    scrollIntoView: true, userEvent: backspace ? 'delete.backward' : 'input.indent',
    annotations: isolateHistory.of('full'),
  });
  return true;
}

function inFencedCode(state: EditorState, pos: number, appendingLine = false): boolean {
  // Long documents parse incrementally; an unknown position counts as code.
  const tree = ensureSyntaxTree(state, pos, 100);
  if (!tree) return true;
  const cursor = tree.cursorAt(pos, -1);
  do {
    if (cursor.name !== 'FencedCode') continue;
    if (!appendingLine) return true;
    // At EOF a new line is outside the fence only if there's a second CodeMark.
    const end = cursor.node.lastChild;
    return end?.name !== 'CodeMark' || end.from === cursor.from;
  } while (cursor.parent());
  return false;
}

const HEADING = /^( {0,3})(#{1,6})(?:[ \t]+|$)/;
/**
 * `#` at a line's start or before its bullet makes the line a heading at the level of the heading above (`##` without
 * one); in a heading's marker it adds a level. Backspace after the marker removes a level, then the marker.
 * The first line is the title: only it takes a single `#`, typed as plain text.
 */
function sourceHeading(view: EditorView, backspace: boolean): boolean {
  if (view.composing || view.state.readOnly) return false;
  const { state } = view, range = state.selection.main;
  if (!range.empty || state.selection.ranges.length !== 1) return false;
  const line = state.doc.lineAt(range.from), at = range.from - line.from;
  // The line's end is inside the code block on its fence lines too.
  if (line.number === 1 || inFencedCode(state, line.to)) return false;
  const heading = HEADING.exec(line.text);
  let from = line.from, to = from, insert = '', cursor: number;
  if (heading) {
    const level = heading[2].length, end = heading[0].length;
    if (backspace ? at !== end || level < 2 : at > end || (at > 0 && at < heading[1].length)) return false;
    if (!backspace && level === 6) return true;
    from += heading[1].length;
    if (!backspace) { insert = '#'; cursor = range.from + 1; }
    else if (level > 2) { to = from + 1; cursor = range.from - 1; }
    else { to = line.from + end; cursor = from; }
  } else {
    const bullet = /^([ \t]*)(?:-(?:[ \t]+|$))?/.exec(line.text)!;
    // Text that already starts with `#` is typed as it is.
    // An empty bullet converts wherever the caret is; a bullet with text only before its marker.
    const limit = bullet[0].length === bullet[1].length ? 0 : bullet[0].length === line.length ? line.length : bullet[1].length;
    if (backspace || at > limit || line.text[bullet[1].length] === '#') return false;
    let level = 2;
    for (let n = line.number - 1; n > 0; n--) {
      const above = state.doc.line(n), found = HEADING.exec(above.text)?.[2].length ?? 0;
      if (found > 1 && !inFencedCode(state, above.to)) { level = found; break; }
    }
    to = from + bullet[0].length; insert = '#'.repeat(level) + ' '; cursor = from + insert.length;
  }
  view.dispatch({
    changes: { from, to, insert }, selection: EditorSelection.cursor(cursor),
    scrollIntoView: true, userEvent: backspace ? 'delete.backward' : 'input.type',
    annotations: isolateHistory.of('full'),
  });
  return true;
}

/** Tab anywhere on a heading line below the title adds a level, up to six. Only a parsed heading counts, not one in code or HTML. */
function sourceHeadingDeeper(view: EditorView): boolean {
  if (view.composing || view.state.readOnly) return false;
  const { state } = view, range = state.selection.main;
  if (!range.empty || state.selection.ranges.length !== 1) return false;
  const line = state.doc.lineAt(range.from), tree = line.number > 1 && ensureSyntaxTree(state, line.to, 100);
  if (!tree) return false;
  // The parser also finds a heading after a quote or list marker.
  let marker = -1, level = 0;
  tree.iterate({ from: line.from, to: line.to, enter: node => {
    const found = /^ATXHeading(\d)$/.exec(node.name);
    if (found) { marker = node.from; level = Number(found[1]); }
    return !found;
  } });
  if (marker < 0) return false;
  // Inserted before the marker, so a caret at its start stays there and any other follows its text.
  if (level < 6) view.dispatch({
    changes: { from: marker, insert: '#' },
    scrollIntoView: true, userEvent: 'input.indent', annotations: isolateHistory.of('full'),
  });
  return true;
}

type PromptUsage = (name: string, hint?: string) => HTMLElement;
type PromptOption = Completion & { usage?: PromptUsage };

// Arguments by command name, shared by the editors; unset until first needed.
let hints: Map<string, string> | undefined, hintsLoading = false;
const hintsLoaded = StateEffect.define<null>();
async function loadPrompts() {
  const prompts = await window.pinote.piPrompts().catch(() => []);
  hints = new Map(prompts.map(({ name, hint }) => [name, hint]));
  return prompts;
}

class ArgumentHint extends WidgetType {
  constructor(readonly text: string) { super(); }
  eq(other: ArgumentHint) { return other.text === this.text; }
  toDOM() {
    const hint = document.createElement('span'); hint.className = 'argument-hint'; hint.textContent = this.text;
    hint.setAttribute('aria-hidden', 'true'); return hint;
  }
  ignoreEvent() { return false; }
}

// Shows a command's arguments after the caret until one is typed. Never part of the text.
const argumentHint = ViewPlugin.fromClass(class {
  hint: DecorationSet = Decoration.none;
  constructor(view: EditorView) { this.update({ view }); }
  update({ view }: { view: EditorView }) {
    this.hint = Decoration.none;
    const { state } = view, { main } = state.selection, line = state.doc.lineAt(main.head);
    const command = /^\/([^\s/]+)([ \t]*)$/.exec(line.text);
    if (!command || !main.empty || main.head !== line.to || state.readOnly || view.composing || !view.hasFocus
        || completionStatus(state) || inFencedCode(state, line.to)) return;
    if (!hints) {
      if (!hintsLoading) { hintsLoading = true; void loadPrompts().then(() => view.dispatch({ effects: hintsLoaded.of(null) })); }
      return;
    }
    const hint = hints.get(command[1]!);
    if (hint) this.hint = Decoration.set(Decoration.widget({ widget: new ArgumentHint(command[2] ? hint : ' ' + hint), side: 1 }).range(line.to));
  }
}, { decorations: plugin => plugin.hint });

// Pi command names start in column one. Never replace a suffix, path or argument.
async function promptCompletions({ state, pos, view }: CompletionContext, loadUsage?: () => PromptUsage) {
  if (state.readOnly || view?.composing || state.selection.ranges.length !== 1 || !state.selection.main.empty) return null;
  const line = state.doc.lineAt(pos);
  if (!/^\/[^\s/]*$/.test(state.sliceDoc(line.from, pos)) || (pos < line.to && !/\s/.test(line.text[pos - line.from]))
      || inFencedCode(state, line.to)) return null;
  const [prompts, history] = await Promise.all([loadPrompts(), window.pinote.promptHistory().catch(() => [])]);
  if (!view?.hasFocus || !prompts.length) return null;
  // The list is independent of the prefix. Strict filtering closes it immediately
  // on a space or another slash, instead of waiting for another lookup.
  // Last used first, then the rest by name.
  const rank = new Map(history.map((name, index) => [name, index]));
  const usage = loadUsage?.();
  const options: PromptOption[] = prompts.map(({ name, hint }) => ({ usage, label: '/' + name, detail: hint || undefined, sortText: String(rank.get(name) ?? 999).padStart(3, '0') + name }));
  return { from: line.from, options, validFor: () => true };
}

// Indentation and Markdown markers before the first character of a command.
const COMMAND_PREFIX = /^[ \t]*(?:>[ \t]*|(?:#{1,6}|[-*+]|\d{1,9}[.)]|\[[ xX]\])(?:[ \t]+|$))*/;

function sourceMarker(view: EditorView, text: '-' | '/', slashOnLastLine: boolean): boolean {
  if (view.composing || view.state.readOnly) return false;
  const { state } = view, range = state.selection.main;
  if (!range.empty || state.selection.ranges.length !== 1) return false;
  const line = state.doc.lineAt(range.from);
  if (line.number === 1) return false;
  let from = line.from, to = line.to, insert = text === '/' ? '/' : '- ';
  if (text === '/' && slashOnLastLine) {
    // Further slashes in a command (e.g. /review src/main.ts) or URL are literal.
    const before = state.sliceDoc(line.from, range.from);
    if (before.startsWith('/') || /\bhttps?:\S*$/i.test(before)) return false;
    const last = state.doc.line(state.doc.lines);
    if (inFencedCode(state, last.to, true)) return false;
    const reuse = /^(?:-|#{1,6})?$/.test(last.text.trim());
    from = reuse ? last.from : last.to;
    to = last.to;
    if (!reuse) insert = '\n/';
  } else if (text === '/') {
    to = line.from + COMMAND_PREFIX.exec(line.text)![0].length;
    if (to === line.from || range.from > to) return false;
  } else if (HEADING.exec(line.text)?.[0].length !== line.length) return false;
  if (inFencedCode(state, line.to)) return false;
  view.dispatch({
    changes: { from, to, insert }, selection: EditorSelection.cursor(from + insert.length),
    scrollIntoView: true, userEvent: 'input.type', annotations: isolateHistory.of('full'),
  });
  return true;
}

export function sourceNewline(view: EditorView): boolean {
  if (view.composing) return false;
  if (view.state.readOnly) return true;
  const { state } = view;
  const changes = state.changeByRange(range => {
    const line = state.doc.lineAt(range.from);
    const prefix = state.sliceDoc(line.from, range.from);
    const bullet = /^([ \t]*)-([ \t]+|$)/.exec(prefix);
    const end = state.doc.lineAt(range.to);
    const tailBlank = !state.sliceDoc(range.to, end.to).trim();
    if (bullet && !prefix.slice(bullet[0].length).trim() && tailBlank && end.number === line.number) {
      // An empty nested bullet steps out one level; only a top-level one ends the list.
      const indent = bullet[1].replace(/\t/g, '  ');
      const insert = indent ? indent.slice(0, -2) + '- ' : '';
      return { changes: { from: line.from, to: line.to, insert }, range: EditorSelection.cursor(line.from + insert.length) };
    }
    const plain = !/^\s*(?:#{1,6}(?:\s|$)|[>*+-](?:\s|$)|\d+[.)]\s|`{3,}|~{3,})/.test(prefix);
    const promote = state.selection.ranges.length === 1 && state.doc.lines === 1 && !!prefix.trim() && plain;
    const heading = /^ {0,3}#{1,6}[ \t]+/.test(prefix);
    // A line ending with ":" opens a list: nested under a bullet, at the same indent under plain text.
    const text = prefix.trimEnd();
    const colon = text.endsWith(':') && tailBlank && !inFencedCode(state, range.from);
    const insert = '\n' + (promote || heading ? '- ' : bullet ? bullet[1] + (colon ? '  - ' : '- ')
      : colon && plain ? /^[ \t]*/.exec(prefix)![0] + '- ' : '');
    const from = colon ? line.from + text.length : range.from;
    return {
      changes: [...(promote ? [{ from: 0, insert: '# ' }] : []), { from, to: colon ? end.to : range.to, insert }],
      range: EditorSelection.cursor(from + insert.length + (promote ? 2 : 0)),
    };
  });
  view.dispatch({ ...changes, scrollIntoView: true, userEvent: 'input.type', annotations: isolateHistory.of('full') });
  return true;
}

// An image reference shows as its picture and behaves as one character: Backspace deletes all of it.
class ImageWidget extends WidgetType {
  constructor(readonly hash: string, readonly alt: string) { super(); }
  eq(other: ImageWidget): boolean { return other.hash === this.hash && other.alt === this.alt; }
  toDOM(view: EditorView): HTMLElement {
    const image = imageElement(`images/${this.hash}`, this.alt || 'image', 'cm-image');
    // Loaded pictures change line heights: keep the cursor in view, as after typing.
    image.querySelector('img')!.addEventListener('load', () => { if (view.hasFocus) view.dispatch({ effects: EditorView.scrollIntoView(view.state.selection.main.head) }); else view.requestMeasure(); }, { once: true });
    return image;
  }
}
function imageDecorations(doc: Text): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  for (const match of doc.toString().matchAll(IMAGE_REF)) builder.add(match.index, match.index + match[0].length, Decoration.replace({ widget: new ImageWidget(match[2], match[1]) }));
  return builder.finish();
}
const images = StateField.define<DecorationSet>({
  create: state => imageDecorations(state.doc),
  update: (value, tr) => tr.docChanged ? imageDecorations(tr.state.doc) : value,
  provide: field => [EditorView.decorations.from(field), EditorView.atomicRanges.of(view => view.state.field(field))],
});
// An empty list item: only a bullet or task marker.
const EMPTY_ITEM = /^[ \t]*[-*+](?:[ \t]+\[[ xX]\])?[ \t]*$/;
// A range an image replaces; `item` when the paste was made in an empty list item ending at `to`.
type Range = { from: number; to: number; item?: boolean };
/** A document that can change: the editor, or a text taken out of it. */
type Doc = { readonly state: EditorState; dispatch(spec: TransactionSpec): void };
/** A text taken out of the editor. It still gets its pictures, until `settled`; `lostImage` is as in the editor. */
export type TakenText = { readonly text: string; readonly lostImage: number; readonly settled: Promise<unknown> };
/** Keeps the ranges that wait for an image in place while the text around them changes. */
function moveTargets(targets: Iterable<Range>, changes: ChangeDesc): void {
  for (const target of targets) {
    let replaced = false;
    changes.iterChangedRanges((from, to) => { if (from < target.to && to > target.from) replaced = true; });
    // Text typed over a pending paste's selection stays; the image then goes after it.
    target.from = changes.mapPos(replaced ? target.to : target.from, 1);
    target.to = replaced ? target.from : Math.max(target.from, changes.mapPos(target.to, -1));
  }
}
/** Inserts an image reference on its own line in place of a range; returns the range the next image replaces. */
function insertImage(view: Doc, ref: string, { from, to, item }: Range): Range {
  const { state } = view, main = state.selection.main, start = state.doc.lineAt(to).from, marker = state.sliceDoc(start, to);
  // An empty list item gives its line to the image and continues below it, before anything typed since.
  if (item && EMPTY_ITEM.test(marker)) {
    from = start;
    const insert = `${ref}\n${marker.trimEnd().replace(/\[[xX]\]$/, '[ ]')} `, end = from + insert.length;
    const follow = main.empty && main.from >= from && main.from <= to;
    view.dispatch({ changes: { from, to, insert }, ...(follow ? { selection: { anchor: end } } : {}), scrollIntoView: follow, userEvent: 'input.paste' });
    return { from: from + ref.length + 1, to: end, item };
  }
  // An item edited meanwhile keeps its text.
  if (item) from = to;
  const before = state.sliceDoc(state.doc.lineAt(from).from, from).trim() ? '\n' : '';
  const after = state.sliceDoc(to, state.doc.lineAt(to).to).trim() ? '\n' : '';
  const end = from + before.length + ref.length;
  // The cursor follows the image unless it moved elsewhere while the image was stored.
  const follow = main.from === from && main.to === to;
  view.dispatch({ changes: { from, to, insert: before + ref + after }, ...(follow ? { selection: { anchor: end } } : {}), scrollIntoView: follow, userEvent: 'input.paste' });
  return { from: end, to: end };
}

const style = HighlightStyle.define([
  { tag: tags.heading, class: 'source-heading' },
  { tag: tags.strong, class: 'source-strong' },
  { tag: tags.emphasis, class: 'source-emphasis' },
  { tag: [tags.monospace, tags.processingInstruction], class: 'source-code' },
]);

export class MarkdownEditor {
  readonly view: EditorView;
  private mode = new Compartment();
  private settingText = false;
  // Images this editor has shown since the last release; undo can still bring them back.
  private images = new Set<string>();
  // Pastes still being stored, and the ranges they will replace (mapped through later edits).
  private pasting = new Set<Promise<void>>();
  private targets = new Set<Range>();
  // Ranges that went with a text taken out.
  private taken = new Map<Range, Doc & { lost: Map<string, number> }>();
  // Images that could not be stored, by type and size, with the number of that failure. A text taken out takes its own along.
  private lost = new Map<string, number>();
  private losses = 0;
  /** The number of the last failure to store an image; 0 once each one was pasted again or the text was cleared. */
  get lostImage(): number { return Math.max(0, ...this.lost.values()); }
  /** Read-only for typing only: images pasted before still arrive (a Save waiting for them). */
  acceptImages = false;
  constructor(parent: HTMLElement, text: string, label: string, composer: boolean, changed: () => void, submit: () => void,
    slashOnLastLine: () => boolean, storeImage?: (file: File) => Promise<string | null>, loadUsage?: () => PromptUsage) {
    for (const hash of imageHashes(text)) this.images.add(hash);
    // Pasted or dropped images (without text) are stored, then referenced at the selection.
    const paste = (view: EditorView, data: DataTransfer | null, event: Event) => {
      const files = Array.from(data?.files ?? []).filter(file => file.type.startsWith('image/'));
      if (!storeImage || !files.length || data!.getData('text/plain').trim()) return false;
      event.preventDefault();
      if (view.state.readOnly) return true;
      const main = view.state.selection.main, line = view.state.doc.lineAt(main.from);
      // A cursor in an empty list item stands for the whole item.
      const target: Range = main.empty && EMPTY_ITEM.test(line.text) ? { from: line.from, to: line.to, item: true } : { from: main.from, to: main.to };
      this.targets.add(target);
      // Every file of the paste is accepted now; insertion keeps their order.
      const stored = files.map(file => storeImage(file));
      const work: Promise<void> = (async () => {
        for (const [index, pending] of stored.entries()) {
          const ref = await pending, file = `${files[index].type}:${files[index].size}`;
          const taken = this.taken.get(target), lost = taken?.lost ?? this.lost;
          if (ref) lost.delete(file); else lost.set(file, ++this.losses);
          if (taken) { if (ref) Object.assign(target, insertImage(taken, ref, target)); }
          else if (ref && !this.destroyed && (!view.state.readOnly || this.acceptImages)) Object.assign(target, insertImage(view, ref, target));
        }
      })().finally(() => { this.targets.delete(target); this.taken.delete(target); this.pasting.delete(work); });
      this.pasting.add(work);
      return true;
    };
    this.view = new EditorView({ parent, state: EditorState.create({ doc: text, extensions: [
      this.mode.of(EditorState.readOnly.of(false)), history(), markdown({ addKeymap: false, pasteURLAsLink: false }), syntaxHighlighting(style), images,
      EditorView.domEventHandlers({
        // A keymap stopPropagation flag would also swallow Escape for ordinary selections.
        keydown: (event, view) => {
          if (event.key !== 'Escape' || completionStatus(view.state) !== 'active') return false;
          event.stopPropagation();
          return closeCompletion(view);
        },
        paste: (event, view) => paste(view, event.clipboardData, event),
        drop: (event, view) => {
          const at = view.posAtCoords(event);
          if (at !== null && storeImage && Array.from(event.dataTransfer?.files ?? []).some(file => file.type.startsWith('image/'))) view.dispatch({ selection: { anchor: at } });
          return paste(view, event.dataTransfer, event);
        },
      }),
      EditorView.inputHandler.of((view, from, to, text) => from === to && from === view.state.selection.main.from
        && (text === '#' ? sourceHeading(view, false) : (text === '-' || text === '/') && sourceMarker(view, text, slashOnLastLine()))),
      EditorView.lineWrapping,
      EditorView.cspNonce.of(document.querySelector<HTMLMetaElement>('meta[name=style-nonce]')?.content ?? ''),
      EditorView.contentAttributes.of({ 'aria-label': label, 'aria-multiline': 'true', spellcheck: 'false', tabindex: '0' }),
      ...(composer ? [placeholder(label)] : []),
      autocompletion({
        override: [context => promptCompletions(context, loadUsage)], defaultKeymap: false, icons: false, filterStrict: true, interactionDelay: 0,
        // After the arguments (80), so it is also read out after them.
        addToOptions: [{ position: 90, render: ({ label, detail, usage }: PromptOption) => usage?.(label.slice(1), detail) ?? null }],
      }),
      argumentHint,
      keymap.of([
        { key: 'ArrowDown', run: moveCompletionSelection(true) },
        { key: 'ArrowUp', run: moveCompletionSelection(false) },
        { key: 'Tab', run: acceptCompletion },
        { key: 'Enter', run: view => composer && !view.composing && acceptCompletion(view) },
        { key: composer ? 'Enter' : 'Ctrl-Enter', run: view => { if (view.composing) return false; submit(); return true; } },
        { key: 'Enter', run: sourceNewline }, { key: 'Shift-Enter', run: sourceNewline },
        { key: 'Tab', run: view => sourceBulletIndent(view, false) || sourceHeadingDeeper(view) },
        { key: 'Backspace', run: view => sourceBulletIndent(view, true) || sourceHeading(view, true) },
        ...defaultKeymap, ...historyKeymap,
      ]),
      EditorView.updateListener.of(update => {
        if (!update.docChanged) return;
        if (!update.state.doc.length) this.lost.clear();
        moveTargets(this.targets, update.changes);
        for (const hash of imageHashes(update.state.doc.toString())) this.images.add(hash);
        if (!this.settingText) changed();
      }),
    ] }) });
  }
  get dom(): HTMLElement { return this.view.contentDOM; }
  get value(): string { return this.view.state.doc.toString(); }
  /** Takes the text for a new task. Pictures still being stored go into it, not into what is typed next. */
  take(): TakenText {
    const targets = [...this.targets]; let state = this.view.state;
    const doc = { lost: this.lost, get state() { return state; }, dispatch: (spec: TransactionSpec) => { const tr = state.update(spec); state = tr.state; moveTargets(targets, tr.changes); } };
    this.lost = new Map();
    for (const target of targets) { this.taken.set(target, doc); this.targets.delete(target); }
    // Those of earlier texts are in there too, and are waited for anyway.
    return { get text() { return state.doc.toString(); }, get lostImage() { return Math.max(0, ...doc.lost.values()); }, settled: Promise.allSettled([...this.pasting]) };
  }
  /** Resolves once pasted images have been stored and inserted (or failed). */
  async imagesSettled(): Promise<void> { while (this.pasting.size) await Promise.allSettled([...this.pasting]); }
  /** Images shown since the last release, including ones deleted from the text. */
  get imageHashes(): string[] { return [...this.images]; }
  /** Forgets deleted images so they can be pruned; true if any were deleted. */
  releaseImages(): boolean {
    const current = new Set(imageHashes(this.value)), released = [...this.images].some(hash => !current.has(hash));
    this.images = current; return released;
  }
  /** Whether a pointer event is beside or below the text and images, not on them. */
  isBlankAt({ clientX: x, clientY: y }: MouseEvent): boolean {
    if (!this.value) return true; // The placeholder is not text.
    return ![...this.dom.querySelectorAll('.cm-line')].some(line => {
      const range = document.createRange(); range.selectNodeContents(line);
      // Text boxes are shorter than their line; count the space between lines as text.
      return [...range.getClientRects()].some(box => x >= box.left && x <= box.right
        && Math.abs(y - (box.top + box.bottom) / 2) <= Math.max(box.height, this.view.defaultLineHeight) / 2);
    });
  }
  private destroyed = false;
  setText(text: string): void {
    // Loading or clearing a saved draft is not user input and must not queue an
    // autosave of the restored snapshot over newer state.
    this.settingText = true;
    try {
      this.view.dispatch({ changes: { from: 0, to: this.view.state.doc.length, insert: text }, annotations: Transaction.addToHistory.of(false) });
    } finally { this.settingText = false; }
  }
  refreshCompletions(): void {
    if (completionStatus(this.view.state) === 'active') startCompletion(this.view);
  }
  /** Whether pasted images are still being stored. */
  get imagesPending(): boolean { return this.targets.size > 0; }
  /** Puts text above the document; the caret and pending image pastes keep their places in it. */
  prepend(text: string): void {
    const { anchor, head } = this.view.state.selection.main;
    this.settingText = true;
    try {
      this.view.dispatch({ changes: { from: 0, insert: text }, selection: { anchor: anchor + text.length, head: head + text.length }, annotations: Transaction.addToHistory.of(false) });
    } finally { this.settingText = false; }
  }
  set readOnly(value: boolean) {
    if (this.dom.getAttribute('aria-readonly') === String(value)) return;
    if (value) closeCompletion(this.view);
    this.view.dispatch({ effects: this.mode.reconfigure(EditorState.readOnly.of(value)) });
    this.dom.setAttribute('aria-readonly', String(value));
  }
  destroy(): void { this.destroyed = true; this.view.destroy(); }
}

