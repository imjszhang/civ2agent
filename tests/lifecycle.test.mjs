import assert from 'node:assert/strict';
import { cpSync,existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { digest,verifyInterruptedPause,windowBinding } from '../cli/lifecycle-evidence.mjs';
import { runTask,inspectTask,verifyStopRequests } from '../cli/lifecycle.mjs';

function simulated(t) {
  const dir = mkdtempSync(join(tmpdir(),'lifecycle-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const tasks = new Map(), calls = [], tokens = new Set();
  let current, segmentCount = 0, archiveNumber = 0;
  const config = {dir,recordMode:'generic',name:'A',op:'new',target:6,budget:2,changeAt:3,
    stateDigest:({turn,city})=>digest(JSON.stringify({turn,city})),
    verifyPrivate(task) {
      assert.equal(task.recordMode,'managed');
      assert.ok(task.id && task.instance_id && task.version);
      assert.equal(task.hash,task.sequence?digest(String(task.sequence)):'');
      const last=task.segments.at(-1);
      assert.equal(last.id,task.id);
      assert.equal(last.instance_id,task.instance_id);
      assert.equal(last.turn,task.turn);
      assert.equal(last.sequence,task.sequence);
      assert.equal(last.privateHead.hash,digest(last.runId));
    },
    async control(args) {
      const {task_id,op} = args;
      calls.push(op);
      const r = tasks.get(task_id) ?? {ok:true,task_id,status:'absent',held:false,busy:false,granted:false,
        generation:0,recovery_required:false,seq:0,city:'settler'};
      if (op==='grant') {
        if (r.id) assert.equal(args.generation,r.generation);
        else assert.equal(args.generation,undefined);
        assert(!current && !r.held && args.id===r.id);
        current = r;
        tasks.set(task_id,r);
        assert(!tokens.has(args.token_sha256));
        tokens.add(args.token_sha256);
        r.record_mode = args.record_mode;
        r.granted = true;
        r.grant_request_id = args.request_id;
        if (r.status==='absent') r.status='new';
        r.generation++;
        r.stopping = false;
      }
      if (op==='register') {
        const {id,instance_id,turn,action,action_request_id} = args;
        const action_digest = digest(JSON.stringify(['mcp',action,{...args.parameters,id,instance_id,turn}],
          (_,v)=>v && typeof v==='object' && !Array.isArray(v)
            ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v));
        return {...r,registered:true,action_request_id,action_digest,request_id:args.request_id,held_by_task:r.held};
      }
      if (op==='stop' || op==='revoke') assert.equal(args.generation,r.generation);
      if (op==='stop') { r.stopping = true; r.rotating = args.rotate===true; }
      if (op==='revoke') { r.granted = false; r.held = false; current = undefined; }
      return {...r,...(op!=='status' && {request_id:args.request_id})};
    },
    async sync({id,title,phase}) {
      const r = tasks.get(title);
      if (phase===config.fault) throw Error('private data');
      if (phase!=='preflight') archiveNumber++;
      return {id,status:r.status,version:'v'+archiveNumber,turn:r.turn,latest_save:r.latest_save,
        created:r.created,instance_id:r.instance_id,
        outcome:r.outcome,
        pause_state_sha256:config.stateDigest(r),
        pause_continuity_sha256:config.stateDigest(r),save_sha256:digest(String(r.latest_save)),
        pause:r.status==='paused' ? {save:r.latest_save,turn:r.turn,instance_id:r.instance_id,
          seq:r.seq,hash:r.seq?digest(String(r.seq)):''} : null,
        record_mode:r.record_mode,executions:{format:'v2',seq:r.seq,hash:r.seq?digest(String(r.seq)):'',pending:0}};
    },
    async execute(input) {
      const {token,task,segment:s,onSession,onTool} = input;
      assert(tokens.has(digest(token)));
      const r = current;
      const i = ++segmentCount;
      await onSession('mcp-session-'+i);
      let request = 0;
      const rid = ()=>s.runId+'-'+ ++request;
      async function emit(name,fields={}) {
        if (['start_game','resume_game','close_game'].includes(name)) {
          const request_id=randomUUID();
          await onTool(name,'started',{request_id,digest:digest(name),intent_sha256:digest(request_id)});
          await onTool(name,'completed',{ok:true,...fields,request_id,receipt_source:'wire'});
        } else {
          await onTool(name,'started');
          await onTool(name,'completed',{ok:true,...fields});
        }
        await new Promise(resolve=>setImmediate(resolve));
      }
      await emit('server_info',{access:'player',player_view:1,protocol:6,execution_records:2,lifecycle_receipts:1,game_reports:2,lease_timing:1,turn_progress:1,action_paths:1,record_mode:s.recordMode});
      r.held = true;
      await emit('claim',{client:s.runId,lease:'secret-lease-'+i});
      const identity = ()=>({id:r.id,turn:r.turn,game_pid:r.game_pid,instance_id:r.instance_id});
      const save = () => {
        r.latest_save='T'+String(r.turn).padStart(4,'0')+'.SAV';
        return {ok:true,verified:true,...identity(),latest_save:r.latest_save};
      };
      const state = ()=>emit('state',{turn:r.turn,game_pid:r.game_pid,in_game:true,player_view:1,tiles:[],reports:{score:null,demographics:null,finance:null,city_management:null},
        dialog:null,dialog_id:null,city_window:null,tax_window:null,
        civ:{},cities:[],units:[],city:r.city});
      if (s.mode!=='active') {
        Object.assign(r,{instance_id:String(i).padStart(32,'0'),game_pid:i,status:'active'});
        if (s.mode==='new') {
          Object.assign(r,{title:task.title,turn:1,id:'id-'+i,created:'date-'+i});
          await emit('start_game',{request_id:rid(),player_view:1,...identity(),checkpoint:save()});
        } else {
          await emit('resume_game',{request_id:rid(),player_view:1,...identity(),record_seq:r.seq,
            pause_verified:true,attached:false,loaded:r.latest_save});
        }
      } else await emit('recover_game',{...identity(),active:true,running:true,in_game:true,recovery_required:false,
        dialog:null,state:{game_pid:r.game_pid,player_view:1}});
      if (s.mode!=='new') {
        await emit('game_status',{active:true,game:{running:true,in_game:true},session:{...identity(),status:'active'}});
        await emit('dialog',{in_game:true,dialog:null,city_window:null,tax_window:null});
      }
      await state();
      const interrupted = await config.interrupt?.({input,emit,r,state,identity,rid});
      while (!interrupted && r.turn<s.limit && !r.stopping) {
        if (r.stopping) break;
        const request_id=rid();
        if(input.register && !config.skipRegister)
          await input.register({...identity(),action:'end-turn',parameters:{},action_request_id:request_id});
        r.turn++;
        await emit('end-turn',{turn_before:r.turn-1,turn_after:r.turn,request_id,
          dispatched:true,turn_advanced:true,record_seq:++r.seq,checkpoint:save()});
        await state();
        if (config.afterTurn) await config.afterTurn(input);
      }
      if (!interrupted && s.finish==='change' && !r.stopping) {
        r.city = 'warrior';
        await emit('produce',{turn_before:r.turn,turn_after:r.turn,request_id:rid(),dispatched:true,
          record_seq:++r.seq,action_applied:true});
        await state();
      }
      if (r.stopping) await emit('read_game',{...identity(),stopping:true,rotating:r.rotating});
      if(!interrupted && s.recordMode==='managed' && !config.skipHead) s.privateHead={seq:i,hash:digest(s.runId)};
      const close = Boolean(interrupted) || (r.stopping ? !r.rotating : s.finish!=='handoff');
      const idle = {running:!close,connected:!close,inGame:!close,busy:false,holder:null,source:null,recovery_required:false};
      if (close) {
        r.status = 'paused';
        if (s.finish==='change') r.latest_save = 'P'+String(r.turn).padStart(4,'0')+'.SAV';
        await emit('close_game',{request_id:rid(),...identity(),latest_save:r.latest_save,record_seq:r.seq,
          saved:true,exited:true,restored:true,unlocked:true,files:{verified:true},pause_verified:true});
        await emit('read_game',idle);
        await emit('game_status',{ok:false,error:'illegal',reason:'没有进行中的游戏局；给出目录'});
      }
      r.held = false;
      await emit('release');
      await emit('read_game',idle);
      return interrupted || {status:'completed'};
    }};
  return {config,calls,tasks};
}

test('rotate live, pause after change, resume, switch to B, then reject completed goal A',async t=>{
  const {config,calls} = simulated(t);
  const first = await runTask(config);
  assert.equal(first.status,'paused',first.reason);
  assert.equal(first.turn,3);
  assert.equal(first.latest_save,'P0003.SAV');
  assert.equal(first.segments.length,2);
  assert.equal(first.segments[0].instance_id,first.segments[1].instance_id);
  assert.notEqual(first.segments[0].lease_sha256,first.segments[1].lease_sha256);
  assert.notEqual(first.segments[0].session_sha256,first.segments[1].session_sha256);
  const resume = {...config,op:'resume',changeAt:undefined,budget:4};
  const second = await runTask(resume);
  assert.equal(second.status,'paused',second.reason);
  assert.equal(second.turn,6);
  assert.notEqual(first.instance_id,second.instance_id);
  const b = await runTask({...config,name:'B',target:2,changeAt:undefined,budget:1});
  assert.equal(b.status,'paused',b.reason);
  assert.notEqual(first.id,b.id);
  await assert.rejects(runTask(resume),/goal_reached/);
  const last = JSON.parse(readFileSync(join(config.dir,'A','task.json')));
  assert.deepEqual(last,JSON.parse(JSON.stringify(second)));
  assert.equal(calls.filter(op=>op==='grant').length,4);
  for (const file of ['task.json','archive.jsonl','events.jsonl'])
    assert.doesNotMatch(readFileSync(join(config.dir,'A',file),'utf8'),/secret-lease|mcp-session/);
  await assert.rejects(runTask(config),{code:'EEXIST'});
});

function fakeClock() {
  let now = 1000;
  const timers = new Map();
  return {
    now:()=>now,
    setTimeout(fn,delay) { timers.set(fn,now+delay); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
    tick(ms) {
      now+=ms;
      for (const [fn,deadline] of timers) if (deadline<=now) {
        timers.delete(fn);
        fn();
      }
    },
  };
}

test('time-based rotation applies to later segments, including a second handoff',async t=>{
  const {config,calls} = simulated(t);
  const clock = fakeClock();
  config.afterTurn = async ({segment})=>{ if (segment.segment<=2) clock.tick(100); };
  const task = await runTask({...config,clock,segmentMs:100,budget:5,changeAt:undefined});
  assert.equal(task.status,'paused',task.reason);
  assert.deepEqual(task.segments.map(s=>s.turn),[2,3,6]);
  assert.deepEqual(task.segments.map(s=>s.reason),['rotation','rotation','target']);
  assert.deepEqual(calls.filter(op=>op!=='status'),['grant','stop','revoke','grant','stop','revoke','grant','revoke']);
});

test('a time-only deadline pauses, including when the original turn goal is absent',async t=>{
  const {config} = simulated(t);
  const clock = fakeClock();
  config.afterTurn = async ()=>clock.tick(50);
  const task = await runTask({...config,clock,segmentMs:100,timeMs:50,target:undefined,changeAt:undefined});
  assert.equal(task.status,'paused',task.reason);
  assert.equal(task.turn,2);
  assert.equal(task.reason,'deadline');
});

test('hard timeout stops the grant, preserves first failure and does not start another writer',async t=>{
  const {config,calls} = simulated(t);
  const clock = fakeClock();
  const task = await runTask({...config,clock,segmentMs:100,graceMs:50,execute:async ({signal})=>{
    clock.tick(150);
    assert(signal.aborted);
    return {status:'cancelled'};
  }});
  assert.equal(task.status,'recovery_required');
  assert.equal(task.reason,'hard_timeout');
  assert.equal(calls.filter(op=>op==='grant').length,1);
  await assert.rejects(runTask({...config,op:'resume'}),/reconciliation_required/);
});

for (const op of ['stop','pause']) test('explicit '+op+' waits for verified pause, preserves the target',async t=>{
  const {config} = simulated(t);
  config.afterTurn = async ()=>{
    const status = await inspectTask({...config,op});
    assert.equal(status.task.status,'running');
    assert.equal(status.requested,op);
    assert.equal(status.remote.stopping,true);
  };
  const task = await runTask(config);
  assert.equal(task.status,'paused',task.reason);
  assert.equal(task.reason,op);
  assert.equal(task.turn,2);
  assert.equal(task.target,6);
});

test('failed archive stops normally dispatched actions and keeps first failure after inspection',async t=>{
  const {config,calls} = simulated(t);
  config.fault = 'handoff';
  const first = await runTask(config);
  assert.equal(first.status,'recovery_required');
  assert.equal(first.reason,'sync_failed');
  assert.equal(calls.filter(op=>op==='grant').length,1);
  config.fault = undefined;
  const recovered = await runTask({...config,op:'reconcile'});
  assert.equal(recovered.status,'active',recovered.reason);
  assert.equal(recovered.segments[0].reason,'sync_failed');
  assert.equal(calls.filter(op=>op==='grant').length,1);
  const resumed = await runTask({...config,op:'resume',changeAt:undefined});
  assert.equal(resumed.status,'paused',resumed.reason);
  assert.equal(resumed.turn,6);
  assert.equal(resumed.segments[0].status,'unverified');
});

test('wrong remote identity blocks resumption before grant',async t=>{
  const {config,tasks,calls} = simulated(t);
  const first = await runTask(config);
  tasks.get(first.task_id).title = 'different';
  const task = await runTask({...config,op:'resume'});
  assert.equal(task.reason,'remote_mismatch');
  assert.equal(calls.filter(op=>op==='grant').length,2);
  await assert.rejects(runTask({...config,op:'reconcile'}),/unknown_game/);
});

for (const complete of [false,true]) test('first-turn crash, verified initial board '+complete,async t=>{
  const {config,calls,tasks} = simulated(t);
  const execute = config.execute;
  config.execute = async input=>execute({...input,async onTool(name,phase,value){
    if (name==='state' && !complete) throw Error('process exited');
    await input.onTool(name,phase,value);
    if (name==='state' && phase==='completed') throw Error('process exited');
  }});
  const first = await runTask(config);
  assert.equal(first.status,'recovery_required');
  assert.equal(first.segments[0].observed.sequence,0);
  config.execute = execute;
  assert.equal(first.segments[0].revoked,true);
  // A separate holder cannot be evicted after the task grant is revoked.
  tasks.get(first.task_id).held = true;
  await assert.rejects(runTask({...config,op:'reconcile'}),/remote_not_ready/);
  tasks.get(first.task_id).held = false;
  if (complete) {
    const found = await runTask({...config,op:'reconcile'});
    assert.equal(found.status,'active');
    assert.equal(calls.filter(op=>op==='grant').length,1);
  } else await assert.rejects(runTask({...config,op:'reconcile'}),/missing_observation/);
  const protectedTask = await runTask({...config,op:'protect'});
  assert.equal(protectedTask.status,'paused',protectedTask.reason);
  assert.equal(protectedTask.reason,'protected');
  assert.equal(protectedTask.turn,1);
  assert.equal(protectedTask.sequence,0);
  assert.equal(protectedTask.target,config.target);
  assert.equal(protectedTask.segments[0].status,'unverified');
});

test('lost grant receipt is linked by request id and safely reclaimed without starting a game',async t=>{
  const {config,calls} = simulated(t);
  const original = config.control;
  config.control = async args=>{
    const result = await original(args);
    if (args.op==='grant') throw Error('lost response');
    return result;
  };
  const failed = await runTask(config);
  assert.equal(failed.status,'recovery_required');
  assert.equal(failed.segments[0].revoked,true);
  assert.equal(failed.id,undefined);
  const reconciled = await runTask({...config,op:'reconcile'});
  assert.equal(reconciled.status,'not_started');
  assert.equal(calls.filter(op=>op==='grant').length,1);
  await assert.rejects(runTask({...config,op:'resume'}),/reconciliation_required/);
});

test('live handoff does not accept a stale grant generation',async t=>{
  const {config,calls} = simulated(t);
  const original = config.control;
  config.control = async args=>{
    const result = await original(args);
    if (args.op==='status' && result.status==='active' && !result.granted) result.generation++;
    return result;
  };
  const task = await runTask(config);
  assert.equal(task.status,'recovery_required');
  assert.equal(task.reason,'remote_mismatch');
  assert.equal(calls.filter(op=>op==='grant').length,1);
});

test('a competing grant after preflight prevents reload, including when its owner already released it',async t=>{
  for(const held of [true,false]){
    const {config,calls,tasks}=simulated(t);
    const paused=await runTask({...config,target:2,changeAt:undefined});
    const remote=tasks.get(paused.task_id);
    const start=calls.length;
    let attempted;
    const result=await runTask({...config,op:'resume',target:3,changeAt:undefined,
      async sync(args){
        const receipt=await config.sync(args);
        assert.equal(args.phase,'preflight');
        remote.generation++;
        Object.assign(remote,{granted:held,held,grant_request_id:'competing'});
        return receipt;
      },
      async control(args){
        if(args.op==='grant'){
          attempted=args.generation;
          if(attempted!==remote.generation)return {ok:false,error:'wrong_generation'};
        }
        return config.control(args);
      },execute:assert.fail});
    assert.equal(attempted,paused.generation);
    assert.equal(result.status,'recovery_required');
    assert.equal(result.reason,'grant_rejected');
    assert.equal(remote.granted,held);
    assert.deepEqual(calls.slice(start),['status','status']);
    assert.equal(remote.grant_request_id,'competing');
    assert.equal(result.segments.at(-1).revoked,undefined);
  }
});

test('stale inspection and a late registration cannot stop or revoke the successor',async t=>{
  const {config,calls,tasks}=simulated(t);
  let checkedGeneration, oldGeneration, oldRequest;
  const task=await runTask({...config,recordMode:'managed',target:2,changeAt:undefined,
    async execute({task,segment,register}){
      const remote=tasks.get(task.task_id);
      oldGeneration=segment.generation;
      oldRequest=segment.grant_request_id;
      Object.assign(remote,{generation:oldGeneration+1,grant_request_id:'successor',held:true});
      await assert.rejects(inspectTask({...config,op:'stop'}),/unknown_generation/);
      await register({id:'match',instance_id:'instance',turn:1,action:'move',action_request_id:'stale',parameters:{}});
    },
    async control(args){
      if(['register','stop','revoke'].includes(args.op)){
        const remote=tasks.get(args.task_id);
        if(args.op==='register')checkedGeneration=args.generation;
        if(args.generation!==remote.generation)return {ok:false,error:'wrong_generation'};
      }
      return config.control(args);
    }});
  assert.equal(checkedGeneration,oldGeneration);
  assert.equal(task.status,'recovery_required');
  const remote=tasks.get(task.task_id);
  assert.ok(remote.granted && remote.held);
  assert.notEqual(remote.grant_request_id,oldRequest);
  assert.equal(task.segments.at(-1).revoked,undefined);
  assert.ok(!calls.some(op=>['register','stop','revoke'].includes(op)));
});

test('a command without its completion never qualifies as a verified pause',async t=>{
  const {config} = simulated(t);
  const execute = config.execute;
  config.execute = async input=>execute({...input,async onTool(name,phase,value) {
    if (name==='end-turn' && phase==='completed') return;
    await input.onTool(name,phase,value);
  }});
  const task = await runTask(config);
  assert.equal(task.status,'recovery_required');
  assert.equal(task.reason,'overlapping_writes');
  assert.equal(task.segments.length,1);
});

test('a pause archive must match the execution head as well as the turn',async t=>{
  const {config} = simulated(t);
  const sync = config.sync;
  config.sync = async args=>{
    const receipt = await sync(args);
    if (receipt.pause) receipt.pause.hash=digest('wrong');
    return receipt;
  };
  const task = await runTask({...config,target:2,changeAt:undefined});
  assert.equal(task.reason,'sync_failed');
  assert.equal(task.status,'recovery_required');
});

test('changing only the current selection is insufficient evidence for a production change',async t=>{
  const {config} = simulated(t);
  const execute = config.execute;
  config.execute = async input=>execute({...input,async onTool(name,...args){
    await input.onTool(name==='produce'?'activate':name,...args);
  }});
  const task = await runTask(config);
  assert.equal(task.reason,'missing_change');
  assert.equal(task.status,'recovery_required');
});

test('different state on an otherwise valid reload immediately stops the grant',async t=>{
  const {config} = simulated(t);
  const paused = await runTask(config);
  assert.equal(paused.status,'paused');
  const execute = config.execute;
  config.execute = async input=>execute({...input,async onTool(name,phase,value) {
    await input.onTool(name,phase,name==='state' && value ? {...value,city:'different'} : value);
  }});
  const task = await runTask({...config,op:'resume',changeAt:undefined});
  assert.equal(task.status,'recovery_required');
  assert.equal(task.reason,'state_mismatch');
  // A failed audit stops the executor at state(), before segment completion.
  assert.equal(task.segments.at(-1).observed.sequence,paused.sequence);
  assert.equal(task.segments.at(-1).observed.closed,false);
});

test('unresponsive executor is fenced at the hard deadline, late events are ignored',async t=>{
  const {config,calls} = simulated(t);
  const clock = fakeClock();
  let late;
  const task = await runTask({...config,clock,segmentMs:100,graceMs:50,
    execute:async input=>{
      late = input;
      clock.tick(151);
      return new Promise(()=>{});
    }});
  assert.equal(task.status,'recovery_required');
  assert.equal(task.reason,'hard_timeout');
  assert.equal(task.segments[0].runtime,'timed_out');
  const file = join(config.dir,'A','task.json');
  const before = readFileSync(file,'utf8');
  await late.onTool('start_game','completed',{ok:true,id:'not-authorized'});
  assert.equal(readFileSync(file,'utf8'),before);
  assert.equal(calls.filter(op=>op==='grant').length,1);
  assert.equal(calls.filter(op=>op==='revoke').length,1);
});

test('a lost close response requires the same observed board at the new P save',async t=>{
  const {config,calls} = simulated(t);
  const execute = config.execute;
  config.execute = async input=>execute({...input,async onTool(name,phase,value) {
    if (name==='close_game' && phase==='completed') throw Error('lost close reply');
    await input.onTool(name,phase,value);
  }});
  const first = await runTask(config);
  assert.equal(first.status,'recovery_required');
  assert.equal(first.segments[1].observed.latest_save,'T0003.SAV');
  const sync = config.sync;
  const recovery = {...config,op:'reconcile'};
  await assert.rejects(runTask({...recovery,sync:async args=>({...await sync(args),
    pause_state_sha256:digest('different')})}),/missing_observation/);
  const task = await runTask(recovery);
  assert.equal(task.status,'paused');
  assert.equal(task.latest_save,'P0003.SAV');
  assert.equal(task.segments[1].status,'unverified');
  assert.equal(calls.filter(op=>op==='grant').length,2);
  const resumed = await runTask({...config,op:'resume',changeAt:undefined,target:4,execute});
  assert.equal(resumed.status,'paused');
  assert.equal(resumed.turn,4);
});

test('only a restored, archive-confirmed outcome can end a task',async t=>{
  const {config,tasks,calls} = simulated(t);
  config.fault = 'handoff';
  const failed = await runTask(config);
  const remote = tasks.get(failed.task_id);
  const inspect = {...config,op:'reconcile'};
  remote.status='interrupted';
  await assert.rejects(runTask(inspect),/not_recoverable/);
  remote.status='ended';
  remote.restored=true;
  await assert.rejects(runTask(inspect),/outcome_unconfirmed/);
  remote.outcome='victory';
  await assert.rejects(runTask({...inspect,sync:async args=>({...await config.sync(args),outcome:'defeat'})}),
    /outcome_unconfirmed/);
  remote.restored=false;
  await assert.rejects(runTask(inspect),/outcome_unconfirmed/);
  remote.restored=true;
  const ended = await runTask(inspect);
  assert.equal(ended.status,'ended');
  assert.equal(ended.outcome,'victory');
  assert.equal(ended.segments[0].status,'unverified');
  await assert.rejects(runTask({...config,op:'resume'}),/reconciliation_required/);
  assert.equal(calls.filter(op=>op==='grant').length,1);
});


test('a recorded final notice only reconciles the same restored result, never a pause or continuation',async t=>{
  const {config,tasks,calls}=simulated(t);
  config.fault='handoff';
  const failed=await runTask(config);
  const r=tasks.get(failed.task_id);
  const s=failed.segments.at(-1);
  const hash=digest(String(r.seq));
  const f={id:r.id,turn:r.turn,instance_id:r.instance_id,game_pid:r.game_pid,
    outcome:'defeat',request_id:'frozen',sequence:r.seq,hash,unresolved:0,effect:'applied'};
  Object.assign(s,{reason:'terminal_notice',game_result:f,raw_evidence:{seq:r.seq,hash,version:'pre'}});
  writeFileSync(join(config.dir,config.name,'task.json'),JSON.stringify(failed));
  const inspect={...config,op:'reconcile'};
  await assert.rejects(runTask({...inspect,op:'protect'}),/terminal_notice/);
  await assert.rejects(runTask(inspect),/terminal_notice/);
  Object.assign(r,{status:'ended',restored:true,outcome:'defeat'});
  await assert.rejects(runTask(inspect),/outcome_unconfirmed/);
  const sync=game_result=>async args=>({...await config.sync(args),game_result});
  for(const patch of [{outcome:'victory'},{sequence:0},{request_id:'other'},{unresolved:1}]){
    await assert.rejects(runTask({...inspect,sync:sync({...f,...patch})}),/outcome_unconfirmed/);
  }
  const ended=await runTask({...inspect,sync:sync(f)});
  assert.deepEqual(ended.game_result,f);
  assert.equal(ended.status,'ended');
  assert.equal(ended.segments.at(-1).status,'unverified');
  await assert.rejects(runTask({...config,op:'resume'}),/reconciliation_required/);
  assert.equal(calls.filter(op=>op==='grant').length,1);
});

test('v2 rotations and reloads require no host plans, but cannot downgrade the grant',async t=>{
  const {config,calls}=simulated(t);
  Object.assign(config,{recordMode:'managed',changeAt:undefined,target:3,budget:1});
  const a=await runTask(config);
  assert.equal(a.status,'paused',a.reason);
  assert.equal(a.segments.length,2);
  assert.equal(calls.filter(op=>op==='register').length,2);
  await assert.rejects(runTask({...config,op:'resume',recordMode:'generic'}),/different_record_mode/);
  const again=await runTask({...config,op:'resume',target:4});
  assert.equal(again.turn,4,again.reason);
  const b=await runTask({...config,name:'B',recordMode:'generic',target:2});
  assert.equal(b.status,'paused',b.reason);
  assert.equal(calls.filter(op=>op==='register').length,3);
});

test('v2 rejects missing authorizations, private tails and changed digest receipts',async t=>{
  for(const fault of ['skipRegister','skipHead','mismatch']){
    const {config}=simulated(t);
    const control=config.control;
    const result=await runTask({...Object.assign(config,{[fault]:true}),recordMode:'managed',changeAt:undefined,
      target:2,control:async args=>{
        const receipt=await control(args);
        if(fault==='mismatch' && args.op==='register') receipt.action_digest=digest('wrong');
        return receipt;
      }});
    assert.equal(result.status,'recovery_required',fault);
    assert.equal(result.reason,({skipRegister:'unregistered_action',skipHead:'missing_private_head',
      mismatch:'registration_failed'})[fault]);
  }
});

test('managed action registrations need a matching, newly recorded host result, including refusals',async t=>{
  const cases=[
    [undefined,'unmatched_registration'],
    [{admitted:false,error:'registration_mismatch'},'unconfirmed_action'],
    [{record_seq:1},'unconfirmed_action'],
    [{record_seq:2,record_error:'result_unverified'},'unconfirmed_action'],
    [{record_seq:2,request_id:'wrong'},'unregistered_action'],
    [{record_seq:2,turn_before:1},'unconfirmed_action'],
    [{record_seq:2},'target']
  ];
  for(const [fields,reason] of cases) {
    const {config,tasks}=simulated(t);
    config.afterTurn=async ({task,register,onTool})=>{
      const r=tasks.get(task.task_id);
      const {id,instance_id,turn}=r;
      await register({id,instance_id,turn,action:'respond',action_request_id:'window',parameters:{}});
      if(!fields)return;
      await onTool('respond','started');
      if(fields.record_seq===2)r.seq++;
      await onTool('respond','completed',{ok:false,turn_before:turn,dispatched:false,request_id:'window',...fields});
    };
    const result=await runTask({...config,recordMode:'managed',target:2,changeAt:undefined});
    assert.equal(result.reason,reason);
    assert.equal(result.status,reason==='target'?'paused':'recovery_required');
    assert.equal(tasks.get(result.task_id).granted,false);
  }
});

test('managed acceptance waits for private verification after sync and before the next grant',async t=>{
  const {config,calls,tasks}=simulated(t);
  Object.assign(config,{recordMode:'managed',changeAt:undefined,target:3,budget:1});
  await assert.rejects(runTask({...config,verifyPrivate:undefined}),/missing_private_verifier/);
  assert.equal(calls.length,0);
  const checked=[];
  const verifyPrivate=async task=>{
    await new Promise(resolve=>setImmediate(resolve));
    config.verifyPrivate(task);
    assert.equal(tasks.get(task.task_id).granted,false);
    checked.push([task.status,task.segments.at(-1).status,task.turn,task.version]);
    task.status='forged';
    throw Error('private diagnostic');
  };
  const failed=await runTask({...config,verifyPrivate});
  assert.equal(failed.status,'recovery_required');
  assert.equal(failed.reason,'private_verification_failed');
  assert.equal(failed.segments[0].status,'unverified');
  assert.deepEqual(checked,[['active','running',2,failed.segments[0].archive.version]]);
  assert.equal(calls.filter(c=>c==='grant').length,1);
  await assert.rejects(runTask({...config,op:'reconcile',verifyPrivate}),/private_verification_failed/);
  assert.deepEqual(checked[1].slice(0,3),['active','unverified',2]);
  const folder=join(config.dir,'A');
  assert.equal(JSON.parse(readFileSync(join(folder,'task.json'))).status,'recovery_required');
  const report=JSON.parse(readFileSync(join(folder,'recovery.jsonl')));
  assert.equal(report.ok,false);
  assert.equal(report.error,'private_verification_failed');
  assert.doesNotMatch(JSON.stringify([failed,report]),/private diagnostic/);
  const recovered=await runTask({...config,op:'reconcile'});
  assert.equal(recovered.status,'active');
  assert.equal(recovered.segments[0].status,'unverified');
  await assert.rejects(runTask({...config,op:'resume',verifyPrivate:()=>false}),/private_verification_failed/);
  assert.equal(JSON.parse(readFileSync(join(folder,'task.json'))).status,'recovery_required');
  assert.equal(calls.filter(c=>c==='grant').length,1);
  const protectedTask=await runTask({...config,op:'protect',verifyPrivate:undefined});
  assert.equal(protectedTask.status,'paused',protectedTask.reason);
  assert.equal(protectedTask.reason,'protected');
  assert.equal(protectedTask.turn,2);
  assert.equal(calls.filter(c=>c==='register').length,1);
});

test('a lost managed registration reply cannot be accepted as a resumable handoff',async t=>{
  const {config,calls}=simulated(t);
  const control=config.control;
  Object.assign(config,{recordMode:'managed',target:2,changeAt:undefined,control:async args=>{
    const receipt=await control(args);
    if(args.op==='register')throw Error('lost');
    return receipt;
  }});
  const failed=await runTask(config);
  assert.equal(failed.reason,'registration_failed');
  assert.equal(failed.segments[0].registrationFailure.code,'registration_unknown');
  assert.equal(failed.status,'recovery_required');
  await assert.rejects(runTask({...config,op:'reconcile'}),/private_verification_failed/);
  const protectedTask=await runTask({...config,op:'protect',verifyPrivate:undefined});
  assert.equal(protectedTask.reason,'protected');
  assert.equal(protectedTask.status,'paused');
  assert.equal(protectedTask.turn,1);
  assert.equal(protectedTask.sequence,0);
  assert.equal(calls.filter(c=>c==='register').length,1);
});

function staleWindow(t,{override={},applied=true,observe=true,intermediate=false,same=false,clear=false,modeless}={}){
  const {config,calls}=simulated(t);
  const control=config.control;
  let receipt;
  Object.assign(config,{recordMode:'managed',target:2,changeAt:undefined,
    async control(args){
      const ack=await control(args);
      if(args.op!=='register' || args.parameters.dialog_id!=='B')return ack;
      return {...ack,ok:false,error:'stale_dialog',admitted:false,registered:false,
        dispatched:false,status:same?'active':'recovery_required',recovery_required:!same,...override};
    },
    async interrupt({input,emit,r,state,identity,rid}){
      if(!same){
        const advance=rid();
        await input.register({...identity(),action:'end-turn',parameters:{},action_request_id:advance});
        r.turn++;
        await emit('end-turn',{request_id:advance,turn_before:1,turn_after:2,turn_advanced:true,
          dispatched:true,action_applied:applied,requires_response:true,record_seq:++r.seq,
          game_pid:r.game_pid,recovery_required:false,effect:'applied',
          checkpoint:{ok:false,verified:false,pending:true,error:'modal_open',turn:2}});
      }
      const dialog=async (dialog_id,placeholder=false)=>{
        await emit('dialog',{...identity(),dialog_id,in_game:true,dialog:placeholder?null:{title:'private dialog'},
          city_window:{name:null,city:null,modal:true},tax_window:null});
        await emit('read_game',{...identity(),source:'mcp',holder:input.segment.runId,
          connected:true,inGame:true,busy:false,recovery_required:false,pending_dialog:false});
      };
      const register=(dialog_id,action_request_id)=>input.register({...identity(),action:'respond',
        parameters:{dialog_id,option:0},action_request_id});
      if(intermediate){
        const first=rid();
        await dialog('A');
        await register('A',first);
        await emit('respond',{request_id:first,turn_before:2,turn_after:2,turn_advanced:false,
          dispatched:true,action_applied:true,requires_response:true,record_seq:++r.seq,
          game_pid:r.game_pid,recovery_required:false,effect:'partial',
          checkpoint:{ok:false,verified:false,pending:true,error:'modal_open',turn:2}});
      }
      if(modeless){
        await emit('dialog',{...identity(),in_game:true,dialog_id:'B',dialog:null,tax_window:null,
          city_window:{name:'上海',city:17,modal:false},window_actions:['close-city'],...modeless});
        await emit('read_game',{...identity(),source:'mcp',holder:input.segment.runId,
          connected:true,inGame:true,busy:false,recovery_required:false,pending_dialog:false});
        receipt=await input.register({...identity(),action:'close-city',parameters:{dialog_id:'B'},action_request_id:rid()});
      }else{
        await dialog('B');
        receipt=await register('B',rid());
      }
      if(intermediate || observe==='lock')await dialog('placeholder',true);
      if(observe==='lock')await input.register({...identity(),action:'close-city',
        parameters:{dialog_id:'placeholder'},action_request_id:rid()});
      if(clear){
        await emit('dialog',{...identity(),dialog_id:null,in_game:true,dialog:null,city_window:null,
          tax_window:null,checkpoint_pending:clear!=='unbound',window_actions:[]});
        await state();
        await emit('read_game',{...identity(),source:'mcp',holder:input.segment.runId,
          connected:true,inGame:true,busy:false,recovery_required:false,pending_dialog:false});
        const request_id=randomUUID();
        r.latest_save='T0002.SAV';
        await input.onTool('settle_checkpoint','started',{request_id});
        await input.onTool('settle_checkpoint','completed',{...identity(),request_id,ok:true,
          verified:clear!=='unverified',latest_save:r.latest_save});
        await state();
        return;
      }
      if(observe)await dialog('C');
      const response=rid();
      await register('C',response);
      if(same){
        await emit('respond',{request_id:response,turn_before:1,turn_after:1,turn_advanced:false,
          dispatched:true,action_applied:true,requires_response:false,record_seq:++r.seq});
        await state();
        return;
      }
      r.latest_save='T0002.SAV';
      await emit('respond',{request_id:response,turn_before:2,turn_after:2,turn_advanced:false,
        dispatched:true,action_applied:true,requires_response:false,record_seq:++r.seq,
        checkpoint:{ok:true,verified:true,...identity(),latest_save:r.latest_save}});
      await state();
    }});
  return {config,calls,receipt:()=>receipt,path:join(config.dir,'A','registration-refusals.jsonl')};
}

function lateWindow(t,recordMode,{same=false,replace=false,fault=''}={}){
  const {config}=simulated(t);
  const sync=config.sync;
  let proof;
  Object.assign(config,{recordMode,target:2,changeAt:undefined,
    async sync(args){
      const receipt=await sync(args);
      if(args.refusal){
        proof=args.refusal;
        receipt.verified_refusal=fault==='archive'?'other':proof.request_id;
        if(!same)receipt.turn=1;
        if(fault==='pending')receipt.executions.pending=1;
      }
      return receipt;
    },
    async interrupt({input,emit,r,state,identity,rid}){
      const register=(action,parameters,action_request_id)=>
        input.register?.({...identity(),action,parameters,action_request_id});
      if(!same){
        const advance=rid();
        await register('end-turn',{},advance);
        r.turn++;
        await emit('end-turn',{request_id:advance,turn_before:1,turn_after:2,turn_advanced:true,
          dispatched:true,action_applied:true,requires_response:true,record_seq:++r.seq,
          game_pid:r.game_pid,recovery_required:false,effect:'applied',
          checkpoint:{ok:false,verified:false,pending:true,error:'modal_open',turn:2}});
      }
      async function read(dialog_id){
        await emit('dialog',{...identity(),dialog_id,in_game:true,dialog:dialog_id?{title:'private dialog'}:null,
          city_window:null,tax_window:null,checkpoint_pending:!same,window_actions:dialog_id?['respond']:[]});
        if(!dialog_id)await state();
        await emit('read_game',{...identity(),source:'mcp',holder:input.segment.runId,
          connected:true,inGame:true,busy:false,recovery_required:false,pending_dialog:false});
      }
      const old={dialog_id:'1-2',text:'private selection'},key=rid();
      await read(old.dialog_id);
      await register('respond',old,key);
      const binding=windowBinding('respond',{...old,request_id:key,lease:'secret-lease-1',id:r.id,
        turn:r.turn,instance_id:r.instance_id});
      if(fault==='digest')binding.action_digest=digest('other');
      if(fault==='lease')binding.lease_sha256=digest('other');
      await input.onTool('respond','started',fault==='start'?undefined:binding);
      r.seq+=2;
      await input.onTool('respond','completed',{session_id:r.id,instance_id:r.instance_id,game_pid:r.game_pid,
        ok:false,raw_ok:false,error:'stale_dialog',raw_error:'stale_dialog',effect:'blocked',acknowledgement:false,
        expired_dialog_id:fault==='target'?'1-1':old.dialog_id,dialog_id:replace?'1-3':null,request_id:key,
        turn_before:r.turn,turn_after:r.turn,turn_advanced:false,recovery_required:false,action_applied:false,
        dispatched:fault==='sent',requires_response:replace,record_seq:fault==='seq'?r.seq-1:r.seq});
      await read(fault==='repeat'?old.dialog_id:replace?'1-3':null);
      if(same)return;
      r.latest_save='T0002.SAV';
      if(replace){
        const answer=rid();
        await register('respond',{dialog_id:'1-3',option:1},answer);
        await emit('respond',{request_id:answer,turn_before:2,turn_after:2,turn_advanced:false,dispatched:true,
          action_applied:true,requires_response:false,record_seq:++r.seq,
          checkpoint:{ok:true,verified:true,...identity(),latest_save:r.latest_save}});
      }else{
        const request_id=randomUUID();
        await input.onTool('settle_checkpoint','started',{request_id});
        await input.onTool('settle_checkpoint','completed',{...identity(),request_id,ok:true,verified:true,
          latest_save:r.latest_save,recovery_required:false});
      }
      await state();
    }});
  return {config,proof:()=>proof};
}

for(const mode of ['managed','generic']){
  test(mode+' attested late refusal preserves only the original checkpoint and requires fresh reads',async t=>{
    for(const options of [{},{same:true},{replace:true}]){
      const {config,proof}=lateWindow(t,mode,options);
      const done=await runTask(config);
      assert.equal(done.status,'paused',done.reason);
      assert.equal(done.turn,2);
      assert.equal(proof().prev,options.same?'':digest('1'));
      assert.equal('action_digest' in proof(),mode==='managed');
      const raw=readFileSync(join(config.dir,'A','events.jsonl'),'utf8');
      assert.doesNotMatch(raw,/private selection|private dialog|secret-lease|dialog_id/);
      const rows=raw.trim().split('\n').map(JSON.parse);
      assert.equal(rows.filter(x=>x.expired_dialog_sha256===digest('1-2')).length,1);
      assert.equal(rows.filter(x=>x.reobserved_action_request_id===proof().request_id).length,1);
      assert.equal(rows.filter(x=>x.name==='settle_checkpoint'&&x.phase==='completed').length,
        options.same||options.replace?0:1);
    }
  });
}

test('late refusal cannot release a write without its request, matching record pair and new observation',async t=>{
  for(const fault of ['seq','start','lease','digest','target','sent','archive','pending','repeat']){
    const {config}=lateWindow(t,'managed',{fault});
    const done=await runTask(config);
    assert.equal(done.status,'recovery_required',fault);
  }
});

test('only an authorized, named, bound modeless city can prove a stale close',async t=>{
  for(const modeless of [{},{window_actions:[]},{city_window:{name:'上海',city:null,modal:false}},
      {city_window:{name:'',city:17,modal:false}},{tax_window:{max_rate:7}},{dialog:{title:'advisor'}}]){
    const {config,path}=staleWindow(t,{same:true,modeless});
    const done=await runTask(config);
    const valid=!Object.keys(modeless).length;
    assert.equal(done.status,valid?'paused':'recovery_required',done.reason);
    assert.equal(existsSync(path),valid);
  }
});

test('same turn refusal retires the old window without claiming a checkpoint',async t=>{
  const {config,receipt}=staleWindow(t,{same:true});
  const done=await runTask(config);
  assert.equal(done.status,'paused',done.reason);
  assert.equal(receipt().registered,false);
  assert.equal(done.sequence,2);
});

test('only a pending, cleared, verified checkpoint can advance the saved turn',async t=>{
  for(const clear of [true,'unbound','unverified']){
    const {config}=staleWindow(t,{clear});
    const done=await runTask(config);
    if(clear!==true){
      assert.equal(done.status,'recovery_required',done.reason);
      continue;
    }
    assert.equal(done.status,'paused',done.reason);
    assert.equal(done.sequence,1);
    const rows=readFileSync(join(config.dir,'A','events.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(rows.find(r=>r.reobserved_action_request_id).reobserved_dialog_sha256,digest(''));
    const saves=rows.filter(r=>r.name==='settle_checkpoint');
    assert.deepEqual(saves.map(r=>r.phase),['started','completed']);
    assert.equal(saves[0].request_id,saves[1].request_id);
    assert.equal(saves[1].saved_turn,2);
  }
});

test('a bound stale refusal before registration consumes no action and requires a fresh observation',async t=>{
  const {config,calls,receipt,path}=staleWindow(t,{intermediate:true});
  const done=await runTask(config);
  assert.equal(done.status,'paused',done.reason);
  assert.equal(done.sequence,3);
  assert.equal(calls.filter(c=>c==='register').length,4);
  const proof=JSON.parse(readFileSync(path));
  assert.deepEqual(receipt(),{ok:false,error:'stale_dialog',registered:false,dispatched:false,
    action_request_id:proof.action_request_id,action_digest:proof.action_digest,receiptHash:digest(JSON.stringify(proof))});
  assert.equal(proof.grant_request_id,done.segments[0].grant_request_id);
  assert.doesNotMatch(JSON.stringify(proof),/private dialog|dialog_id|parameters/);
  const successes=readFileSync(join(config.dir,'A','registrations.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(successes.length,3);
  assert(!successes.some(r=>r.action_request_id===proof.action_request_id));
  const events=readFileSync(join(config.dir,'A','events.jsonl'),'utf8');
  assert.doesNotMatch(events,/private dialog|dialog_id|placeholder/);
  const rechecks=events.trim().split('\n').map(JSON.parse).filter(r=>r.reobserved_action_request_id);
  assert.equal(rechecks.length,1);
  assert.equal(rechecks[0].name,'read_game');
  assert.equal(rechecks[0].phase,'completed');
  assert.equal(rechecks[0].reobserved_action_request_id,proof.action_request_id);
  assert.equal(rechecks[0].reobserved_dialog_sha256,digest('C'));
  assert.ok(rechecks[0].time>=proof.time);
});

test('ambiguous, unowned or unproven registration stops without repeating the action',async t=>{
  for(const [opts,code='registration_unknown'] of [
    [{override:{registered:true}}],[{override:{request_id:'different'}}],[{override:{held_by_task:false}}],
    [{applied:false}],[{observe:false}],[{observe:'lock'}],[{override:{error:'forbidden'}},'registration_authority_lost'],
    [{override:{error:'busy'}},'registration_denied']]){
    const {config,calls,path}=staleWindow(t,opts);
    const failed=await runTask(config);
    assert.equal(failed.status,'recovery_required');
    assert.equal(failed.reason,'registration_failed');
    assert.equal(failed.segments[0].registrationFailure.code,code);
    assert.equal(existsSync(path),opts.observe===false || opts.observe==='lock');
    assert.doesNotMatch(readFileSync(join(config.dir,'A','events.jsonl'),'utf8'),/reobserved_/);
    assert.equal(calls.filter(c=>c==='register').length,2);
  }
});

test('a final pause with bad private evidence stays unverified, generic requires no verifier',async t=>{
  const {config,calls}=simulated(t);
  Object.assign(config,{recordMode:'managed',target:2,changeAt:undefined});
  let candidate;
  const failed=await runTask({...config,verifyPrivate:task=>{
    candidate=task;
    return false;
  }});
  assert.equal(candidate.status,'paused');
  assert.equal(candidate.latest_save,'T0002.SAV');
  assert.equal(candidate.segments.at(-1).status,'running');
  assert.equal(failed.status,'recovery_required');
  assert.equal(failed.reason,'private_verification_failed');
  assert.equal(failed.segments.at(-1).status,'unverified');
  await assert.rejects(runTask({...config,op:'reconcile',verifyPrivate:undefined}),/private_verification_failed/);
  const generic=await runTask({...config,name:'B',recordMode:'generic',verifyPrivate:undefined});
  assert.equal(generic.status,'paused');
  assert.equal(calls.filter(c=>c==='register').length,1);
});

test('mode is mandatory, no registration or task is created for a missing mode',async t=>{
  const {config,calls}=simulated(t);
  for (const mode of [null,undefined,'legacy','']) {
    await assert.rejects(runTask({...config,recordMode:mode}),/invalid_record_mode/);
    assert.deepEqual(calls,[]);
  }
});

test('a supervisor may yield on a verified live handoff without restarting the game',async t=>{
  const {config,calls}=simulated(t);
  const a=await runTask({...config,yieldOnHandoff:true});
  assert.equal(a.status,'active');
  assert.equal(a.segments.length,1);
  assert.equal(a.segments[0].status,'verified');
  assert.equal(calls.at(-1),'revoke');
  const b=await runTask({...config,op:'resume'});
  assert.equal(b.status,'paused');
  assert.equal(b.instance_id,a.instance_id);
  assert.notEqual(b.invocation,a.invocation);
});

test('mixed manifests and mixed server versions stop the task',async t=>{
  for(const fault of ['manifest','role']){
    const {config}=simulated(t);
    const {sync,execute}=config;
    if(fault==='manifest')config.sync=async a=>({...await sync(a),decisions:{}});
    else config.execute=i=>execute({...i,onTool:(n,p,v)=>i.onTool(n,p,n==='server_info' && v?{...v,turn_records:1}:v)});
    const result=await runTask(config);
    assert.equal(result.status,'recovery_required');
    assert.equal(result.reason,fault==='manifest'?'sync_failed':'invalid_player_scope');
  }
});

test('one transport supports multiple independent decisions without reclaiming the lease',async t=>{
  const {config,calls}=simulated(t);
  const sessions=[];
  config.afterTurn=async ({segment})=>{
    assert.equal(segment.session_kind,'mcp');
    sessions.push(segment.session_sha256);
  };
  const result=await runTask({...config,target:4,budget:4,changeAt:undefined,recordMode:'managed'});
  assert.equal(result.status,'paused',result.reason);
  assert.equal(calls.filter(c=>c==='grant').length,1);
  assert.equal(calls.filter(c=>c==='register').length,3);
  assert.equal(sessions.length,3);
  assert.deepEqual([...new Set(sessions)],[digest('mcp-session-1')]);
});

for (const recordMode of ['generic','managed']) test(recordMode+' waits for pending archive before another write', async t=>{
  const {config,calls}=simulated(t);
  const sync=config.sync;
  const result=await runTask({...config,recordMode,target:4,budget:4,changeAt:undefined,
    sync:async payload=>{
      if (payload.phase==='checkpoint') {
        await new Promise(resolve=>setTimeout(resolve,80));
        throw Error('archive offline');
      }
      return sync(payload);
    }});
  assert.equal(result.status,'recovery_required');
  assert.equal(result.reason,'sync_failed');
  assert.equal(calls.filter(c=>c==='register').length,recordMode==='managed'?1:0);
  const events=readFileSync(join(config.dir,'A','events.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(events.filter(e=>e.name==='end-turn').map(e=>e.phase),['started','completed']);
  assert.equal(result.segments[0].observed.turn,2);
});

test('a stop arriving during managed registration fences a late action before transmission',async t=>{
  const {config,calls}=simulated(t);
  const control=config.control;
  const result=await runTask({...config,recordMode:'managed',target:2,changeAt:undefined,control:async payload=>{
    const r=await control(payload);
    if (payload.op==='register') await inspectTask({...config,op:'stop'});
    return r;
  }});
  assert.equal(result.status,'recovery_required');
  assert.equal(result.reason,'interrupted');
  assert.equal(calls.filter(c=>c==='register').length,1);
  assert.doesNotMatch(readFileSync(join(config.dir,'A','events.jsonl'),'utf8'), /end-turn/);
  assert.equal(result.segments[0].revoked,true);
});

// Emulate a drained model failure, leaving the original supervisor and player
// connection available to prove one same-turn pause.
function interruptedSession({city=true,fault}={}) {
  return async ({input,emit,r,state,identity,rid})=>{
    const {segment,register,onInterruption}=input;
    const failure='unexpected_cursor_tool';
    const panel={name:'Capital',city:null,modal:true};
    const screen={dialog:null,tax_window:null,dialog_id:city?'private-window':null,
      city_window:city?panel:null};
    const gate={busy:false,connected:true,inGame:true,holder:segment.runId,source:'mcp',recovery_required:false};
    const observe=async()=>{
      await emit('dialog',{...identity(),in_game:true,...screen});
      if(!screen.city_window)await state();
      await emit('read_game',{...identity(),...gate});
    };
    if(fault==='choice') screen.dialog={kind:'list'};
    if(fault==='anonymous') panel.name=null;
    if(fault==='unknown') gate.recovery_required=true;
    await observe();
    segment.failure=failure;
    segment.interruption={failure,turn:r.turn};
    if(fault==='pending') await register({...identity(),action:'move',parameters:{},action_request_id:rid()});
    if(fault==='inflight') await input.onTool('move','started');
    if(fault!=='unfenced')onInterruption(failure);
    if(fault==='changed')screen.dialog_id='another-window';
    if(fault==='switched')panel.name='Other city';
    if(fault==='mixed')screen.tax_window={};
    if(fault==='lost')gate.holder='another';
    if(fault==='changed-board')r.city='changed';
    if(fault==='new-action')await input.onTool('end-turn','started');
    if(fault!=='no-reread')await observe();
    segment.shutdown={city:false};
    if(city){
      const request_id=rid();
      if(register)await register({...identity(),action:'close-city',action_request_id:request_id,
        parameters:{dialog_id:fault==='wrong-binding'?'wrong':screen.dialog_id}});
      await emit('close-city',{...identity(),request_id,dispatched:true,action_applied:true,
        effect:fault==='uncertain'?'unknown':'applied',turn_before:r.turn,turn_after:r.turn,
        requires_response:false,recovery_required:false,record_seq:++r.seq});
      segment.shutdown={city:true,request_id,sequence:r.seq};
      if(fault==='repeated')await input.onTool('close-city','started');
      screen.city_window=screen.dialog_id=null;
      if(fault!=='no-final')await observe();
    }
    return {status:fault==='concealed'?'completed':'interrupted',failure};
  };
}

test('interruption is a verified host pause but never certifies a completed or resumable player',async t=>{
  for(const recordMode of ['managed','generic'])for(const city of [true,false]){
    const {config,calls}=simulated(t);
    Object.assign(config,{recordMode,interrupt:interruptedSession({city}),verifyPrivate:assert.fail});
    const task=await runTask(config);
    const {remote}=await inspectTask({...config,op:'status'});
    const [seg]=task.segments;
    assert.equal(task.status,'interrupted',task.reason);
    assert.equal(task.reason,'unexpected_cursor_tool');
    assert.ok(task.closed && task.pause_verified && task.turn===1 && task.target===6);
    assert.equal(seg.status,'interrupted');
    assert.ok(seg.pause_verified && seg.revoked && seg.runtime==='interrupted');
    const lines=name=>readFileSync(join(config.dir,'A',name+'.jsonl'),'utf8').trim().split('\n').map(s=>JSON.parse(s));
    const events=lines('events'),archive=lines('archive');
    const proof={...archive.at(-1),ok:true,status:'paused',title:task.title,hash:task.hash};
    const check=(t=task,p=proof,e=events,a=archive)=>verifyInterruptedPause(t,p,e,a);
    assert.deepEqual(check(),{...proof,revoked:true,released:true,shutdown_request_id:seg.shutdown.request_id??null});
    for(const mutate of [
      s=>s.revocation.granted=true, s=>s.revocation.generation++, s=>delete s.revocation,
      s=>s.revoke_request_id='wrong', s=>s.shutdown.request_id='wrong', s=>s.fence.event_count-=2,
      s=>s.status='verified',s=>s.revocationHash='wrong'
    ]){
      const copy=structuredClone(task);
      mutate(copy.segments[0]);
      assert.throws(()=>check(copy));
    }
    assert.throws(()=>check(task,{...proof,pause_state_sha256:'wrong'}),/pause_mismatch/);
    assert.throws(()=>check(task,proof,events.slice(1)),/event_history/);
    assert.throws(()=>check(task,proof,events,archive.slice(1)),/archive_history/);
    // A locally recomputed digest cannot turn the wrong host or a failed
    // close/release into a valid receipt.
    const rebound=structuredClone(task);
    const bad=rebound.segments[0];
    bad.revocation.grant_request_id='other-grant';
    bad.revocationHash=digest(JSON.stringify(bad.revocation));
    assert.throws(()=>check(rebound),/revocation_mismatch/);
    for(const [name,field] of [['close_game','restored'],['close_game','unlocked'],['release','ok']]){
      const t=structuredClone(task),rows=structuredClone(events);
      rows.find(r=>r.phase==='completed' && r.name===name)[field]=false;
      t.segments[0].hostEventsHash=digest(rows.map(r=>JSON.stringify(r)+'\n').join(''));
      assert.throws(()=>check(t,proof,rows),/shutdown_pause_mismatch|release_mismatch/);
    }
    assert.equal(seg.fence.city_window,city);
    assert.equal(remote.status,'paused');
    assert.ok(!remote.granted && !remote.held && !remote.busy);
    assert.equal(calls.filter(op=>op==='register').length,Number(city && recordMode==='managed'));
    assert.equal(task.sequence,Number(city));
    assert.equal(task.segments.length,1);
    for(const file of ['task.json','events.jsonl','archive.jsonl'])
      assert.doesNotMatch(readFileSync(join(config.dir,'A',file),'utf8'),/private-window|Capital|secret-lease/);
    await assert.rejects(runTask({...config,op:'resume'}),/reconciliation_required/);
    await assert.rejects(runTask({...config,op:'reconcile'}),/nothing_to_reconcile/);
    assert.equal(calls.filter(op=>op==='grant').length,1);
  }
});

test('interruption proof consumes every segment of both transcripts in order',async t=>{
  const {config}=simulated(t);
  const interrupt=interruptedSession({city:false});
  config.changeAt=undefined;
  config.interrupt=ctx=>ctx.input.segment.segment===2 ? interrupt(ctx) : undefined;
  const task=await runTask(config);
  assert.equal(task.status,'interrupted',task.reason);
  assert.equal(task.segments.length,2);
  const lines=name=>readFileSync(join(config.dir,'A',name+'.jsonl'),'utf8').trim().split('\n').map(s=>JSON.parse(s));
  const events=lines('events'),archive=lines('archive');
  const proof={...archive.at(-1),ok:true,status:'paused',title:task.title,hash:task.hash};
  assert.ok(verifyInterruptedPause(task,proof,events,archive).revoked);
  for (const [rows,reason] of [[events,/event_history/],[archive,/archive_history/]]) {
    const check=bad=>verifyInterruptedPause(task,proof,rows===events?bad:events,rows===archive?bad:archive);
    const first=rows.filter(row=>row.segment===1), last=rows.filter(row=>row.segment===2);
    const foreign={...rows[0],name:'move',segment:9,runId:'foreign'};
    for (const bad of [
      [foreign,...rows],[...first,foreign,...last],[...rows,foreign],
      first,last,[...last,...first],[...rows,first[0]],
      [{...rows[0],runId:'foreign'},...rows.slice(1)],
      [{...rows[0],time:'9999'},...rows.slice(1)],
    ]) assert.throws(()=>check(bad),reason);
  }
});

test('ordinary resume rejects interrupted history even when marked protected and paused',async t=>{
  const {config,calls}=simulated(t);
  const task=await runTask(config);
  assert.equal(task.status,'paused');
  assert.equal(task.segments.length,2);
  const file=join(config.dir,'A','task.json');
  const count=calls.length;
  for(const marker of [{status:'interrupted'},{runtime:'interrupted'},{interrupted:true},
    {fence:{}},{interruption:{}},{fence:null},{interruption:null}]){
    const copy=structuredClone(task);
    Object.assign(copy.segments[0],marker,{protect:true});
    writeFileSync(file,JSON.stringify(copy));
    await assert.rejects(runTask({...config,op:'resume',changeAt:undefined}),/reconciliation_required/);
    assert.equal(calls.length,count);
    assert.deepEqual(JSON.parse(readFileSync(file,'utf8')),JSON.parse(JSON.stringify(copy)));
  }
});

test('unsafe interruption, stale windows and unverified cleanup never count as a safe pause',async t=>{
  for(const fault of ['choice','mixed','anonymous','changed','switched','lost','unknown','no-reread',
    'inflight','pending','new-action','repeated','uncertain','wrong-binding','no-final','changed-board',
    'unfenced','concealed','wrong-snapshot','pending-archive','lost-revocation']){
    const {config,calls}=simulated(t);
    const sync=config.sync, control=config.control;
    config.interrupt=interruptedSession({fault,city:fault!=='changed-board'});
    const task=await runTask({...config,recordMode:['pending','wrong-binding'].includes(fault)?'managed':'generic',
      sync:async args=>{
        const result=await sync(args);
        if(fault==='wrong-snapshot' && args.phase==='final') result.pause_state_sha256=digest('different');
        if(fault==='pending-archive') result.executions.pending=1;
        return result;
      },
      control:async args=>{
        const result=await control(args);
        if(fault==='lost-revocation' && args.op==='revoke')result.granted=true;
        return result;
      }});
    assert.equal(task.status,'recovery_required',fault);
    assert.equal(task.segments[0].status,'unverified',fault);
    assert.equal(task.pause_verified,undefined,fault);
    assert.equal(calls.filter(op=>op==='grant').length,1,fault);
    if(fault==='wrong-binding')assert.ok(!calls.includes('register'));
  }
});

// An attempt is a separate working copy prepared by the player. The source
// remains an independently verifiable interruption after the live game moves.
async function continuation(t,{recordMode='generic',city=false,at=1}={}) {
  const {config,calls,tasks}=simulated(t);
  const {dir,name}=config;
  const original=join(dir,name);
  const folder=i=>join(dir,name+'.attempts',String(i));
  const fault=interruptedSession({city});
  config.interrupt=ctx=>ctx.input.segment.segment===at ? fault(ctx) : undefined;
  const interrupted=await runTask({...config,changeAt:undefined,target:11,budget:5,recordMode});
  assert.equal(interrupted.status,'interrupted',interrupted.reason);
  delete config.interrupt;
  cpSync(original,folder(1),{recursive:true});
  const source=JSON.parse(readFileSync(join(original,'task.json')));
  let checks=0;
  const options={...config,recordMode,op:'continue-interrupted',attempt:1,target:undefined,budget:undefined,changeAt:undefined,
    async verifyContinuation(task) {
      assert.ok(existsSync(join(folder(1),'runner.lock')));
      assert.deepEqual(task,source);
      checks++;
      return true;
    }};
  calls.length=0;
  return {options,config,tasks,calls,original,folder,source,checks:()=>checks};
}

test('explicit continuation reacquires the same game and preserves every original paused segment',async t=>{
  for(const opts of [{city:true},{recordMode:'managed',at:2},{recordMode:'managed'}]){
    const {options,calls,original,folder,source,checks}=await continuation(t,opts);
    const task=await runTask(options);
    assert.equal(task.status,'paused',task.reason);
    assert.equal(task.reason,'target');
    assert.equal(task.turn,11);
    assert.equal(task.target,11);
    assert.equal(task.budget,5);
    assert.equal(task.sequence-source.sequence,11-source.turn);
    assert.equal(task.id,source.id);
    assert.equal(task.task_id,source.task_id);
    assert.equal(task.pause_verified,undefined);
    assert.equal(checks(),2);
    assert.deepEqual(task.segments.slice(0,source.segments.length),source.segments);
    assert.deepEqual(JSON.parse(readFileSync(join(original,'task.json'))),source);
    const more=task.segments.slice(source.segments.length);
    assert.equal(calls.filter(op=>op==='grant').length,more.length);
    assert.equal(more[0].continuedFrom,source.segments.length);
    assert.equal(more[0].mode,'paused');
    assert.equal(more[0].start,source.turn);
    assert.notEqual(more[0].instance_id,source.instance_id);
    assert.notEqual(more[0].invocation,source.invocation);
    assert.ok(more[0].generation>source.generation);
    for(const s of more) {
      assert.ok(s.revoked && !s.revocation.granted && !s.revocation.held);
      assert.equal(s.revocationHash,digest(JSON.stringify(s.revocation)));
      assert.equal(s.revoke_request_id,s.revocation.request_id);
      for (const [file,key] of [['events','hostEventsHash'],['archive','hostArchiveHash']]) {
        const rows=readFileSync(join(folder(1),file+'.jsonl'),'utf8').split('\n').filter(line=>line && JSON.parse(line).segment===s.segment);
        assert.equal(s[key],digest(rows.join('\n')+'\n'));
      }
    }
    assert.equal((await inspectTask({...options,op:'status'})).task.turn,11);
    await assert.rejects(runTask(options),/not_continuable/);
    await assert.rejects(runTask({...options,op:'resume'}),/invalid_attempt/);
    await assert.rejects(runTask({...options,op:'resume',attempt:undefined}),/reconciliation_required/);
  }
});

test('a second interruption stays fenced, bound to its ancestor, and never retries by itself',async t=>{
  const {options,source,folder,calls,config}=await continuation(t);
  config.interrupt=interruptedSession({city:false});
  const second=await runTask(options);
  assert.equal(second.status,'interrupted',second.reason);
  assert.equal(calls.filter(c=>c==='grant').length,1);
  assert.equal(second.sequence,source.sequence);
  assert.equal(second.turn,source.turn);
  const read=file=>readFileSync(join(folder(1),file+'.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
  const archive=read('archive'), events=read('events');
  const proof={...archive.at(-1),ok:true,status:'paused',title:second.title,hash:second.hash};
  const validate=task=>verifyInterruptedPause(task,proof,events,archive);
  assert.ok(validate(second).revoked);
  for (const edit of [{continuedFrom:null},{mode:'active'},{start:2},{instance_id:source.instance_id},{budget:100}]) {
    const tampered=structuredClone(second);
    Object.assign(tampered.segments[1],edit);
    assert.throws(()=>validate(tampered));
  }
  const tampered=structuredClone(events);
  tampered[0].name='extra';
  assert.throws(()=>verifyInterruptedPause(second,proof,tampered,archive),/event_history/);
  delete config.interrupt;
  cpSync(folder(1),folder(2),{recursive:true});
  const last=await runTask({...options,attempt:2,verifyContinuation:s=>s.invocation===second.invocation});
  assert.equal(last.status,'paused',last.reason);
  assert.equal(last.turn,11);
  assert.equal(last.segments[2].continuedFrom,2);
  const count=calls.filter(c=>c==='grant').length;
  await assert.rejects(runTask({...options,attempt:1,verifyContinuation:()=>true}),/stale_attempt/);
  assert.deepEqual(JSON.parse(readFileSync(join(folder(1),'task.json'))),JSON.parse(JSON.stringify(second)));
  assert.equal(calls.filter(c=>c==='grant').length,count);
});

test('continuation rejects overrides, missing verifiers, concurrent ownership and a stale preflight',async t=>{
  const {options,folder,calls}=await continuation(t);
  for (const patch of [{target:12},{budget:7},{changeAt:2},{timeMs:5},{yieldOnHandoff:true},{segmentMs:1},
    {verifyContinuation:undefined},{verifyContinuation:()=>false},{attempt:undefined},{attempt:0},{attempt:'1'}]) {
    await assert.rejects(runTask({...options,...patch}),/override|verifier|verification_failed|invalid_attempt/);
  }
  assert.deepEqual(calls,[]);
  // A concurrent caller cannot use the same working directory, even if its
  // private evidence would pass independently.
  let checked=false;
  const task=await runTask({...options,verifyContinuation:async()=>{
    assert.ok(existsSync(join(folder(1),'runner.lock')));
    if(checked)return false;
    checked=true;
    await assert.rejects(runTask(options),/runner_active/);
    return true;
  }});
  assert.equal(task.reason,'continuation_verification_failed');
  assert.equal(task.status,'recovery_required');
  assert.ok(!calls.includes('grant'));
});

test('changed preflight data stops continuation before any player grant',async t=>{
  for (const patch of [{save_sha256:digest('wrong')},{version:'wrong'},{pause_state_sha256:digest('wrong')},
    {pause:{}},{latest_save:'T9999.SAV'}]) {
    const {options,calls}=await continuation(t,{city:true});
    const task=await runTask({...options,sync:async args=>({...await options.sync(args),...patch})});
    assert.equal(task.reason,'sync_failed');
    assert.ok(!calls.includes('grant'));
  }
});

test('continuation cannot reissue a lost grant or a lost reload, or dispatch on a mismatched board',async t=>{
  for (const fault of ['grant','resume_game','state']) {
    const {options,calls,config,folder}=await continuation(t);
    const control=async args=>{
      if (args.op==='grant') {
        const stored=JSON.parse(readFileSync(join(folder(1),'task.json'))).segments.at(-1);
        assert.equal(stored.grant_request_id,args.request_id);
      }
      const response=await config.control(args);
      if (args.op===fault) throw Error('reply lost');
      return response;
    };
    let reloads=0;
    const execute=async input=>config.execute({...input,onTool:async(name,phase,data)=>{
      if(name==='resume_game' && phase==='started') reloads++;
      if(name===fault && phase==='completed'){
        if(fault==='state') data.city='changed';
        else throw Error('reply lost');
      }
      return input.onTool(name,phase,data);
    }});
    const result=await runTask({...options,control,execute});
    assert.equal(result.status,'recovery_required');
    assert.equal(calls.filter(c=>c==='grant').length,1);
    assert.equal(reloads,Number(fault!=='grant'));
    assert.doesNotMatch(readFileSync(join(folder(1),'events.jsonl'),'utf8'),/end-turn/);
    await assert.rejects(runTask(options),/not_continuable/);
  }
});

test('continuation persists revoke intent before dispatch and only reads status after a lost receipt',async t=>{
  for (const committed of [true,false]) {
    const {options,calls,config,folder}=await continuation(t);
    const writes=[];
    let persisted;
    const control=async args=>{
      if (args.op!=='revoke') return config.control(args);
      writes.push(args.request_id);
      persisted=JSON.parse(readFileSync(join(folder(1),'task.json'))).segments.at(-1).revoke_request_id;
      if (committed) await config.control(args);
      else calls.push(args.op);
      throw Error('lost revoke receipt');
    };
    const result=await runTask({...options,control});
    const last=result.segments.at(-1);
    assert.equal(result.status,'recovery_required');
    assert.equal(last.status,'unverified');
    assert.ok(persisted);
    assert.deepEqual(writes,[persisted]);
    assert.equal(last.revoke_request_id,persisted);
    assert.equal(last.revoked,undefined);
    assert.equal(last.remote.granted,!committed);
    assert.deepEqual(calls.slice(calls.indexOf('revoke')),['revoke','status']);
  }
});

test('user pause after continuation resumes the latest verified copy and preserves the original goal',async t=>{
  for (const [recordMode,op] of [['managed','pause'],['generic','stop']]) {
    const {options,config,source,folder,calls}=await continuation(t,{at:2,recordMode});
    assert.equal(source.turn,6);
    let advances=0;
    config.afterTurn=async()=>{
      if (++advances!==2) return;
      const paused = await inspectTask({...options,op});
      assert.equal(paused.requested,op);
      await assert.rejects(inspectTask({...options,op:'pause'}),/request_pending/);
    };
    const parent=await runTask(options);
    assert.equal(parent.status,'paused',parent.reason);
    assert.equal(parent.turn,8);
    assert.equal(parent.reason,op);
    assert.equal(calls.filter(c=>c==='stop').length,1);
    assert.equal(verifyStopRequests(folder(1),parent),true);
    const file=join(folder(1),'request-3.json'), result=readFileSync(file,'utf8');
    assert.equal(existsSync(join(folder(1),'request.json')),false);
    assert.equal(digest(result),parent.segments[2].stopRequestHash);
    assert.equal(JSON.parse(result).grant_request_id,parent.grant_request_id);
    const preserved=readFileSync(join(folder(1),'task.json'));
    cpSync(folder(1),folder(2),{recursive:true});
    const resume={...options,op:'resume',attempt:2,verifyContinuation:task=>task.invocation===parent.invocation};
    const count=calls.length;
    const requestPath=join(folder(2),'request-3.json');
    writeFileSync(requestPath,result+' ');
    await assert.rejects(runTask(resume),/invalid_stop_request/);
    writeFileSync(requestPath,result);
    writeFileSync(join(folder(2),'request.json'),result);
    await assert.rejects(runTask(resume),/request_pending/);
    rmSync(join(folder(2),'request.json'));
    for (const patch of [{target:14},{budget:10},{segmentMs:10},{op:'continue-interrupted'}]) {
      await assert.rejects(runTask({...resume,...patch}),/continuation_override|not_continuable/);
    }
    assert.equal(calls.length,count);
    const last=await runTask(resume);
    assert.equal(last.status,'paused',last.reason);
    assert.equal(last.turn,11);
    assert.equal(last.sequence-parent.sequence,3);
    assert.equal(last.reason,'target');
    assert.equal(last.segments[3].continuedFrom,3);
    assert.equal(last.segments[3].start,8);
    assert.equal(last.segments[3].mode,'paused');
    assert.equal(last.target,11);
    assert.equal(last.budget,5);
    assert.equal(last.id,source.id);
    assert.equal(last.task_id,source.task_id);
    assert.notEqual(last.instance_id,parent.instance_id);
    assert.equal(verifyStopRequests(folder(2),last),true);
    assert.equal(readFileSync(file,'utf8'),result);
    assert.deepEqual(readFileSync(join(folder(1),'task.json')),preserved);
    for(const s of last.segments){
      assert.ok(s.revoked && s.revoke_request_id===s.revocation.request_id && s.hostArchiveHash && s.hostEventsHash);
    }
  }
});

test('ordinary resume inherits omitted budgets and timeouts after a T3 pause',async t=>{
  const {config}=simulated(t);
  let advances=0;
  config.afterTurn=async()=>{if(++advances===2)await inspectTask({...config,op:'pause'});};
  const first=await runTask({...config,target:11,budget:5,segmentMs:60000,graceMs:5000,changeAt:undefined});
  assert.equal(first.turn,3);
  const task=await runTask({...config,op:'resume',budget:undefined,target:undefined,changeAt:undefined});
  assert.equal(task.status,'paused',task.reason);
  assert.equal(task.target,11);
  assert.equal(task.budget,5);
  assert.equal(task.segmentMs,60000);
  assert.equal(task.graceMs,5000);
  assert.deepEqual(task.segments.map(s=>s.limit),[6,8,11]);
  assert.equal(verifyStopRequests(join(config.dir,'A'),task),true);
});

test('a pause at the goal keeps the stop request and cannot authorize another grant',async t=>{
  const {config,calls}=simulated(t);
  config.afterTurn=async()=>inspectTask({...config,op:'stop'});
  const input={...config,target:2,changeAt:undefined};
  const task=await runTask(input);
  const path=join(config.dir,config.name);
  assert.equal(task.reason,'stop');
  assert.equal(task.target,task.turn);
  assert.equal(verifyStopRequests(path,task),true);
  for(const key of ['outer','segment','both','request','digest']){
    const copy=structuredClone(task),end=copy.segments.at(-1);
    if(key==='outer'||key==='both')copy.reason='target';
    if(key==='segment'||key==='both')end.reason='target';
    if(key==='request')end.stopRequest.invocation='foreign';
    if(key==='digest')end.stopRequestHash='altered';
    assert.throws(()=>verifyStopRequests(path,copy));
  }
  const count=calls.length;
  await assert.rejects(runTask({...input,op:'resume'}),/goal_reached/);
  assert.equal(calls.length,count);
});

test('lost stop acknowledgement leaves a pending request and never repeats the stop',async t=>{
  const {config,calls}=simulated(t);
  const control=async args=>{
    const receipt=await config.control(args);
    if(args.op==='stop')throw Error('lost reply');
    return receipt;
  };
  config.afterTurn=async()=>assert.rejects(inspectTask({...config,control,op:'pause'}),/lost reply/);
  const task=await runTask({...config,control,target:4,changeAt:undefined});
  assert.equal(task.status,'recovery_required');
  assert.equal(task.reason,'stop_unconfirmed');
  assert.equal(calls.filter(c=>c==='stop').length,1);
  assert.ok(existsSync(join(config.dir,'A','request.json')));
  assert.ok(!existsSync(join(config.dir,'A','request-1.json')));
});

for (const owner of [true,false]) test('a model failure racing with pause stays unverified, owner confirmed '+owner,async t=>{
  const {config,calls}=simulated(t);
  // A final read may still identify the player, or have already lost the
  // grant. The former is a conflict, the latter must not even try to save.
  const execute=config.execute;
  if(owner)config.execute=input=>execute({...input,onTool:(name,phase,value)=>{
    if (name==='read_game' && value?.stopping) Object.assign(value,{busy:false,
      connected:true,inGame:true,holder:input.segment.runId,source:'mcp',recovery_required:false});
    return input.onTool(name,phase,value);
  }});
  config.interrupt=async ctx=>{
    await inspectTask({...config,op:'pause'});
    return interruptedSession({city:false})(ctx);
  };
  const task=await runTask({...config,target:3,changeAt:undefined});
  const s=task.segments.at(-1);
  assert.equal(task.status,'recovery_required');
  assert.equal(task.reason,owner?'conflicting_stop':'unsafe_shutdown');
  assert.equal(s.interruption.failure,'unexpected_cursor_tool');
  assert.equal(s.status,'unverified');
  assert.ok(existsSync(join(config.dir,'A','request.json')));
  assert.equal(calls.filter(c=>c==='stop').length,1);
  const count=calls.length;
  for(const op of ['resume','reconcile','protect'])await assert.rejects(runTask({...config,op}),/request_pending/);
  assert.equal(calls.length,count);
});

test('consecutive user pauses then a protected model interruption preserve each request independently',async t=>{
  const {config,calls}=simulated(t);
  const original=join(config.dir,config.name);
  const child=n=>join(original+'.attempts',String(n));
  const next=async(n,op)=>{
    const base=n===1?original:child(n-1);
    const parent=JSON.parse(readFileSync(join(base,'task.json')));
    cpSync(base,child(n),{recursive:true});
    return runTask({...config,op,attempt:n,verifyContinuation:task=>task.invocation===parent.invocation,
      budget:undefined,target:undefined,changeAt:undefined});
  };
  config.afterTurn=async()=>inspectTask({...config,op:'pause'});
  const origin=await runTask({...config,target:5,budget:4,changeAt:undefined});
  assert.equal(origin.reason,'pause');
  config.afterTurn=async()=>inspectTask({...config,attempt:1,op:'stop'});
  const second=await next(1,'resume');
  assert.equal(second.reason,'stop');
  assert.equal(second.turn,3);
  assert.notEqual(second.segments[1].stopRequest.request_id,origin.segments[0].stopRequest.request_id);
  delete config.afterTurn;
  config.interrupt=interruptedSession({city:false});
  const third=await next(2,'resume');
  assert.equal(third.status,'interrupted',third.reason);
  assert.equal(third.turn,3);
  const rows=name=>readFileSync(join(child(2),name+'.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
  const archive=rows('archive'), events=rows('events');
  const proof={...archive.at(-1),ok:true,status:'paused',title:third.title,hash:third.hash};
  assert.equal(verifyInterruptedPause(third,proof,events,archive).revoked,true);
  assert.equal(verifyStopRequests(child(2),third),true);
  delete config.interrupt;
  const last=await next(3,'continue-interrupted');
  assert.equal(last.status,'paused',last.reason);
  assert.equal(last.turn,5);
  assert.equal(last.reason,'target');
  assert.equal(verifyStopRequests(child(3),last),true);
  assert.equal(calls.filter(c=>c==='stop').length,2);
  assert.equal(calls.filter(c=>c==='grant').length,4);
});

test('single session pauses at segment expiry without rotating or adding a wall-clock goal', async t=>{
  const {config,calls}=simulated(t);
  const clock=fakeClock();
  config.afterTurn=async()=>clock.tick(100);
  const opts={...config,clock,singleSession:true,target:101,budget:100,changeAt:undefined,segmentMs:100};
  for(const patch of [{budget:99},{timeMs:100},{changeAt:3}])
    await assert.rejects(runTask({...opts,...patch}),/invalid_single_session/);
  const task=await runTask(opts);
  assert.equal(task.turn,2);
  assert.equal(task.reason,'deadline');
  assert.equal(task.status,'paused');
  assert.equal(task.segments.length,1);
  assert.equal(task.segments[0].singleSession,true);
  assert.equal(task.timeMs,undefined);
  assert.equal(task.deadline,undefined);
  assert.deepEqual(calls.filter(k=>k!=='status'),['grant','stop','revoke']);
});

function pendingArrival(t,recordMode,fault='',multi=false) {
  const {config}=simulated(t);
  const sync=config.sync, seen=[];
  Object.assign(config,{recordMode,target:2,changeAt:undefined,
    async sync(args){
      const receipt=await sync(args);
      const step=args.window_step;
      if(step){
        seen.push(step);
        if(!step.final)receipt.turn=1;
        receipt.verified_window=fault==='archive'?'other':step.request_id;
        if(fault==='pending')receipt.executions.pending=1;
      }
      return receipt;
    },
    async interrupt({input,emit,r,state,identity,rid}){
      const register=(action,parameters,action_request_id)=>
        input.register?.({...identity(),action,parameters,action_request_id});
      const advance=rid();
      await register('end-turn',{},advance);
      r.turn=2;
      const cp={ok:false,verified:false,pending:true,error:'modal_open',turn:2};
      const common={session_id:r.id,instance_id:r.instance_id,game_pid:r.game_pid,turn_after:2,
        dispatched:true,acknowledgement:false};
      r.seq+=3;
      await emit('end-turn',{...common,request_id:advance,turn_before:1,turn_advanced:true,
        action_applied:true,requires_response:true,record_seq:r.seq,recovery_required:false,
        effect:'applied',checkpoint:cp});
      const city=(i,city,name)=>({dialog_id:'1-'+i,city_window:{city,name,modal:true},dialog:null,tax_window:null});
      const advisor=i=>({dialog_id:'1-'+i,dialog:{via:'game',kind:'list',title:'private advisor',
        options:[{index:0,text:'inspect'},{index:1,text:'decline'}]},
        city_window:{city:null,name:null,modal:true},tax_window:null});
      const screens=[city(2,11,'A'),advisor(3),...(multi?[city(4,17,'B'),advisor(5)]:[]),
        {dialog_id:null,dialog:null,city_window:null,tax_window:null}];
      for(let i=0;i<screens.length-1;i++){
        const first=i===0, done=i===screens.length-2;
        const before={...screens[i]},next={...screens[i+1]};
        const unknown=first || multi==='overlap' && i===2;
        const name=before.dialog?'respond':'close-city', key=rid();
        if(first && fault==='regress')next.dialog_id='1-2';
        if(first && fault==='mixed')next.tax_window={max_rate:6};
        if(first && fault==='lock')next.dialog=null;
        if(first && fault==='options')next.dialog={...next.dialog,options:[]};
        if(!first && fault==='changed')before.dialog={...before.dialog,title:'changed'};
        await emit('dialog',{...identity(),...before,in_game:true,checkpoint_pending:fault!=='checkpoint',
          window_actions:!first && fault==='permissions'?['respond','close-city']:[name]});
        await emit('read_game',{...identity(),source:'mcp',holder:input.segment.runId,
          connected:true,inGame:true,busy:false,recovery_required:!first,pending_dialog:!first && fault!=='gate'});
        const params={dialog_id:before.dialog_id,...(name==='respond'&&{option:done?1:0})};
        await register(name,params,key);
        const actual=windowBinding(name,{id:r.id,instance_id:r.instance_id,turn:2,
          ...params,request_id:key,lease:'secret-lease-1'});
        if(fault==='lease')actual.lease_sha256=digest('other');
        await input.onTool(name,'started',actual);
        r.seq+=done ? (multi==='overlap' && fault!=='missing' ? 4 : 3) : 2;
        if(done)r.latest_save='T0002.SAV';
        await input.onTool(name,'completed',{...common,...next,request_id:key,turn_before:2,turn_advanced:false,
          ok:!unknown,raw_ok:!unknown,raw_error:unknown?'modal_open':null,...(unknown&&{error:'modal_open',pending_action:name}),
          ...(name==='close-city'&&{window_resolved:!unknown}),effect:unknown?'unknown':'applied',
          requires_response:!done,recovery_required:!done,action_applied:unknown?null:true,
          record_seq:r.seq-(fault==='seq'?1:0),dispatched:fault!=='sent',
          checkpoint:done?{ok:true,verified:true,...identity(),latest_save:r.latest_save}:cp});
      }
      await state();
    }});
  return {config,seen};
}
for(const mode of ['managed','generic']){
  test(mode+' pins the pending arrival and accepts only the linked final checkpoint',async t=>{
    for(const multi of [false,true,'overlap']){
      const {config,seen}=pendingArrival(t,mode,'',multi);
      const done=await runTask(config);
      assert.equal(done.status,'paused',done.reason);
      assert.equal(done.turn,2);
      assert.equal(seen.length,multi?4:2);
      assert.ok(seen.every((x,i)=>x.requests[0]===seen[0].request_id && x.prev===digest(String(3+2*i))));
      assert.deepEqual(seen.at(-1).requests, multi==='overlap' ?
        [seen[0].request_id,seen[2].request_id] : [seen[0].request_id]);
      const raw=readFileSync(join(config.dir,'A','events.jsonl'),'utf8');
      assert.doesNotMatch(raw,/private advisor|decline|secret-lease|dialog_id/);
      const rows=raw.trim().split('\n').map(JSON.parse);
      assert.equal(rows.filter(r=>r.saved_turn===2).length,1);
      assert.equal(rows.filter(r=>r.name==='settle_checkpoint').length,0);
    }
  });
}
test('one resolution cannot clear two pending closes',async t=>{
  const {config}=pendingArrival(t,'managed','missing','overlap');
  assert.equal((await runTask(config)).status,'recovery_required');
});
test('unknown window evidence cannot be guessed from a new id, unsent write or missing local archive',async t=>{
  for(const issue of ['seq','lease','regress','mixed','lock','options','changed','permissions','checkpoint','gate','sent','archive','pending']){
    const {config}=pendingArrival(t,'managed',issue);
    const done=await runTask(config);
    assert.equal(done.status,'recovery_required',issue);
  }
});

function naturalChange(t, fault, protect=false, admin=false) {
  const {config,tasks,calls}=simulated(t);
  const seen=[],sync=config.sync;
  const panel=i=>({dialog_id:'1-'+i,dialog:{title:'notice '+i,via:'game',kind:'controls',
    options:[{index:0,text:'confirm'}]},city_window:null,tax_window:null});
  Object.assign(config,{recordMode:'managed',target:2,changeAt:undefined,async sync(args){
    const result=await sync(args);
    if(args.modal_step) {
      seen.push(args.modal_step);
      if(args.refusal) result.verified_refusal=args.refusal.request_id;
      result.verified_modal=fault==='archive'?'wrong':args.modal_step.request_id;
    }
    if(args.turn_step) {
      seen.push(args.turn_step);
      result.verified_turn=fault==='late-archive'?'other':args.turn_step.request_id;
    }
    if(args.pending_save){
      seen.push(args.pending_save);
      result.turn=1;
      result.verified_pending_save=fault==='deferred-archive'?'other':args.pending_save.request_id;
    }
    if(args.protection) result.verified_protection=args.protection.reply;
    return result;
  },async interrupt({input,emit,r,state,identity,rid}){
    if(input.segment.protect)return;
    const register=(action,parameters,action_request_id)=>
      input.register({...identity(),action,parameters,action_request_id});
    const key=rid();
    const reg=await register('end-turn',{},key);
    const common={session_id:r.id,instance_id:r.instance_id,game_pid:r.game_pid,turn_before:1,acknowledgement:false};
    r.seq=2;
    r.recovery_required=true;
    await emit('end-turn',{...common,ok:false,request_id:key,raw_error:'modal_open',raw_ok:false,error:'modal_open',
      effect:'unknown',turn_after:1,turn_advanced:false,action_applied:null,dispatched:true,requires_response:true,
      pending_action:'end-turn',pending_window_request:key,record_seq:2,recovery_required:true,...panel(1)});
    if(fault?.startsWith('late')){
      const screen={...identity(),in_game:true,checkpoint_pending:false,window_actions:[],
        dialog:null,dialog_id:null,city_window:null,tax_window:null};
      if(fault==='late-refusal'){
        await emit('dialog',{...identity(),...panel(1),window_actions:['respond'],in_game:true,
          checkpoint_pending:false,pending_window_request:key});
        await emit('read_game',{...identity(),source:'mcp',holder:input.segment.runId,connected:true,
          inGame:true,busy:false,recovery_required:true,pending_dialog:true});
        const params={dialog_id:'1-1',option:0},reply=rid();
        await register('respond',params,reply);
        await input.onTool('respond','started',windowBinding('respond',{id:r.id,instance_id:r.instance_id,
          turn:r.turn,...params,request_id:reply,lease:'secret-lease-1'}));
        r.seq+=2;
        await input.onTool('respond','completed',{...common,request_id:reply,record_seq:r.seq,
          turn_after:r.turn,turn_advanced:false,ok:false,raw_ok:false,dispatched:false,requires_response:false,
          action_applied:false,recovery_required:true,dialog_id:null,dialog:null,city_window:null,tax_window:null,
          effect:'blocked',error:'stale_dialog',raw_error:'stale_dialog',expired_dialog_id:params.dialog_id});
      }
      await emit('dialog',{...screen,waiting_turn_request:key});
      await emit('dialog',{...screen,turn:fault==='late-skip'?3:2,
        turn_candidate:fault==='late-request'?'wrong':key});
      const request_id=randomUUID();
      const params={...identity(),turn:2,request_id,origin_request_id:key,
        lease:fault==='late-lease'?'other':'secret-lease-1'};
      await input.onTool('confirm_turn','started',windowBinding('confirm_turn',params));
      r.seq++;
      r.recovery_required=false;
      await input.onTool('confirm_turn','completed',{...identity(),session_id:r.id,origin_request_id:key,
        request_id,turn:2,turn_before:1,turn_after:2,verified:true,record_seq:r.seq,observed_dialog_id:null,
        ok:true,dispatched:fault==='late-dispatched',recovery_required:false,record_hash:digest(fault==='late-hash'?'x':String(r.seq))});
      r.turn=2;
      if(fault!=='late-missing-read'){
        await emit('dialog',{...screen,turn:2,checkpoint_pending:true});
        await state();
        await emit('read_game',{...identity(),source:'mcp',holder:input.segment.runId,
          connected:true,inGame:true,busy:false,recovery_required:false,pending_dialog:false});
      }
      const save=randomUUID();
      r.latest_save='T0002.SAV';
      await input.onTool('settle_checkpoint','started',{request_id:save});
      await input.onTool('settle_checkpoint','completed',{...identity(),request_id:save,ok:true,verified:true,
        latest_save:r.latest_save,recovery_required:false});
      await state();
      return;
    }
    if(protect) {
      r.origin={...identity(),seq:2,hash:digest('2'),action:reg.action_digest,request:key};
      throw Error('simulated stop before page recovery');
    }
    const observe=async n=>{
      await emit('dialog',{...identity(),...panel(n),window_actions:['respond'],in_game:true,
        checkpoint_pending:false,pending_window_request:fault==='wrong'?'wrong':key});
      await emit('read_game',{...identity(),source:'mcp',holder:input.segment.runId,connected:true,
        inGame:true,busy:false,recovery_required:true,pending_dialog:fault!=='missing'});
    };
    const respond=async(n,stale)=>{
      const params={dialog_id:'1-'+n,option:0},reply=rid();
      await register('respond',params,reply);
      const actual=windowBinding('respond',{id:r.id,instance_id:r.instance_id,turn:r.turn,
        ...params,request_id:reply,lease:'secret-lease-1'});
      await input.onTool('respond','started',actual);
      const deferred=fault?.startsWith('deferred');
      if(!stale)Object.assign(r,{seq:r.seq+4,turn:2,latest_save:deferred?'T0001.SAV':'T0002.SAV',recovery_required:false});
      else r.seq+=2;
      await input.onTool('respond','completed',{...common,request_id:reply,record_seq:r.seq,
        turn_after:r.turn,turn_advanced:!stale,ok:!stale,raw_ok:!stale,dispatched:!stale||fault==='dispatched',
        requires_response:stale,action_applied:!stale,recovery_required:stale,...(stale?{...panel(3),
          effect:'blocked',error:'stale_dialog',raw_error:'stale_dialog',expired_dialog_id:params.dialog_id}:
          {dialog:null,dialog_id:null,city_window:null,tax_window:null,effect:'applied',raw_error:null,
           checkpoint:deferred?{ok:false,verified:false,turn:2,pending:true,error:'timeout',stage:'pre_save',
             save_dispatched:false}:{ok:true,verified:true,...identity(),latest_save:r.latest_save}})});
    };
    await observe(2);
    await respond(2,true);
    await observe(4);
    await respond(4,false);
    if(fault?.startsWith('deferred')){
      const clear={...identity(),turn:2,in_game:true,dialog:null,dialog_id:null,city_window:null,tax_window:null};
      await emit('dialog',{...clear,checkpoint_pending:true,window_actions:[]});
      await emit('state',{...clear,player_view:1,tiles:[],units:[],cities:[],civ:{},human_turn:true});
      await emit('read_game',{...identity(),source:'mcp',holder:input.segment.runId,
        connected:true,inGame:true,busy:false,recovery_required:false,pending_dialog:false});
      const request_id=randomUUID();
      await input.onTool('settle_checkpoint','started',windowBinding('settle_checkpoint',
        {...identity(),request_id,lease:'secret-lease-1'}));
      r.latest_save='T0002.SAV';
      await input.onTool('settle_checkpoint','completed',{...identity(),request_id,ok:true,verified:true,
        latest_save:r.latest_save,recovery_required:false});
    }
    await state();
  }});
  function recover(first){
    const s=first.segments[0], r=tasks.get(first.task_id);
    Object.assign(r,{recovery_required:false,protection_only:true,status:admin?'paused':'active',
      turn:2,seq:6,latest_save:'T0002.SAV',protection:{origin:r.origin,generation:s.generation,
        grant:s.grant_request_id,revoked:s.revoke_request_id,reply:'page',turn:2,seq:6,hash:digest('6'),
        ...(admin && {close:'administrative'})}});
    return r;
  }
  return {config,seen,recover,calls};
}

test('a reply that advances before a read timeout needs both resolution and unsaved arrival proofs',async t=>{
  for(const fault of ['deferred','deferred-archive']){
    const {config,seen}=naturalChange(t,fault);
    const result=await runTask(config);
    const proof=seen.at(-1);
    assert.equal(proof.arrival,seen.at(-2).request_id);
    assert.equal(proof.prev,seen.at(-2).prev);
    const rows=readFileSync(join(config.dir,'A','events.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(rows.filter(r=>r.name==='settle_checkpoint' && r.phase==='started').length,fault==='deferred'?1:0);
    assert.equal(result.status,fault==='deferred'?'paused':'recovery_required',result.reason);
  }
});

test('a delayed crossing adds a single non-action receipt before a separately verified checkpoint',async t=>{
  const {config,seen}=naturalChange(t,'late');
  const task=await runTask(config);
  assert.equal(task.reason,'target',task.reason);
  assert.equal(task.turn,2);
  assert.equal(task.sequence,3);
  assert.equal(seen.length,2);
  assert.equal(seen[1].request,seen[0].request_id);
  assert.equal(seen[1].prev,digest('2'));
  const refused=naturalChange(t,'late-refusal');
  const outcome=await runTask(refused.config);
  assert.equal(outcome.reason,'target',JSON.stringify(outcome.segments[0].failure));
  assert.equal(outcome.sequence,5);
  assert.equal(refused.seen.at(-1).prev,digest('4'));
  for(const variant of ['skip','request','lease','dispatched','archive','hash','missing-read']){
    const f=naturalChange(t,'late-'+variant);
    const result=await runTask(f.config);
    assert.equal(result.status,'recovery_required',variant);
  }
});

test('a saved-turn modal retains the original unknown through pre-dispatch refusal and one arrival',async t=>{
  const {config,seen}=naturalChange(t);
  const task=await runTask(config);
  assert.equal(task.reason,'target',task.reason);
  assert.equal(task.turn,2);
  assert.deepEqual(seen.map(s=>[s.final,s.dialog_id]),[[false,'1-1'],[false,'1-3'],[true,null]]);
  assert.equal(new Set(seen.map(s=>s.request)).size,1);
  for(const fault of ['wrong','missing','dispatched','archive']) {
    const {config}=naturalChange(t,fault);
    const out=await runTask(config);
    assert.equal(out.status,'recovery_required',fault);
  }
});
for(const admin of [false,true])test('page arrival can only close the failed task, admin close='+admin,async t=>{
  const {config,recover,calls}=naturalChange(t,'',true,admin);
  const first=await runTask(config);
  assert.equal(first.status,'recovery_required');
  const r=recover(first), count=calls.filter(x=>x==='grant').length;
  await assert.rejects(runTask({...config,op:'reconcile'}),/protection_only/);
  const original=r.protection.origin;
  r.protection.origin={...original,hash:digest('other')};
  await assert.rejects(runTask({...config,op:'protect'}),/unverified_protection_prefix/);
  r.protection.origin=original;
  const settled=await runTask({...config,op:'protect'});
  assert.equal(settled.reason,'protected');
  assert.equal(settled.status,'paused');
  assert.equal(settled.turn,2);
  assert.equal(settled.target,2);
  assert.equal(settled.segments.length,admin?1:2);
  assert.deepEqual(JSON.parse(JSON.stringify(first.segments[0])),settled.segments[0]);
  assert.equal(calls.filter(x=>x==='grant').length,count+Number(!admin));
  await assert.rejects(runTask({...config,op:'resume'}),/reconciliation_required/);
});

test('reconcile a verified game exit without reauthorizing, certifying a pause or losing the failed segment',async t=>{
  const {config,calls,tasks}=simulated(t);
  config.fault='handoff';
  const failed=await runTask(config);
  const host=tasks.get(failed.task_id), before=JSON.parse(JSON.stringify(failed.segments));
  const exit={request_id:'recovered',seq:host.seq,hash:digest(String(host.seq)),saved_seq:0,saved_hash:'',pending:1};
  Object.assign(host,{status:'interrupted',progress_gap:true,restored:true,exit});
  const sync=config.sync;
  config.fault=undefined;
  const check=()=>runTask({...config,op:'reconcile'});
  config.sync=async args=>({...await sync(args),verified_exit:'other',game_pid:host.game_pid});
  await assert.rejects(check(),{lifecycle:'unverified_exit_archive'});
  config.sync=async args=>({...await sync(args),verified_exit:exit.request_id,game_pid:host.game_pid});
  const task=await check();
  assert.deepEqual(task.segments,before);
  assert.deepEqual(task.exit,exit);
  assert.equal(task.status,'interrupted');
  assert.equal(task.pause_verified,false);
  assert.equal(task.progress_gap,true);
  await assert.rejects(runTask({...config,op:'resume'}),{lifecycle:'reconciliation_required'});
  assert.equal(calls.filter(k=>k==='grant').length,1);
});

test('an interface proof rejection preserves a raw tail only after revocation, never a handoff',async t=>{
  for(const wrong of [false,true]) {
    const {config,calls}=naturalChange(t);
    const sync=config.sync;
    let count=0;
    config.sync=async args=>{
      if(args.modal_step) throw Object.assign(Error('proof'),{lifecycle:'unverified_interface'});
      const reply=await sync(args);
      if(args.phase==='evidence') {
        count++;
        assert.equal(calls.at(-1),'revoke');
        return {...reply,raw_only:true,game_pid:wrong?7:args.game_pid};
      }
      return reply;
    };
    const task=await runTask(config);
    const [segment]=task.segments;
    assert.equal(task.reason,'unverified_interface');
    assert.equal(count,1);
    assert.equal(task.status,'recovery_required');
    assert.equal(segment.revoked,true);
    assert.equal(segment.raw_evidence?.seq,wrong?undefined:2);
    assert.equal(segment.raw_evidence_failed,wrong?true:undefined);
    assert.equal(segment.archive.sequence,0);
    assert.equal(calls.filter(x=>x==='grant').length,1);
  }
});

test('a failed close sync never replaces an earlier RPC diagnosis or repeats cleanup',async t=>{
  const {config,calls}=simulated(t);
  const sync=config.sync,interrupt=interruptedSession({city:true}),phases=[];
  config.recordMode='managed';
  config.interrupt=async args=>{
    const {input}=args,original=input.onInterruption;
    input.onInterruption=()=>{
      const failure=input.segment.failure='unverified_agent_tools';
      Object.assign(input.segment.interruption,{failure,detail:'rpc_disconnected'});
      original(failure);
    };
    return interrupt(args);
  };
  config.sync=async (args,trace)=>{
    phases.push(args.phase);
    if(args.phase!=='close_game')return sync(args);
    trace({budgetMs:125000,elapsedMs:126093,stage:'readback',reason:'ArchiveTimeout',
      steps:[{stage:'fetch',elapsedMs:12000},{stage:'readback',elapsedMs:114093}]});
    throw Error('secret-lease');
  };
  const task=await runTask(config);
  assert.equal(task.status,'recovery_required');
  assert.equal(task.reason,'sync_failed');
  assert.equal(task.segments[0].failure,'unverified_agent_tools');
  assert.equal(phases.filter(p=>p==='close_game').length,1);
  assert.ok(!phases.includes('final'));
  for(const name of ['register','grant','stop'])assert.equal(calls.filter(p=>p===name).length,1);
  assert.ok(calls.filter(p=>p==='revoke').length<=1);
  const log=readFileSync(join(config.dir,'A','sync-timing-1.jsonl'),'utf8');
  assert.doesNotMatch(log,/secret|Capital|window|task_id|request_id|action/);
  const rows=log.trim().split('\n').map(s=>JSON.parse(s)),last=rows.at(-1);
  assert.equal(rows.filter(r=>r.phase==='register' && r.ok).length,1);
  assert.equal(last.phase,'close_game');
  assert.equal(last.ok,false);
  assert.equal(last.reason,'ArchiveTimeout');
  assert.equal(last.stage,'readback');
  assert.equal(last.pipeMs,126093);
  assert.equal(last.firstFailure.reason,'unverified_agent_tools');
  assert.equal(last.firstFailure.detail,'rpc_disconnected');
});
