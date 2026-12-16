import assert from 'node:assert/strict';
import { mkdtempSync,readFileSync,rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { digest } from '../cli/lifecycle-evidence.mjs';
import { runTask,inspectTask } from '../cli/lifecycle.mjs';

function simulated(t) {
  const dir = mkdtempSync(join(tmpdir(),'lifecycle-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const tasks = new Map(), calls = [], tokens = new Set();
  let current, segmentCount = 0, archiveNumber = 0;
  const config = {dir,name:'A',op:'new',target:6,budget:2,changeAt:3,
    stateDigest:({turn,city})=>digest(JSON.stringify({turn,city})),
    async control(args) {
      const {task_id,op} = args;
      calls.push(op);
      const r = tasks.get(task_id) ?? {ok:true,task_id,status:'absent',held:false,busy:false,granted:false,
        generation:0,recovery_required:false,seq:0,city:'settler'};
      if (op==='grant') {
        assert(!current && !r.held && args.id===r.id);
        current = r;
        tasks.set(task_id,r);
        assert(!tokens.has(args.token_sha256));
        tokens.add(args.token_sha256);
        r.granted = true;
        r.grant_request_id = args.request_id;
        if (r.status==='absent') r.status='new';
        r.generation++;
        r.stopping = false;
      }
      if (op==='stop' || op==='revoke') assert.equal(args.generation,r.generation);
      if (op==='stop') { r.stopping = true; r.rotating = args.rotate===true; }
      if (op==='revoke') { r.granted = false; r.held = false; current = undefined; }
      return {...r};
    },
    async sync({id,title,marker,planTurn,phase}) {
      const r = tasks.get(title);
      if (phase===config.fault) throw Error('private data');
      return {id,status:r.status,version:'v'+ ++archiveNumber,turn:r.turn,latest_save:r.latest_save,
        created:r.created,instance_id:r.instance_id,notes_verified:marker===r.marker,
        strategy_sha256:planTurn ? digest('plan'+planTurn) : null,
        outcome:r.outcome,
        pause_state_sha256:config.stateDigest(r),
        pause:r.status==='paused' ? {save:r.latest_save,turn:r.turn,instance_id:r.instance_id,
          seq:r.seq,hash:r.seq?digest(String(r.seq)):''} : null,
        decisions:{format:'v1',seq:r.seq,hash:r.seq?digest(String(r.seq)):'',pending:0}};
    },
    async execute(input) {
      const {token,task,segment:s,onSession,onTool} = input;
      assert(tokens.has(digest(token)));
      const r = current;
      const i = ++segmentCount;
      onSession('native-session-'+i);
      let request = 0;
      const rid = ()=>s.runId+'-'+ ++request;
      async function emit(name,fields={}) {
        onTool(name,'started');
        onTool(name,'completed',{ok:true,...fields});
        await new Promise(resolve=>setImmediate(resolve));
      }
      await emit('server_info',{access:'player',player_view:1,turn_records:1});
      r.held = true;
      await emit('claim',{client:s.runId,lease:'secret-lease-'+i});
      const identity = ()=>({id:r.id,turn:r.turn,game_pid:r.game_pid,instance_id:r.instance_id});
      const save = () => {
        r.latest_save='T'+String(r.turn).padStart(4,'0')+'.SAV';
        return {ok:true,verified:true,...identity(),latest_save:r.latest_save};
      };
      const state = ()=>emit('state',{turn:r.turn,game_pid:r.game_pid,in_game:true,player_view:1,tiles:[],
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
        await emit('get_context',{compact:true,...identity(),status:'active',notes:r.marker});
        await emit('read_record',{notes:r.marker,truncated:false});
        if (task.planTurn) await emit('read_record',{strategy:'plan'+task.planTurn,truncated:false});
        await emit('dialog',{in_game:true,dialog:null,city_window:null,tax_window:null});
      }
      await state();
      const plan = async () => {
        const id = rid();
        await emit('write_strategy',{request_id:id,plan_id:id,turn:r.turn,record_seq:++r.seq,steps_count:1});
        return id;
      };
      while (r.turn<s.limit && !r.stopping) {
        const plan_id = await plan();
        if (r.stopping) break;
        r.turn++;
        await emit('end-turn',{plan_id,step:1,turn_before:r.turn-1,turn_after:r.turn,request_id:rid(),
          dispatched:true,turn_advanced:true,record_seq:++r.seq,checkpoint:save()});
        await state();
        if (config.afterTurn) await config.afterTurn(input);
      }
      if (s.finish==='change' && !r.stopping) {
        const plan_id = await plan();
        r.city = 'warrior';
        await emit('produce',{plan_id,step:1,turn_before:r.turn,turn_after:r.turn,request_id:rid(),dispatched:true,
          record_seq:++r.seq,action_applied:true});
        await state();
      }
      if (r.stopping) await emit('read_game',{stopping:true,rotating:r.rotating});
      r.marker = s.marker;
      await emit('write_notes',{request_id:rid()});
      const close = r.stopping ? !r.rotating : s.finish!=='handoff';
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
      return {status:'completed'};
    }};
  return {config,calls,tasks};
}

test('rotate live, pause after change, resume, switch to B, then reload A without advancing',async t=>{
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
  const last = await runTask(resume);
  assert.equal(last.status,'paused',last.reason);
  assert.equal(last.turn,6);
  assert.equal(last.sequence,second.sequence);
  assert.equal(last.id,first.id);
  assert.equal(last.title,first.title);
  assert.equal(calls.filter(op=>op==='grant').length,5);
  for (const file of ['task.json','archive.jsonl','events.jsonl'])
    assert.doesNotMatch(readFileSync(join(config.dir,'A',file),'utf8'),/secret-lease|native-session/);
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
  config.execute = async input=>execute({...input,onTool(name,phase,value){
    if (name==='state' && !complete) throw Error('process exited');
    input.onTool(name,phase,value);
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
    assert.equal(found.bootstrap,true);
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

test('a command without its completion never qualifies as a verified pause',async t=>{
  const {config} = simulated(t);
  const execute = config.execute;
  config.execute = async input=>execute({...input,onTool(name,phase,value) {
    if (name==='write_strategy' && phase==='completed') return;
    input.onTool(name,phase,value);
  }});
  const task = await runTask(config);
  assert.equal(task.status,'recovery_required');
  assert.equal(task.reason,'overlapping_writes');
  assert.equal(task.segments.length,1);
});

test('a pause archive must match the decision head as well as the turn',async t=>{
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
  config.execute = async input=>execute({...input,onTool(name,...args){
    input.onTool(name==='produce'?'activate':name,...args);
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
  config.execute = async input=>execute({...input,onTool(name,phase,value) {
    input.onTool(name,phase,name==='state' && value ? {...value,city:'different'} : value);
  }});
  const task = await runTask({...config,op:'resume',changeAt:undefined});
  assert.equal(task.status,'recovery_required');
  assert.equal(task.reason,'state_mismatch');
  assert.equal(task.segments.at(-1).sequence,paused.sequence);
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
  late.onTool('start_game','completed',{ok:true,id:'not-authorized'});
  assert.equal(readFileSync(file,'utf8'),before);
  assert.equal(calls.filter(op=>op==='grant').length,1);
  assert.equal(calls.filter(op=>op==='revoke').length,1);
});

test('a lost close response requires the same observed board at the new P save',async t=>{
  const {config,calls} = simulated(t);
  const execute = config.execute;
  config.execute = async input=>execute({...input,onTool(name,phase,value) {
    if (name==='close_game' && phase==='completed') throw Error('lost close reply');
    input.onTool(name,phase,value);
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
