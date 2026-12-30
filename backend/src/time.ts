import { createRequire } from 'node:module';
import type { Temporal } from '@js-temporal/polyfill';

/** Loads the polyfill on first use; that takes longer than most commands need to run. */
export function temporal(): typeof Temporal {
  return createRequire(import.meta.url)('./temporal.cjs').Temporal;
}
export function canonicalInstant(value: Temporal.Instant): string {
  const result=value.toString({fractionalSecondDigits:6}).replace(/Z$/, '+00:00');
  if(!/^(?!0000)\d{4}-/.test(result)) throw new RangeError('Date is outside the supported range (years 1–9999).');
  return result;
}
/** The current time, or the microsecond after `previous` when that is not in the past. */
export function timestamp(previous?: string): string {
  const ms=new Date().toISOString().slice(0,-1), now=`${ms}000+00:00`;
  if(!previous) return now;
  // Every version writes this form, which sorts as text.
  if(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}\+00:00$/.test(previous)) {
    if(previous<now) return now;
    const micros=Number(previous.slice(23,26))+1;
    if(previous.startsWith(ms)&&micros<1000) return `${ms}${String(micros).padStart(3,'0')}+00:00`;
  }
  const {Instant}=temporal();
  let old:Temporal.Instant;
  try { old=Instant.from(previous); } catch { return now; } // Legacy revisions may be arbitrary strings.
  return Instant.compare(Instant.from(now),old)>0?now:canonicalInstant(old.add({microseconds:1}));
}
