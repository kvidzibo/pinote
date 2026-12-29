import { dialog, shell, type BrowserWindow } from 'electron';
import { mkdir, stat } from 'node:fs/promises';
import { Backups, validateSettings } from '../../backend/src/backups.ts';
import type { BackupAction, BackupInfo, BackupPolicy } from './protocol.ts';

export function desktopBackups(database: string, parent: () => BrowserWindow, locked: () => boolean, log: (text: string) => void) {
  const backups = new Backups(database);
  let failure: string | undefined, pending: Promise<unknown> = Promise.resolve();
  let reviewed: string[] | undefined;
  const run = (action: BackupAction | 'tick', policy?: BackupPolicy) => {
    const work = pending.then(async (): Promise<BackupInfo | undefined> => {
      if (locked() && action !== 'stats') {
        if (action === 'tick') return;
        throw new Error('Backups are read-only.');
      }
      let settings = await backups.settings();
      const folder = backups.folder(settings);
      if (action === 'tick') {
        if (settings.automatic) await backups.create(settings, true);
        failure = undefined;
        return;
      }
      if (action === 'choose' || action === 'reset' || action === 'save') {
        let next = settings;
        if (action === 'choose') {
          const result = await dialog.showOpenDialog(parent(), { title: 'Choose backup folder', properties: ['openDirectory', 'createDirectory'] });
          if (!result.canceled) next = { ...settings, folder: result.filePaths[0] };
        } else if (action === 'reset') next = { ...settings, folder: null };
        else next = validateSettings({ ...policy!, folder: settings.folder });
        if (next.cleanup && (!settings.cleanup || next.folder !== settings.folder || next.daily < settings.daily || next.weekly < settings.weekly)) {
          const result = await dialog.showMessageBox(parent(), { type: 'warning', message: 'Automatically delete older backups?',
            detail: `After a successful backup, keep ${next.daily} daily and ${next.weekly} earlier weekly copies in ${backups.folder(next)}. Manual backups are protected.`,
            buttons: ['Cancel', 'Enable cleanup'], defaultId: 0, cancelId: 0 });
          if (!result.response) next = settings;
        }
        if (next !== settings) {
          await backups.save(next);
          const start = !settings.automatic && next.automatic;
          settings = next; failure = undefined;
          if (start) await backups.create(settings, true);
        }
      } else if (action === 'open') {
        await mkdir(folder, { recursive: true, mode: 0o700 });
        if (!(await stat(folder)).isDirectory()) throw new Error('Not a backup folder');
        const error = await shell.openPath(folder);
        if (error) throw new Error(error);
      } else if (action === 'create') {
        await backups.create(settings);
      } else if (action === 'cleanup') {
        const { entries: all, remove } = await backups.planCleanup(settings);
        if (!remove.length || JSON.stringify(reviewed) !== JSON.stringify(remove.map(item => item.name)))
          throw new Error('Backup history changed. Review cleanup again.');
        reviewed = undefined;
        const size = remove.reduce((n, item) => n + item.bytes, 0);
        const result = await dialog.showMessageBox(parent(), { type: 'warning',
          message: `Delete ${remove.length} automatic backups?`,
          detail: `${all.length - remove.length} will remain, including all manual backups. Free ${(size / 1e6).toFixed(2)} MB.\n${folder}`,
          buttons: ['Cancel', 'Delete backups'], defaultId: 0, cancelId: 0 });
        if (result.response === 1) await backups.cleanup(settings, remove);
      } else if (action !== 'stats' && action !== 'review') throw new Error('Invalid backup action');
      const info: BackupInfo = { settings, folder: backups.folder(settings), entries: null, error: failure };
      if (action === 'review') {
        const { entries, remove } = await backups.planCleanup(settings);
        info.entries = entries;
        info.remove = reviewed = remove.map(item => item.name);
      } else {
        try { info.entries = await backups.list(settings); }
        catch (error) { info.error = String(error); }
      }
      return info;
    });
    pending = work.catch(error => {
      if (action === 'tick') { failure = `Automatic backup failed: ${error}`; log(failure); }
    });
    return work;
  };
  const tick = () => { void run('tick'); };
  return { run, tick, idle: () => pending };
}
