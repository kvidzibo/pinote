import type { ManagerAction, ManagerStatus, PinoteApi, Task } from './protocol';

const icon = (name: string) => ({ src: `icons/lucide-${name}.svg` });
const labels = { stopped: 'Stopped', starting: 'Connecting', running: 'Running', idle: 'Idle', disconnected: 'Disconnected', unavailable: 'Unavailable' };

export function managerToolbar(
  request: PinoteApi['manager'],
  button: (icon: { src: string }, label: string, action: () => unknown) => HTMLButtonElement,
  enabled: () => boolean,
  writable: () => boolean,
) {
  let status: ManagerStatus | undefined, lastActive = false, busy = false, visible = false;
  let reading: Promise<void> | undefined, timer: ReturnType<typeof setTimeout> | undefined;
  const panel = document.createElement('section');
  panel.id = 'queue-manager-details'; panel.popover = 'auto';
  panel.setAttribute('role', 'dialog'); panel.setAttribute('aria-label', 'Queue manager');
  const control = button(icon('network'), 'Queue manager: Unavailable', activate);
  control.className = 'manager-control'; control.setAttribute('aria-controls', panel.id);
  control.setAttribute('aria-haspopup', 'dialog'); control.setAttribute('aria-expanded', 'false');
  const indicator = document.createElement('span'); indicator.className = 'manager-indicator'; indicator.setAttribute('aria-hidden', 'true');
  control.append(indicator);
  const header = document.createElement('header'), title = document.createElement('h2'), label = document.createElement('span');
  title.textContent = 'Queue manager'; label.className = 'manager-state'; header.append(title, label);
  const details = document.createElement('dl'); details.setAttribute('aria-live', 'polite');
  function metric(name: string) {
    const term = document.createElement('dt'), value = document.createElement('dd');
    term.textContent = name; details.append(term, value); return value;
  }
  const slots = metric('Slots in use'), waiting = metric('Waiting for your reply');
  const actions = document.createElement('footer');
  const open = button(icon('square-terminal'), 'Open in Kitty', () => command('focus'));
  const stop = button(icon('square'), 'Stop manager', () => command('stop'));
  stop.title = 'Stop manager · Current workers keep running';
  actions.append(open, stop); panel.append(header, details, actions); document.body.append(panel);

  function position() {
    if (!panel.matches(':popover-open')) return;
    const anchor = control.getBoundingClientRect(), { innerWidth: width, innerHeight: height } = window;
    const left = Math.max(6, Math.min(anchor.left + 4, width - panel.offsetWidth - 6));
    const above = anchor.top - panel.offsetHeight - 8, below = anchor.bottom + 8;
    const top = above >= 6 && (anchor.top >= height / 2 || below + panel.offsetHeight > height - 6) ? above
      : below + panel.offsetHeight <= height - 6 ? below : Math.max(6, (height - panel.offsetHeight) / 2);
    panel.style.left = `${left}px`; panel.style.top = `${top}px`;
  }
  function close(restore = false) {
    if (!panel.matches(':popover-open')) return false;
    panel.hidePopover();
    if (restore) control.focus({ preventScroll: true });
    return true;
  }
  panel.addEventListener('toggle', () => control.setAttribute('aria-expanded', String(panel.matches(':popover-open'))));
  window.addEventListener('resize', position);
  document.addEventListener('scroll', position, true);

  function draw() {
    const running = status?.state === 'running' ? status : undefined;
    const state = busy && !running ? 'starting' : running && !running.occupied ? 'idle' : status?.state ?? 'unavailable';
    const text = running ? `${running.occupied}/${running.max_parallel}` : '';
    const usage = running ? `${running.occupied} of ${running.max_parallel}` : '';
    const name = state === 'stopped' ? 'Start manager' : state === 'disconnected' ? 'Resume manager'
      : `Queue manager: ${labels[state]}${running ? ` · ${usage} slots in use` : ''}`;
    control.dataset.state = state;
    control.title = name; control.setAttribute('aria-label', name);
    const connecting = status?.state === 'starting';
    control.disabled = busy || state === 'unavailable' || (!running && !writable());
    details.hidden = connecting; open.hidden = connecting;
    if (indicator.textContent !== text) indicator.textContent = text;
    if (label.textContent !== labels[state]) label.textContent = labels[state];
    if (slots.textContent !== usage) slots.textContent = usage;
    const replies = running ? String(running.waiting) : '';
    if (waiting.textContent !== replies) waiting.textContent = replies;
    waiting.classList.toggle('has-replies', !!running && running.waiting > 0);
    panel.dataset.state = state;
    open.setAttribute('aria-disabled', String(busy)); stop.setAttribute('aria-disabled', String(busy || !writable()));
    if (!running && !connecting) close(true);
    position();
  }
  function update(next?: ManagerStatus) {
    status = next;
    if (next) lastActive = next.state === 'running' || next.state === 'starting';
    draw();
  }

  // Kitty takes focus on launch. Keep the visible toolbar current even then.
  const foreground = () => enabled() && !document.hidden && control.getClientRects().length > 0;
  function schedule() {
    clearTimeout(timer);
    if (foreground() && (lastActive || !status) && !busy) timer = setTimeout(read, status ? 2000 : 6000);
  }
  async function read() {
    if (busy || !foreground()) return;
    return reading ??= request({ action: 'status' }).then(result => update(result.ok ? result.result : undefined), () => update()).finally(() => {
      reading = undefined;
      schedule();
    });
  }
  function sync() {
    const now = foreground(), returned = now && !visible;
    visible = now; draw();
    if (returned) void read();
    else if (!now) clearTimeout(timer);
  }
  window.addEventListener('focus', () => { sync(); if (!status || lastActive) void read(); });
  window.addEventListener('blur', () => { close(); sync(); });
  document.addEventListener('visibilitychange', sync);

  function allowed(action: Exclude<ManagerAction, 'status'>) {
    return enabled() && (action === 'focus' || writable()) && (action === 'start'
      ? status?.state === 'stopped' || status?.state === 'disconnected'
      : status?.state === 'running' || action === 'stop' && status?.state === 'starting');
  }
  async function command(action: Exclude<ManagerAction, 'status'>) {
    if (busy || !allowed(action)) return;
    busy = true;
    const hadFocus = control === document.activeElement || panel.contains(document.activeElement);
    clearTimeout(timer); draw();
    let failed = false;
    try {
      // Let a read already in flight settle before sending an action. Never use a stale status reply to overwrite the action.
      await reading;
      if (!allowed(action)) return;
      const result = await request({ action });
      if (!result.ok) throw new Error(result.error.message);
      update(result.result);
    } catch (error) {
      failed = true; update();
      throw error;
    } finally {
      busy = false; draw(); schedule();
      if (hadFocus && document.activeElement === document.body) control.focus({ preventScroll: true });
      // An action without an acknowledgement is never replayed; ask for the current state instead.
      if (failed) void read();
    }
  }
  function activate() {
    if (busy || !status) return;
    if (status.state === 'stopped' || status.state === 'disconnected') return command('start');
    if (close(true)) return;
    panel.showPopover(); position(); (status.state === 'starting' ? stop : open).focus();
    void read();
  }
  // Disconnected managers aren't polled. Resetting or unassigning the last
  // worker can change Resume to Start while the toolbar stays visible.
  function tasksUpdated(previous: Task[], next: Task[]) {
    if (status?.state === 'disconnected' && previous.some((task, i) => task.agent_status &&
      (next[i]?.id !== task.id || next[i].updated_at !== task.updated_at))) void read();
  }
  draw();
  return { control, sync, draw, close, tasksUpdated, refresh: read };
}
