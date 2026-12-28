import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { digest, observeSegment, windowBinding } from '../cli/lifecycle-evidence.mjs';

const clear={dialog_id:null,dialog:null,city_window:null,tax_window:null};
const notice=n=>({...clear,dialog_id:'7-'+n,dialog:{via:'game',kind:'controls',title:'private notice',
  options:[{index:0,text:'OK'}]}});
const pre=(error='timeout')=>({ok:false,verified:false,pending:true,turn:2,
  error,stage:'pre_save',save_dispatched:false});

// Run the trusted observer directly. No real transport or disk archive here.
function simulated(recordMode='managed') {
  const id='game', instance_id='f'.repeat(32), game_pid=7, runId='only', lease='held';
  const identity={id,instance_id,game_pid};
  const events=[],archives=[];
  const audit=observeSegment({task:{segments:[{}],sequence:0,recordMode},
    segment:{mode:'new',start:1,limit:3,runId},stateDigest:()=>digest('board'),
    event:r=>events.push(r),archive:r=>archives.push(r),fail:code=>{throw Error(code);}});
  const start=(name,payload)=>audit.onTool(name,'started',payload);
  const finish=(name,fields)=>audit.onTool(name,'completed',{ok:true,...fields});
  function emit(name,fields,payload){start(name,payload);finish(name,fields);}
  const save=turn=>({...identity,turn,latest_save:'T000'+turn+'.SAV',verified:true,ok:true});
  const board=(turn,human_turn)=>emit('state',{...identity,...clear,turn,in_game:true,human_turn,
    player_view:1,tiles:[],units:[],cities:[],civ:{}});
  audit.onSession('session');
  emit('server_info',{access:'player',player_view:1,protocol:6,execution_records:2,lifecycle_receipts:1,
    game_reports:2,lease_timing:1,turn_progress:1,action_paths:1,record_mode:recordMode});
  emit('claim',{client:runId,lease});
  const request_id=randomUUID();
  emit('start_game',{...identity,request_id,turn:1,player_view:1,checkpoint:save(1),receipt_source:'wire'},
    {request_id,digest:digest('start'),intent_sha256:digest(request_id)});
  board(1,true);
  function read(serial,{human=true,gate={},panel={}}={}) {
    emit('dialog',{...identity,turn:2,in_game:true,...(serial?notice(serial):clear),
      checkpoint_pending:true,window_actions:serial?['respond']:[],...panel});
    if(!serial)board(2,human);
    emit('read_game',{...identity,turn:2,source:'mcp',holder:runId,connected:true,inGame:true,
      busy:false,recovery_required:false,pending_dialog:false,...gate});
  }
  function act(serial,successor,checkpoint,patch={}) {
    const name=serial?'respond':'end-turn', turn=serial?2:1, request_id=randomUUID();
    const parameters=serial?{dialog_id:'7-'+serial,option:0}:{};
    const registration={id,instance_id,turn,action:name,parameters,action_request_id:request_id};
    if(recordMode==='managed'){
      assert.ok(audit.mayRegister(registration),'unsafe registration');
      audit.registered(registration);
    }
    const binding=windowBinding(name,{...parameters,id,instance_id,turn,lease,request_id});
    emit(name,{session_id:id,instance_id,game_pid,request_id,turn_before:turn,turn_after:2,
      turn_advanced:!serial,action_applied:true,acknowledgement:false,effect:'applied',
      requires_response:!!successor,recovery_required:false,dispatched:true,
      ...(successor?notice(successor):clear),record_seq:audit.progress().sequence+(serial?2:3),
      checkpoint,...patch},binding);
    return request_id;
  }
  function settle(override={},result={}) {
    const request_id=randomUUID();
    emit('settle_checkpoint',{...save(2),request_id,recovery_required:false,...result},
      windowBinding('settle_checkpoint',{id,instance_id,turn:2,lease,request_id,...override}));
  }
  return {audit,events,archives,read,act,settle,start,save};
}

for(const mode of ['generic','managed']){
  test(mode+' arrival survives a confirmed reply, pre-save read failure and later report',()=>{
    for(const error of ['timeout','not_your_turn','modal_open']){
      const {audit,events,archives,read,act,save}=simulated(mode);
      const arrival=act(null,3,pre('modal_open'));
      read(3);
      const reply=act(3,null,pre(error));
      const evidence=archives.at(-1).pending_save;
      assert.equal(evidence.arrival,arrival);
      assert.equal(evidence.request_id,reply);
      assert.equal(evidence.error,error);
      assert.equal(audit.progress().turn,1);
      read(4);
      read(4);
      act(4,null,save(2));
      assert.equal(audit.progress().turn,2);
      assert.equal(events.filter(r=>r.saved_turn===2).length,1);
      assert.equal(events.filter(r=>r.name==='end-turn' && r.dispatched).length,1);
      assert.doesNotMatch(JSON.stringify(events),/private notice|dialog_id/);
    }
  });
  test(mode+' late report disappears, only one save after a fresh owned human board',()=>{
    const {audit,events,read,act,settle}=simulated(mode);
    act(null,null,pre());
    read(4);
    read(null,{human:false});
    read(null);
    settle();
    assert.equal(audit.progress().turn,2);
    assert.equal(events.filter(r=>r.name==='settle_checkpoint' && r.saved_turn===2).length,1);
    assert.throws(()=>settle(),/unsafe_checkpoint/);
  });
}

test('timeout alone cannot establish a turn, retry a save or resend an action',()=>{
  for(const checkpoint of [{...pre(),save_dispatched:true},{...pre(),stage:'save'},
      {...pre(),stage:undefined,save_dispatched:undefined},{...pre(),turn:3},pre('wrong_game'),
      {...pre(),latest_save:'T0002.SAV'}, {...pre(),verified:true}]){
    const {act}=simulated();
    assert.throws(()=>act(null,null,checkpoint),/unverified_checkpoint/);
  }
  for(const patch of [{turn_advanced:false},{effect:'unknown'},{acknowledgement:true},{record_seq:4},
      {requires_response:true},{recovery_required:true}]){
    assert.throws(()=>simulated().act(null,null,pre(),patch),/unverified_checkpoint/);
  }
  const {act,read,settle,audit,start}=simulated();
  act(null,5,pre('modal_open'));
  read(5);
  act(5,null,pre());
  assert.throws(()=>read(5),/unverified_window_change/);
  assert.throws(()=>read(4),/unverified_window_change/);
  assert.throws(()=>read(6,{panel:{window_actions:[]}}),/unverified_window_change/);
  assert.throws(()=>read(6,{panel:{checkpoint_pending:false}}),/unverified_checkpoint/);
  read(6,{gate:{holder:'other'}});
  assert.equal(audit.mayRegister({turn:2,action:'respond',parameters:{dialog_id:'7-6'}}),false);
  read(6);
  assert.equal(audit.mayRegister({turn:2,action:'move'}),false);
  assert.throws(()=>start('end-turn'),/unsettled_checkpoint/);
  assert.throws(()=>settle(),/unsafe_checkpoint/);
  for(const view of [{human:false},{gate:{holder:'other'}},{gate:{rotating:true}},{gate:{busy:true}}]){
    read(null,view);
    assert.throws(()=>settle(),/unsafe_checkpoint/);
  }
  read(null);
  assert.throws(()=>settle({lease:'other'}),/unsafe_checkpoint/);
  assert.throws(()=>settle({turn:3}),/unsafe_checkpoint/);
  assert.throws(()=>settle({}, {verified:false}),/unverified_checkpoint/);
  assert.equal(audit.progress().turn,1);
});

for(const mode of ['generic','managed']){
  test(mode+' verifies an unchanged labor refusal against this request before resync',()=>{
    function visit(patch={},bind={}) {
      const {audit,archives}=simulated(mode);
      const id='game', instance_id='f'.repeat(32), request_id=randomUUID();
      const parameters={city:22,x:78,y:96,assignment:'entertain'};
      if(mode==='managed') audit.registered({id,instance_id,turn:1,action:'labor',parameters,action_request_id:request_id});
      audit.onTool('labor','started',windowBinding('labor',{...parameters,id,instance_id,turn:1,lease:'held',request_id,...bind}));
      const p={v:2,game_pid:7,turn:1,...parameters,stage:'point',input:'none',closed:true};
      audit.onTool('labor','completed',{...clear,session_id:id,instance_id,game_pid:7,request_id,turn_before:1,
        turn_after:1,turn_advanced:false,record_seq:2,raw_ok:false,ok:false,action_path:'game_resources',error:'labor_blocked',raw_error:'game_fault',
        dispatched:false,effect:'blocked',acknowledgement:false,requires_response:false,recovery_required:false,
        action_applied:false,pending_action:null,labor_attempt:p,labor_verified:true,...patch});
      const {city,...labor}=p;
      assert.deepEqual(archives.at(-1).refusal.labor,labor);
      assert.equal(archives.at(-1).refusal.request_id,request_id);
      assert.equal(!!archives.at(-1).refusal.action_digest,mode==='managed');
    }
    visit();
    for(const patch of [{record_seq:3},{dialog_id:'7-22'},{labor_verified:undefined},{recovery_required:true},
      {action_applied:null},{raw_error:null},{turn_after:2},{request_id:'wrong'},{labor_attempt:{input:'none'}}])
      assert.throws(()=>visit(patch),/unverified_labor_refusal/);
    for(const bind of [{city:21},{lease:'other'},{assignment:'work'},{turn:2}])
      assert.throws(()=>visit({},bind),/unverified_labor_refusal/);
  });
}
