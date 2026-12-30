import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../../src/store.ts';
import { parse_reminder_time, local_reminder_time } from '../../src/reminders.ts';
import { timestamp } from '../../src/time.ts';

test('revisions stay in order within a millisecond, after a clock change and from older forms',t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,11,30,10,0,0,123)});
 const now='2026-12-30T10:00:00.123000+00:00'; let revision=timestamp(); assert.equal(revision,now);
 for(let i=0;i<1001;i++) { const next=timestamp(revision); assert(next>revision,revision); revision=next; }
 assert.equal(revision,'2026-12-30T10:00:00.124001+00:00');
 for(const [previous,next] of [
  ['2026-12-30T10:00:00.122999+00:00',now],['2026-12-30T12:00:00+02:00',now],
  ['2026-12-30T10:00:00.123Z','2026-12-30T10:00:00.123001+00:00'],
  // Later than the clock, which has moved back.
  ['2026-12-30T11:00:00.999999+00:00','2026-12-30T11:00:01.000000+00:00'],
  ['2026-12-30 11:00:00.5Z','2026-12-30T11:00:00.500001+00:00'],
  ['2026-12-30T13:00:00+02:00','2026-12-30T11:00:00.000001+00:00'],
  // Not a time.
  ['legacy-1',now],['2999-02-30T00:00:00.000000+00:00',now],
 ]) assert.equal(timestamp(previous),next,previous);
});

test('Vancouver reminder parsing and display follow IANA rules, DST gaps, folds and historical offsets',t=>{
 const previousTZ=process.env.TZ, previousTZDIR=process.env.TZDIR;
 process.env.TZ='America/Vancouver'; delete process.env.TZDIR;
 t.after(()=>{
  if(previousTZ===undefined) delete process.env.TZ; else process.env.TZ=previousTZ;
  if(previousTZDIR!==undefined) process.env.TZDIR=previousTZDIR;
 });
 // Past dates only: future offsets depend on the tzdb version bundled with Node.
 for(const wall of ['2025-03-09 02:30','2025-11-02 01:30']) assert.throws(()=>parse_reminder_time(wall),/daylight saving/,wall);
 for(const [wall,utc,local] of [
  ['2025-01-01 12:00:00.123456','2025-01-01T20:00:00.123456+00:00','2025-01-01 12:00:00 PST'],
  ['2025-11-02 02:00','2025-11-02T10:00:00.000000+00:00','2025-11-02 02:00:00 PST'],
  ['1870-01-01 12:00:00.123456','1870-01-01T20:12:28.123456+00:00'], // Local mean time has seconds.
  ['1969-12-31 15:59:59.123456','1969-12-31T23:59:59.123456+00:00'], // Fractional second before the epoch.
 ]) {
  assert.equal(parse_reminder_time(wall),utc,wall);
  // Historical abbreviations vary with ICU data; the wall time must not.
  if(local) assert.equal(local_reminder_time(utc),local);
  else assert.ok(local_reminder_time(utc).startsWith(wall.slice(0,19)+' '),wall);
 }
});

test('unsupported versions remain untouched',t=>{
 const dir=mkdtempSync(join(tmpdir(),'pinote-version-')); t.after(()=>rmSync(dir,{recursive:true,force:true})); const path=join(dir,'notes.db');
 const s=new Store(path); s.add('retained'); s.connection.exec('PRAGMA user_version=99'); s.close();
 assert.throws(()=>new Store(path),/Unsupported database version 99/);
 const c=new DatabaseSync(path,{readOnly:true});
 try {
  assert.equal(c.prepare('PRAGMA user_version').get()!.user_version,99);
  assert.equal(c.prepare('SELECT text FROM notes').get()!.text,'retained');
 } finally { c.close(); }
});
