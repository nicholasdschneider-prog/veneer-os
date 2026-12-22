import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {ConversationEvent} from './events.js';
import {createHistoryTemp} from './historyTemp.js';
const displayFields:Record<string,string[]>={turn_started:['text','at'],text_final:['markdown','at'],tool_started:['displayName','toolName','inputPreview'],tool_finished:['resultPreview'],notice:['message'],error:['message'],context_compacted:['notice']};
/** Large-record viewer exposes only original public display text, never hidden
 * reasoning, raw tool input, internal origin IDs or provider metadata. */
export function historyRecordText(event:ConversationEvent){
 const e=event as Record<string,unknown>,fields=displayFields[event.type];
 if(!fields)return 'This event has no standalone public text view. Its structured controls remain in the transcript.';
 return fields.filter(k=>typeof e[k]==='string').map(k=>`${k}:\n${e[k]}`).join('\n\n');
}
export const HISTORY_EVENTS=300, HISTORY_BYTES=256*1024, HISTORY_EVENT_BYTES=64*1024;
const OPEN_YIELD_EVENTS=2000;
export type HistoryPage={events:ConversationEvent[];history:{token:string;before:number;hasOlder:boolean;total:number;nextSequence:number;streamRevision:number;streamEpoch:string;oversized:number[]}};
type Entry={offset:number;bytes:number;at:number;dependencies:number[]};
type Archive={conversation:string;file:string;entries:Entry[];bytes:number;created:number;used:number;nextSequence:number;revision:number;epoch:string;stamp:string|null};
type Build={token:string;file:string;bytes:number};
/** Everything a shared open needs. `stamp` identifies the chat's current content, or is null when that cannot be told cheaply. */
export type HistorySource={stamp:()=>Promise<string|null>;load:()=>Promise<{events:ConversationEvent[];revision:number}>;epoch:string};
type Running={stamp:string|null;token:Promise<string>};
const IDLE_MS=3600000;
/** A finished copy is reused only this long, as a backstop for changes its stamp cannot see. */
const REUSE_MS=60000;
export const HISTORY_LIMITS={copies:16,bytes:1024*1024*1024,builds:2};
/** Private, disposable UI index. Provider history remains the source of truth.
 * No transcript contents or filesystem names are sent to the browser. */
export class HistoryPages {
 private root:string|null=null;
 private closed=false;
 private archives=new Map<string,Archive>();
 private builds=new Set<Build>();
 private running=new Map<string,Running>();
 private queued=new Map<string,Promise<string>>();
 private active=0;
 private waiting:Array<()=>void>=[];
 constructor(private limits=HISTORY_LIMITS,private tempBase?:string){}
 /** Open a chat, sharing one load and one copy between everyone opening it.
  * A caller joins the running build only when nothing in the chat changed since
  * that build began; otherwise it shares the single build queued behind it. */
 async openShared(conversation:string,source:HistorySource):Promise<HistoryPage> {
  const stamp=await source.stamp(),running=this.running.get(conversation);
  let next=this.queued.get(conversation);
  if(running||next){
   if(running&&stamp!==null&&running.stamp===stamp)return this.first(conversation,await running.token);
   if(!next){
    next=running!.token.then(()=>{},()=>{}).then(()=>{this.queued.delete(conversation);return this.start(conversation,source,null);});
    this.queued.set(conversation,next);
   }
   return this.first(conversation,await next);
  }
  if(stamp!==null)for(const [token,a] of this.archives)
   if(a.conversation===conversation&&a.stamp===stamp&&a.epoch===source.epoch&&Date.now()-a.created<REUSE_MS)return this.first(conversation,token);
  return this.first(conversation,await this.start(conversation,source,stamp));
 }
 private first(conversation:string,token:string){return this.page(conversation,token,this.archive(conversation,token).entries.length,true);}
 /** Registers the build before its first await, so a chat never has two running. */
 private start(conversation:string,source:HistorySource,stamp:string|null):Promise<string> {
  const run:Running={stamp,token:Promise.resolve('')};
  run.token=(async()=>{
   await this.slot();
   try{
    // Taken again before loading: a change during the wait is in this copy, and one during the load makes the stamp stale.
    run.stamp=await source.stamp();
    const {events,revision}=await source.load();
    return await this.copy(conversation,events,revision,source.epoch,run.stamp);
   }finally{
    this.release();
    if(this.running.get(conversation)===run)this.running.delete(conversation);
   }
  })();
  this.running.set(conversation,run);
  return run.token;
 }
 private async slot(){if(this.active<this.limits.builds){this.active++;return;}await new Promise<void>(resolve=>this.waiting.push(resolve));}
 private release(){const next=this.waiting.shift();if(next)next();else this.active--;}
 open(conversation:string,events:ConversationEvent[],revision=0,epoch="fixture"):HistoryPage {
  const build=this.begin();
  try{for(let index=0;index<events.length;index++)build.add(events[index]!,index);build.flush();}catch(err){build.discard();throw err;}
  return this.first(conversation,this.finish(conversation,build,revision,epoch,null));
 }
 /** Same as open, yielding the event loop so a very long chat cannot freeze the service while it opens. */
 async openAsync(conversation:string,events:ConversationEvent[],revision=0,epoch="fixture"):Promise<HistoryPage> {
  return this.first(conversation,await this.copy(conversation,events,revision,epoch,null));
 }
 private async copy(conversation:string,events:ConversationEvent[],revision:number,epoch:string,stamp:string|null):Promise<string> {
  const build=this.begin();
  try{for(let index=0;index<events.length;index++){build.add(events[index]!,index);if((index+1)%OPEN_YIELD_EVENTS===0){build.flush();await new Promise(resolve=>setImmediate(resolve));if(this.closed)throw new Error('History is closed');}}build.flush();}catch(err){build.discard();throw err;}
  return this.finish(conversation,build,revision,epoch,stamp);
 }
 private finish(conversation:string,build:ReturnType<HistoryPages['begin']>,revision:number,epoch:string,stamp:string|null):string {
  build.close();
  const now=Date.now();
  this.archives.set(build.token,{conversation,file:build.file,entries:build.entries,bytes:build.bytes(),created:now,used:now,nextSequence:build.nextSequence(),revision,epoch,stamp});
  return build.token;
 }
 /** Drop idle copies, then the least recently used ones until everything on disk,
  * including copies still being written, fits. One copy larger than the limit is allowed. */
 private makeRoom(adding=0){
  const drop=(token:string,a:Archive)=>{fs.rmSync(a.file,{force:true});this.archives.delete(token);};
  for(const [token,a] of this.archives)if(Date.now()-a.used>IDLE_MS)drop(token,a);
  let bytes=0;for(const a of this.archives.values())bytes+=a.bytes;for(const b of this.builds)bytes+=b.bytes;
  for(const [token,a] of [...this.archives].sort(([,x],[,y])=>x.used-y.used)){
   if(this.archives.size+this.builds.size+adding<=this.limits.copies&&bytes<=this.limits.bytes)break;
   bytes-=a.bytes;drop(token,a);
  }
 }
 private begin() {
  if(this.closed)throw new Error('History is closed');
  this.makeRoom(1);
  this.root??=createHistoryTemp(this.tempBase);
  const token=crypto.randomUUID(),file=path.join(this.root,token),fd=fs.openSync(file,'wx',0o600),entries:Entry[]=[];
  const build:Build={token,file,bytes:0};this.builds.add(build);
  const close=()=>{if(this.builds.delete(build))fs.closeSync(fd);};
  let offset=0,seq=0,turn=-1,lastNotice:string|null=null,pending:string[]=[];
  const starts=new Map<string,number>(),makeRoom=()=>this.makeRoom();
  return {token,file,entries,nextSequence:()=>seq,bytes:()=>offset,
   flush(){if(pending.length){fs.writeSync(fd,pending.join(''));pending=[];build.bytes=offset;makeRoom();}},
   close,discard(){close();fs.rmSync(file,{force:true});},
   add(event:ConversationEvent,index:number){
   const e=event as Record<string,unknown>,deps:number[]=[];
   if(e.type==='turn_started')turn=index;
   else if(turn>=0)deps.push(turn);
   const key=e.toolId?`tool:${e.toolId}`:e.requestId?`request:${e.requestId}`:null;
   if(key && ['tool_started','approval_requested','question_asked'].includes(String(e.type))) starts.set(key,index);
   else if(key && starts.has(key))deps.push(starts.get(key)!);
   const item={...event,historyIndex:index,displaySequence:seq};
   const json=JSON.stringify(item)+'\n',bytes=Buffer.byteLength(json);
   pending.push(json);entries.push({offset,bytes,at:typeof e.at==='string'?Date.parse(e.at):NaN,dependencies:[...new Set(deps)]});offset+=bytes;
   switch(e.type){
    case 'turn_started':if(!(typeof e.messageId==='number'&&Number.isSafeInteger(e.messageId)&&e.messageId>0))seq++;lastNotice=null;break;
    case 'text_final':case 'error':seq++;lastNotice=null;break;
    case 'notice':seq++;lastNotice=String(e.message??'');break;
    case 'context_compacted':if(typeof e.notice==='string'&&e.notice.trim()&&lastNotice!==e.notice.trim()){seq++;lastNotice=e.notice.trim();}break;
    case 'tool_started':if(e.toolId==null)seq++;lastNotice=null;break;
    case 'approval_requested':case 'question_asked':if(e.requestId==null)seq++;lastNotice=null;break;
    case 'subagent_started':lastNotice=null;break;
   }
  }};
 }
 private archive(conversation:string,token:string){const a=this.archives.get(token);if(!a||a.conversation!==conversation)throw new Error('History window expired. Reload this conversation to reopen its preserved history.');a.used=Date.now();return a;}
 private read(a:Archive,index:number):ConversationEvent {const entry=a.entries[index];if(!entry)throw new Error('History record not found');const fd=fs.openSync(a.file,'r');try{const b=Buffer.alloc(entry.bytes);fs.readSync(fd,b,0,b.length,entry.offset);return JSON.parse(b.toString());}finally{fs.closeSync(fd);}}
 page(conversation:string,token:string,before:number,initial=false):HistoryPage{
  const a=this.archive(conversation,token);if(!Number.isSafeInteger(before)||before<0||before>a.entries.length)throw new Error('Invalid history cursor');
  const selected=new Set<number>();let start=before,bytes=0;
  const cutoff=Date.now()-86400000;
  for(let i=before-1;i>=0;i--){
   const e=a.entries[i]!;
   if(initial && selected.size>30 && Number.isFinite(e.at)&&e.at<cutoff)break;
   const additions=[i,...e.dependencies].filter(n=>!selected.has(n));
   const addedBytes=additions.reduce((sum,n)=>sum+Math.min(a.entries[n]!.bytes,HISTORY_EVENT_BYTES)+200,0);
   if(selected.size && (selected.size+additions.length>HISTORY_EVENTS||bytes+addedBytes>HISTORY_BYTES))break;
   for(const n of additions)selected.add(n);bytes+=addedBytes;start=i;
  }
  const oversized:number[]=[];
  const events=[...selected].sort((x,y)=>x-y).map(i=>{
   if(a.entries[i]!.bytes>HISTORY_EVENT_BYTES){oversized.push(i);return {type:'notice',message:'Large history record — open its complete text using the history record control above.',historyIndex:i,displaySequence:-(i+1)} as ConversationEvent;}
   return this.read(a,i);
  });
  return {events,history:{token,before:start,hasOlder:start>0,total:a.entries.length,nextSequence:a.nextSequence,streamRevision:a.revision,streamEpoch:a.epoch,oversized}};
 }
 record(conversation:string,token:string,index:number){return this.read(this.archive(conversation,token),index);}
 close(){this.closed=true;if(this.root)fs.rmSync(this.root,{recursive:true,force:true});this.archives.clear();}
}
