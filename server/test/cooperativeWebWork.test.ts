import {fork} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import express from 'express';
import {createBotsRouter} from '../src/bots/routes.js';
import {createBotWorkflowsRouter} from '../src/botWorkflows/routes.js';
import {it,expect} from 'vitest';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {decisionLoad} from './fixtures/decisionLoad.js';
import {createBotService} from '../src/bots/service.js';
import {indexDocument,searchWork,searchWorkCooperative} from '../src/botWorkflows/search.js';
import type {AppContext} from '../src/context.js';

it('preserves list fields/order while yielding to concurrent polling and revocation',async()=>{
 const {db,users}=decisionLoad(1200);
 try {
  const service=createBotService(db), actor={user:users[0]!};
  const expected=service.list(actor);
  let pulses=0;const timer=setInterval(()=>pulses++,1);
  try {const [a,b]=await Promise.all([service.listCooperative(actor),service.listCooperative(actor)]);expect(a).toEqual(expected);expect(b).toEqual(expected);expect(pulses).toBeGreaterThan(5);} finally{clearInterval(timer);}
  const pending=service.listCooperative({user:users[2]!});
  await new Promise<void>(r=>setImmediate(r));
  db.prepare('DELETE FROM employee_bot_access WHERE user_id=3').run();
  expect(await pending).toEqual([]);
 } finally{db.close();}
},60000);

it('preserves ranked pagination and access with file-backed concurrent search',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cooperative-search-'));
 const {db,users}=decisionLoad(10);let file:Database.Database|undefined;
 try {
  const ctx={db} as AppContext;
  db.transaction(()=>{for(let i=0;i<12000;i++)indexDocument(ctx,`doc-${i}`,'load-0','assistant',`widget ${i} widget`,'2026-12-01T00:00:00Z','#/fixture');})();
  await db.backup(path.join(dir,'fixture.db'));file=new Database(path.join(dir,'fixture.db'));
  const local={db:file} as AppContext;const expected=searchWork(local,users[0]!,'widget',30);
  let pulses=0;const timer=setInterval(()=>pulses++,1);
  try {const results=await Promise.all([searchWorkCooperative(local,users[0]!,'widget',30),searchWorkCooperative(local,users[0]!,'widget',30)]);expect(results).toEqual([expected,expected]);expect(pulses).toBeGreaterThan(1);}finally{clearInterval(timer);}
 }finally{file?.close();db.close();fs.rmSync(dir,{recursive:true,force:true});}
},60000);

it('keeps both normal HTTP entry points responsive during concurrent historical reads',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cooperative-http-'));
 const fixture=decisionLoad(1500);let db:Database.Database|undefined;
 let server:ReturnType<ReturnType<typeof express>['listen']>|undefined;
 try {
  fixture.db.transaction(()=>{for(let i=0;i<20000;i++)indexDocument({db:fixture.db} as AppContext,`doc-${i}`,'load-0','assistant',`widget fixture ${i}`,'2026-12-01T00:00:00Z','#/fixture');})();
  await fixture.db.backup(path.join(dir,'fixture.db'));db=new Database(path.join(dir,'fixture.db'));
  const ctx={db,manager:{statusOf:async()=>'idle'}} as unknown as AppContext;
  const app=express();app.use((req,_res,next)=>{req.user=fixture.users[0]!;next();});
  app.get('/healthz',(_req,res)=>res.json({ok:true}));
  app.use('/api/bots',createBotsRouter(ctx));app.use('/api/bot-workflows',createBotWorkflowsRouter(ctx));
  server=app.listen(0,'127.0.0.1');await new Promise<void>(r=>server!.once('listening',r));
  const base=`http://127.0.0.1:${(server.address() as {port:number}).port}`;
  const work=Promise.all([fetch(base+'/api/bots?conversation=load-0').then(r=>r.json()),fetch(base+'/api/bot-workflows/search?q=widget').then(r=>r.json())]);
  for(let i=0;i<20;i++){const start=performance.now();const response=await fetch(base+'/healthz');expect(response.status).toBe(200);expect(performance.now()-start).toBeLessThan(1000);await new Promise<void>(r=>setImmediate(r));}
  const [list,search]=await work;expect(list.decisions).toHaveLength(253);expect(search.results).toHaveLength(30);
 }finally{if(server)await new Promise<void>(r=>server!.close(()=>r()));db?.close();fixture.db.close();fs.rmSync(dir,{recursive:true,force:true});}
},60000);

it('drains isolated HTTP list work on SIGTERM without forcing a live service restart',async()=>{
 const child=fork(fileURLToPath(new URL('./fixtures/cooperativeWebChild.ts',import.meta.url)),[],{execArgv:['--import','tsx'],stdio:['ignore','ignore','pipe','ipc']});
 try {
  const {port}=await new Promise<{port:number}>((resolve,reject)=>{child.once('message',value=>resolve(value as {port:number}));child.once('error',reject);child.once('exit',()=>reject(new Error('Fixture exited before listening')));});
  const base=`http://127.0.0.1:${port}`;
  const work=fetch(base+'/api/bots?conversation=load-0').then(async r=>{expect(r.status).toBe(200);return r.json();});
  await new Promise(r=>setTimeout(r,40));
  expect((await fetch(base+'/healthz')).status).toBe(200);
  const exited=new Promise<number|null>(resolve=>child.once('exit',resolve));
  child.kill('SIGTERM');
  expect((await work).decisions.length).toBeGreaterThan(400);
  expect(await exited).toBe(0);
 }finally{if(child.exitCode===null){child.kill('SIGTERM');await new Promise<void>(r=>child.once('exit',()=>r()));}}
},60000);
