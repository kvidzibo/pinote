// Footer rows; clickable in fullscreen.
import type { ExtensionAPI, Theme } from '@earendil-works/pi-coding-agent';
import { truncateToWidth, visibleWidth, type Component, type TuiMouseEvent, type TuiMouseEventResult } from '@earendil-works/pi-tui';
import { clean, footerText, strikeText, type NativeView } from './protocol.ts';

type Item = NonNullable<NativeView['footer']>[number];
const PINNED_NOTE = 0x100145, NETWORK = 0x10013b; // Stable code points in fonts/icons.json.
type Row = { uri: string; view: NativeView };
/** `screenY`: the clicked terminal row. */
type Hit = Row & { item: Item; x: number; end: number; y: number; screenY?: number };
const line = (text: string) => clean(text).replace(/\n/g, ' ');

/** Fullscreen-only click regions: no action hyperlinks, pointer changes, or keyboard focus. */
export class NativeFooter implements Component {
  private hits: Hit[] = [];
  private hover?: Hit;
  private armed?: string;
  private singleClick?: ReturnType<typeof setTimeout>;
  private pending = 0;
  private queue = Promise.resolve();
  private disposed = false;
  private pinnedNote = false;

  private rows: () => Row[];
  private theme: Theme;
  private invoke: (hit: Row & { screenY?: number }, item: Item, action?: string) => Promise<boolean>;
  private repaint: () => void;
  constructor(rows: () => Row[], theme: Theme,
    invoke: (hit: Row & { screenY?: number }, item: Item, action?: string) => Promise<boolean>, repaint: () => void) {
    this.rows = rows; this.theme = theme; this.invoke = invoke; this.repaint = repaint;
  }

  /** Only use the custom launcher if the installed font actually includes it. Older versions don't. */
  async checkLauncherFont(exec: ExtensionAPI['exec']): Promise<void> {
    try {
      const result = await exec('fc-list', [`:family=Pinote Icons:charset=${PINNED_NOTE.toString(16)}`, '-f', '%{family}'], { timeout: 1500 });
      if (!this.disposed && result.code === 0 && result.stdout) {
        this.pinnedNote = true;
        this.repaint();
      }
    } catch { /* No fontconfig: keep the pushpin. */ }
  }

  private doubleKey(hit: Hit): string | undefined {
    const action = hit.item.doubleAction;
    return action ? JSON.stringify([hit.uri, action,
      hit.view.controls.find((control) => control.id === action)?.revision ?? hit.view.revision]) : undefined;
  }

  render(width: number): string[] {
    this.hits = [];
    const lines = this.rows().flatMap(({ uri, view }) => {
      const split: Item[][] = [];
      for (const item of view.footer ?? []) {
        if (item.newLine || !split.length) split.push([]);
        split.at(-1)!.push(item);
      }
      return split.flatMap((all, index) => {
        const first = index === 0;
        const compact = all.some(item => item.compact !== undefined) && visibleWidth(footerText({ ...view, footer: all }, truncateToWidth)) > width;
        const items = compact ? all.filter(item => item.compact !== '') : all;
        if (!first && !items.length) return [];
        // The field that led this line is hidden: the next one starts it, without a separator.
        if (!first && items[0] !== all[0]) items[0] = { ...items[0], text: items[0].text.replace(/^ · /, '') };
        return [{ uri, view, items, first, compact }];
      });
    });
    return lines.map(({ uri, view, items, first, compact }, y) => {
      let rendered = '', x = 0;
      for (const item of items) {
        if (x >= width) break;
        // Kitty draws the glyph over the first space. The second separates it from the title.
        const display: Item = this.pinnedNote && item.openApp
          ? { text: `${String.fromCodePoint(PINNED_NOTE)}  `, width: item.width, style: { color: 'accent' } }
          : this.pinnedNote && item.managed ? { ...item, text: `${String.fromCodePoint(NETWORK)}  ` }
          : compact && item.compact !== undefined ? { ...item, text: item.compact } : item;
        const text = footerText({ ...view, footer: [display] },
          (value, budget) => truncateToWidth(value, Math.max(0, Math.min(budget, width - x))),
          (value, style) => {
            const struck = strikeText(value, style, (part) => this.theme.strikethrough(part));
            const colored = style.color ? this.theme.fg(style.color, struck) : struck;
            return style.italic ? this.theme.italic(colored) : colored;
          });
        const end = x + visibleWidth(text);
        if (end > x && (item.openApp || item.managed || item.action || item.doubleAction)) {
          this.hits.push({ uri, view, item, x, end, y });
        }
        rendered += text;
        x = end;
      }
      const hovered = this.hits.find((hit) => hit.uri === uri && hit.uri === this.hover?.uri && hit.item === this.hover.item);
      if (first && (hovered || this.pending)) {
        const hint = this.pending ? 'Working…' : hovered?.item.managed ? `Managed · ${line(hovered.item.managed)}` : `Open ${line(view.title)}`;
        const remaining = width - x - 3;
        if (remaining >= 12) rendered += this.theme.fg('muted', ` · ${truncateToWidth(hint, remaining)}`);
      }
      return rendered;
    });
  }

  private cancelSingleClick(): void {
    clearTimeout(this.singleClick);
    this.singleClick = undefined;
    this.armed = undefined;
  }

  private dispatch(hit: Hit, action?: string, open = false): void {
    if (!action && !open) return;
    this.pending++;
    this.repaint();
    this.queue = this.queue.then(async () => {
      if (!this.disposed) await this.invoke(hit, hit.item, action);
    }).catch(() => {}).finally(() => {
      this.pending--;
      if (!this.disposed) this.repaint();
    });
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    const found = this.hits.find((item) => item.y === event.y && event.x >= item.x && event.x < item.end);
    const hit = found && { ...found, screenY: event.screenY };
    if (event.type === 'move') {
      const launcher = hit?.item.openApp || hit?.item.managed ? hit : undefined;
      const changed = launcher?.item !== this.hover?.item;
      this.hover = launcher;
      return changed ? { handled: true, render: true } : undefined;
    }
    if (!hit || event.ctrl || event.alt || event.shift || event.type === 'wheel' || event.type === 'drag') return;
    if (event.type !== 'click') return { handled: true, render: false };
    let action: string | undefined;
    let open = false;
    if (event.button === 'right') {
      this.cancelSingleClick();
    } else if (event.button === 'left') {
      const count = event.clickCount ?? 1;
      if (count === 1 && !this.pending) {
        this.cancelSingleClick();
        this.armed = this.doubleKey(hit);
        action = hit.item.action;
        open = Boolean(hit.item.openApp);
        if (this.armed) {
          // Match Pi TUI's 500ms component double-click window (measured on release).
          this.singleClick = setTimeout(() => {
            this.cancelSingleClick();
            this.dispatch(hit, action, open);
          }, 500);
          return { handled: true, render: false };
        }
      } else if (count === 2 && this.armed && this.armed === this.doubleKey(hit)) {
        this.cancelSingleClick();
        action = hit.item.doubleAction;
      } else {
        this.cancelSingleClick();
      }
    }
    this.dispatch(hit, action, open);
    return { handled: true, render: false };
  }

  invalidate(): void { this.hits = []; this.hover = undefined; }
  dispose(): void { this.disposed = true; this.hits = []; this.cancelSingleClick(); }
}
