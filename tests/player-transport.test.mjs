import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID, createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { inspectReceipt, openPlayer, verifySwitches } from 'civ2agent-client';
import { createSwitches } from '../cli/switch-receipts.mjs';

const sid = 'player-session';
const info = {ok:true,tools:['settle_checkpoint','confirm_turn'],protocol:6,player_view:1,execution_records:2,lifecycle_receipts:1,game_reports:2,lease_timing:1,turn_progress:1,action_paths:1,access:'player',record_mode:'managed'};
const packet = (id,result)=>JSON.stringify({jsonrpc:'2.0',id,result});
const tool = data=>({content:[{type:'text',text:JSON.stringify(data)}],isError:!data.ok});

async function gateway(t,reply,{role='player',initSid=sid,signal,onTool,serverInfo=info}={}) {
  const calls=[], audit=[], sessions=[];
  let removed=0;
  const host=createServer(async (req,res)=>{
    assert.equal(req.url,'/mcp');
    assert.equal(req.headers.authorization,'Bearer player');
    if (req.method==='HEAD') {
      res.writeHead(204,{'X-Civ2-Access':role}).end();
      return;
    }
    if (req.method==='DELETE') {
      assert.equal(req.headers['mcp-session-id'],sid);
      ++removed;
      res.writeHead(200).end();
      return;
    }
    const body=[];
    for await(const chunk of req) body.push(chunk);
    const {method,params,id}=JSON.parse(Buffer.concat(body));
    const json={'content-type':'application/json'};
    if (method==='initialize') {
      assert.equal(req.headers['mcp-session-id'],undefined);
      res.writeHead(200,{...json,...(initSid && {'mcp-session-id':initSid})})
        .end(packet(id,{protocolVersion:params.protocolVersion}));
      return;
    }
    assert.equal(req.headers['mcp-session-id'],sid);
    assert.equal(req.headers['mcp-protocol-version'],'2025-06-18');
    if (method==='notifications/initialized') {
      assert.equal(id,undefined);
      res.writeHead(202).end();
      return;
    }
    assert.equal(method,'tools/call');
    calls.push(params);
    if (params.name==='server_info') res.writeHead(200,json).end(packet(id,tool(serverInfo)));
    else await reply(res,id,params);
  });
  host.listen(0,'127.0.0.1');
  await once(host,'listening');
  t.after(()=>{host.close();host.closeAllConnections();});
  const args={url:'http://127.0.0.1:'+host.address().port,token:'player',signal,
    onSession:id=>sessions.push(id),
    onTool:async (name,phase,data)=>{
      await onTool?.(name,phase,data);
      audit.push([name,phase,data]);
    }};
  return {args,calls,audit,sessions,removed:()=>removed};
}

test('a late window refusal keeps the original wire request, with no replay or plaintext choices in the start binding',async t=>{
  const base={id:'game',instance_id:'instance',turn:57,dialog_id:'42-20'};
  const sha=s=>createHash('sha256').update(s).digest('hex');
  const m=await gateway(t,(res,id,{arguments:args})=>{
    res.writeHead(200,{'content-type':'application/json'}).end(packet(id,tool({
      ok:false,error:'stale_dialog',dispatched:false,expired_dialog_id:args.dialog_id,
      dialog_id:null,request_id:args.request_id,record_seq:511,
    })));
  });
  const rpc=await openPlayer(m.args);
  await rpc.call('server_info');
  for(const [name,params] of [
    ['respond',{text:'private reply'}],['close-city',{}],
    ['produce',{city:31,item:'private production'}],['rates',{science:50,tax:30}]
  ]){
    const request_id=randomUUID(),lease='private lease';
    const body={...base,...params};
    const args={...body,request_id,lease};
    const result=await rpc.call(name,args);
    assert.equal(result.request_id,request_id);
    assert.equal(result.expired_dialog_id,base.dialog_id);
    assert.equal(result.dispatched,false);
    assert.deepEqual(m.calls.filter(c=>c.name===name),[{name,arguments:args}]);
    const sorted=Object.fromEntries(Object.keys(body).sort().map(k=>[k,body[k]]));
    assert.deepEqual(m.audit.filter(([action])=>action===name),[
      [name,'started',{...base,request_id,lease_sha256:sha(lease),
        action_digest:sha(JSON.stringify(['mcp',name,sorted]))}],
      [name,'completed',result]
    ]);
  }
  await rpc.close();
});

test('only a current player endpoint can finish an unsaved turn, with an exact receipt',async t=>{
  const legacy=await gateway(t,null,{serverInfo:{...info,tools:['settle_checkpoint']}});
  const old=await openPlayer(legacy.args);
  await assert.rejects(old.call('server_info'),/wrong_player_role/);
  await old.close();
  for (const patch of [{},{verified:false},{request_id:randomUUID()},{turn:4},{latest_save:'T0001.SAV'},{record_seq:9}]) {
    const input={id:'a',instance_id:'i',turn:2,request_id:randomUUID()};
    const m=await gateway(t,(res,id)=>res.writeHead(200,{'content-type':'application/json'}).end(
      packet(id,tool({...input,ok:true,verified:true,latest_save:'T0002.SAV',...patch}))));
    const rpc=await openPlayer(m.args);
    await rpc.call('server_info');
    const response=rpc.call('settle_checkpoint',input);
    if (Object.keys(patch).length) await assert.rejects(response,/unverified_checkpoint/);
    else assert.equal((await response).verified,true);
    assert.equal(m.calls.filter(c=>c.name==='settle_checkpoint').length,1);
    await rpc.close();
  }
});

test('HEAD must prove player scope and initialize must supply a real session',async t=>{
  for (const fault of [{role:'admin'},{role:'unknown'},{initSid:''}]) {
    const m=await gateway(t,null,fault);
    await assert.rejects(openPlayer(m.args), /wrong_player_role|missing_player_session/);
    assert.deepEqual([m.calls,m.audit,m.sessions],[[],[],[]]);
  }
});

test('player transport validates its origin and token locally', async t=>{
  const {args}=await gateway(t);
  for (const url of ['https://user@example.org','file:///tmp/secret','http://example.org/mcp','http://example.org#secret'])
    await assert.rejects(openPlayer({...args,url}),/invalid gateway origin/);
  for (const token of ['',null,'admin\nBearer z'])
    await assert.rejects(openPlayer({...args,token}),/invalid_player_options/);
});

test('correlate fragmented SSE with progress, preserve in-band failures and serialize calls',async t=>{
  const modal={ok:false,action_path:'turn_controls',error:'modal_open',effect:'unknown',request_id:'r-1',dispatched:true,reason:'请应答'};
  const m=await gateway(t,async (res,id)=>{
    res.writeHead(200,{'content-type':'text/event-stream; charset=utf-8'});
    res.write(': ping\r\n\r\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\r\n\r');
    const event=Buffer.from('\nevent: message\r\ndata: '+packet(id,tool(modal))+'\r\n\r\n');
    const i=event.indexOf('请')+1;
    res.write(event.subarray(0,i));
    await new Promise(resolve=>setImmediate(resolve));
    res.end(event.subarray(i));
  });
  const p=await openPlayer(m.args);
  assert.deepEqual(m.sessions,[sid]);
  await assert.rejects(p.call('claim'),/player_tool_denied/);
  assert.deepEqual(await p.call('server_info'),info);
  await assert.rejects(p.call('lifecycle_control'),/player_tool_denied/);
  const params={request_id:'r-1'};
  const write=p.call('end-turn',params);
  params.request_id='other';
  await assert.rejects(p.call('state'),/player_unavailable/);
  assert.deepEqual(await write,modal);
  assert.equal(m.calls[1].arguments.request_id,'r-1');
  assert.deepEqual(m.audit.slice(2),[['end-turn','started',undefined],['end-turn','completed',modal]]);
  await p.close();
  await p.close();
  assert.equal(m.removed(),1);
  await assert.rejects(p.call('state'),/player_unavailable/);
});

for (const fault of ['disconnect','redirect','wrong-id','wrong-session','error','malformed','timeout','abort']) {
  test('lost or invalid '+fault+' response never repeats a write or invents a receipt',async t=>{
    const controller=new AbortController();
    const m=await gateway(t,(res,id)=>{
      if (fault==='disconnect') return res.destroy();
      if (fault==='timeout') return;
      if (fault==='abort') return controller.abort();
      if (fault==='redirect') return res.writeHead(307,{location:'/mcp'}).end();
      res.writeHead(200,{'content-type':'application/json',...(fault==='wrong-session' && {'mcp-session-id':'different'})});
      if (fault==='error') return res.end(JSON.stringify({jsonrpc:'2.0',id,error:{code:-32000,message:'sensitive'}}));
      if (fault==='malformed') return res.end(packet(id,{content:[{type:'text',text:'sensitive'}]}));
      res.end(packet(fault==='wrong-id' ? 'other' : id,tool({ok:true})));
    },{signal:controller.signal});
    const p=await openPlayer({...m.args,timeoutMs:fault==='timeout'?500:5000});
    await p.call('server_info');
    await assert.rejects(p.call('move',{unit:3}),e=>{
      assert.doesNotMatch(e.message,/sensitive/);
      assert.match(e.message,/player_/);
      return true;
    });
    await assert.rejects(p.call('move',{unit:3}),/player_unavailable/);
    assert.deepEqual(m.calls.map(c=>c.name),['server_info','move']);
    assert.deepEqual(m.audit.at(-1),['move','started',undefined]);
    await p.close();
    assert.equal(m.removed(),1);
  });
}

test('a pre-write audit failure prevents transmission while permitting lease cleanup',async t=>{
  const m=await gateway(t,(res,id)=>res.writeHead(200,{'content-type':'application/json'}).end(packet(id,tool({ok:true}))),
    {onTool:async(name,phase)=>{
      await new Promise(resolve=>setImmediate(resolve));
      if (name==='move' && phase==='started') throw Error('halt');
    }});
  const p=await openPlayer(m.args);
  await p.call('server_info');
  await assert.rejects(p.call('move',{unit:3}),/halt/);
  await assert.rejects(p.call('move',{unit:3}),/player_unavailable/);
  assert.deepEqual(await p.call('release',{lease:'lease'}),{ok:true});
  assert.deepEqual(m.calls.map(c=>c.name),['server_info','release']);
  await p.close();
});

const sha = v=>createHash('sha256').update(v).digest('hex');
const now = ()=>new Date().toISOString();
const line = value=>JSON.stringify(value)+'\n';
async function scenario(t,name,fault='disconnect',change=x=>x) {
  const folder=mkdtempSync(join(tmpdir(),'switch-'));
  t.after(()=>rmSync(folder,{recursive:true,force:true}));
  const file=name=>join(folder,name);
  const request_id=randomUUID(), id='test-game', instance_id='a'.repeat(32), game_pid=133;
  const start=name==='start_game',resume=name==='resume_game',close=name==='close_game';
  const spec={start:'new',tribe:'中国',leader:'JS'};
  const turn=1, lease='sensitive-lease',sequence=5;
  const segment={mode:start?'new':resume?'paused':'active',start:turn,recordMode:'managed',
    runId:'civ2-'+randomUUID(),generation:2,invocation:randomUUID(),grant_request_id:randomUUID(),
    session_sha256:sha(sid), lease_sha256:sha(lease),started:now(),segment:resume?2:1,
    ...(resume && {continuedFrom:1})};
  const task_id='civ2-'+randomUUID();
  const task={task_id,title:task_id,recordMode:'managed',segments:resume?[{segment:1},segment]:[segment]};
  writeFileSync(file('player.json'),line({task_id,architecture:'agent-v1',settings:{spec,recordMode:'managed'}}));
  const previous='f'.repeat(32);
  if(resume)writeFileSync(file('archive.jsonl'),line({segment:2,runId:segment.runId,id,turn,sequence,
    status:'paused',instance_id:previous,phase:'preflight',ok:true,latest_save:'P0001.SAV',
    pause:{instance_id:previous,save:'P0001.SAV',turn,seq:sequence,hash:sha('head')},
    version:'saved',save_sha256:sha('save'),executions:{seq:sequence,hash:sha('head')}}));
  const observed={id,turn,instance_id,game_pid,sequence,state_sha256:sha('board'),continuity_sha256:sha('stable')};
  if(close) segment.observed=observed;
  const result={ok:true,request_id,id,turn,instance_id,game_pid,recovery_required:false,
    ...(!close && {year:-4000,player_view:1}),
    ...(start && {checkpoint:{id,instance_id,turn,ok:true,verified:true,year:-4000,latest_save:'T0001.SAV'}}),
    ...(resume && {loaded:'P0001.SAV',attached:false,pause_verified:true,record_seq:sequence}),
    ...(close && {session_id:id,active:false,saved:true,exited:true,restored:true,unlocked:true,
      latest_save:'P0001.SAV',pause_verified:true,record_seq:sequence,files:{verified:true}})};
  const args={lease,request_id,...(start?{spec,title:task_id}:resume?{id}:{id,instance_id,turn,status:'paused'})};
  const base='switch-'+segment.segment+'-'+name;
  const applied=[],queries=[];
  const fields={segment:segment.segment,runId:segment.runId};
  const events=close?[{...fields,name:'state',phase:'completed',ok:true,...observed,time:now()}]:[];
  const control=async query=>{
    queries.push(query);
    const {digest}=JSON.parse(readFileSync(file(base+'.json')));
    return change({ok:true,receipt_version:1,task_id,request_id,command:name,digest,record_mode:'managed',
      generation:2,grant_request_id:segment.grant_request_id,live:true,game_status:close?'paused':'active',
      outcome:'confirmed',result:{...result,secret:'sensitive-field'}});
  };
  const switches=createSwitches({folder,task,segment,control});
  const m=await gateway(t,(res,rpcId,params)=>{
    applied.push(params.name);
    assert.deepEqual(params.arguments,args);
    const raw=readFileSync(file(base+'.json'),'utf8');
    assert.equal(JSON.parse(raw).request_id,params.arguments.request_id);
    assert.equal(events.at(-1).intent_sha256,sha(raw));
    assert.equal(events.at(-1).phase,'started');
    assert.doesNotMatch(raw,/sensitive|中国/);
    if (fault==='disconnect')return res.destroy();
    if (fault==='timeout') return;
    const value=fault==='wrong-id'?{...result,request_id:randomUUID()}:result;
    res.writeHead(200,{'content-type':'application/json'}).end(packet(rpcId,tool(value)));
  },{onTool(n,phase,value){
    if(n!==name)return;
    const row={...fields,name,phase,...value,time:now()};
    if(phase==='completed'){
      if(start) Object.assign(row,{saved_turn:value.checkpoint.turn,latest_save:value.checkpoint.latest_save});
      if(close) row.files_verified=value.files.verified;
    }
    events.push(row);
    writeFileSync(file('events.jsonl'),events.map(line).join(''));
  }});
  const rpc=await openPlayer({...m.args,switches,timeoutMs:fault==='timeout'?300:5000});
  t.after(()=>rpc.close());
  await rpc.call('server_info');
  return {folder,file,base,task,segment,events,control,queries,args,applied,rpc,
    send:()=>rpc.call(name,args),
    finish(){
      Object.assign(segment,observed,{status:'verified',closed:close,ended:now(),
        ...(close && {latest_save:result.latest_save})});
      return ()=>verifySwitches(folder,task,events,{segment:segment.segment});
    }};
}

for (const command of ['start_game','resume_game','close_game']) {
  for (const fault of ['none','disconnect']) test(command+' '+fault+' writes once, with independently checkable provenance',async t=>{
    const s=await scenario(t,command,fault);
    const result=await s.send();
    const lookup=fault!=='none';
    assert.equal(result.receipt_source,lookup?'lookup':'wire');
    assert.equal(result.secret,undefined);
    assert.deepEqual(s.applied,[command]);
    assert.deepEqual(s.queries,lookup?[{op:'receipt',task_id:s.task.task_id,
      generation:s.segment.generation,grant_request_id:s.segment.grant_request_id,action_request_id:s.args.request_id}]:[]);
    const verify=s.finish();
    assert.deepEqual(verify(),{writes:1,lookups:Number(lookup)});
    const snapshot=()=>readdirSync(s.folder).map(name=>[name,sha(readFileSync(s.file(name)))]);
    const before=snapshot();
    for(let i=0;i<2;i++){
      const report=await inspectReceipt({folder:s.folder,task:structuredClone(s.task),control:s.control});
      assert.equal(report.outcome,'confirmed');
      assert.equal(report.blocked,true);
      assert.equal(report.next_action,null);
    }
    assert.deepEqual(snapshot(),before);
    assert.deepEqual(s.applied,[command]);
    const end=s.events.at(-1);
    end.receipt_source=lookup?'wire':'lookup';
    assert.throws(verify);
    end.receipt_source=result.receipt_source;
    if(lookup){
      const path=s.file(s.base+'-lookup.json'),proof=JSON.parse(readFileSync(path));
      proof.live=false;
      writeFileSync(path,line(proof));
      end.lookup_sha256=sha(line(proof));
      assert.throws(verify,/switch_lookup_mismatch/);
    }else{
      const path=s.file(s.base+'.json'),intent=JSON.parse(readFileSync(path));
      intent.generation++;
      writeFileSync(path,line(intent));
      s.events.at(-2).intent_sha256=sha(line(intent));
      assert.throws(verify,/switch_intent_mismatch/);
    }
  });
}

test('missing capability or journal prevents the first write',async t=>{
  for (const version of [undefined,1]){
    const m=await gateway(t,null,{serverInfo:{...info,lifecycle_receipts:version}});
    const rpc=await openPlayer(m.args);
    if (version){
      await rpc.call('server_info');
      await assert.rejects(rpc.call('start_game',{}),/missing_switch_journal/);
    } else await assert.rejects(rpc.call('server_info'),/wrong_player_role/);
    assert.deepEqual(m.calls.map(x=>x.name),['server_info']);
    await rpc.close();
  }
});

test('missing or incompatible report and lease capabilities stop the player at the handshake',async t=>{
  for(const key of ['game_reports','lease_timing','turn_progress','action_paths'])for(const version of [undefined,0,true,'1',key==='game_reports'?1:2]){
    const m=await gateway(t,null,{serverInfo:{...info,[key]:version}});
    const rpc=await openPlayer(m.args);
    await assert.rejects(rpc.call('server_info'),/wrong_player_role/);
    assert.deepEqual(m.calls.map(x=>x.name),['server_info']);
    await rpc.close();
  }
});

const partial = {ok:true,in_game:true,turn:1,player_view:1,game_pid:42,civ:{},cities:[],units:[],
  dialog:null,dialog_id:null,city_window:null,tax_window:null};
const reports = {score:null,demographics:null,finance:null,city_management:null};
const recovery = state=>({ok:true,id:'game',instance_id:'a'.repeat(32),turn:1,
  active:true,running:true,in_game:true,recovery_required:false,dialog:null,state});

test('recover_game accepts the gateway identity view without inventing reports before a full read',async t=>{
  const full={...partial,tiles:[],reports};
  const replies=[recovery(partial),partial,full,recovery({...partial,reports})];
  const m=await gateway(t,(res,id)=>res.writeHead(200,{'content-type':'application/json'})
    .end(packet(id,tool(replies.shift()))));
  const p=await openPlayer(m.args);
  t.after(()=>p.close());
  await p.call('server_info');
  const args={id:'game',instance_id:'a'.repeat(32),turn:1,lease:'test'};
  assert.deepEqual(await p.call('recover_game',args),recovery(partial));
  assert.deepEqual(await p.call('state',{only:'civ,cities,units,dialog,city_window,tax_window'}),partial);
  assert.deepEqual(await p.call('state'),full);
  assert.deepEqual(await p.call('recover_game',args),recovery({...partial,reports}));
  assert.deepEqual(m.calls.map(c=>c.name),['server_info','recover_game','state','state','recover_game']);
});

test('missing required or malformed supplied reports stop the segment before audit completion',async t=>{
  for(const [name,args,reply] of [
    ['recover_game',{},recovery({...partial,reports:null})],
    ['recover_game',{},recovery({...partial,reports:{...reports,score:{total:26}}})],
    ['state',{},{ok:true,in_game:false,reports:{}}],
    ['state',{only:'civ'},{...partial,reports:{}}],
    ['state',{only:'civ, reports '},partial],
    ['state',{only:' , '},{...partial,tiles:[]}],
    ['state',{},{...partial,tiles:[]}],
    ['state',{},{...partial,tiles:[],reports:{...reports,extra:true}}]
  ]){
    const m=await gateway(t,(res,id,params)=>res.writeHead(200,{'content-type':'application/json'})
      .end(packet(id,tool(params.name===name?reply:recovery(partial)))));
    const p=await openPlayer(m.args);
    t.after(()=>p.close());
    await p.call('server_info');
    if(name==='state')await p.call('recover_game',{id:'game',instance_id:'a'.repeat(32),turn:1,lease:'test'});
    await assert.rejects(p.call(name,args),{lifecycle:'invalid_reports'});
    await assert.rejects(p.call('move',{unit:3}),/player_unavailable/);
    assert.deepEqual(m.audit.at(-1),[name,'started',undefined]);
    assert.deepEqual(m.calls.map(c=>c.name),name==='state'?['server_info','recover_game','state']:['server_info',name]);
  }
});

test('intent creation is exclusive and neither mismatched parameters nor local I/O errors send a write',async t=>{
  const s=await scenario(t,'start_game');
  symlinkSync('player.json',s.file(s.base+'.json'));
  await assert.rejects(s.send(),{code:'EEXIST'});
  assert.deepEqual(s.applied,[]);
  const other=await scenario(t,'resume_game');
  other.args.id='other';
  await assert.rejects(other.send(),/switch_parameter_mismatch/);
  assert.deepEqual(other.applied,[]);
});

test('only a genuine loss, never an explicit mismatch, allows receipt inspection',async t=>{
  const s=await scenario(t,'start_game','wrong-id');
  await assert.rejects(s.send(),/switch_request_mismatch/);
  assert.deepEqual(s.queries,[]);
  assert.deepEqual(s.applied,['start_game']);
  const timed=await scenario(t,'close_game','timeout');
  assert.equal((await timed.send()).transport_error,'player_timeout');
  assert.deepEqual(timed.applied,['close_game']);
  assert.equal(timed.queries.length,1);
});

test('a restarted process can inspect a confirmed request but cannot take over a stale lease',async t=>{
  const s=await scenario(t,'start_game','disconnect',q=>({...q,live:false}));
  await assert.rejects(s.send(),/receipt_not_live/);
  const before=readFileSync(s.file('events.jsonl'));
  assert.equal(s.events.at(-1).phase,'started');
  const report=await inspectReceipt({folder:s.folder,task:structuredClone(s.task),control:s.control});
  assert.equal(report.outcome,'confirmed');
  assert.equal(report.live,false);
  assert.equal(report.next_action,null);
  assert.deepEqual(readFileSync(s.file('events.jsonl')),before);
  assert.deepEqual(s.applied,['start_game']);
});

test('unknown, stale, mismatched, and malformed lookups fence the segment and preserve the first loss',async t=>{
  for(const change of [
    ()=>{throw Error('sensitive');}, ()=>({ok:false,error:'wrong_generation'}),
    q=>({...q,outcome:'unknown'}), q=>({...q,outcome:'failed'}), q=>({...q,outcome:'conflict'}),
    q=>({...q,task_id:'other'}), q=>({...q,game_status:'paused'}),q=>({...q,generation:1}),
    q=>({...q,command:'close_game'}), q=>({...q,request_id:randomUUID()}),q=>({...q,digest:sha('mismatch')}),
    q=>({...q,result:{...q.result,record_seq:6}}), q=>({...q,result:{...q.result,attached:true}}),
    q=>({...q,result:{...q.result,loaded:'P9999.SAV'}})
  ]){
    const s=await scenario(t,'resume_game','disconnect',change);
    await assert.rejects(s.send(),/receipt_(unknown|failed|conflict|not_live)/);
    await assert.rejects(s.send(),/player_unavailable/);
    assert.deepEqual(s.applied,['resume_game']);
    assert.equal(s.queries.length,1);
    assert.equal(s.events.at(-1).phase,'started');
    assert.equal(JSON.parse(readFileSync(s.file(s.base+'-loss.json'))).transport_error,'player_transport');
    assert.doesNotMatch(readFileSync(s.file(s.base+'-lookup.json'),'utf8'),/sensitive/);
  }
});

test('turn controls validate the exact key and label before audit or dispatch', async t => {
  const row = {caption:'建立新城市(B)',shortcut:'b',action:'found_city',enabled:true};
  const full = {...partial,human_turn:true,active_unit:1,units:[{index:1}],reports,
    turn_controls:{wait_at_turn_end:true,commands:[row]}};
  const replies = [full,{...full,turn_controls:{wait_at_turn_end:true,commands:[{...row,caption:'加入城市(J)'}]}}];
  const m=await gateway(t,(res,id)=>res.writeHead(200,{'content-type':'application/json'})
    .end(packet(id,tool(replies.shift()))),{serverInfo:{...info,turn_controls:1}});
  const p=await openPlayer(m.args);
  t.after(()=>p.close());
  assert.equal((await p.call('server_info')).turn_controls,1);
  assert.deepEqual(await p.call('state'),full);
  await assert.rejects(p.call('state'),{lifecycle:'invalid_turn_controls'});
  await assert.rejects(p.call('found-city',{unit:1}),/player_unavailable/);
  assert.deepEqual(m.audit.at(-1),['state','started',undefined]);
  assert.deepEqual(m.calls.map(c=>c.name),['server_info','state','state']);
});

test('a missing or mismatched execution path cannot be followed by another call',async t=>{
  for(const [name,value,reason] of [
    ['move',{ok:true,dispatched:true},'missing_action_path'],
    ['order',{ok:false,dispatched:true,error:'modal_open'},'missing_action_path'],
    ['labor',{ok:false,dispatched:false,labor_attempt:{}},'missing_action_path'],
    ['move',{ok:true,action_path:'unit_menu'},'wrong_action_path'],
    ['respond',{ok:true,action_path:'windows_dialog'},'wrong_action_path'],
    ['dialog',{ok:true,action_path:'game_dialog'},'wrong_action_path']
  ]){
    const m=await gateway(t,(res,id)=>res.writeHead(200,{'content-type':'application/json'}).end(packet(id,tool(value))));
    const rpc=await openPlayer(m.args);
    await rpc.call('server_info');
    await assert.rejects(rpc.call(name,{}),new RegExp(reason));
    await assert.rejects(rpc.call(name,{}),/player_unavailable/);
    assert.deepEqual(m.calls.map(c=>c.name),['server_info',name]);
    await rpc.close();
  }
});
