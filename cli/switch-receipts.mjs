// Trusted side of start/resume/close. Every artifact is created once. Neither
// a local intent nor an absent response is permission to submit another POST.
import { createHash } from 'node:crypto';
import { closeSync, fsyncSync, lstatSync, openSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';

const commands = new Set(['start_game','resume_game','close_game']);
export const isSwitch = name => commands.has(name);
const losses = new Set(['player_transport','player_timeout']);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const canonical = value => JSON.stringify(value, (_,v) =>
  v && typeof v==='object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])) : v);
const hash = value => sha(canonical(value));
const line = value => JSON.stringify(value)+'\n';
const now = () => new Date().toISOString();
const validTime = time => typeof time==='string' && Number.isFinite(Date.parse(time)) &&
  new Date(time).toISOString()===time;
const uuid = value => typeof value==='string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const checksum = value => typeof value==='string' && /^[0-9a-f]{64}$/.test(value);
const positive = value => Number.isSafeInteger(value) && value>0;
const gameId = value => typeof value==='string' && /^[a-zA-Z0-9_-]{1,96}$/.test(value);
const instance = value => typeof value==='string' && /^[a-f0-9]{32}$/.test(value);
const pick = (value,keys) => Object.fromEntries(keys.split(' ').map(k=>[k,value[k]]));
const prefix = (s,name) => 'switch-'+s.segment+'-'+name;
function check(ok,code='invalid_switch_receipt') {
  if (!ok) throw Object.assign(Error(code),{lifecycle:code});
}

function bytes(path) {
  const stat=lstatSync(path);
  check(stat.isFile() && stat.nlink===1,'invalid_switch_file');
  return readFileSync(path);
}
function json(path) {
  const raw=bytes(path);
  const value=JSON.parse(raw);
  check(raw.equals(Buffer.from(line(value))),'invalid_switch_file');
  return value;
}
function rows(folder,stream) {
  const text=bytes(join(folder,stream+'.jsonl')).toString('utf8');
  check(text.endsWith('\n'),'incomplete_switch_stream');
  return text.slice(0,-1).split('\n').map(x=>JSON.parse(x));
}
function persist(folder,name,record) {
  const data=line(record);
  writeFileSync(join(folder,name),data,{mode:0o600,flag:'wx',flush:true});
  const fd=openSync(folder,'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
  return sha(data);
}

function priorPause(archives,s) {
  const matches=archives.filter(r=>r.segment===s.segment && r.phase==='preflight');
  const [r]=matches;
  check(matches.length===1 && r.runId===s.runId && r.ok===true && r.status==='paused' &&
    gameId(r.id) && instance(r.instance_id) && r.turn===s.start && checksum(r.save_sha256) &&
    typeof r.version==='string' && /^[a-zA-Z0-9_-]{1,120}$/.test(r.version) &&
    r.pause?.save===r.latest_save && r.pause.instance_id===r.instance_id && r.pause.turn===r.turn &&
    r.sequence===r.executions?.seq && r.pause.seq===r.sequence && r.pause.hash===r.executions.hash &&
    (r.sequence===0 ? r.executions.hash==='' : positive(r.sequence) && checksum(r.executions.hash)),
    'missing_switch_pause');
  return {...pick(r,'id instance_id turn version latest_save save_sha256 sequence'),hash:r.executions.hash};
}

function binding(manifest,task,s,command) {
  const player=JSON.parse(manifest);
  check(player.task_id===task.task_id && player.architecture==='agent-v1' &&
    player.settings?.recordMode===task.recordMode && ['generic','managed'].includes(task.recordMode) &&
    task.title===task.task_id && s.recordMode===task.recordMode && positive(s.segment) &&
    s.segment<=task.segments.length && positive(s.generation) && uuid(s.grant_request_id) &&
    checksum(s.session_sha256) && checksum(s.lease_sha256),'invalid_switch_binding');
  const attempt=task.segments.slice(0,s.segment).filter(r=>Object.hasOwn(r,'continuedFrom')).length;
  const common={v:1,task_id:task.task_id,record_mode:task.recordMode,attempt,
    ...pick(s,'segment runId invocation generation grant_request_id session_sha256 lease_sha256'),
    manifest_sha256:sha(manifest),command};
  return {common,spec:player.settings.spec};
}

// Recreate the exact wire fingerprint from immutable, public game facts.
// The manifest digest binds the host, configuration and task without copying
// credentials, the game specification, or any private decisions.
function intent({folder,task,segment:s},command,request_id,time,archives,observed) {
  const {common,spec}=binding(bytes(join(folder,'player.json')),task,s,command);
  check(uuid(request_id) && request_id!==s.grant_request_id && request_id!==s.revoke_request_id &&
    validTime(time) && time>=s.started && (!s.ended || time<=s.ended),'invalid_switch_request');
  let before,payload;
  if (command==='start_game') {
    check(s.mode==='new' && s.segment===1 && s.start===1 && spec && typeof spec==='object');
    before={spec_sha256:hash(spec)};
    payload={spec,title:task.title};
  } else if (command==='resume_game') {
    check(s.mode==='paused');
    before=priorPause(archives??rows(folder,'archive'),s);
    payload={id:before.id};
  } else {
    check(command==='close_game' && observed && gameId(observed.id) && instance(observed.instance_id) &&
      positive(observed.turn) && positive(observed.game_pid) && checksum(observed.state_sha256) &&
      checksum(observed.continuity_sha256) && Number.isSafeInteger(observed.sequence) && observed.sequence>=0,
      'missing_switch_observation');
    before=pick(observed,'id instance_id game_pid turn sequence state_sha256 continuity_sha256');
    payload={...pick(before,'id instance_id turn'),status:'paused'};
  }
  return {...common,request_id,digest:hash(['mcp',command,payload]),before,time};
}

function resultFields(command,event) {
  const fields=command==='start_game' ? 'year player_view saved_turn latest_save' :
    command==='resume_game' ? 'year player_view record_seq loaded attached pause_verified' :
    'active saved exited restored unlocked latest_save pause_verified record_seq files_verified';
  return pick(event,'ok request_id id instance_id game_pid turn recovery_required '+fields);
}
function verifyResult(request,event) {
  const {before,command}=request;
  check(event.ok===true && event.request_id===request.request_id && gameId(event.id) &&
    event.recovery_required===false && instance(event.instance_id) && positive(event.game_pid) &&
    positive(event.turn),'switch_result_mismatch');
  if (command==='close_game') {
    check(event.turn===before.turn && event.id===before.id && event.instance_id===before.instance_id &&
      event.game_pid===before.game_pid && event.active===false && event.saved===true && event.exited===true &&
      event.restored===true && event.unlocked===true && event.files_verified===true &&
      event.pause_verified===true && event.record_seq===before.sequence &&
      typeof event.latest_save==='string' && /^(T\d{4}|P\d{4}(?:-[a-f0-9]{8})?)\.SAV$/.test(event.latest_save) &&
      Number(event.latest_save.slice(1,5))===event.turn,'switch_close_mismatch');
  } else {
    check(Number.isSafeInteger(event.year) && event.player_view===1);
    if (command==='start_game') {
      check(event.turn===1 && event.saved_turn===1 && event.latest_save==='T0001.SAV','switch_start_mismatch');
    } else {
      check(event.turn===before.turn && event.id===before.id && event.instance_id!==before.instance_id &&
        event.loaded===before.latest_save && event.pause_verified===true && event.attached===false &&
        event.record_seq===before.sequence,'switch_resume_mismatch');
    }
  }
  return hash(resultFields(command,event));
}

// Project only the fields used by the lifecycle auditor. Even a management
// response cannot inject an opaque host payload into the player's transcript.
function projection(request,r) {
  check(r && !r.warning && !r.warnings && !r.files?.warning && !r.files?.note &&
    (!Object.hasOwn(r,'session_id') || r.session_id===r.id));
  const result=resultFields(request.command,r);
  if (request.command==='start_game') {
    const cp=r.checkpoint;
    check(cp?.ok===true && cp.verified===true && cp.id===r.id && cp.instance_id===r.instance_id &&
      cp.turn===r.turn && !cp.pending);
    delete result.saved_turn;
    delete result.latest_save;
    result.checkpoint=pick(cp,'ok verified id instance_id turn latest_save');
  } else if (request.command==='close_game') {
    delete result.files_verified;
    result.files={verified:r.files?.verified};
    result.session_id=r.id;
  }
  const result_sha256=verifyResult(request,{...result,saved_turn:result.checkpoint?.turn,
    latest_save:result.checkpoint?.latest_save??result.latest_save,files_verified:result.files?.verified});
  return {result,result_sha256};
}

async function query(control,request) {
  let timer,res;
  const deadline=new Promise(resolve=>{timer=setTimeout(resolve,30_000);});
  try {
    res=await Promise.race([deadline,control({op:'receipt',
      ...pick(request,'task_id generation grant_request_id'),action_request_id:request.request_id})]);
  } catch { /* No diagnostic bodies, no retry. */ }
  finally {clearTimeout(timer);}
  if (!res || res.ok!==true) return {
    outcome:['receipt_conflict','wrong_generation'].includes(res?.error)?'conflict':'unknown',
    live:false,game_status:'unknown'
  };
  if (res.receipt_version!==1 || !['confirmed','failed','unknown','conflict'].includes(res.outcome) ||
      typeof res.live!=='boolean' || !['active','paused','ended','unknown'].includes(res.game_status) ||
      !['task_id','generation','grant_request_id','record_mode','request_id','command','digest'].every(k=>res[k]===request[k]))
    return {outcome:'conflict',live:false,game_status:'unknown'};
  const view=pick(res,'outcome live game_status');
  if (res.outcome!=='confirmed') return {...view,live:false};
  try {
    const verified=projection(request,res.result);
    return {...view,...verified};
  } catch {
    return {outcome:'conflict',live:false,game_status:'unknown'};
  }
}

const expectedStatus = command => command==='close_game'?'paused':'active';

export function createSwitches(context) {
  const {folder,segment:s,control,signal}=context;
  const seen=new Set();
  return Object.freeze({
    prepare(command,args,session) {
      const {request_id,lease,...payload}=args;
      check(isSwitch(command) && !signal?.aborted && !seen.has(command) && !seen.has(request_id) &&
        typeof session==='string' && sha(session)===s.session_sha256 &&
        typeof lease==='string' && sha(lease)===s.lease_sha256,'invalid_switch_scope');
      seen.add(command);
      seen.add(request_id);
      const request=intent(context,command,request_id,now(),undefined,s.observed);
      check(request.digest===hash(['mcp',command,payload]),'switch_parameter_mismatch');
      const base=prefix(s,command);
      const intent_sha256=persist(folder,base+'.json',request);
      const started=Object.freeze({request_id,digest:request.digest,intent_sha256});
      const validate=()=>{
        check(!signal?.aborted && request.session_sha256===s.session_sha256 &&
          request.lease_sha256===s.lease_sha256 && request.generation===s.generation &&
          request.grant_request_id===s.grant_request_id && context.task.segments.at(-1)===s &&
          sha(bytes(join(folder,base+'.json')))===intent_sha256,'changed_switch_scope');
      };
      return {started,validate,async lookup(transport_error) {
        check(losses.has(transport_error) && !signal?.aborted,'invalid_switch_lookup');
        const loss_sha256=persist(folder,base+'-loss.json',
          {v:1,intent_sha256,request_id,transport_error,time:now()});
        const {result,result_sha256=null,...evidence}=await query(control,request);
        const lookup_sha256=persist(folder,base+'-lookup.json',
          {v:1,loss_sha256,request_id,...evidence,result_sha256,time:now()});
        check(evidence.outcome==='confirmed','receipt_'+evidence.outcome);
        validate();
        check(evidence.live && evidence.game_status===expectedStatus(command) &&
          !lstatSync(join(folder,'request.json'),{throwIfNoEntry:false}),
          'receipt_not_live');
        return {...result,receipt_source:'lookup',transport_error,lookup_sha256};
      }};
    }
  });
}

function readIntent(context,command,archives) {
  const {folder,segment:s}=context;
  const file=join(folder,prefix(s,command)+'.json');
  const record=json(file);
  const expected=intent(context,command,record.request_id,record.time,archives,s.observed??s);
  check(same(record,expected),'switch_intent_mismatch');
  return {request:record,intent_sha256:sha(line(record))};
}

function verifyLookup(folder,base,intent_sha256,result_sha256,start,end) {
  const {request_id,name,transport_error}=end;
  const loss=json(join(folder,base+'-loss.json'));
  const proof=json(join(folder,base+'-lookup.json'));
  check(losses.has(transport_error) && validTime(loss.time) && validTime(proof.time) &&
    start.time<=loss.time && loss.time<=proof.time && proof.time<=end.time &&
    same(loss,{v:1,intent_sha256,request_id,transport_error,time:loss.time}) &&
    same(proof,{v:1,loss_sha256:sha(line(loss)),request_id,outcome:'confirmed',live:true,
      game_status:expectedStatus(name),result_sha256,time:proof.time}) &&
    end.lookup_sha256===sha(line(proof)),'switch_lookup_mismatch');
}

// Audit each logical write once, including evidence inherited from the parent.
// A scoped check can verify e.g. a protection segment without certifying an
// earlier interrupted launch that has no completion record.
export function verifySwitches(folder,task,events,{segment}={}) {
  check(lstatSync(folder).isDirectory() && task.segments.length &&
    (segment===undefined || positive(segment) && segment<=task.segments.length),'invalid_switch_scope');
  const expected=new Set(),ids=new Set();
  let lookups=0,archives;
  for (const [i,s] of task.segments.entries()) {
    check(s.segment===i+1);
    if (segment!==undefined && s.segment!==segment) continue;
    const cmd=s.mode==='new'?['start_game']:s.mode==='paused'?['resume_game']:[];
    if (s.closed) cmd.push('close_game');
    check(['verified','interrupted'].includes(s.status) && ['new','paused','active'].includes(s.mode),
      'unverified_switch_segment');
    const stream=events.filter(e=>e.segment===s.segment);
    if (s.hostEventsHash) check(s.hostEventsHash===sha(stream.map(line).join('')),'switch_events_mismatch');
    const actions=stream.filter(e=>isSwitch(e.name));
    check(actions.length===2*cmd.length,'missing_switch_event');
    for (const [j,command] of cmd.entries()) {
      const start=actions[2*j],end=actions[2*j+1];
      const base=prefix(s,command);
      if (command==='resume_game') archives??=rows(folder,'archive');
      const {request,intent_sha256}=readIntent({task,folder,segment:s},command,archives);
      check(!ids.has(request.request_id) && start.name===command && end.name===command &&
        stream[stream.indexOf(start)+1]===end && start.phase==='started' && end.phase==='completed' &&
        start.runId===s.runId && end.runId===s.runId && start.request_id===request.request_id &&
        start.intent_sha256===intent_sha256 && start.digest===request.digest &&
        end.id===s.id && end.game_pid===s.game_pid && end.instance_id===s.instance_id &&
        validTime(start.time) && validTime(end.time) && request.time<=start.time &&
        start.time<=end.time && end.time<=s.ended,'switch_event_mismatch');
      ids.add(request.request_id);
      expected.add(base+'.json');
      const result_sha256=verifyResult(request,end);
      if (command==='close_game') {
        const state=stream.slice(0,stream.indexOf(start)).findLast(e=>e.name==='state' && e.phase==='completed');
        check(state?.ok===true && state.state_sha256===request.before.state_sha256 &&
          state.continuity_sha256===request.before.continuity_sha256 && state.turn===request.before.turn &&
          state.game_pid===request.before.game_pid && state.instance_id===request.before.instance_id &&
          s.sequence===end.record_seq && s.latest_save===end.latest_save,'switch_close_mismatch');
      }
      if (end.receipt_source==='lookup') {
        verifyLookup(folder,base,intent_sha256,result_sha256,start,end);
        lookups++;
        expected.add(base+'-loss.json');
        expected.add(base+'-lookup.json');
      } else {
        check(end.receipt_source==='wire' && !Object.hasOwn(end,'transport_error') &&
          !Object.hasOwn(end,'lookup_sha256'),'invalid_switch_source');
      }
    }
  }
  const scope=segment===undefined?'switch-':'switch-'+segment+'-';
  const files=readdirSync(folder).filter(name=>name.startsWith(scope));
  check(files.length===expected.size && files.every(name=>expected.has(name)),'unexpected_switch_evidence');
  return {writes:ids.size,lookups};
}

// A fresh process never gets the live callback or the player's credentials.
// This function does not acquire a lock, append files, or reconcile the task.
export async function inspectReceipt({folder,task,control}) {
  const s=task.segments.at(-1);
  check(s && s.segment===task.segments.length && lstatSync(folder).isDirectory(),'no_switch_intent');
  const events=rows(folder,'events').filter(e=>e.segment===s.segment && isSwitch(e.name) && e.phase==='started');
  const starts=Array.from(commands).filter(c=>lstatSync(join(folder,prefix(s,c)+'.json'),{throwIfNoEntry:false}));
  const command=starts.at(-1);
  check(command && events.length===starts.length && starts.every((name,index)=>events[index].name===name),
    'no_switch_intent');
  const {request,intent_sha256}=readIntent({folder,task,segment:s},command);
  const start=events.at(-1);
  check(start.runId===s.runId && start.request_id===request.request_id && start.digest===request.digest &&
    start.intent_sha256===intent_sha256 && validTime(start.time) && request.time<=start.time,
    'switch_event_mismatch');
  const {outcome,live,game_status,result}=await query(control,request);
  const ok=outcome==='confirmed';
  return {ok,command,request_id:request.request_id,segment:s.segment,outcome,live,game_status,
    ...(ok && {verified:pick(result,'id instance_id turn record_seq loaded'),
      latest_save:result.checkpoint?.latest_save??result.latest_save}),
    next_action:null,blocked:true,reason:ok?'inspection_only':'receipt_'+outcome};
}
