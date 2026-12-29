// Disposable local pipes only. The child never loads a credential or contacts a gateway.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync,statSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createClient} from '../cli/client.mjs';
import {syncTiming} from '../cli/lifecycle.mjs';

function folder(t){
  const root=mkdtempSync(join(tmpdir(),'offline-sync-'));
  t.after(()=>rmSync(root,{force:true,recursive:true}));
  return root;
}

test('three waits share an observed tool count and one independent timing file',t=>{
  const root=folder(t),segment={segment:3,agent:{tools:594}};
  let elapsed=0;
  const timer=syncTiming(root,segment,()=>elapsed);
  for (const ms of [25386,36010,50009]) {
    const sample=timer.begin('record',100);
    elapsed+=ms;
    sample.capture({stage:'receipt',steps:[{stage:'fetch',elapsedMs:ms,token:'secret'},
      {stage:'secret',elapsedMs:1}],path:root});
    sample.finish();
  }
  timer.fail('unverified_agent_tools','rpc_disconnected');
  const close=timer.begin('close_game',100);
  elapsed+=126093;
  close.capture({stage:'readback',reason:'NodeTimeout',budgetMs:125000});
  close.finish(close.failed('sync_failed'));
  timer.close();
  const path=join(root,'sync-timing-3.jsonl'),before=readFileSync(path,'utf8');
  assert.equal(statSync(path).mode&0o777,0o600);
  assert.ok(!before.includes('secret') && !before.includes(root));
  const rows=before.trim().split('\n').map(s=>JSON.parse(s));
  const actions=rows.filter(r=>r.toolsBefore===594 && r.phase==='record');
  assert.deepEqual(actions.map(r=>r.startMs),[0,25386,61396]);
  assert.equal(actions.reduce((n,r)=>n+r.elapsedMs,0),111405);
  assert.equal(rows.at(-1).elapsedMs,126093);
  assert.equal(rows.at(-1).reason,'NodeTimeout');
  assert.equal(rows.at(-1).firstFailure.detail,'rpc_disconnected');
  const copy=syncTiming(root,segment);
  copy.fail('hard_timeout');
  copy.close();
  assert.equal(readFileSync(path,'utf8'),before);
});

function fakePipe(t){
  const root=folder(t),path=process.env.PATH;
  // Node runs this test file in its own process. Keep the real sync child
  // lifecycle, timers, framing and backpressure, only stub the Python worker.
  writeFileSync(join(root,'python3'),`#!/usr/bin/env node
const rl=require('node:readline').createInterface({input:process.stdin});
const send=v=>console.log(JSON.stringify(v));
rl.on('line',line=>{
  const {payload,budgetMs,sentAt}=JSON.parse(line);
  if(!Number.isSafeInteger(sentAt) || !Number.isSafeInteger(budgetMs))process.exit(2);
  send(['fetch',-1]);send(['server_pack',4]);send(['fetch',6]);
  if(payload.phase==='failure')return send(['failed','InterfaceProofError','validate']);
  if(payload.phase==='lost'){send(['readback',-1]);setInterval(()=>{},10000);return;}
  send(['retry_wait',-1]);send(['retry_wait',1000]);send(['fetch',-1]);send(['fetch',9]);
  send({turn:6,status:'active'});
});`,{mode:0o700});
  process.env.PATH=root+':'+path;
  t.after(()=>{process.env.PATH=path;});
  return {root,credential:join(root,'absent'),url:'http://127.0.0.1:1',hostId:'mock'};
}

test('cold and streaming traces keep each attempt and never enter the receipt',{skip: process.platform==='win32'},async t=>{
  const config=fakePipe(t),client=createClient(config);
  for(const bad of [0,125001,Infinity,1.5])assert.throws(()=>createClient({...config,syncTimeoutMs:bad}));
  for(const [record_mode,phase] of [['generic','record'],['managed','record'],['managed','close_game']]){
    const rows=[];
    const receipt=await client.sync({phase,record_mode},row=>{rows.push(row);throw Error('diagnostic');});
    assert.deepEqual(receipt,{turn:6,status:'active'});
    assert.equal(rows.length,1);
    assert.equal(rows[0].budgetMs,125000);
    assert.equal(rows[0].stage,'receipt');
    assert.deepEqual(rows[0].steps.map(x=>[x.stage,x.elapsedMs]),
      [['server_pack',4],['fetch',6],['retry_wait',1000],['fetch',9]]);
  }
  const traces=[];
  await assert.rejects(client.sync({phase:'failure'},v=>traces.push(v)),{lifecycle:'unverified_interface'});
  assert.deepEqual(traces.map(v=>[v.reason,v.stage]),[['InterfaceProofError','validate']]);
});

test('the parent aborts a wedged pipe at the last started stage, with no resubmission',{skip: process.platform==='win32'},async t=>{
  const client=createClient({...fakePipe(t),syncTimeoutMs:1200});
  for(const record_mode of ['managed','generic']){
    if(record_mode==='managed')await client.sync({record_mode,phase:'start_game'});
    const rows=[];
    await assert.rejects(client.sync({record_mode,phase:'lost'},v=>rows.push(v)),/NodeTimeout/);
    assert.equal(rows.length,1);
    assert.equal(rows[0].stage,'readback');
    assert.equal(rows[0].reason,'NodeTimeout');
    assert.ok(rows[0].elapsedMs>=1199);
  }
});
