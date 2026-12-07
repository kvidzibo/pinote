import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { dirname, isAbsolute } from 'node:path';
import { privateDirectory, privateFile, resolvePath, checkCancelled } from './runtime.ts';
import { NoteError, validate_text, validate_tag, validate_folder, validate_new_folder, create_folder, timestamp, caseFold, codepointCompare, codepointLength, agentJSON, agentTexts, validateAgentPatch, type AgentNotes, validatePiSession, validateImportEntries } from './compat.ts';
import * as schema from './schema.ts';
import { createHash, randomUUID } from 'node:crypto';
import { imageHashes, imageInfo, type ImageInfo } from './images.ts';
export { NoteError, markdown } from './compat.ts';
export type Id = bigint;
export type NoteState = 'active'|'in_progress'|'done'|'removed'|'scheduled';
export interface Note { id:Id; text:string; state:NoteState; created_at:string; updated_at:string; tag:string|null; remind_at:string|null; reminder_due_at:string|null; archived_at:string|null; agent_notes:AgentNotes; agent_event_id:bigint; pi_sessions:string[] }
export interface ImportSummary { notes:number; tags:number }
/** A task as the phone knows it. `removed` is `deleted` there, and `scheduled` is `open`: the phone has no reminders. */
export type PhoneState='open'|'in_progress'|'done'|'deleted';
/** `id` is the phone's own number for the task, `pc` this computer's once the phone has learnt it. A deleted task carries no text. */
export interface PhoneTask { id:number; pc:number|null; text:string; tag:string|null; state:PhoneState }
/** `link` and `last` are the phone's copies of what the previous reply gave it. */
const PHONE_REPLY_BYTES=32*1024*1024;
export interface PhoneSync { link:string|null; last:number; tasks:PhoneTask[] }
type PhoneEntry={id:Id;text:string};
/** What a sync did, for the computer's user, with each task's title as `text`. `tags` came from the phone and have no folder. */
export interface PhoneReport {
  tags:string[]; conflicts:(PhoneEntry&{copy:Id;copyText:string})[]; added:PhoneEntry[]; sent:PhoneEntry[];
  changes:(PhoneEntry&{what:'text'|'tag'|'state';by:'phone'|'computer';state:PhoneState})[];
  removed:(PhoneEntry&{revision:string})[]; refused:{text:string;error:string}[];
}
const phoneState=(state:string):PhoneState=>state==='removed'?'deleted':state==='active'||state==='scheduled'?'open':state as PhoneState;
/** The phone's version of a text edited on both sides, marked in its title after any heading marks. */
export const phoneCopy=(text:string)=>text.replace(/^( {0,3}#{1,6}[ \t]+)?/,'$1[phone] ');
type Row=Record<string,any>;
type Revision={expected_updated_at:string};
const live=(state:string)=>state==='active'||state==='in_progress';
const missingTag='This tag no longer exists. Reopen Tags and try again.';
const stale='This task changed elsewhere. Close and reopen the editor or tag menu, then try again.';
function noteFromRow(row:Row):Note { return {tag:null,remind_at:null,reminder_due_at:null,archived_at:null,agent_event_id:0n,...row,agent_notes:JSON.parse(row.agent_notes),pi_sessions:JSON.parse(row.pi_sessions)} as Note; }

export class Store {
  public connection:DatabaseSync;
  /** readOnly neither creates nor migrates the database: it must already be at the current schema. */
  constructor(path:string, options:{timeout?:number;readOnly?:boolean}={}) {
    if(!options.readOnly) { privateDirectory(dirname(path)); privateFile(path); }
    this.connection=new DatabaseSync(path,{readOnly:options.readOnly===true});
    try {
      const timeout=options.timeout??10;
      if(!Number.isFinite(timeout)||timeout<0) throw new RangeError('timeout must be nonnegative');
      this.connection.exec(`PRAGMA busy_timeout = ${Math.min(2147483647,Math.floor(timeout*1000))}`);
      this.connection.exec('PRAGMA foreign_keys = ON');
      if(options.readOnly&&this.row('PRAGMA user_version')!.user_version!==8n) throw new NoteError('This database is not at the current version yet.');
      if(this.row('PRAGMA user_version')!.user_version!==8n) this.transaction(()=>{
        const version=Number(this.row('PRAGMA user_version')!.user_version);
        if(version===8) return;
        if(![0,1,2,3,4,5,6,7].includes(version)) throw new NoteError(`Unsupported database version ${version}; update pinote.`);
        if(version===0) for(const sql of schema.SCHEMA) this.connection.exec(sql);
        if(version===1) for(const sql of schema.MIGRATION_2) this.connection.exec(sql);
        for(let i=3;i<=8;i++) if(version<i) for(const sql of (schema as any)[`MIGRATION_${i}`]) this.connection.exec(sql);
        this.connection.exec('PRAGMA user_version = 8');
      });
    } catch(e) { this.connection.close(); throw e; }
  }
  close():void { this.connection.close(); }
  query(sql:string,...params:SQLInputValue[]):Row[] { const s=this.connection.prepare(sql); s.setReadBigInts(true); return s.all(...params); }
  row(sql:string,...params:SQLInputValue[]):Row|undefined { const s=this.connection.prepare(sql); s.setReadBigInts(true); return s.get(...params); }
  private run(sql:string,...params:SQLInputValue[]) { const s=this.connection.prepare(sql); s.setReadBigInts(true); return s.run(...params); }
  private transaction<T>(action:()=>T):T {
    checkCancelled();
    // Acquire reader exclusion before work, so COMMIT cannot wait on another
    // reader and then succeed after cancellation. Journal mode stays unchanged.
    this.connection.exec('BEGIN EXCLUSIVE');
    try {
      checkCancelled();
      const result=action();
      // The main thread records signals even during synchronous SQLite/import work.
      checkCancelled();
      this.connection.exec('COMMIT'); return result;
    }
    catch(e) { this.connection.exec('ROLLBACK'); throw e; }
  }
  private insert(text:string,state:string,action:string,when:string,tag:string|null):Id {
    const id=this.run('INSERT INTO notes(text,state,created_at,updated_at,tag) VALUES (?,?,?,?,?)',text,state,when,when,tag).lastInsertRowid as bigint;
    this.run('INSERT INTO events(note_id,action,previous_state,state,occurred_at,text,tag) VALUES (?,?,NULL,?,?,?,?)',id,action,state,when,text,tag);
    return id;
  }
  add(text:string, options:{tag?:string|null}={}):Id {
    text=validate_text(text); const tag=validate_tag(options.tag??null);
    return this.transaction(()=>this.insert(text,'active','add',timestamp(),this.registerTag(tag)));
  }
  add_note(text:string,options:{tag?:string|null;cwd?:string|null}={}):Note {
    text=validate_text(text); const tag=validate_tag(options.tag??null), cwd=options.cwd??null;
    if(cwd!==null&&!isAbsolute(cwd)) throw new NoteError('--cwd must be an absolute project directory.');
    return this.transaction(()=>{
      const id=this.insert(text,'active','add',timestamp(),this.registerTag(tag));
      if(cwd!==null) { this.changeState(id,'start','active','in_progress'); this.saveSelection(id,cwd); }
      return this.get(id);
    });
  }
  tags():string[] { return this.query('SELECT name FROM tags').map(r=>r.name as string).sort((a,b)=>codepointCompare(caseFold(a),caseFold(b))||codepointCompare(a,b)); }
  tag_folders():Record<string,string|null> { return Object.fromEntries(this.query('SELECT name, default_folder FROM tags ORDER BY name').map(r=>[r.name,r.default_folder])); }
  set_tag_folder(name:string,folder:string|null):boolean {
    folder=validate_folder(folder);
    return this.transaction(()=>{const r=this.row('SELECT default_folder FROM tags WHERE name=?',name); if(!r) throw new NoteError(missingTag); if(r.default_folder===folder) return false; this.run('UPDATE tags SET default_folder=? WHERE name=?',folder,name); return true;});
  }
  private registerTag(tag:string|null,folderIfNew:string|null=null):string|null {
    if(tag===null) return null;
    const tags=this.tags(); if(tags.includes(tag)) return tag;
    const match=tags.find(n=>caseFold(n)===caseFold(tag)); if(match!==undefined) return match;
    if(folderIfNew!==null) create_folder(folderIfNew);
    this.run('INSERT INTO tags(name,default_folder) VALUES (?,?)',tag,folderIfNew); return tag;
  }
  // folderIfNew is created and saved only when the tag is inserted; folder also replaces an existing tag's folder.
  create_tag(name:string,options:{folder?:string|null;folderIfNew?:string|null}={}):string {
    const tag=validate_tag(name), folder=validate_folder(options.folder??null), folderIfNew=validate_new_folder(options.folderIfNew??null); if(tag===null) throw new NoteError('Tag name cannot be empty.');
    return this.transaction(()=>{ const saved=this.registerTag(tag,folderIfNew)!; if(folder!==null) this.run('UPDATE tags SET default_folder=? WHERE name=?',folder,saved); return saved; });
  }
  rename_tag(old:string,newName:string):boolean {
    const a=validate_tag(old),b=validate_tag(newName); if(a===null||b===null) throw new NoteError('Tag name cannot be empty.');
    return this.transaction(()=>{
      if(!this.row('SELECT 1 FROM tags WHERE name=?',a)) throw new NoteError(missingTag);
      if(a===b) return false;
      if(this.tags().some(n=>n!==a&&caseFold(n)===caseFold(b))) throw new NoteError('A tag with that name already exists. Choose another name.');
      this.run('INSERT INTO tags(name,default_folder) SELECT ?,default_folder FROM tags WHERE name=?',b,a);
      this.retagAll(a,b); this.run('DELETE FROM tags WHERE name=?',a); return true;
    });
  }
  /** `archive` also removes the tag's open tasks: active, in progress and scheduled. */
  delete_tag(name:string,archive=false):boolean {
    const tag=validate_tag(name); if(tag===null) throw new NoteError('Tag name cannot be empty.');
    return this.transaction(()=>{if(!this.row('SELECT 1 FROM tags WHERE name=?',tag)) throw new NoteError(missingTag);
      // Archived first, so each task's removal is recorded under the tag it had.
      if(archive) for(const r of this.query("SELECT id,state FROM notes WHERE tag=? AND state IN ('active','in_progress','scheduled') ORDER BY id",tag)) { checkCancelled(); this.changeState(r.id,'rm',r.state,'removed'); }
      this.retagAll(tag,null); this.run('DELETE FROM tags WHERE name=?',tag); return true;
    });
  }
  private retagAll(old:string,value:string|null):void {
    for(const r of this.query('SELECT * FROM notes WHERE tag=?',old)) {
      checkCancelled();
      const when=timestamp(r.updated_at); this.run('UPDATE notes SET tag=?,updated_at=? WHERE id=?',value,when,r.id);
      this.run("INSERT INTO events(note_id,action,previous_state,state,occurred_at,text,previous_text,tag,previous_tag,remind_at,previous_remind_at,agent_notes,previous_agent_notes) VALUES (?,'tag',?,?,?,?,?,?,?,?,?,?,?)",r.id,r.state,r.state,when,r.text,r.text,value,old,r.remind_at,r.remind_at,r.agent_notes,r.agent_notes);
    }
  }
  edit(note_id:Id,text:string,options:Revision):boolean { return this.edit_with_revision(note_id,text,options)[0]; }
  edit_with_revision(note_id:Id,text:string,options:Revision):[boolean,string] { return this.update(note_id,'edit',validate_text(text),options.expected_updated_at); }
  set_tag(note_id:Id,tag:string|null,options:Revision&{folder?:string|null}):boolean { return this.set_tag_with_revision(note_id,tag,options)[0]; }
  set_tag_with_revision(note_id:Id,tag:string|null,options:Revision&{folder?:string|null;folderIfNew?:string|null}):[boolean,string] { return this.update(note_id,'tag',validate_tag(tag),options.expected_updated_at,validate_folder(options.folder??null),validate_new_folder(options.folderIfNew??null)); }
  private update(id:Id,action:string,value:string|null,expected:string,folder:string|null=null,folderIfNew:string|null=null):[boolean,string] {
    return this.transaction(()=>{
      const r=this.row('SELECT * FROM notes WHERE id=?',id); if(!r||!live(r.state)||r.updated_at!==expected) throw new NoteError(stale);
      const text=action==='edit'?value:r.text; let tag=action==='tag'?value:r.tag;
      if(action==='tag'&&tag!==null) { tag=this.registerTag(tag,folderIfNew); if(folder!==null) this.run('UPDATE tags SET default_folder=? WHERE name=?',folder,tag); }
      if(text===r.text&&tag===r.tag) return [false,r.updated_at];
      const when=timestamp(r.updated_at);
      this.run('UPDATE notes SET text=?,tag=?,updated_at=? WHERE id=?',text,tag,when,id);
      this.run('INSERT INTO events(note_id,action,previous_state,state,occurred_at,text,previous_text,tag,previous_tag,agent_notes,previous_agent_notes) VALUES (?,?,?,?,?,?,?,?,?,?,?)',id,action,r.state,r.state,when,text,r.text,tag,r.tag,r.agent_notes,r.agent_notes);
      return [true,when];
    });
  }
  private changeState(id:Id,action:string,previous:string,target:string,remind_at:string|null=null):void {
    const r=this.row('SELECT * FROM notes WHERE id=?',id)!; const when=timestamp(r.updated_at);
    this.run('UPDATE notes SET state=?,updated_at=?,remind_at=? WHERE id=?',target,when,remind_at,id);
    this.run('INSERT INTO events(note_id,action,previous_state,state,occurred_at,text,tag,remind_at,previous_remind_at,agent_notes,previous_agent_notes) VALUES (?,?,?,?,?,?,?,?,?,?,?)',id,action,previous,target,when,r.text,r.tag,remind_at,r.remind_at,r.agent_notes,r.agent_notes);
    if(!live(target)) this.run('DELETE FROM agent_selections WHERE note_id=?',id);
  }
  schedule(note_id:Id,due:string,options:{expected_updated_at?:string|null}={}):boolean {
    if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}\+00:00$/.test(due)) throw new NoteError('Reminder time must include a timezone.');
    return this.transaction(()=>{
      if(due<=timestamp()) throw new NoteError('Choose a reminder time in the future.');
      const r=this.row('SELECT * FROM notes WHERE id=?',note_id); if(!r) throw new NoteError(`No note with ID ${note_id}.`);
      if(options.expected_updated_at!=null&&r.updated_at!==options.expected_updated_at) throw new NoteError('This task changed elsewhere. Close and reopen Set reminder.');
      if(!live(r.state)&&r.state!=='scheduled') throw new NoteError(`Note ${note_id} is ${r.state}; restore it first.`);
      if(r.remind_at===due) return false;
      this.changeState(note_id,'schedule',r.state,'scheduled',due); return true;
    });
  }
  scheduled_notes():Note[] { return this.query("SELECT * FROM notes WHERE state='scheduled' ORDER BY remind_at,id").map(noteFromRow); }
  has_due():boolean { return !!this.row("SELECT 1 FROM notes WHERE state='scheduled' AND remind_at<=? LIMIT 1",timestamp()); }
  activate_due():number {
    if(!this.has_due()) return 0;
    return this.transaction(()=>{ const rows=this.query("SELECT id FROM notes WHERE state='scheduled' AND remind_at<=? ORDER BY remind_at,id",timestamp()); for(const r of rows) this.changeState(r.id,'remind','scheduled','active'); return rows.length; });
  }
  transition(note_id:Id,action:string,options:{expected_states?:Set<string>|null;expected_updated_at?:string|null;allow_unchanged?:boolean;pi_session_id?:string|null}={}):boolean {
    const session=validatePiSession(options.pi_session_id);
    if(session!==null) {
      if(action!=='start') throw new NoteError('Pi sessions can only be recorded when starting a task.');
    }
    const target=({start:'in_progress',reset:'active',done:'done',rm:'removed',restore:'active'} as Record<string,string>)[action];
    if(!target) throw new NoteError(`Unknown action ${action}.`);
    return this.transaction(()=>{
      const r=this.row('SELECT state,updated_at,pi_sessions FROM notes WHERE id=?',note_id);
      if(options.expected_states!=null&&(!r||!options.expected_states.has(r.state))) return false;
      if(!r) throw new NoteError(`No note with ID ${note_id}.`);
      if(options.expected_updated_at!=null&&r.updated_at!==options.expected_updated_at) return false;
      if(r.state===target&&!options.allow_unchanged) return false;
      if((['start','reset'].includes(action)&&['done','removed','scheduled'].includes(r.state))||(action==='done'&&['removed','scheduled'].includes(r.state))) throw new NoteError(`Note ${note_id} is ${r.state}; restore it first.`);
      if(r.state!==target) this.changeState(note_id,action,r.state,target);
      if(session!==null) { const sessions:string[]=JSON.parse(r.pi_sessions); if(!sessions.includes(session)) { sessions.push(session); this.run('UPDATE notes SET pi_sessions=? WHERE id=?',JSON.stringify(sessions).replaceAll(',',', '),note_id); } }
      return true;
    });
  }
  archived_notes():Note[] { return this.query("WITH archived_events AS (SELECT note_id,MAX(id) AS event_id FROM events WHERE action IN ('done','rm','import') AND state IN ('done','removed') GROUP BY note_id) SELECT notes.*,COALESCE(events.occurred_at,notes.updated_at) AS archived_at FROM notes LEFT JOIN archived_events ON archived_events.note_id=notes.id LEFT JOIN events ON events.id=archived_events.event_id WHERE notes.state IN ('done','removed') ORDER BY archived_at DESC,notes.id DESC").map(noteFromRow); }
  notes(options:{all_states?:boolean}={}):Note[] {
    return this.query("WITH latest_reminder_event AS (SELECT note_id,MAX(id) AS event_id FROM events WHERE action IN ('schedule','remind','done','rm') GROUP BY note_id), latest_agent_event AS (SELECT note_id,MAX(id) AS agent_event_id FROM events WHERE action='agent' GROUP BY note_id) SELECT notes.*, COALESCE(agent_events.agent_event_id,0) AS agent_event_id, CASE WHEN events.action='remind' THEN events.previous_remind_at END AS reminder_due_at FROM notes LEFT JOIN latest_agent_event AS agent_events ON agent_events.note_id=notes.id LEFT JOIN latest_reminder_event ON latest_reminder_event.note_id=notes.id LEFT JOIN events ON events.id=latest_reminder_event.event_id"+(options.all_states?'':" WHERE notes.state IN ('active','in_progress')")+' ORDER BY notes.id').map(noteFromRow);
  }
  get(note_id:Id):Note {
    const row=this.row("SELECT notes.*, COALESCE((SELECT MAX(id) FROM events WHERE note_id=notes.id AND action='agent'),0) AS agent_event_id FROM notes WHERE id=?",note_id);
    if(!row) throw new NoteError(`No note with ID ${note_id}.`); return noteFromRow(row);
  }
  private saveSelection(id:Id,cwd:string):void { this.run('INSERT INTO agent_selections(cwd,note_id) VALUES (?,?) ON CONFLICT(cwd) DO UPDATE SET note_id=excluded.note_id',resolvePath(cwd),id); }
  selected(cwd:string):Note|null { const r=this.row("SELECT notes.* FROM agent_selections JOIN notes ON notes.id=note_id WHERE cwd=? AND state IN ('active','in_progress')",resolvePath(cwd)); return r?noteFromRow(r):null; }
  select(note_id:Id,cwd:string):Note {
    return this.transaction(()=>{ const note=this.get(note_id); if(!live(note.state)) throw new NoteError(`Note ${note_id} is ${note.state}; restore it first.`); if(note.state==='active') this.changeState(note_id,'start',note.state,'in_progress'); this.saveSelection(note_id,cwd); return this.get(note_id); });
  }
  update_agent(note_id:Id,fields:AgentNotes,remove:string[],options:Revision):Note {
    const {patch,deleted}=validateAgentPatch(fields,remove);
    return this.transaction(()=>{
      const note=this.get(note_id); if(!live(note.state)||note.updated_at!==options.expected_updated_at) throw new NoteError('This task changed elsewhere. Read it again before updating.');
      const updated=Object.fromEntries([...Object.entries(note.agent_notes).filter(([k])=>!deleted.has(k)),...patch]);
      const encoded=agentJSON(updated), previous=agentJSON(note.agent_notes);
      if(Object.keys(updated).length>64||Buffer.byteLength(encoded,'utf8')>32768) throw new NoteError('Agent notes cannot exceed 64 fields or 32 KiB of JSON.');
      if(encoded===previous) return note;
      const when=timestamp(note.updated_at); this.run('UPDATE notes SET agent_notes=?,updated_at=? WHERE id=?',encoded,when,note_id);
      this.run("INSERT INTO events(note_id,action,previous_state,state,occurred_at,text,previous_text,tag,previous_tag,agent_notes,previous_agent_notes) VALUES (?,'agent',?,?,?,?,?,?,?,?,?)",note_id,note.state,note.state,when,note.text,note.text,note.tag,note.tag,encoded,previous);
      return this.get(note_id);
    });
  }
  private eventPage(after:bigint|null,limit:number):{cursor:bigint;rows:Row[]} {
    const maximum=9007199254740991n;
    if(after!==null&&(typeof after!=='bigint'||after<0n||after>maximum)) throw new NoteError('Cursor must be a nonnegative safe integer.');
    if(typeof limit!=='number'||!Number.isInteger(limit)||limit<1||limit>1000) throw new NoteError('Limit must be between 1 and 1000.');
    const tail=this.row('SELECT COALESCE(MAX(id),0) AS tail FROM events')!.tail as bigint;
    if(tail>maximum) throw new NoteError('Event history exceeds the safe cursor range.');
    if(after===null) return {cursor:tail,rows:[]};
    if(after>tail) throw new NoteError('Cursor is ahead of current event history.');
    const rows=this.query('SELECT * FROM events WHERE id>? AND id<=? ORDER BY id LIMIT ?',after,tail,limit);
    return {cursor:rows.length?rows.at(-1)!.id:after,rows};
  }
  completion_events(after:bigint|null=null,limit:number=256):{cursor:bigint;events:Row[]} {
    const {cursor,rows}=this.eventPage(after,limit); const events=[];
    for(const r of rows) if(r.action==='done'&&r.state==='done'&&live(r.previous_state)) { this.safeTask(r.note_id); events.push({id:r.id,task_id:r.note_id,timestamp:r.occurred_at}); }
    return {cursor,events};
  }
  private safeTask(id:bigint):void { if(id>9007199254740991n) throw new NoteError('Task ID exceeds the safe integer range.'); }
  /** Task-level history: one event per committed action, with the handoff fields held just before it. Lists are given in text form. */
  task_events(after:bigint|null=null,limit:number=256):{cursor:bigint;events:Row[]} {
    const {cursor,rows}=this.eventPage(after,limit), events:Row[]=[];
    const names:Record<string,string>={add:'created',edit:'edited',tag:'tagged',start:'started',done:'completed',rm:'removed',restore:'restored',schedule:'scheduled'};
    for(const r of rows) {
      const event=names[r.action];
      if(!event||(r.action==='done'||r.action==='rm')&&r.state===r.previous_state) continue;
      this.safeTask(r.note_id);
      events.push({id:r.id,taskId:r.note_id,event,fields:agentTexts(JSON.parse(r.previous_agent_notes??r.agent_notes??'{}'))});
    }
    return {cursor,events};
  }
  /** Field changes compared and reported in text form, so storing a text value as an equal list is no event. */
  field_events(after:bigint|null=null,limit:number=256):{cursor:bigint;events:Row[]} {
    const {cursor,rows}=this.eventPage(after,limit), events:Row[]=[];
    const actions=new Set(['agent','edit','tag','start','reset','done','rm','restore','schedule','remind']);
    for(const r of rows) {
      if(!actions.has(r.action)) continue;
      const before=agentTexts(live(r.previous_state)?JSON.parse(r.previous_agent_notes):{});
      const afterFields=agentTexts(live(r.state)?JSON.parse(r.agent_notes):{});
      for(const key of [...new Set([...Object.keys(before),...Object.keys(afterFields)])].sort(codepointCompare)) {
        const had=Object.hasOwn(before,key),has=Object.hasOwn(afterFields,key);
        const previous=had?before[key]:null,value=has?afterFields[key]:null;
        if(previous===value) continue; this.safeTask(r.note_id);
        events.push({id:r.id,taskId:r.note_id,field:key,event:!had?'added':!has?'removed':'changed',value,previousValue:previous});
      }
    }
    return {cursor,events};
  }
  history(note_id:Id|null=null):Row[] {
    if(note_id!==null&&!this.row('SELECT 1 FROM notes WHERE id=?',note_id)) throw new NoteError(`No note with ID ${note_id}.`);
    return note_id===null?this.query('SELECT * FROM events ORDER BY id'):this.query('SELECT * FROM events WHERE note_id=? ORDER BY id',note_id);
  }
  // Images live in their own table, created on first use, so earlier backends still open this schema-8 database.
  private hasImages():boolean { return !!this.row("SELECT 1 FROM sqlite_master WHERE type='table' AND name='images'"); }
  /** Read-only counts: tasks by state, stored images and their bytes, and history events. */
  stats():{tasks:Record<NoteState,number>;images:{count:number;bytes:number};events:number} {
    const tasks:Record<NoteState,number>={active:0,in_progress:0,scheduled:0,done:0,removed:0};
    for(const r of this.query('SELECT state,COUNT(*) AS count FROM notes GROUP BY state')) if(Object.hasOwn(tasks,r.state)) tasks[r.state as NoteState]=Number(r.count);
    const images=this.hasImages()?this.row('SELECT COUNT(*) AS count,COALESCE(SUM(LENGTH(bytes)),0) AS bytes FROM images')!:{count:0n,bytes:0n};
    return {tasks,images:{count:Number(images.count),bytes:Number(images.bytes)},events:Number(this.row('SELECT COUNT(*) AS count FROM events')!.count)};
  }
  /** Stores image bytes once by their SHA-256 hash. */
  add_image(bytes:Uint8Array):ImageInfo&{hash:string;changed:boolean} {
    const info=imageInfo(bytes), hash=createHash('sha256').update(bytes).digest('hex');
    return this.transaction(()=>{
      this.connection.exec('CREATE TABLE IF NOT EXISTS images (hash TEXT PRIMARY KEY NOT NULL, mime TEXT NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL, bytes BLOB NOT NULL, created_at TEXT NOT NULL)');
      const changed=this.run('INSERT OR IGNORE INTO images(hash,mime,width,height,bytes,created_at) VALUES (?,?,?,?,?,?)',hash,info.mime,info.width,info.height,bytes,timestamp()).changes>0;
      return {...info,hash,changed};
    });
  }
  image(hash:string):{mime:string;bytes:Uint8Array}|null {
    if(!this.hasImages()) return null;
    const r=this.row('SELECT mime,bytes FROM images WHERE hash=?',hash); return r?{mime:r.mime,bytes:r.bytes}:null;
  }
  /** Deletes images that no task text (in any state) or kept draft references. History is not a reference. */
  prune_images(keep:Iterable<string>):string[] {
    return this.transaction(()=>{
      if(!this.hasImages()) return [];
      const used=new Set(keep);
      for(const r of this.query('SELECT text FROM notes')) for(const hash of imageHashes(r.text)) used.add(hash);
      const removed=this.query('SELECT hash FROM images ORDER BY hash').map(r=>r.hash as string).filter(hash=>!used.has(hash));
      for(const hash of removed) this.run('DELETE FROM images WHERE hash=?',hash);
      return removed;
    });
  }
  private rewrite(id:Id,action:'edit'|'tag',text:string,tag:string|null):void {
    const r=this.row('SELECT * FROM notes WHERE id=?',id)!, when=timestamp(r.updated_at);
    this.run('UPDATE notes SET text=?,tag=?,updated_at=? WHERE id=?',text,tag,when,id);
    this.run('INSERT INTO events(note_id,action,previous_state,state,occurred_at,text,previous_text,tag,previous_tag,remind_at,previous_remind_at,agent_notes,previous_agent_notes) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',id,action,r.state,r.state,when,text,r.text,tag,r.tag,r.remind_at,r.remind_at,r.agent_notes,r.agent_notes);
  }
  private phoneTransition(id:Id,from:string,to:PhoneState):void {
    // A task not open here is started or completed as the open task it was on the phone, so the events read as for any other.
    if(from!=='active'&&from!=='in_progress'&&(to==='in_progress'||to==='done')) { this.changeState(id,'restore',from,'active'); from='active'; }
    const action=to==='in_progress'?'start':to==='done'?'done':to==='deleted'?'rm':from==='in_progress'?'reset':'restore';
    this.changeState(id,action,from,{open:'active',in_progress:'in_progress',done:'done',deleted:'removed'}[to]);
  }
  /**
   * Merges the phone's changed tasks into the notes and returns what the phone must change in turn.
   *
   * `phone_tasks` holds, per synced note, the text, tag and state the phone has, and in `pending` those the last reply
   * told it to take, `sent` if that reply held them. The phone has taken them exactly when it names that reply in `last`; otherwise it never saw it. A
   * side changed a value if its own differs from the phone's last known one. A value only one side changed is taken;
   * where both did, the computer's stays, and a text the phone changed too is added as a new task marked `[phone]`.
   *
   * Notes reach the phone when they are `active`; from then on every change to them does. The same request sent again
   * changes nothing more, so a phone without a reply simply repeats it.
   */
  phone_sync(request:PhoneSync):{reply:Record<string,unknown>;report:PhoneReport|null} {
    return this.transaction(()=>{
      // Created on first use, like the images table, so earlier backends still open this schema-8 database.
      this.connection.exec('CREATE TABLE IF NOT EXISTS phone_tasks (note_id INTEGER PRIMARY KEY REFERENCES notes(id), phone_id INTEGER UNIQUE, text TEXT NOT NULL, tag TEXT, state TEXT NOT NULL, pending TEXT, sent INTEGER NOT NULL DEFAULT 0)');
      this.connection.exec('CREATE TABLE IF NOT EXISTS phone_link (id INTEGER PRIMARY KEY CHECK (id = 1), link TEXT NOT NULL, seq INTEGER NOT NULL)');
      const link=this.row('SELECT link,seq FROM phone_link');
      // Another phone, one that lost its data, or a database older than the phone's last sync: what is saved as agreed
      // says nothing about this phone.
      if(!link||link.link!==request.link||BigInt(request.last)>link.seq) {
        const fresh=randomUUID(); this.run('DELETE FROM phone_tasks'); this.run('INSERT OR REPLACE INTO phone_link(id,link,seq) VALUES (1,?,0)',fresh);
        return {reply:{reset:true,link:fresh},report:null};
      }
      // A deletion was sent without text and tag: the phone's last ones stay what it knows.
      if(BigInt(request.last)===link.seq) {
        this.run("UPDATE phone_tasks SET text=pending->>'text',tag=pending->>'tag' WHERE sent AND pending->>'state'<>'deleted'");
        this.run("UPDATE phone_tasks SET state=pending->>'state',pending=NULL WHERE sent");
      }
      this.run('UPDATE phone_tasks SET sent=0 WHERE sent');
      const report:PhoneReport={tags:[],conflicts:[],added:[],sent:[],changes:[],removed:[],refused:[]};
      const ids:[number,Id][]=[], refused:number[]=[], seen=new Set<Id>(), copies=new Set<Id>();
      // The report names tasks by their titles: the texts themselves go to the phone only.
      const title=(text:string)=>Array.from(text.split('\n',1)[0]).slice(0,200).join('');
      // As registerTag chooses: the tag as spelt, else the first saved one that differs only by case.
      const spelt=new Set(this.tags()), tags=new Map<string,string>(); for(const name of spelt) if(!tags.has(caseFold(name))) tags.set(caseFold(name),name);
      const register=(tag:string|null)=>{
        if(tag===null||spelt.has(tag)) return tag;
        const saved=tags.get(caseFold(tag)); if(saved!==undefined) return saved;
        this.run('INSERT INTO tags(name,default_folder) VALUES (?,NULL)',tag); spelt.add(tag); tags.set(caseFold(tag),tag); report.tags.push(tag); return tag;
      };
      const clean=(task:PhoneTask):[string,string|null]|null=>{
        try { return [validate_text(task.text),validate_tag(task.tag)]; }
        catch(e) { if(!(e instanceof NoteError)) throw e; refused.push(task.id); report.refused.push({text:title(task.text),error:e.message}); return null; }
      };
      type Values={text:string;tag:string|null;state:PhoneState};
      const save=(id:Id,has:Values,pending:Values|null)=>this.run('UPDATE phone_tasks SET text=?,tag=?,state=?,pending=? WHERE note_id=?',has.text,has.tag,has.state,pending&&JSON.stringify(pending),id);
      for(const task of request.tasks) {
        checkCancelled();
        const row=task.pc!==null?this.row('SELECT * FROM phone_tasks WHERE note_id=?',task.pc):this.row('SELECT * FROM phone_tasks WHERE phone_id=?',task.id);
        if(!row) {
          // Deleted before the computer ever had it, or a number this computer never gave out.
          if(task.state==='deleted'||task.pc!==null) continue;
          const values=clean(task); if(!values) continue;
          const text=values[0], tag=register(values[1]), id=this.insert(text,'active','add',timestamp(),tag);
          if(task.state!=='open') this.phoneTransition(id,'active',task.state);
          this.run('INSERT INTO phone_tasks(note_id,phone_id,text,tag,state,pending) VALUES (?,?,?,?,?,?)',id,task.id,text,tag,task.state,text===task.text&&tag===task.tag?null:JSON.stringify({text,tag,state:task.state}));
          ids.push([task.id,id]); seen.add(id); report.added.push({id,text:title(text)});
          continue;
        }
        const id=row.note_id as Id, note=this.row('SELECT * FROM notes WHERE id=?',id)!;
        seen.add(id); if(task.pc===null) ids.push([task.id,id]);
        const has:Values={text:row.text,tag:row.tag,state:row.state}, mine:Values={text:note.text,tag:note.tag,state:phoneState(note.state)};
        // A deleted task says nothing of its text and tag, and one that cannot be saved changes nothing here.
        const gone=task.state==='deleted', values=gone?null:clean(task), phone:Values=gone?{...has,state:'deleted'}:values?{text:values[0],tag:values[1],state:task.state}:has;
        if(phone.tag!==has.tag) phone.tag=register(phone.tag);
        const pick=<T>(known:T,own:T,other:T):T=>own===known?other:own;
        const merged:Values={text:pick(has.text,mine.text,phone.text),tag:pick(has.tag,mine.tag,phone.tag),state:pick(has.state,mine.state,phone.state)};
        const copied=merged.text!==phone.text&&phone.text!==has.text;
        if(copied) {
          // A text at the length limit loses its end to the mark.
          const marked=phoneCopy(phone.text), copyText=codepointLength(marked)>32768?validate_text(phoneCopy(Array.from(phone.text).slice(0,32760).join(''))):marked;
          const copy=this.insert(copyText,'active','add',timestamp(),register(phone.tag));
          copies.add(copy); report.conflicts.push({id,text:title(merged.text),copy,copyText:title(copyText)});
        }
        if(merged.text!==mine.text) this.rewrite(id,'edit',merged.text,mine.tag);
        if(merged.tag!==mine.tag) this.rewrite(id,'tag',merged.text,merged.tag);
        if(merged.state!==mine.state) this.phoneTransition(id,note.state,merged.state);
        // The phone has what it sent; where that is not the outcome, it is told.
        const same=!!(gone||values)&&merged.state===task.state&&(gone||merged.text===task.text&&merged.tag===task.tag), pending=same?null:JSON.stringify(merged);
        const entry={id,text:title(merged.text),state:merged.state};
        if(merged.state==='deleted'&&mine.state!=='deleted') report.removed.push({id,text:entry.text,revision:this.row('SELECT updated_at FROM notes WHERE id=?',id)!.updated_at});
        else for(const what of ['text','tag','state'] as const)
          if(merged[what]!==mine[what]) report.changes.push({...entry,what,by:'phone'});
          else if(merged[what]!==phone[what]&&pending!==row.pending&&!(what==='text'&&copied)) report.changes.push({...entry,what,by:'computer'});
        save(id,!same?phone:merged.state==='deleted'?{...has,state:'deleted'}:merged,same?null:merged);
      }
      // What changed here alone: the phone still has what it had.
      for(const row of this.query('SELECT phone_tasks.*,notes.text AS note_text,notes.tag AS note_tag,notes.state AS note_state FROM phone_tasks JOIN notes ON notes.id=note_id ORDER BY note_id')) {
        if(seen.has(row.note_id)) continue;
        const has:Values={text:row.text,tag:row.tag,state:row.state}, mine:Values={text:row.note_text,tag:row.note_tag,state:phoneState(row.note_state)};
        // A task the phone lacks has no text to compare, and stays unknown to it while it is removed here.
        const changed=(['text','tag','state'] as const).filter(what=>mine[what]!==has[what]&&(what==='state'||has.state!=='deleted'&&mine.state!=='deleted'));
        // A correction of what the phone sent, such as a trimmed text, differs from nothing here and still waits to be sent.
        const now=JSON.stringify(mine), pending=changed.length||row.pending===now?now:null;
        if(pending===row.pending) continue;
        for(const what of changed) report.changes.push({id:row.note_id,text:title(mine.text),what,by:'computer',state:mine.state});
        save(row.note_id,has,changed.length?mine:null);
      }
      // A note the phone lacks is, to it, a deleted one.
      // One reply carries at most 32 MiB of tasks, each counted with room for its `pc`. What does not fit waits for the
      // sync the phone starts on `more`: a changed task stays pending, a new one stays unknown to the phone.
      let more=false, room=PHONE_REPLY_BYTES-Number(this.row('SELECT COALESCE(SUM(LENGTH(CAST(pending AS BLOB))+32),0) AS bytes FROM phone_tasks WHERE pending IS NOT NULL')!.bytes);
      for(const note of this.query("SELECT id,text,tag FROM notes WHERE state='active' AND id NOT IN (SELECT note_id FROM phone_tasks) ORDER BY id")) {
        const pending=JSON.stringify({text:note.text,tag:note.tag,state:'open'});
        if((room-=Buffer.byteLength(pending)+32)<0) { more=true; break; }
        this.run("INSERT INTO phone_tasks(note_id,phone_id,text,tag,state,pending) VALUES (?,NULL,'',NULL,'deleted',?)",note.id,pending);
        if(!copies.has(note.id)) report.sent.push({id:note.id,text:title(note.text)});
      }
      // Numbers beyond what JSON carries exactly would reach the phone rounded.
      if((this.row('SELECT COALESCE(MAX(id),0) AS id FROM notes')!.id as bigint)>9007199254740991n) throw new NoteError('Task IDs exceed the supported range.');
      const tasks:object[]=[]; let bytes=0;
      for(const r of this.query('SELECT note_id,pending FROM phone_tasks WHERE pending IS NOT NULL ORDER BY note_id')) {
        if((bytes+=Buffer.byteLength(r.pending)+32)>PHONE_REPLY_BYTES) { more=true; break; }
        this.run('UPDATE phone_tasks SET sent=1 WHERE note_id=?',r.note_id);
        const values=JSON.parse(r.pending) as Values; tasks.push(values.state==='deleted'?{pc:r.note_id,state:values.state}:{pc:r.note_id,...values});
      }
      const seq=(link.seq as bigint)+1n; this.run('UPDATE phone_link SET seq=?',seq);
      return {reply:{seq,ids,tasks,tags:this.tags(),refused,...(more?{more}:{})},report};
    });
  }
  import_notes(source:string,entries:[string,string,string|null][]):ImportSummary|null {
    const clean=validateImportEntries(entries);
    return this.transaction(()=>{
      if(this.row('SELECT 1 FROM imports WHERE source=?',source)) return null;
      if(!clean.length) return {notes:0,tags:0};
      const count=this.tags().length,when=timestamp();
      for(const [text,state,tag] of clean) { checkCancelled(); this.insert(text,state,'import',when,this.registerTag(tag)); }
      this.run('INSERT INTO imports(source,imported_at,note_count) VALUES (?,?,?)',source,when,clean.length);
      return {notes:clean.length,tags:this.tags().length-count};
    });
  }
}
