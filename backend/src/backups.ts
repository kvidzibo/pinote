import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { LocalStore } from '../../pi/extension/local-store.ts';

export type BackupSettings = { folder: string | null; automatic: boolean; cleanup: boolean; daily: number; weekly: number };
export type Snapshot = { name: string; time: number; manual: boolean; bytes: number };
const defaults: BackupSettings = { folder: null, automatic: false, cleanup: false, daily: 7, weekly: 4 };
const desktop = ['state.json', 'window.json'];
// Snapshots from older versions have no local history.
const history = 'notes.db.local.db';
const files = ['notes.db', history, ...desktop];
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
const day = (time: number) => new Date(time).toISOString().slice(0, 10);

export function validateSettings(value: BackupSettings) {
  const count = (n: number) => Number.isInteger(n) && n >= 1 && n <= 365;
  if (!value || typeof value.automatic !== 'boolean' || typeof value.cleanup !== 'boolean' ||
      !count(value.daily) || !count(value.weekly) || value.folder !== null &&
      (typeof value.folder !== 'string' || !isAbsolute(value.folder) || value.folder.includes('\0'))) throw new Error('Invalid backup settings');
  const { folder, automatic, cleanup, daily, weekly } = value;
  return { folder, automatic, cleanup, daily, weekly };
}

// Verified automatic snapshots, newest first.
function expired(entries: Snapshot[], settings: BackupSettings) {
  const days = new Set<string>(), weeks = new Set<string>();
  return entries.filter(({ time }) => {
    const date = day(time);
    if (days.has(date)) return true;
    if (days.size < settings.daily) { days.add(date); return false; }
    const monday = day(time - ((new Date(time).getUTCDay() + 6) % 7) * 86400000);
    if (weeks.has(monday) || weeks.size >= settings.weekly) return true;
    weeks.add(monday); return false;
  });
}

// An unreadable snapshot is not evidence of a good backup. Keep errors from
// the backup root, live source and new snapshot outside this exception.
function skipUnreadableSnapshot(error: unknown) {
  if (!['ENOENT', 'EACCES', 'EPERM', 'EIO'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
}

async function copyDatabase(from: string, to: string) {
  const source = new DatabaseSync(from, { readOnly: true });
  try { await backup(source, to); } finally { source.close(); }
}

async function digest(dir: string, names: string[]) {
  const hash = createHash('sha256');
  for (const name of names) {
    const file = createHash('sha256');
    for await (const chunk of createReadStream(join(dir, name))) file.update(chunk);
    hash.update(name).update(file.digest());
  }
  return hash.digest('hex');
}

export class Backups {
  private readonly database: string;
  private readonly root: string;
  private readonly config: string;
  private readonly prefix: string;
  private unchanged?: string;
  constructor(database: string) {
    this.database = database;
    this.root = dirname(database);
    this.config = join(this.root, 'backups.json');
    this.prefix = `pinote-${createHash('sha256').update(database).digest('hex').slice(0, 16)}-`;
  }
  async settings(): Promise<BackupSettings> {
    try { return validateSettings(JSON.parse(await readFile(this.config, 'utf8'))); }
    catch (error) { if (missing(error)) return { ...defaults }; throw error; }
  }
  async save(value: BackupSettings) {
    const settings = validateSettings(value);
    const temp = `${this.config}.${randomUUID()}`;
    try {
      await writeFile(temp, JSON.stringify(settings), { flag: 'wx', mode: 0o600 });
      await rename(temp, this.config);
    } finally { await rm(temp, { force: true }); }
  }
  folder(settings: BackupSettings) { return settings.folder ?? join(this.root, 'backups'); }
  private async inspect(dir: string) {
    const directory = await lstat(dir);
    if (!directory.isDirectory()) return;
    const names = (await readdir(dir)).sort();
    if (!names.includes('notes.db') || names.some(name => !files.includes(name))) return;
    let bytes = 0;
    for (const name of names) {
      const file = await lstat(join(dir, name));
      if (!file.isFile() || !file.size) return;
      bytes += file.size;
    }
    return { names, bytes, inode: directory.ino };
  }
  async list(settings: BackupSettings): Promise<Snapshot[]> {
    const folder = this.folder(settings), entries: Snapshot[] = [];
    const names = await readdir(folder).catch(error => { if (missing(error)) return []; throw error; });
    for (const name of names) {
      if (!name.startsWith(this.prefix)) continue;
      const match = /^(manual|auto)-(\d{13})-[\w-]{6}-[a-f0-9]{64}$/.exec(name.slice(this.prefix.length));
      if (!match) continue;
      const info = await this.inspect(join(folder, name)).catch(skipUnreadableSnapshot);
      if (info) entries.push({ name, manual: match[1] === 'manual', time: Number(match[2]), bytes: info.bytes });
    }
    return entries.sort((a,b) => b.time - a.time || a.name.localeCompare(b.name));
  }
  private async verified(dir: string) {
    try {
      const info = await this.inspect(dir);
      if (info && dir.endsWith(await digest(dir, info.names)) && (await lstat(dir)).ino === info.inode) return info;
    } catch (error) { skipUnreadableSnapshot(error); }
  }
  async planCleanup(settings: BackupSettings) {
    const folder = this.folder(settings), entries = await this.list(settings);
    // Manual and damaged copies neither expire nor consume retention slots.
    const intact: Snapshot[] = [];
    for (const item of entries) {
      if (!item.manual && await this.verified(join(folder, item.name))) intact.push(item);
    }
    return { entries, remove: expired(intact, settings) };
  }
  async cleanup(settings: BackupSettings, candidates?: Snapshot[]) {
    // A retained copy may have changed since review. Never expand the approved set.
    const plan = await this.planCleanup(settings);
    if (candidates) {
      const allowed = new Set(candidates.map(item => item.name));
      plan.remove = plan.remove.filter(item => allowed.has(item.name));
    }
    for (const item of plan.remove) {
      const dir = join(this.folder(settings), item.name), info = await this.verified(dir);
      // Never recursively remove a published directory or delete changed contents.
      if (!info) throw new Error(`Changed backup: ${item.name}`);
      for (const name of info.names) await unlink(join(dir, name));
      await rmdir(dir);
    }
    return plan;
  }
  async create(settings: BackupSettings, automatic = false) {
    const folder = this.folder(settings), time = Date.now();
    const latest = automatic ? (await this.list(settings)).find(item => !item.manual) : undefined;
    // Source stamps alone cannot establish that the destination is still intact.
    const previous = latest && await this.verified(join(folder, latest.name)) ? latest : undefined;
    if (previous && day(previous.time) === day(time)) return;
    // After an unchanged check, avoid copying a large database every timer tick.
    let signature: string | undefined;
    if (previous) {
      const local = LocalStore.path(this.database, false);
      const paths = [this.database, this.database + '-wal', ...local ? [local, local + '-wal'] : [], ...desktop.map(name => join(this.root, 'electron', name))];
      const stamps = await Promise.all(paths.map(path => lstat(path).then(s => [s.ino, s.size, s.ctimeMs]).catch(error => {
        if (!missing(error)) throw error;
      })));
      signature = JSON.stringify([folder, previous.name, stamps]);
      if (signature === this.unchanged) return;
    }
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const temp = await mkdtemp(join(folder, '.pinote-'));
    let destination: string | undefined;
    try {
      // History first: every task it names is then also in the later copy of the tasks.
      const local = LocalStore.path(this.database, false);
      if (local) {
        const copy = join(temp, history);
        await copyDatabase(local, copy);
        // In WAL mode, just reading a snapshot would add files to it and make it look damaged.
        const db = new DatabaseSync(copy);
        try { db.exec('PRAGMA journal_mode=DELETE'); } finally { db.close(); }
        // Pinote refuses a history file that others can read, also after a restore.
        await chmod(copy, 0o600);
      }
      await copyDatabase(this.database, join(temp, 'notes.db'));
      for (const name of desktop) {
        const path = join(this.root, 'electron', name);
        const file = await lstat(path).catch(error => { if (!missing(error)) throw error; });
        if (!file) continue;
        if (!file.isFile() || !file.size) throw new Error(`Invalid Electron file: ${name}`);
        await copyFile(path, join(temp, name));
      }
      const info = await this.inspect(temp);
      if (!info) throw new Error('Incomplete backup');
      const hash = await digest(temp, info.names);
      if (previous?.name.endsWith(hash)) {
        this.unchanged = signature;
        return;
      }
      const path = join(folder, `${this.prefix}${automatic ? 'auto' : 'manual'}-${time}-${temp.slice(-6)}-${hash}`);
      await rename(temp, path);
      destination = path;
    } finally { if (!destination) await rm(temp, { recursive: true, force: true }); }
    if (settings.cleanup) {
      try { await this.cleanup(settings); }
      catch (error) { throw new Error(`Backup saved at ${destination}, but cleanup failed: ${error}`); }
    }
    return destination;
  }
}
