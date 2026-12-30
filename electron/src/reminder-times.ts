// Quick times for the reminder dialog, how far away a chosen time is, and how long ago a past one was.
const at = (from: Date, days: number, hour: number): Date => new Date(from.getFullYear(), from.getMonth(), from.getDate() + days, hour);
/** The first Monday after tomorrow: tomorrow already has a preset of its own. */
const daysToMonday = (now: Date): number => { const days = (8 - now.getDay()) % 7 || 7; return days === 1 ? 8 : days; };
export function reminderPresets(now: Date): [label: string, when: Date][] {
  const presets: [string, Date][] = [['+1 h', new Date(now.getTime() + 3600000)]];
  if (now.getHours() < 18) presets.push(['Today 18:00', at(now, 0, 18)]);
  presets.push(['Tomorrow 09:00', at(now, 1, 9)], ['Mon 09:00', at(now, daysToMonday(now), 9)]);
  return presets;
}
/** What setting this time does: "Remind tomorrow 09:00", or "Remind Mon 4 Jan 09:00". */
export function reminderLabel(now: Date, when: Date): string {
  if (Number.isNaN(when.getTime())) return 'Remind';
  const days = Math.round((at(when, 0, 0).getTime() - at(now, 0, 0).getTime()) / 86400000), pad = (value: number) => String(value).padStart(2, '0');
  const day = days === 0 ? 'today' : days === 1 ? 'tomorrow' : when.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', ...(Math.abs(days) > 300 && { year: 'numeric' }) }).replace(',', '');
  return `Remind ${day} ${pad(when.getHours())}:${pad(when.getMinutes())}`;
}
/** "Tomorrow · in 1 day 7 h": the day of `when` and its distance from `now`. Empty for an invalid time. */
export function reminderDelay(now: Date, when: Date): string {
  if (Number.isNaN(when.getTime())) return '';
  const days = Math.round((at(when, 0, 0).getTime() - at(now, 0, 0).getTime()) / 86400000);
  const day = days === 0 ? 'Today' : days === 1 ? 'Tomorrow' : when.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'short' });
  const minutes = Math.round((when.getTime() - now.getTime()) / 60000);
  if (minutes <= 0) return `${day} · already due`;
  const parts = minutes < 60 ? [`${minutes} min`] : minutes < 1440 ? [`${Math.floor(minutes / 60)} h`, minutes % 60 ? `${minutes % 60} min` : '']
    : [`${Math.floor(minutes / 1440)} day${minutes < 2880 ? '' : 's'}`, Math.floor(minutes % 1440 / 60) ? `${Math.floor(minutes % 1440 / 60)} h` : ''];
  return `${day} · in ${parts.filter(Boolean).join(' ')}`;
}
/** "<1m", "5m", "17h" or "3d", rounded down. */
export function shortSpan(ms: number): string {
  const minutes = Math.floor(ms / 60000);
  return minutes < 1 ? '<1m' : minutes < 60 ? `${minutes}m` : minutes < 1440 ? `${Math.floor(minutes / 60)}h` : `${Math.floor(minutes / 1440)}d`;
}
/** "just now", "5m ago", "17h ago" or "3d ago". */
export function shortAge(now: Date, when: Date): string {
  const ms = now.getTime() - when.getTime();
  return ms < 60000 ? 'just now' : `${shortSpan(ms)} ago`;
}
