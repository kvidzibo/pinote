import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { dirname, isAbsolute } from 'node:path';
import { privateDirectory, privateFile, resolvePath, checkCancelled, log } from './runtime.ts';
import { NoteError, strip, validate_text, validate_tag, validate_folder, validate_new_folder, create_folder, caseFold, codepointCompare, agentJSON, agentTexts, validateAgentPatch, type AgentNotes, validatePiSession, validateImportEntries } from './compat.ts';
import { timestamp } from './time.ts';
import { lockStarted, lockEnded } from './timings.ts';
import { reviewLinks } from '../../pi/pull-requests.js';
import { taskTitle } from '../../pi/task-title.ts';
import { capacitySQL, judgedContent, LAST_START, LocalStore } from '../../pi/extension/local-store.ts';
import { migrateToEight, migrateAgentTasks, migrateDispatch, migrateQueue, migrateReviews, migrateCompletionKind, migratePendingReviews, migrateChains } from './schema.ts';
import { eventWriter, migrateHistory } from './history.ts';
import { createHash } from 'node:crypto';
import { decodeImage, imageHashes, imageInfo, MARKDOWN, type ImageInfo, type StoredInfo } from './images.ts';
import type { Preview } from './preview.ts';
export { NoteError, markdown } from './compat.ts';
export type Id = bigint;
export type NoteState = 'active'|'in_progress'|'done'|'removed'|'scheduled';
type AgentStatus = 'assigned'|'working'|'needs_input'|'complete'|null;
type Origin = {session?:string|null; related?:Id|null};
type Review = {status:AgentStatus; report?:string|null; feedback?:string|null; accepted?:boolean};
const delegated = 'Unassign this task before using ordinary task actions.';
const reviewing = 'Return this task for changes or unassign it before editing.';
export interface Note { id:Id; text:string; state:NoteState; created_at:string; updated_at:string; tag:string|null; remind_at:string|null; reminder_due_at:string|null; reminder_event_at?:string|null; archived_at:string|null; agent_notes:AgentNotes; agent_event_id:bigint; pi_sessions:string[];
  worker_launch_id?:string;
  review_launch_id?:string;
  unassigned_worker?:{launch:string;session:string};
  waiting_for_prs?:boolean;
  agent_status:AgentStatus; agent_report:string|null; agent_feedback:string|null;
  agent_origin:'agent'|null; creator_session:string|null; related_task_id:Id|null;
}
export interface ImportSummary { notes:number; tags:number }
export interface PhoneTransfer {
  images?:Record<string,string|null>;
  batch:string;
  tasks:{id:number;text:string;tag:string|null;state:'open'|'in_progress'|'done'}[];
}
export type ChainStatus = 'waiting'|'ready'|'started'|'failed';
export interface Chain { id:Id; steps:{id:Id;title:string;state:NoteState;status:ChainStatus;error?:string}[][] }
export interface ChainFinished { id:Id; text:string; tag:string|null; updated_at:string; accepted:boolean; progress:boolean }
/** A task deferred on this desktop without a date, as Electron saves it: see its inLater(). */
export interface Deferral { id:number; created:string; event:string|null }
/** A task shown by its title, such as one that followed from another. */
export interface OutcomeTask { id:number; title:string; state:string }
/** A task the judge suggests to create once another one is done. `chosen`: the user ticked or unticked it. `created`: the task made from it. */
export interface SuggestedTask { id:number; title:string; /** One line about it, or of more than one, the whole task as its agent drafted it, with its title. */ text:string; important:boolean; ticked:boolean; chosen:boolean; created:number|null; /** Created with others, it is the step after them in a chain. */ linked?:true }
type Row=Record<string,any>;
type Revision={expected_updated_at:string; autosave?:boolean};
type TransitionOptions={expected_states?:Set<string>|null;expected_updated_at?:string|null;allow_unchanged?:boolean;pi_session_id?:string|null;
  /** The judge completes the task, for this stop. */ judged?:string;
  /** Hears which suggested tasks were created with it, once both are saved. */ created?:(followUps:CreatedFollowUps)=>void};
type CreatedFollowUps={task:number;run:string;tasks:{id:number;title:string}[]; linked?:boolean};
const live=(state:string)=>state==='active'||state==='in_progress';
const missingTag='This tag no longer exists. Reopen Tags and try again.';
const missingChain='This task chain no longer exists.';
const titleSQL=(text:string)=>`substr(${text},1,instr(${text}||char(10),char(10))-1)`;
const shortTitle=(title:string)=>[...title].slice(0,200).join('');
const stale='This task changed elsewhere. Close and reopen the editor or tag menu, then try again.';
function noteFromRow({agent_accepted,...row}:Row):Note { return {tag:null,remind_at:null,reminder_due_at:null,archived_at:null,agent_event_id:0n,...row,agent_notes:JSON.parse(row.agent_notes),pi_sessions:JSON.parse(row.pi_sessions)} as Note; }

export class CreationConflict extends NoteError {
  readonly outcome:'parent_changed'|'tag_changed';
  constructor(outcome:'parent_changed'|'tag_changed') {
    super(outcome==='parent_changed'?'The follow-up parent is no longer available.':'The saved tag changed or no longer exists.');
    this.outcome=outcome;
  }
}
export class Store {
  public connection:DatabaseSync;
  private append:ReturnType<typeof eventWriter>;
  private readonly database:string;
  private lastUsed?:number;
  private readonly folderForNewTag?: (tag:string)=>string|null;
  /** readOnly neither creates nor migrates the database: it must already be at the current schema. */
  constructor(path:string, options:{timeout?:number;readOnly?:boolean;folderForNewTag?:(tag:string)=>string|null}={}) {
    this.database=path;
    this.folderForNewTag=options.folderForNewTag;
    if(!options.readOnly) { privateDirectory(dirname(path)); privateFile(path); }
    this.connection=new DatabaseSync(path,{readOnly:options.readOnly===true});
    try {
      const timeout=options.timeout??10;
      if(!Number.isFinite(timeout)||timeout<0) throw new RangeError('timeout must be nonnegative');
      this.connection.exec(`PRAGMA busy_timeout = ${Math.min(2147483647,Math.floor(timeout*1000))}`);
      this.connection.exec('PRAGMA foreign_keys = ON');
      // The first read can wait for a writer in another process.
      const started=lockStarted();
      let version:SQLInputValue|undefined;
      try { version=this.row('PRAGMA user_version')!.user_version; } finally { lockEnded(started); }
      if(version!==17n) {
        if(options.readOnly) throw new NoteError('This database is not at the current version yet.');
        this.transaction(()=>{
          const version=Number(this.row('PRAGMA user_version')!.user_version);
          if(version===17) return;
          if(version<0||version===10||version>17) throw new NoteError(`Unsupported database version ${version}; update pinote.`);
          if(version<8) migrateToEight(this.connection,version);
          if(version<9) migrateHistory(this.connection);
          if(version<11) migrateAgentTasks(this.connection);
          if(version<12) migrateDispatch(this.connection);
          if(version<13) migrateQueue(this.connection);
          if(version<14) migrateReviews(this.connection);
          if(version<15) migrateCompletionKind(this.connection);
          if(version<16) migratePendingReviews(this.connection);
          migrateChains(this.connection);
        });
      }
      this.append=eventWriter(this.connection);
    } catch(e) { this.connection.close(); throw e; }
  }
  close():void { this.connection.close(); }
  query(sql:string,...params:SQLInputValue[]):Row[] { const s=this.connection.prepare(sql); s.setReadBigInts(true); return s.all(...params); }
  row(sql:string,...params:SQLInputValue[]):Row|undefined { const s=this.connection.prepare(sql); s.setReadBigInts(true); return s.get(...params); }
  private run(sql:string,...params:SQLInputValue[]) { const s=this.connection.prepare(sql); s.setReadBigInts(true); return s.run(...params); }
  private transaction<T>(action:()=>T, fence?:{inbox:LocalStore;launch:string}):T {
    checkCancelled();
    // Acquire reader exclusion before work, so COMMIT cannot wait on another
    // reader and then succeed after cancellation. Journal mode stays unchanged.
    const started=lockStarted();
    try { this.connection.exec('BEGIN EXCLUSIVE'); } finally { lockEnded(started); }
    try {
      checkCancelled();
      const result=action();
      const commit=()=>{
        if(fence?.inbox.pendingActivity(fence.launch))
          throw new NoteError('Worker activity changed. Wait for the next notification.');
        // The main thread records signals even during synchronous SQLite/import work.
        checkCancelled();
        this.connection.exec('COMMIT');
      };
      if(fence) fence.inbox.withActivityLock(commit);
      else commit();
      return result;
    }
    catch(e) { this.connection.exec('ROLLBACK'); throw e; }
  }
  /** The ID for a new task when a restored database is behind the local history: another task's runs must not become its own. Null otherwise. */
  private unusedId():number|null {
    if(this.lastUsed===undefined) {
      try { this.lastUsed=LocalStore.lastTask(this.database); }
      catch(error) { throw new NoteError(`Cannot add a task: ${this.database}.local.db is unreadable, so its task numbers could be reused. Make it readable only by you (chmod 600) or set it aside. ${(error as Error).message}`); }
    }
    const last=Number(this.row("SELECT seq FROM sqlite_sequence WHERE name='notes'")?.seq??0);
    if(this.lastUsed<=last) return null;
    log('info',`Tasks end at #${last} but local history at #${this.lastUsed}; skipping the used IDs`);
    return this.lastUsed+1;
  }
  private insert(text:string,state:string,action:string,when:string,tag:string|null,agent_notes='{}',options:{assign?:boolean;origin?:Origin}={}):Id {
    const {assign,origin}=options;
    const id=this.run(`INSERT INTO notes(id,text,state,created_at,updated_at,tag,agent_notes,agent_status,agent_origin,creator_session,related_task_id)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`,this.unusedId(),text,state,when,when,tag,agent_notes,assign?'assigned':null,origin?'agent':null,validatePiSession(origin?.session),origin?.related??null).lastInsertRowid as bigint;
    this.append({note_id:id,action,previous_state:null,state,occurred_at:when,text,tag,agent_notes,previous_agent_notes:'{}'});
    return id;
  }
  add(text:string, options:{tag?:string|null;assign?:boolean}={}):Id { return this.addEach(text,[options.tag??null],options)[0]; }
  /** Adds the text once per tag: all of them, or none. `link` chains them in that order. */
  addEach(text:string, tags:(string|null)[], options:{assign?:boolean;link?:boolean}={}):Id[] {
    text=validate_text(text); const names=tags.map(tag=>validate_tag(tag));
    return this.transaction(()=>{
      const ids=[...new Set(names.map(name=>this.registerTag(name)))].map(tag=>this.insert(text,'active','add',timestamp(),tag,'{}',options));
      if(options.link) this.planChain(ids.map(id=>[id]))();
      return ids;
    });
  }
  addFollowUp(parent:Id,text:string,tag:string,options:{creator?:string;launch?:string;preview?:Preview;requestId?:string;after?:Id[]}={}):Note {
    text=validate_text(text);
    const {creator,launch,preview,requestId,after}=options, session=validatePiSession(creator);
    return this.transaction(()=>{
      // Recover a committed request, not a match against mutable task contents.
      // Like images, this optional table needs no migration for older readers.
      let fingerprint:string|undefined;
      if(requestId!==undefined) {
        this.connection.exec(`CREATE TABLE IF NOT EXISTS follow_up_requests (
          request_id TEXT PRIMARY KEY NOT NULL, fingerprint TEXT NOT NULL, note_id INTEGER NOT NULL REFERENCES notes(id)
        )`);
        const hash=createHash('sha256').update(JSON.stringify([String(parent),session,launch,text,tag,preview?.alt,...(after?[after.map(String)]:[])]));
        if(preview) hash.update(preview.bytes);
        fingerprint=hash.digest('hex');
        const prior=this.row('SELECT fingerprint,note_id FROM follow_up_requests WHERE request_id=?',requestId);
        if(prior) {
          if(prior.fingerprint!==fingerprint) throw new NoteError('This request ID was used for a different follow-up.');
          return this.get(prior.note_id);
        }
      }
      // Only the attached worker can follow up on a delegated task. A stale worker
      // must not fall back to ordinary selection after unassignment.
      const row=this.row(`SELECT n.state,n.agent_status,d.launch_id,d.pi_session_id
        FROM notes n LEFT JOIN agent_dispatches d ON d.note_id=n.id WHERE n.id=?`,parent);
      if(!row||!live(row.state)||(launch===undefined ? row.agent_status!==null :
        !session||row.pi_session_id!==session||row.launch_id!==launch||!['working','needs_input'].includes(row.agent_status)))
        throw new CreationConflict('parent_changed');
      this.requireSavedTag(tag);
      const link=after&&this.planAfter(after);
      const id=this.insert(this.withPreview(text,preview),'active','add',timestamp(),tag,'{}',{origin:{session,related:parent}});
      link?.(id);
      if(requestId!==undefined) this.run('INSERT INTO follow_up_requests VALUES (?,?,?)',requestId,fingerprint!,id);
      return this.get(id);
    });
  }
  /** `keepFields` limits the copied fields; without it all are copied. A copy of an archived task starts without fields. */
  duplicate(id:Id,revision:string,keepFields?:string[]):Note {
    return this.transaction(()=>{
      const source=this.get(id);
      const archived=source.state==='done'||source.state==='removed';
      if(!live(source.state)&&!archived||source.updated_at!==revision) throw new NoteError('This task changed elsewhere. Reopen its actions before duplicating it.');
      // A copy would inherit cleanup fields such as Worktrees without its sign-off gate.
      if(source.agent_status) throw new NoteError(delegated);
      // The text already references the stored images by hash.
      const fields=archived ? {} : keepFields ? Object.fromEntries(Object.entries(source.agent_notes).filter(([name])=>keepFields.includes(name))) : source.agent_notes;
      return this.get(this.insert(source.text,'active','add',timestamp(),source.tag,agentJSON(fields)));
    });
  }
  add_note(text:string,options:{tag?:string|null;requireSavedTag?:boolean;cwd?:string|null;origin?:Origin;preview?:Preview;attachments?:Preview[];after?:Id[]}={}):Note {
    text=validate_text(text); const tag=validate_tag(options.tag??null), cwd=options.cwd??null;
    if(cwd!==null&&!isAbsolute(cwd)) throw new NoteError('--cwd must be an absolute project directory.');
    return this.transaction(()=>{
      const related=options.origin?.related;
      if(related!=null && (related<1n || related>9007199254740991n || !this.row('SELECT 1 FROM notes WHERE id=?',related))) throw new NoteError('Invalid related task ID.');
      for(const attachment of options.attachments??[]) text=this.withPreview(text,attachment);
      // Checked first: a new tag may create a folder, which a rollback would leave behind.
      const link=options.after&&this.planAfter(options.after);
      const id=this.insert(this.withPreview(text,options.preview),'active','add',timestamp(),
        options.requireSavedTag ? this.requireSavedTag(options.tag) : this.registerTag(tag),'{}',{origin:options.origin});
      link?.(id);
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
  // Inside the insertion transaction: no normalization, case folding or registration.
  private requireSavedTag(tag:string|null|undefined):string {
    if(!tag||!this.row('SELECT 1 FROM tags WHERE name=?',tag)) throw new CreationConflict('tag_changed');
    return tag;
  }
  private registerTag(tag:string|null,folderIfNew:string|null=null):string|null {
    if(tag===null) return null;
    const tags=this.tags(); if(tags.includes(tag)) return tag;
    const match=tags.find(n=>caseFold(n)===caseFold(tag)); if(match!==undefined) return match;
    if(folderIfNew===null && this.folderForNewTag) folderIfNew=validate_new_folder(this.folderForNewTag(tag));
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
    const renamed=this.transaction(()=>{
      if(!this.row('SELECT 1 FROM tags WHERE name=?',a)) throw new NoteError(missingTag);
      if(a===b) return false;
      if(this.tags().some(n=>n!==a&&caseFold(n)===caseFold(b))) throw new NoteError('A tag with that name already exists. Choose another name.');
      this.run('INSERT INTO tags(name,default_folder) SELECT ?,default_folder FROM tags WHERE name=?',b,a);
      this.retagAll(a,b); this.run('DELETE FROM tags WHERE name=?',a); return true;
    });
    if(renamed) this.tagChanged(a,b); return renamed;
  }
  /** Every task `delete_tag` clears the tag from, and the open ones its `archive` removes. */
  tag_usage(name:string):{tasks:number;open:number} {
    const tag=validate_tag(name); if(tag===null||!this.row('SELECT 1 FROM tags WHERE name=?',tag)) throw new NoteError(missingTag);
    const r=this.row("SELECT COUNT(*) AS tasks, COUNT(CASE WHEN state IN ('active','in_progress','scheduled') THEN 1 END) AS open FROM notes WHERE tag=?",tag)!;
    return {tasks:Number(r.tasks),open:Number(r.open)};
  }
  /** `archive` also removes the tag's open tasks: active, in progress and scheduled. */
  delete_tag(name:string,archive=false):boolean {
    const tag=validate_tag(name); if(tag===null) throw new NoteError('Tag name cannot be empty.');
    const deleted=this.transaction(()=>{if(!this.row('SELECT 1 FROM tags WHERE name=?',tag)) throw new NoteError(missingTag);
      // Archived first, so each task's removal is recorded under the tag it had.
      if(archive) for(const r of this.query("SELECT id,state FROM notes WHERE tag=? AND state IN ('active','in_progress','scheduled') ORDER BY id",tag)) { checkCancelled(); this.changeState(r.id,'rm',r.state,'removed'); }
      this.retagAll(tag,null); this.run('DELETE FROM tags WHERE name=?',tag); return true;
    });
    this.tagChanged(tag,null); return deleted;
  }
  // Command history only. Without this record it shows a gone tag's runs under their task's current tag.
  private tagChanged(old:string,value:string|null):void { try { LocalStore.recordTagChange(this.database,old,value); } catch { /* The local store is busy or unavailable. */ } }
  private retagAll(old:string,value:string|null):void {
    for(const r of this.query('SELECT * FROM notes WHERE tag=?',old)) {
      checkCancelled();
      this.flushPending(r.id);
      const when=timestamp(r.updated_at); this.run('UPDATE notes SET tag=?,updated_at=? WHERE id=?',value,when,r.id);
      this.append({note_id:r.id,action:'tag',previous_state:r.state,state:r.state,occurred_at:when,text:r.text,previous_text:r.text,
        tag:value,previous_tag:old,remind_at:r.remind_at,previous_remind_at:r.remind_at,agent_notes:r.agent_notes,previous_agent_notes:r.agent_notes});
    }
  }
  edit(note_id:Id,text:string,options:Revision):boolean { return this.edit_with_revision(note_id,text,options)[0]; }
  edit_with_revision(note_id:Id,text:string,options:Revision):[boolean,string] {
    const value=validate_text(text);
    return this.transaction(()=>this.updateLocked(note_id,'edit',value,options));
  }
  set_tag(note_id:Id,tag:string|null,options:Revision&{folder?:string|null}):boolean { return this.set_tag_with_revision(note_id,tag,options)[0]; }
  set_tag_with_revision(note_id:Id,tag:string|null,options:Revision&{folder?:string|null;folderIfNew?:string|null}):[boolean,string] {
    const value=validate_tag(tag), folder=validate_folder(options.folder??null), folderIfNew=validate_new_folder(options.folderIfNew??null);
    return this.transaction(()=>this.updateLocked(note_id,'tag',value,options,folder,folderIfNew));
  }
  attachPreview(id:Id,preview:Preview,revision:string):Note {
    return this.transaction(()=>{
      this.updateLocked(id,'edit',preview,{expected_updated_at:revision});
      return this.get(id);
    });
  }
  private updateLocked(id:Id,action:'edit'|'tag',value:string|null|Preview,options:Revision,folder:string|null=null,folderIfNew:string|null=null):[boolean,string] {
    const r=this.row('SELECT * FROM notes WHERE id=?',id); if(!r||!live(r.state)||r.updated_at!==options.expected_updated_at) throw new NoteError(stale);
    if(action==='edit'&&r.agent_status==='complete') throw new NoteError(reviewing);
    if(value!==null&&typeof value==='object') value=this.withPreview(r.text,value);
    const text=action==='edit'?value:r.text; let tag=action==='tag'?value:r.tag;
    if(action==='tag'&&tag!==null) { tag=this.registerTag(tag,folderIfNew); if(folder!==null) this.run('UPDATE tags SET default_folder=? WHERE name=?',folder,tag); }
    if(text===r.text&&tag===r.tag) return [false,r.updated_at];
    const defer=action==='edit'&&options.autosave;
    if(defer) this.markPending(id); else this.flushPending(id);
    const when=timestamp(r.updated_at);
    this.run('UPDATE notes SET text=?,tag=?,updated_at=? WHERE id=?',text,tag,when,id);
    if(!defer) this.append({note_id:id,action,previous_state:r.state,state:r.state,occurred_at:when,text,previous_text:r.text,
      tag,previous_tag:r.tag,agent_notes:r.agent_notes,previous_agent_notes:r.agent_notes});
    return [true,when];
  }
  /** A generated summary of ordinary work. It keeps the revision: nothing the user or an agent wrote changes. Only the summary it replaces may be there, never a worker's report. */
  setSummary(id:Id,report:string,previous:string|null):boolean {
    return this.transaction(()=>this.run('UPDATE notes SET agent_report=? WHERE id=? AND agent_status IS NULL AND agent_report IS ?',report,id,previous).changes>0);
  }
  private changeState(id:Id,action:string|null,previous:string,target:string,remind_at:string|null=null,review?:Review):string {
    const r=this.row('SELECT * FROM notes WHERE id=?',id)!; const when=timestamp(r.updated_at);
    if(r.agent_status&&!review) throw new NoteError(delegated);
    // Ordinary transitions retain a forced completion's handoff, not an accepted review.
    if(!review&&!r.agent_accepted) review={status:null,report:r.agent_report,feedback:r.agent_feedback};
    this.flushPending(id);
    this.run(`UPDATE notes SET state=?,updated_at=?,remind_at=?,agent_status=?,agent_report=?,agent_feedback=?,agent_accepted=? WHERE id=?`,
      target,when,remind_at,review?.status??null,review?.report??null,review?.feedback??null,Number(!!review?.accepted),id);
    if(r.agent_status==='working') this.run('DELETE FROM pending_reviews WHERE note_id=?',id);
    // The archived report keeps its launch for the estimate even if forced
    // Done, but changes, unassignment and ordinary restore drop the binding.
    if((r.agent_status==='complete'||previous==='done')&&target!=='done'&&review?.status!=='complete')
      this.run('DELETE FROM agent_reviews WHERE note_id=?',id);
    // Only real task transitions go to watchers. Status-only changes invalidate
    // the revision, not the user's handoff fields or their unread marker.
    if(action) {
      const completion_kind=action==='done'&&target==='done'
        ? review?.accepted?'accepted':r.agent_status?'forced':'normal'
        : null;
      this.append({note_id:id,action,previous_state:previous,state:target,occurred_at:when,text:r.text,tag:r.tag,
        remind_at,previous_remind_at:r.remind_at,agent_notes:r.agent_notes,previous_agent_notes:r.agent_notes,completion_kind});
    }
    if(!live(target)||review?.status==='assigned') this.run('DELETE FROM agent_selections WHERE note_id=?',id);
    this.advanceChain(id,target);
    return when;
  }
  // Every completion, start and removal passes through changeState, whichever client made it.
  private advanceChain(id:Id,target:string):void {
    const task=this.row('SELECT chain_id,step FROM chain_tasks WHERE note_id=?',id); if(!task) return;
    if(target==='removed') { this.run('DELETE FROM chain_tasks WHERE note_id=?',id); this.pruneChain(task.chain_id); return; }
    // Restoring keeps `started`: neither this task nor the ones after it start again. Those not started yet wait for its next completion.
    if(target!=='done') this.run(`UPDATE chain_tasks SET status='waiting' WHERE chain_id=? AND status='ready'
      AND step=(SELECT MIN(step) FROM chain_tasks WHERE chain_id=? AND step>?)`,task.chain_id,task.chain_id,task.step);
    if(target==='scheduled') { this.run("UPDATE chain_tasks SET status='waiting' WHERE note_id=? AND status='ready'",id); return; }
    if(target==='active') return;
    this.run("UPDATE chain_tasks SET status='started',error=NULL WHERE note_id=?",id);
    if(target!=='done'||this.row("SELECT 1 FROM chain_tasks c JOIN notes n ON n.id=c.note_id WHERE c.chain_id=? AND c.step=? AND n.state<>'done'",task.chain_id,task.step)) return;
    this.run(`UPDATE chain_tasks SET status='ready',error=NULL WHERE chain_id=?
      AND step=(SELECT MIN(step) FROM chain_tasks WHERE chain_id=? AND step>?) AND status IN ('waiting','failed')
      AND note_id IN (SELECT id FROM notes WHERE state='active' AND agent_status IS NULL)`,task.chain_id,task.chain_id,task.step);
  }
  private pruneChain(chain:Id):void { this.run('DELETE FROM chains WHERE id=? AND NOT EXISTS (SELECT 1 FROM chain_tasks WHERE chain_id=chains.id)',chain); }
  /** Compare the editor's original step membership and progress inside the write transaction. */
  private checkChain(chain:Id,expected:string):void {
    const current=this.chains().find(entry=>entry.id===chain);
    if(!current||JSON.stringify(current.steps.map(step=>step.map(({id,state,status})=>[Number(id),state,status])))!==expected)
      throw new NoteError('This chain changed. Close and reopen it to edit.');
  }
  /** Creates a chain or replaces the steps of an existing one. Saving starts nothing: only a later completion does.
   *  `keepStarted` rejects adding tasks to a step whose turn has already come, where nothing would start them. */
  save_chain(steps:Id[][],chain?:Id,expected?:string,options:{keepStarted?:boolean}={}):Id {
    return this.transaction(()=>{
      if(chain!==undefined&&expected!==undefined) this.checkChain(chain,expected);
      return this.planChain(steps,chain,options.keepStarted)();
    });
  }
  /** Checks the steps before anything is written. `null` is the task about to be created, whose ID the returned write takes. */
  private planChain(steps:(Id|null)[][],chain?:Id,keepStarted=false):(created?:Id)=>Id {
    if(chain!==undefined&&!this.row('SELECT 1 FROM chains WHERE id=?',chain)) throw new NoteError(missingChain);
    if(steps.length<2) throw new NoteError('A task chain needs at least two steps.');
    this.rejectRepeated(steps.flat());
    const old:Chain['steps']=chain===undefined?[]:this.chainRows('c.chain_id=?',chain)[0]?.steps??[];
    const saved=new Map(old.flat().map(task=>[task.id,task]));
    const original=new Map(old.flatMap((step,index)=>step.map(task=>[task.id,index] as const)));
    const samePredecessor=(id:Id,step:number)=>{
      const prior=original.get(id);
      if(prior===undefined) return false;
      const before=old[prior-1]??[], after=steps[step-1]??[];
      return before.length===after.length&&before.every(task=>after.includes(task.id));
    };
    const completedBefore=(step:number)=>steps[step-1]?.every(id=>id!==null&&saved.get(id)?.state==='done');
    if(keepStarted) {
      steps.forEach((ids,index)=>{
        // A started step may move or shrink, but cannot gain new members.
        const started=ids.find(id=>id!==null&&(saved.get(id)?.status??'waiting')!=='waiting');
        if(started!=null&&ids.some(id=>id===null||original.get(id)!==original.get(started)))
          throw new NoteError(`Step ${index+1} has already started, so no task can be added to it.`);
        // A completed predecessor cannot emit another completion for a newly placed waiting task.
        if(!completedBefore(index)) return;
        for(const id of ids) {
          if(id!==null&&saved.has(id)&&(saved.get(id)!.status!=='waiting'||samePredecessor(id,index))) continue;
          throw new NoteError(`Step ${index} is already done; a task added after it would never start on its own.`);
        }
      });
    }
    const tasks=steps.flatMap((ids,step)=>ids.map(id=>{
      if(id===null) return {id,step,status:'waiting',error:null};
      const note=this.row('SELECT state,agent_status FROM notes WHERE id=?',id), kept=saved.get(id);
      if(!note) throw new NoteError(`No note with ID ${id}.`);
      if(note.state==='removed'||note.state==='done'&&!kept) throw new NoteError(`Note ${id} is ${note.state}; restore it first.`);
      if(!kept&&this.row('SELECT 1 FROM chain_tasks WHERE note_id=?',id)) throw new NoteError(`Note ${id} is already in another task chain.`);
      let status=kept?.status??(note.state==='in_progress'?'started':'waiting');
      // Removal can leave a pending launch first. Otherwise its predecessor must still be done.
      if(status==='ready'&&!(step===0?samePredecessor(id,step):completedBefore(step))) status='waiting';
      // No completion is left to make it ready where the editor moved it.
      else if(status==='waiting'&&!keepStarted&&completedBefore(step)&&!samePredecessor(id,step)&&note.state==='active'&&!note.agent_status) status='ready';
      return {id,step,status,error:kept?.error??null};
    }));
    return created=>{
      const target=chain??this.run('INSERT INTO chains DEFAULT VALUES').lastInsertRowid as Id;
      this.run('DELETE FROM chain_tasks WHERE chain_id=?',target);
      for(const {id,step,status,error} of tasks) this.run('INSERT INTO chain_tasks(note_id,chain_id,step,status,error) VALUES (?,?,?,?,?)',id??created!,target,step,status,error);
      return target;
    };
  }
  private rejectRepeated(ids:(Id|null)[]):void {
    const repeated=ids.find((id,index)=>ids.indexOf(id)!==index);
    if(repeated!==undefined) throw new NoteError(`Note ${repeated} is listed more than once.`);
  }
  /** Puts the task about to be created in the step after the latest one holding a listed task. */
  private planAfter(after:Id[]):(created:Id)=>Id {
    this.rejectRepeated(after);
    const links=after.map(id=>{
      const {state}=this.get(id), chain=this.row('SELECT chain_id FROM chain_tasks WHERE note_id=?',id)?.chain_id as Id|undefined;
      if(chain===undefined&&state==='done') throw new NoteError(`Note ${id} is already done, so there is nothing to wait for; add the task without --after ${id}.`);
      return chain;
    });
    const linked=links.findIndex(chain=>chain!==undefined), chain=links[linked];
    if(chain===undefined) return this.planChain([after,[null]]);
    const other=links.findIndex(link=>link!==chain);
    if(other>=0) throw new NoteError(`Notes ${after[linked]} and ${after[other]} are not in the same task chain.`);
    const tasks=this.chainRows('c.chain_id=?',chain)[0].steps;
    let step=tasks.length-1;
    while(step>0&&!tasks[step].some(task=>after.includes(task.id))) step--;
    const steps:(Id|null)[][]=tasks.map(tasks=>tasks.map(task=>task.id));
    (steps[step+1]??=[]).push(null);
    return this.planChain(steps,chain,true);
  }
  remove_chain(chain:Id,expected?:string):boolean {
    return this.transaction(()=>{
      if(expected!==undefined) this.checkChain(chain,expected);
      this.run('DELETE FROM chain_tasks WHERE chain_id=?',chain);
      if(!this.run('DELETE FROM chains WHERE id=?',chain).changes) throw new NoteError(missingChain);
      return true;
    });
  }
  /** Chains with a task left to complete; the others have ended. */
  chains():Chain[] {
    return this.chainRows("c.chain_id IN (SELECT o.chain_id FROM chain_tasks o JOIN notes t ON t.id=o.note_id WHERE t.state<>'done')");
  }
  /** The chain holding this task, even if it has ended. */
  chain_of(id:Id):Chain {
    this.get(id);
    const [chain]=this.chainRows('c.chain_id=(SELECT chain_id FROM chain_tasks WHERE note_id=?)',id);
    if(!chain) throw new NoteError(`Note ${id} is not in a task chain.`);
    return chain;
  }
  private chainRows(where:string,...params:SQLInputValue[]):Chain[] {
    const chains=new Map<Id,{chain:Chain;step:Id}>();
    for(const r of this.query(`SELECT c.*,n.state,${titleSQL('n.text')} AS title FROM chain_tasks c JOIN notes n ON n.id=c.note_id
      WHERE ${where} ORDER BY c.chain_id,c.step,c.note_id`,...params)) {
      let entry=chains.get(r.chain_id);
      if(!entry) chains.set(r.chain_id,entry={chain:{id:r.chain_id,steps:[]},step:-1n});
      if(entry.step!==r.step) { entry.step=r.step; entry.chain.steps.push([]); }
      entry.chain.steps.at(-1)!.push({id:r.note_id,title:shortTitle(r.title),state:r.state,status:r.status,...(r.error===null?{}:{error:r.error})});
    }
    return [...chains.values()].map(entry=>entry.chain);
  }
  /** For each chain with a step ready to start, the task completed last before it. */
  chain_finished():Map<Id,ChainFinished> {
    return new Map(this.query(`SELECT c.chain_id,n.id,n.text,n.tag,n.updated_at,n.agent_accepted,
      (SELECT previous_state FROM events WHERE note_id=n.id AND action='done' ORDER BY id DESC LIMIT 1) AS previous
      FROM chain_tasks c JOIN notes n ON n.id=c.note_id
      WHERE n.state='done' AND c.step<(SELECT MIN(step) FROM chain_tasks WHERE chain_id=c.chain_id AND status='ready')
      ORDER BY (SELECT MAX(id) FROM events WHERE note_id=n.id AND action='done')`).map(({chain_id,agent_accepted,previous,...task})=>[chain_id,{...task,accepted:!!agent_accepted,progress:previous==='in_progress'} as ChainFinished]));
  }
  /** The next task to start, of all or only the given ones, after clearing ready tasks that must now wait for the user. */
  ready_task(later:Deferral[],only?:Id[]):Note|null {
    const deferred=new Map(later.map(entry=>[BigInt(entry.id),entry]));
    return this.transaction(()=>{
      for(const r of this.query(`SELECT c.*,n.state,n.agent_status,n.created_at,
        (SELECT occurred_at FROM events WHERE note_id=n.id AND action IN ('schedule','remind','done','rm') ORDER BY id DESC LIMIT 1) AS event
        FROM chain_tasks c JOIN notes n ON n.id=c.note_id WHERE c.status='ready' ORDER BY c.chain_id,c.step,c.note_id`)) {
        if(only&&!only.includes(r.note_id)) continue;
        const entry=deferred.get(r.note_id);
        if(r.state==='active'&&!r.agent_status&&!(entry&&entry.created===r.created_at&&entry.event===r.event)) return this.get(r.note_id);
        this.run("UPDATE chain_tasks SET status='waiting' WHERE note_id=?",r.note_id);
      }
      return null;
    });
  }
  /** When the task was started last, for judgedContent. */
  last_start(id:Id):string { return this.row(`SELECT ${LAST_START} AS started FROM notes WHERE id=?`,id)!.started; }
  /** When each task in progress was started last; '' without a recorded start. */
  starts():Record<string,string> { return Object.fromEntries(this.query(`SELECT id,${LAST_START} AS started FROM notes WHERE state='in_progress'`).map(r=>[String(r.id),r.started])); }
  /** When each open question of an assigned agent was asked; those from before 0.128.0 are missing. */
  questions():Record<string,number> {
    if(!this.row("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_questions'")) return {};
    return Object.fromEntries(this.query("SELECT q.note_id,q.asked FROM agent_questions q JOIN notes n ON n.id=q.note_id WHERE n.agent_status='needs_input'").map(r=>[String(r.note_id),Date.parse(r.asked)]));
  }
  /** The tasks of the next step that can start now that this one is done. */
  ready_after(id:Id):{id:Id;created_at:string}[] {
    return this.query(`SELECT n.id,n.created_at FROM chain_tasks c JOIN notes n ON n.id=c.note_id
      JOIN chain_tasks d ON d.chain_id=c.chain_id AND d.note_id=?
      WHERE c.status='ready' AND c.step=(SELECT MIN(step) FROM chain_tasks WHERE chain_id=d.chain_id AND step>d.step) ORDER BY n.id`,id) as {id:Id;created_at:string}[];
  }
  /** Returns a task that could not be launched to not started, with the reason. */
  chain_failed(id:Id,error:string):void {
    // The start is already saved, so outwait another reader instead of leaving the task in progress.
    this.connection.exec('PRAGMA busy_timeout = 5000');
    this.transaction(()=>{
      const note=this.get(id);
      if(note.agent_status||!['active','in_progress'].includes(note.state)) return;
      if(note.state==='in_progress') this.changeState(id,'reset',note.state,'active');
      this.run("UPDATE chain_tasks SET status='failed',error=? WHERE note_id=?",error,id);
    });
  }
  private capacity() {
    // Count reservations before Pi attaches, and include work started manually
    // or before migration. Waiting for a human still owns the worker.
    const counts=this.row(capacitySQL) as {max_parallel:bigint;occupied:bigint;waiting:bigint};
    counts.occupied-=BigInt(LocalStore.releasedSlots(this.connection,this.database));
    return counts;
  }
  managerCounts() {
    // Status is also read outside the display lock. Count reservations and
    // identify the exact dispatches eligible for exit credit in one snapshot.
    this.connection.exec('BEGIN');
    try {
      const {occupied,max_parallel,waiting}=this.capacity();
      return {occupied:Number(occupied),max_parallel:Number(max_parallel),waiting:Number(waiting)};
    } finally { this.connection.exec('ROLLBACK'); }
  }
  private requireCapacity() {
    const {occupied,max_parallel}=this.capacity();
    if(occupied>=max_parallel) throw new NoteError('Parallel task limit reached. Check pinote agent executions.');
  }
  executions(maxParallel?:number, inbox?:LocalStore) {
    return this.transaction(()=>{
      if(maxParallel!==undefined) {
        if(!Number.isSafeInteger(maxParallel)||maxParallel<1) throw new NoteError('Maximum parallel tasks must be a positive safe integer.');
        this.run('UPDATE agent_limits SET capacity_epoch=capacity_epoch+(max_parallel<?),max_parallel=?',maxParallel,maxParallel);
      }
      // A change request can outlive the tab (including while at capacity).
      // Only a durable exit for this dispatch can make it a fresh assignment.
      if(inbox) for(const d of this.query(`SELECT d.* FROM agent_dispatches d JOIN notes n ON n.id=d.note_id
        WHERE n.agent_status='assigned' AND d.pi_session_id IS NOT NULL`)) {
        if(inbox.exited(Number(d.note_id),d.launch_id,d.manager_session,d.pi_session_id))
          this.run('DELETE FROM agent_dispatches WHERE launch_id=?',d.launch_id);
      }
      const tasks=this.query(`SELECT n.id,n.updated_at,n.agent_status,n.agent_report,n.agent_feedback,
        EXISTS(SELECT 1 FROM pending_reviews WHERE note_id=n.id) AS waiting_for_prs,
        d.launch_id,d.manager_session,d.revision AS launch_revision,d.pi_session_id,d.reply_revision,
        CASE WHEN d.pi_session_id IS NULL THEN d.outcome ELSE 'attached' END AS launch_state
        FROM notes n LEFT JOIN agent_dispatches d ON d.note_id=n.id
        WHERE n.agent_status IS NOT NULL ORDER BY n.id`);
      for(const task of tasks) {
        if(task.waiting_for_prs) task.waiting_for_prs=true;
        else delete task.waiting_for_prs;
      }
      const {occupied,max_parallel}=this.capacity();
      return {max_parallel,occupied,tasks};
    });
  }
  replyRevision(launch:string):string|null {
    return this.row('SELECT reply_revision FROM agent_dispatches WHERE launch_id=?',launch)?.reply_revision ?? null;
  }
  reserveDispatch(id:Id,revision:string,launchId:string,manager:string|null=null) {
    this.transaction(()=>{
      const note=this.get(id);
      if(note.updated_at!==revision||note.agent_status!=='assigned') throw new NoteError('Dispatch requires the current assigned revision.');
      if(this.row('SELECT 1 FROM agent_dispatches WHERE note_id=?',id))
        throw new NoteError('Dispatch already reserved. Check pinote agent executions and Kitty before retrying.');
      this.requireCapacity();
      this.run("INSERT INTO agent_dispatches(note_id,launch_id,revision,manager_session,outcome) VALUES (?,?,?,?,'launching')",id,launchId,revision,manager);
    });
  }
  finishDispatch(launchId:string,outcome:'failed'|'launched'|'uncertain') {
    this.transaction(()=>{
      // A late launcher result cannot release a worker or overwrite a replacement.
      if(outcome==='failed') {
        if(this.run('DELETE FROM agent_dispatches WHERE launch_id=? AND pi_session_id IS NULL',launchId).changes)
          this.run('UPDATE agent_limits SET capacity_epoch=capacity_epoch+1');
      }
      else this.run('UPDATE agent_dispatches SET outcome=? WHERE launch_id=? AND pi_session_id IS NULL',outcome,launchId);
    });
  }
  agentAction(id:Id,action:string,revision:string,message?:string,owner:{piSessionId?:string;launchId?:string;manager?:string;boundManager?:string;merged?:string[];worker?:string;inbox?:LocalStore;desktop?:boolean}={}):Note {
    const {launchId,manager,merged}=owner;
    const session=validatePiSession(owner.piSessionId);
    if(session!==null&&!['work','force_done','accept'].includes(action)) throw new NoteError('Pi sessions can only be recorded when starting work.');
    let retireLaunch:string|undefined;
    const note=this.transaction(()=>{
      const r=this.row('SELECT * FROM notes WHERE id=?',id);
      if(!r||r.updated_at!==revision) throw new NoteError('This task changed elsewhere. Refresh before trying again.');
      const status:AgentStatus=r.agent_status;
      const dispatch=this.row('SELECT * FROM agent_dispatches WHERE note_id=?',id);
      if(dispatch?.manager_session&&['needs_input','complete','release','resume'].includes(action)&&dispatch.manager_session!==manager)
        throw new NoteError('Resume the dispatching Pi manager session to manage this execution.');
      const change=(event:string|null,state:NoteState,review:Review)=>this.changeState(id,event,r.state,state,null,review);
      const feedback=r.agent_feedback, report=r.agent_report;
      const invalid=()=>new NoteError('This action is not available for the current agent status.');
      if(message!==undefined&&!['needs_input','complete','reply','changes'].includes(action)) throw invalid();
      const text=message===undefined?null:validate_text(message);
      switch(action) {
        case 'assign':
          if(status||!live(r.state)) throw invalid();
          change(r.state==='active'?null:'reset','active',{status:'assigned'}); break;
        case 'unassign': {
          if(!status) throw invalid();
          // Standalone and older workers can have a review without a dispatch.
          const worker=dispatch??(status==='complete'&&this.row('SELECT * FROM agent_reviews WHERE note_id=?',id));
          change(null,r.state,{status:null});
          if(worker) {
            retireLaunch=worker.launch_id;
            if(worker.pi_session_id) {
              // Keep the selection across ordinary Start/Reset, but expire it on
              // delegation or leaving the live list, even from an older client.
              this.connection.exec(`CREATE TABLE IF NOT EXISTS agent_handoffs (
                note_id INTEGER PRIMARY KEY REFERENCES notes(id), launch TEXT NOT NULL, session TEXT NOT NULL
              );
              CREATE TRIGGER IF NOT EXISTS expire_agent_handoff AFTER UPDATE OF state,agent_status ON notes
              WHEN NEW.agent_status IS NOT NULL OR NEW.state NOT IN ('active','in_progress')
              BEGIN DELETE FROM agent_handoffs WHERE note_id=NEW.id; END`);
              this.run('INSERT INTO agent_handoffs VALUES (?,?,?)',id,worker.launch_id,worker.pi_session_id);
            }
          }
          break;
        }
        case 'release':
          if(status!=='assigned'||!launchId||!this.run('DELETE FROM agent_dispatches WHERE note_id=? AND launch_id=? AND pi_session_id IS NULL',id,launchId).changes)
            throw new NoteError('This launch is no longer awaiting pickup.');
          // Fence even a delayed handoff using the old revision.
          change(null,'active',{status:'assigned',feedback}); break;
        case 'work': {
          if(status!=='assigned') throw invalid();
          if(dispatch||launchId!==undefined) {
            if(!session||!dispatch||dispatch.launch_id!==launchId||dispatch.revision!==revision||dispatch.pi_session_id||session===dispatch.manager_session)
              throw new NoteError('This launch does not own the current dispatch.');
            if(dispatch.manager_session&&dispatch.manager_session!==owner.boundManager)
              throw new NoteError('This worker is not bound to the dispatching manager.');
            if(this.row('SELECT 1 FROM agent_dispatches WHERE pi_session_id=?',session)) throw new NoteError('Pi session already owns a task.');
            this.run('UPDATE agent_dispatches SET pi_session_id=? WHERE note_id=?',session,id);
          } else this.requireCapacity();
          change('start','in_progress',{status:'working',feedback});
          if(session!==null) this.recordSession(id,r.pi_sessions,session);
          break;
        }
        case 'clarify':
          if(status!=='working'||!manager||!owner.inbox||dispatch?.manager_session!==manager||
              dispatch.launch_id!==launchId||dispatch.pi_session_id!==owner.worker||
              !this.row('SELECT 1 FROM pending_reviews WHERE note_id=?',id)) throw invalid();
          // Invalidate the saved report and any in-flight release without
          // releasing the dispatch, its slot or recording human feedback.
          change(null,'in_progress',{status:'working',feedback}); break;
        case 'needs_input':
          if(status!=='working'||!text) throw invalid();
          // Like a completion below, a question is not an event, and later edits move updated_at.
          this.connection.exec('CREATE TABLE IF NOT EXISTS agent_questions (note_id INTEGER PRIMARY KEY REFERENCES notes(id), asked TEXT NOT NULL)');
          this.run('INSERT OR REPLACE INTO agent_questions VALUES (?,?)',id,change(null,'in_progress',{status:action,report:text,feedback})); break;
        case 'complete':
        case 'publish_review': {
          if(status!=='working') throw invalid();
          const links=reviewLinks(JSON.parse(r.agent_notes));
          let summary=text;
          if(action==='publish_review') {
            // Only the desktop watcher can release a previously submitted report.
            const pending=this.row('SELECT report FROM pending_reviews WHERE note_id=?',id);
            if(!pending||!merged||!links||!links.every(url=>merged.includes(url))) throw invalid();
            summary=pending.report;
            action='complete';
          } else if(!links||links.length) {
            change(null,'in_progress',{status:'working',feedback});
            this.run('INSERT INTO pending_reviews(note_id,report) VALUES (?,?)',id,text);
            this.run('UPDATE agent_dispatches SET reply_revision=NULL WHERE note_id=?',id);
            return this.get(id);
          }
          const finished=change(null,'in_progress',{status:'complete',report:summary,feedback});
          // Completion is status-only, not a watcher event. Retain its exact
          // time through retagging and undo, keyed to this pickup, not the task.
          this.connection.exec(`CREATE TABLE IF NOT EXISTS agent_finishes (
            start_id INTEGER PRIMARY KEY REFERENCES events(id), finished TEXT NOT NULL
          )`);
          this.run(`INSERT INTO agent_finishes SELECT id,? FROM events
            WHERE note_id=? AND action='start' ORDER BY id DESC LIMIT 1`,finished,id);
          break;
        }
        case 'reply':
        case 'changes': {
          if(!text) throw invalid();
          if(manager!==undefined&&(!dispatch||dispatch.manager_session!==manager||dispatch.launch_id!==launchId||
              dispatch.pi_session_id!==owner.worker)) throw invalid();
          // Manager chat and Electron compete for the same review revision.
          // Keep the worker attached while waiting for a new slot.
          const correction=status==='complete'&&(action==='changes'||manager!==undefined);
          if(!correction&&(action!=='reply'||status!=='needs_input')) throw invalid();
          const pending=correction ? change('reset','active',{status:'assigned',feedback:text})
            : change(null,'in_progress',{status:'working',feedback:text});
          this.run('UPDATE agent_dispatches SET reply_revision=? WHERE note_id=?',pending,id);
          break;
        }
        case 'resume':
          if(status!=='assigned'||!dispatch?.reply_revision||dispatch.launch_id!==launchId||
              dispatch.pi_session_id!==owner.worker||!owner.inbox) throw invalid();
          this.requireCapacity();
          change('start','in_progress',{status:'working',feedback});
          break;
        case 'requeue':
          if(!status||status==='assigned') throw invalid();
          change('reset','active',{status:'assigned'}); break;
        case 'force_done':
          if(!status) throw invalid();
          // Desktop can end any managed task. Pi must own the running dispatch.
          if(!owner.desktop) {
            if(status!=='working'&&status!=='needs_input') throw invalid();
            if(!session||!launchId||dispatch?.launch_id!==launchId||dispatch.pi_session_id!==session) throw invalid();
          }
          retireLaunch=dispatch?.launch_id;
          change('done','done',{status:null,report,feedback}); break;
        case 'accept':
          if(status!=='complete') throw invalid();
          // Desktop reviews the task directly. The Pi footer belongs to one launch only.
          if((launchId!==undefined||session!==null)&&!this.row(
            'SELECT 1 FROM agent_reviews WHERE note_id=? AND launch_id=? AND pi_session_id=?',id,launchId??null,session)) throw invalid();
          change('done','done',{status:null,accepted:true,report,feedback}); break;
        case 'undo_accept':
          if(!r.agent_accepted) throw invalid();
          change('restore','in_progress',{status:'complete',report,feedback}); break;
        default: throw invalid();
      }
      if(action==='complete'&&dispatch?.pi_session_id)
        this.run('INSERT INTO agent_reviews(note_id,launch_id,pi_session_id) VALUES (?,?,?)',id,dispatch.launch_id,dispatch.pi_session_id);
      if(action==='complete'&&dispatch?.manager_session&&(!owner.inbox||owner.inbox.supportsReview(dispatch.launch_id)))
        this.run('UPDATE agent_dispatches SET reply_revision=NULL WHERE note_id=?',id);
      else if(['unassign','requeue','accept','complete','force_done'].includes(action)) {
        if(status==='complete'||status==='assigned'&&dispatch?.pi_session_id) retireLaunch??=dispatch?.launch_id;
        this.run('DELETE FROM agent_dispatches WHERE note_id=?',id);
      }
      // A slot can be filled and freed while the manager is busy or offline.
      if((dispatch&&!dispatch.pi_session_id||status==='working'||status==='needs_input')&&['release','unassign','requeue','complete','force_done'].includes(action))
        this.run('UPDATE agent_limits SET capacity_epoch=capacity_epoch+1');
      return this.get(id);
    },owner.inbox && launchId ? {inbox:owner.inbox,launch:launchId} : undefined);
    // Only retire the captured inbox after the task and dispatch have committed.
    if(retireLaunch) {
      try {
        const local=LocalStore.open(this.connection.location()!);
        try {
          if(action==='unassign') local?.unassign(retireLaunch);
          else local?.retire(retireLaunch);
        } finally { local?.close(); }
      } catch { log('warning','Could not retire the task’s worker inbox.'); }
    }
    return note;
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
  // Electron's No date choice needs the same event marker before and after an early release.
  scheduled_notes():Note[] {
    return this.query(`SELECT notes.*, (SELECT occurred_at FROM events WHERE note_id=notes.id AND action='schedule'
      ORDER BY id DESC LIMIT 1) AS reminder_event_at FROM notes WHERE state='scheduled' ORDER BY remind_at,id`).map(noteFromRow);
  }
  has_due():boolean { return !!this.row("SELECT 1 FROM notes WHERE state='scheduled' AND remind_at<=? LIMIT 1",timestamp()); }
  activate_due():number {
    if(!this.has_due()) return 0;
    return this.transaction(()=>{ const rows=this.query("SELECT id FROM notes WHERE state='scheduled' AND remind_at<=? ORDER BY remind_at,id",timestamp()); for(const r of rows) this.changeState(r.id,'remind','scheduled','active'); return rows.length; });
  }
  transition(note_id:Id,action:string,options:TransitionOptions={}):boolean { return this.transition_with_revision(note_id,action,options)!==null; }
  transition_with_revision(note_id:Id,action:string,options:TransitionOptions={}):string|null {
    const session=validatePiSession(options.pi_session_id);
    if(session!==null) {
      if(action!=='start') throw new NoteError('Pi sessions can only be recorded when starting a task.');
    }
    const target=({start:'in_progress',reset:'active',done:'done',rm:'removed',restore:'active'} as Record<string,string>)[action];
    if(!target) throw new NoteError(`Unknown action ${action}.`);
    let created:CreatedFollowUps|undefined;
    const saved=this.transaction(()=>{
      const r=this.row('SELECT state,updated_at,pi_sessions,agent_status FROM notes WHERE id=?',note_id);
      if(options.expected_states!=null&&(!r||!options.expected_states.has(r.state))) return null;
      if(!r) throw new NoteError(`No note with ID ${note_id}.`);
      if(options.expected_updated_at!=null&&r.updated_at!==options.expected_updated_at) return null;
      if(r.agent_status) throw new NoteError(delegated);
      if(r.state===target&&!options.allow_unchanged) return null;
      if((['start','reset'].includes(action)&&['done','removed','scheduled'].includes(r.state))||(action==='done'&&['removed','scheduled'].includes(r.state))) throw new NoteError(`Note ${note_id} is ${r.state}; restore it first.`);
      if(target==='done'&&r.state==='in_progress') created=this.createFollowUps(note_id,options.judged);
      const revision=r.state===target?r.updated_at:this.changeState(note_id,action,r.state,target);
      if(session!==null) this.recordSession(note_id,r.pi_sessions,session);
      return revision;
    });
    if(created) { if(options.created) options.created(created); else this.noteCreated(created); }
    return saved;
  }
  // Like the images, this optional table needs no migration for older readers.
  private suggests():boolean { return !!this.row("SELECT 1 FROM sqlite_master WHERE type='table' AND name='suggested_tasks'"); }
  /** What the judge suggested for a task: all of it, or only what a stop of its agent left open. */
  suggestions(id:Id,run?:string):SuggestedTask[] {
    return !this.suggests()?[]:this.query(`SELECT * FROM suggested_tasks WHERE note_id=?${run===undefined?'':' AND run=? AND created_id IS NULL'} ORDER BY id`,id,...(run===undefined?[]:[run]))
      .map(r=>({id:Number(r.id),title:r.title,text:r.text,important:!!r.important,ticked:!!r.ticked,chosen:!!r.chosen,created:r.created_id===null?null:Number(r.created_id),...(r.linked&&{linked:true as const})}));
  }
  /** Replaces what was suggested before, except for what was created already. The user's choice stays with a title, also of a task that is not suggested now but again later. */
  suggest(id:Id,run:string,tasks:{title:string;text:string;important:boolean}[],linked=false):SuggestedTask[] {
    return this.transaction(()=>{
      if(!tasks.length&&!this.suggests()) return [];
      this.connection.exec(`CREATE TABLE IF NOT EXISTS suggested_tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, note_id INTEGER NOT NULL REFERENCES notes(id), run TEXT NOT NULL,
        title TEXT NOT NULL, text TEXT NOT NULL, important INTEGER NOT NULL, ticked INTEGER NOT NULL, chosen INTEGER NOT NULL DEFAULT 0, created_id INTEGER REFERENCES notes(id), linked INTEGER NOT NULL DEFAULT 0)`);
      // Made before 0.134.0.
      if(!this.row("SELECT 1 FROM pragma_table_info('suggested_tasks') WHERE name='linked'")) this.connection.exec('ALTER TABLE suggested_tasks ADD COLUMN linked INTEGER NOT NULL DEFAULT 0');
      const before=new Map(this.suggestions(id).filter(task=>task.chosen&&task.created===null).map(task=>[caseFold(task.title),task]));
      this.run('DELETE FROM suggested_tasks WHERE note_id=? AND chosen=0 AND created_id IS NULL',id);
      this.run("UPDATE suggested_tasks SET run='' WHERE note_id=? AND created_id IS NULL",id);
      for(const {title,text,important} of tasks) {
        const choice=before.get(caseFold(title));
        if(choice) this.run('DELETE FROM suggested_tasks WHERE id=?',choice.id);
        this.run('INSERT INTO suggested_tasks(note_id,run,title,text,important,ticked,chosen,linked) VALUES (?,?,?,?,?,?,?,?)',id,run,title,text,Number(important),Number(choice?.ticked??important),Number(!!choice),Number(linked));
      }
      return this.suggestions(id,run);
    });
  }
  /** The user's choice. False once the task was created, or the judge replaced its list. */
  tickSuggestion(id:Id,run:string,suggestion:Id,ticked:boolean):boolean {
    return this.transaction(()=>this.suggests()&&this.run('UPDATE suggested_tasks SET ticked=?,chosen=1 WHERE id=? AND note_id=? AND run=? AND created_id IS NULL',Number(ticked),suggestion,id,run).changes>0);
  }
  /** Creates the ticked ones for a task about to be completed, if the user can see them on it, or the judge completes it. */
  private createFollowUps(id:Id,judged?:string):CreatedFollowUps|undefined {
    if(!this.suggests()||!this.row('SELECT 1 FROM suggested_tasks WHERE note_id=? AND ticked=1 AND created_id IS NULL',id)) return;
    const note=this.get(id), run=judged??LocalStore.reviewed(this.database,Number(id),judgedContent({started:this.last_start(id),tag:note.tag,text:note.text,agent_notes:note.agent_notes}));
    const ticked=run===undefined?[]:this.suggestions(id,run).filter(task=>task.ticked);
    if(!ticked.length) return;
    const tasks=ticked.map(({id:suggestion,title,text})=>{
      const body=[...(text.includes('\n')?[]:[title]),...(text?[text]:[]),`Follow-up of #${id}: ${shortTitle(taskTitle(note.text))}`].join('\n\n');
      const created=this.insert(validate_text(body),'active','add',timestamp(),note.tag,'{}',{origin:{related:id}});
      this.run('UPDATE suggested_tasks SET created_id=? WHERE id=?',created,suggestion);
      return {id:Number(created),title};
    });
    const linked=tasks.length>1&&ticked.every(task=>task.linked);
    if(linked) this.planChain(tasks.map(task=>[BigInt(task.id)]))();
    return {task:Number(id),run:run!,tasks,...(linked&&{linked})};
  }
  /** Tells the logs. The tasks are saved, so nothing may fail for this. */
  noteCreated({task,run,tasks,linked}:CreatedFollowUps):void {
    log('info',`Task ${task} done: created its ticked follow-ups ${tasks.map(({id})=>id).join(', ')}${linked?', linked in this order':''}.`);
    try { LocalStore.addStep(this.database,run,{at:Date.now(),step:'created',tasks}); } catch(error) { log('warning',`Judge log not saved: ${(error as Error).message}`); }
  }
  /** Has a completed task in progress again, or keeps one that still is, once `open` has a session for it. Nothing is saved if that fails, unless `keep` tells it may have one. */
  async reopen(id:Id,revision:string,from:'done'|'in_progress',open:(note:Note)=>Promise<void>|void,keep:(error:unknown)=>boolean):Promise<void> {
    this.connection.exec('BEGIN EXCLUSIVE');
    try {
      const r=this.row('SELECT state,updated_at FROM notes WHERE id=?',id);
      if(r?.state!==from||r.updated_at!==revision) throw new NoteError('This task changed elsewhere. Refresh before trying again.');
      if(from==='done') { this.changeState(id,'restore','done','active'); this.changeState(id,'start','active','in_progress'); }
      await open(this.get(id));
    } catch(e) { this.connection.exec(keep(e)?'COMMIT':'ROLLBACK'); throw e; }
    this.connection.exec('COMMIT');
  }
  /** Those of these tasks that are completed, with when they were. */
  completed_at(ids:number[]):Map<number,number> {
    return new Map(this.query(`SELECT n.id,(SELECT MAX(occurred_at) FROM events WHERE note_id=n.id AND action='done') AS at FROM notes n
      WHERE n.state='done' AND n.id IN (SELECT value FROM json_each(?))`,JSON.stringify(ids)).map(r=>[Number(r.id),Date.parse(r.at)]));
  }
  /** What followed from a task completed at this time: tasks its agent created before, while it worked on this one or named it, those the judge suggested, and those of the next chain step started since. */
  outcome(id:Id,at:number,runs:[number,number][]):{followUps:OutcomeTask[];next:OutcomeTask[]} {
    const done=new Date(at).toISOString(), title=titleSQL('n.text'), suggested=this.suggests()?'n.id IN (SELECT created_id FROM suggested_tasks WHERE note_id=t.id)':'0';
    const list=(rows:Row[]):OutcomeTask[]=>rows.map(r=>({id:Number(r.id),title:shortTitle(r.title),state:r.state}));
    return {
      followUps:list(this.query(`SELECT n.id,${title} AS title,n.state,n.created_at,n.related_task_id FROM notes n JOIN notes t ON t.id=?
        WHERE n.id<>t.id AND (${suggested} OR n.creator_session IN (SELECT value FROM json_each(t.pi_sessions)) AND coalesce(n.related_task_id,t.id)=t.id
        AND julianday(n.created_at)<=julianday(?) AND n.created_at>=(SELECT MIN(occurred_at) FROM events WHERE note_id=t.id AND action='start')) ORDER BY n.id`,id,done)
        .filter(r=>r.related_task_id!==null||runs.some(([from,to])=>Date.parse(r.created_at)>=from&&Date.parse(r.created_at)<=to))),
      next:list(this.query(`SELECT n.id,${title} AS title,n.state FROM chain_tasks c JOIN notes n ON n.id=c.note_id JOIN chain_tasks d ON d.chain_id=c.chain_id AND d.note_id=?
        WHERE c.step=(SELECT MIN(step) FROM chain_tasks WHERE chain_id=d.chain_id AND step>d.step)
        AND EXISTS (SELECT 1 FROM events WHERE note_id=n.id AND action='start' AND julianday(occurred_at)>=julianday(?)) ORDER BY n.id`,id,done)),
    };
  }
  /** The tasks created from suggestions of the judge, by the task they follow. */
  created_follow_ups():Map<number,OutcomeTask[]> {
    const found=new Map<number,OutcomeTask[]>();
    if(this.suggests()) for(const r of this.query(`SELECT s.note_id,n.id,${titleSQL('n.text')} AS title,n.state FROM suggested_tasks s JOIN notes n ON n.id=s.created_id ORDER BY n.id`))
      found.set(Number(r.note_id),[...found.get(Number(r.note_id))??[],{id:Number(r.id),title:shortTitle(r.title),state:r.state}]);
    return found;
  }
  private recordSession(id:Id,encoded:string,session:string):void {
    const sessions:string[]=JSON.parse(encoded);
    if(!sessions.includes(session)) this.run('UPDATE notes SET pi_sessions=? WHERE id=?',JSON.stringify([...sessions,session]).replaceAll(',',', '),id);
  }
  archived_notes():Note[] { return this.query("WITH archived_events AS (SELECT note_id,MAX(id) AS event_id FROM events WHERE action IN ('done','rm','import') AND state IN ('done','removed') GROUP BY note_id) SELECT notes.*,COALESCE(events.occurred_at,notes.updated_at) AS archived_at FROM notes LEFT JOIN archived_events ON archived_events.note_id=notes.id LEFT JOIN events ON events.id=archived_events.event_id WHERE notes.state IN ('done','removed') ORDER BY archived_at DESC,notes.id DESC").map(noteFromRow); }
  /** Removed tasks that were in progress when they were removed. The others were deleted before any work started. */
  failed_ids():Id[] {
    return this.query("WITH removals AS (SELECT note_id,MAX(id) AS event_id FROM events WHERE action='rm' GROUP BY note_id) SELECT notes.id FROM notes JOIN removals ON removals.note_id=notes.id JOIN events ON events.id=removals.event_id WHERE notes.state='removed' AND events.previous_state='in_progress' ORDER BY notes.id").map(r=>r.id);
  }
  notes(options:{all_states?:boolean}={}):Note[] {
    return this.query("WITH latest_reminder_event AS (SELECT note_id,MAX(id) AS event_id FROM events WHERE action IN ('schedule','remind','done','rm') GROUP BY note_id), latest_agent_event AS (SELECT note_id,MAX(id) AS agent_event_id FROM events WHERE action='agent' AND editor=0 GROUP BY note_id) SELECT notes.*, COALESCE(agent_events.agent_event_id,0) AS agent_event_id, events.occurred_at AS reminder_event_at, CASE WHEN events.action='remind' THEN events.previous_remind_at END AS reminder_due_at FROM notes LEFT JOIN latest_agent_event AS agent_events ON agent_events.note_id=notes.id LEFT JOIN latest_reminder_event ON latest_reminder_event.note_id=notes.id LEFT JOIN events ON events.id=latest_reminder_event.event_id"+(options.all_states?'':" WHERE notes.state IN ('active','in_progress')")+' ORDER BY notes.id').map(noteFromRow);
  }
  /** Whether this request already created its follow-up, so repeating it only returns that note. */
  has_follow_up_request(id:string):boolean {
    return !!this.row("SELECT 1 FROM sqlite_master WHERE type='table' AND name='follow_up_requests'")
      && !!this.row('SELECT 1 FROM follow_up_requests WHERE request_id=?',id);
  }
  /** The saved spelling of a tag, or the given one if no saved tag matches. */
  saved_tag(tag:string):string {
    const tags=this.tags(); return tags.includes(tag)?tag:tags.find(n=>caseFold(n)===caseFold(tag))??tag;
  }
  /** Open notes by ID, tag and title, narrowed to the saved tag that a new note would get. */
  open_notes(tag:string|null):{id:Id;tag:string|null;title:string}[] {
    if(tag!==null) tag=this.saved_tag(tag);
    return this.query(`SELECT id,tag,${titleSQL('text')} AS title FROM notes WHERE state IN ('active','in_progress','scheduled')`+(tag===null?'':' AND tag=?')+' ORDER BY id',...(tag===null?[]:[tag]))
      .map(({id,tag,title})=>({id,tag,title:shortTitle(title)}));
  }
  get(note_id:Id):Note {
    const row=this.row(`SELECT notes.*,
      (SELECT launch_id FROM agent_dispatches WHERE note_id=notes.id AND pi_session_id IS NOT NULL) AS worker_launch_id,
      EXISTS(SELECT 1 FROM pending_reviews WHERE note_id=notes.id) AS waiting_for_prs,
      (SELECT launch_id FROM agent_reviews WHERE note_id=notes.id AND notes.agent_status='complete') AS review_launch_id,
      COALESCE((SELECT MAX(id) FROM events WHERE note_id=notes.id AND action='agent' AND editor=0),0) AS agent_event_id
      FROM notes WHERE id=?`,note_id);
    if(!row) throw new NoteError(`No note with ID ${note_id}.`);
    if(!row.agent_status && live(row.state) && this.row("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_handoffs'")) {
      const worker=this.row('SELECT launch,session FROM agent_handoffs WHERE note_id=?',note_id);
      if(worker) row.unassigned_worker=worker;
    }
    if(!row.worker_launch_id) delete row.worker_launch_id;
    if(!row.review_launch_id) delete row.review_launch_id;
    if(row.waiting_for_prs) row.waiting_for_prs=true;
    else delete row.waiting_for_prs;
    return noteFromRow(row);
  }
  // Read the task and its project in one SQLite snapshot, including for untagged tasks.
  get_with_folder(note_id:Id):[Note,string|null] {
    const row=this.row('SELECT notes.*,tags.default_folder FROM notes LEFT JOIN tags ON tags.name=notes.tag WHERE notes.id=?',note_id);
    if(!row) throw new NoteError(`No note with ID ${note_id}.`);
    const {default_folder,...note}=row;
    return [noteFromRow(note),default_folder];
  }
  private saveSelection(id:Id,cwd:string):void { this.run('INSERT INTO agent_selections(cwd,note_id) VALUES (?,?) ON CONFLICT(cwd) DO UPDATE SET note_id=excluded.note_id',resolvePath(cwd),id); }
  selected(cwd:string):Note|null { const r=this.row("SELECT notes.* FROM agent_selections JOIN notes ON notes.id=note_id WHERE cwd=? AND state IN ('active','in_progress')",resolvePath(cwd)); return r?noteFromRow(r):null; }
  select(note_id:Id,cwd:string):Note {
    return this.transaction(()=>{ const note=this.get(note_id); if(!live(note.state)) throw new NoteError(`Note ${note_id} is ${note.state}; restore it first.`); if(note.agent_status) throw new NoteError(delegated); if(note.state==='active') this.changeState(note_id,'start',note.state,'in_progress'); this.saveSelection(note_id,cwd); return this.get(note_id); });
  }
  update_agent(note_id:Id,fields:AgentNotes,remove:string[],options:Revision):Note {
    const {patch,deleted}=validateAgentPatch(fields,remove);
    return this.transaction(()=>{
      const note=this.get(note_id); if(!live(note.state)||note.updated_at!==options.expected_updated_at) throw new NoteError('This task changed elsewhere. Read it again before updating.');
      if(note.agent_status==='complete') throw new NoteError(reviewing);
      const updated=Object.fromEntries([...Object.entries(note.agent_notes).filter(([k])=>!deleted.has(k)),...patch]);
      const encoded=agentJSON(updated), previous=agentJSON(note.agent_notes);
      if(Object.keys(updated).length>64||Buffer.byteLength(encoded,'utf8')>32768) throw new NoteError('Agent notes cannot exceed 64 fields or 32 KiB of JSON.');
      if(encoded===previous) return note;
      if(options.autosave) this.markPending(note_id); else this.flushPending(note_id);
      const when=timestamp(note.updated_at); this.run('UPDATE notes SET agent_notes=?,updated_at=? WHERE id=?',encoded,when,note_id);
      if(!options.autosave) this.append({note_id,action:'agent',previous_state:note.state,state:note.state,occurred_at:when,text:note.text,
        previous_text:note.text,tag:note.tag,previous_tag:note.tag,agent_notes:encoded,previous_agent_notes:previous});
      return this.get(note_id);
    });
  }
  // Keep one temporary baseline from before the first autosave, even for a
  // task whose event log was cleared. Subsequent saves only refresh its age.
  private markPending(id:Id) {
    this.run(`INSERT INTO pending_edits(note_id,saved_at,text,agent_notes)
      SELECT id,?,text,agent_notes FROM notes WHERE id=?
      ON CONFLICT(note_id) DO UPDATE SET saved_at=excluded.saved_at`,Date.now(),id);
  }
  private flushPending(id:Id):boolean {
    const before=this.row('DELETE FROM pending_edits WHERE note_id=? RETURNING text,agent_notes',id);
    if(!before) return false;
    const now=this.row('SELECT * FROM notes WHERE id=?',id)!;
    const common={note_id:id,state:now.state,previous_state:now.state,tag:now.tag,previous_tag:now.tag,
      occurred_at:now.updated_at,text:now.text,previous_agent_notes:before.agent_notes};
    if(now.text!==before.text) this.append({...common,action:'edit',previous_text:before.text,agent_notes:before.agent_notes},true);
    if(now.agent_notes!==before.agent_notes) this.append({...common,action:'agent',previous_text:now.text,agent_notes:now.agent_notes},true);
    return now.text!==before.text||now.agent_notes!==before.agent_notes;
  }
  checkpoint(id:Id,revision:string):boolean {
    return this.transaction(()=>this.row('SELECT updated_at FROM notes WHERE id=?',id)?.updated_at===revision && this.flushPending(id));
  }
  // A renderer that died before its timer fired cannot close the editor.
  hasAbandonedEdits():boolean {
    return !!this.row('SELECT 1 FROM pending_edits WHERE saved_at<=? LIMIT 1',Date.now()-300_000);
  }
  recoverEdits() {
    this.transaction(()=>{
      for(const r of this.query('SELECT note_id FROM pending_edits WHERE saved_at<=? ORDER BY saved_at',Date.now()-300_000)) this.flushPending(r.note_id);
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
    const rows=this.query('SELECT * FROM event_history WHERE id>? AND id<=? ORDER BY id LIMIT ?',after,tail,limit);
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
    const actions=new Set(['add','agent','edit','tag','start','reset','done','rm','restore','schedule','remind']);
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
    return note_id===null?this.query('SELECT * FROM event_history ORDER BY id'):this.query('SELECT * FROM event_history WHERE note_id=? ORDER BY id',note_id);
  }
  /** When the user last added a task with this tag and each template's title (its first line once saved), or null. */
  template_uses(tag:string,texts:string[]):(string|null)[] {
    const latest=new Map(this.query(`SELECT substr(t.value,1,instr(t.value||char(10),char(10))-1) AS title,MAX(e.occurred_at) AS used
      FROM events e JOIN text_versions t ON t.id=e.text_id JOIN notes n ON n.id=e.note_id
      WHERE e.action='add' AND e.tag=? AND n.agent_origin IS NULL GROUP BY title`,tag).map(r=>[r.title,r.used as string]));
    return texts.map(text=>latest.get(strip(text).split('\n')[0])??null);
  }
  // Images and attached Markdown files live in their own table, created on first use.
  private hasImages():boolean { return !!this.row("SELECT 1 FROM sqlite_master WHERE type='table' AND name='images'"); }
  /** Read-only counts: tasks by state, stored images and Markdown files with their bytes, and history events. */
  stats():{tasks:Record<NoteState,number>;images:{count:number;bytes:number};files:{count:number;bytes:number};events:number} {
    const tasks:Record<NoteState,number>={active:0,in_progress:0,scheduled:0,done:0,removed:0};
    for(const r of this.query('SELECT state,COUNT(*) AS count FROM notes GROUP BY state')) if(Object.hasOwn(tasks,r.state)) tasks[r.state as NoteState]=Number(r.count);
    const images={count:0,bytes:0}, files={count:0,bytes:0};
    if(this.hasImages()) for(const r of this.query('SELECT mime,COUNT(*) AS count,SUM(LENGTH(bytes)) AS bytes FROM images GROUP BY mime')) {
      const total=r.mime===MARKDOWN?files:images; total.count+=Number(r.count); total.bytes+=Number(r.bytes);
    }
    return {tasks,images,files,events:Number(this.row('SELECT COUNT(*) AS count FROM events')!.count)};
  }
  // Called inside the task write: pruning must never see an unreferenced preview.
  private withPreview(text:string,preview?:Preview):string {
    if(!preview) return text;
    const {hash}=this.insertImage(preview.bytes,preview.info);
    return preview.attach(text,hash);
  }
  /** Stores image bytes once by their SHA-256 hash. */
  add_image(bytes:Uint8Array):ImageInfo&{hash:string;changed:boolean} {
    return this.transaction(()=>this.insertImage(bytes));
  }
  private insertImage<T extends StoredInfo=ImageInfo>(bytes:Uint8Array,info:T=imageInfo(bytes) as T) {
    const hash=createHash('sha256').update(bytes).digest('hex');
    this.connection.exec('CREATE TABLE IF NOT EXISTS images (hash TEXT PRIMARY KEY NOT NULL, mime TEXT NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL, bytes BLOB NOT NULL, created_at TEXT NOT NULL)');
    const changed=this.run('INSERT OR IGNORE INTO images(hash,mime,width,height,bytes,created_at) VALUES (?,?,?,?,?,?)',hash,info.mime,info.width,info.height,bytes,timestamp()).changes>0;
    return {...info,hash,changed};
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
  // A batch is one import, including its receipt. A retry after a lost reply
  // never recreates tasks, even if the user has since edited or removed them.
  phone_transfer(request:PhoneTransfer) {
    return this.transaction(()=>{
      const source='phone:'+request.batch;
      if(this.row('SELECT 1 FROM imports WHERE source=?',source)) return {report:null};
      if(request.images) {
        const refs=new Set(request.tasks.flatMap(task=>imageHashes(task.text)));
        const missing:string[]=[], present=this.hasImages();
        for(const [hash,data] of Object.entries(request.images)) {
          if(!refs.has(hash)) throw new NoteError('Unreferenced phone image.');
          if(data===null&&(!present||!this.row('SELECT 1 FROM images WHERE hash=?',hash))) missing.push(hash);
        }
        // A manifest is not a receipt. Commit the tasks and verified bytes together.
        if(missing.length) return {report:null,missing};
        for(const [hash,data] of Object.entries(request.images))
          if(data!==null&&this.insertImage(decodeImage(data)).hash!==hash) throw new NoteError('Damaged phone image.');
      }
      const report={tags:[] as string[],added:[] as {id:Id;text:string}[]};
      // The report names tasks by their titles: the texts themselves go to the phone only.
      const title=(text:string)=>Array.from(text.split('\n',1)[0]).slice(0,200).join('');
      // As registerTag chooses: the tag as spelt, else the first saved one that differs only by case.
      const spelt=new Set(this.tags()), tags=new Map<string,string>(); for(const name of spelt) if(!tags.has(caseFold(name))) tags.set(caseFold(name),name);
      const register=(tag:string|null)=>{
        if(tag===null||spelt.has(tag)) return tag;
        const saved=tags.get(caseFold(tag)); if(saved!==undefined) return saved;
        this.run('INSERT INTO tags(name,default_folder) VALUES (?,NULL)',tag); spelt.add(tag); tags.set(caseFold(tag),tag); report.tags.push(tag); return tag;
      };
      for(const task of request.tasks) {
        checkCancelled();
        const text=validate_text(task.text), tag=register(validate_tag(task.tag));
        const id=this.insert(text,'active','add',timestamp(),tag);
        if(task.state!=='open') this.changeState(id,task.state==='done'?'done':'start','active',task.state);
        report.added.push({id,text:title(text)});
      }
      this.run('INSERT INTO imports(source,imported_at,note_count) VALUES (?,?,?)',source,timestamp(),request.tasks.length);
      return {report};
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
