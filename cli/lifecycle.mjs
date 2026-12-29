// The supervisor owns control and sync. A segment has one player MCP session
// and can span any number of model calls. Only the transport supplies receipts.
import { appendFileSync, closeSync, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync,
  readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { actionDigest, digest, needsRunningGrant, observeSegment, revocationReceipt } from './lifecycle-evidence.mjs';
import { createSwitches } from './switch-receipts.mjs';

const realClock = {now:Date.now,setTimeout,clearTimeout};
const read = path => JSON.parse(readFileSync(path,'utf8'));

// Timing is deliberately outside the signed event/receipt streams. Each
// segment creates a new private file, never appending to an ancestor's copy.
// No ids, arguments, URLs, credentials or exception text are accepted.
const phases = new Set(['register','start_game','record','checkpoint','close_game',
  'final','handoff','preflight','evidence','interruption','failure']);
const stages = new Set(['startup','lock','read_base','fetch','unpack','apply','validate','write',
  'publish','readback','server_pack','retry_wait','receipt']);
const causes = new Set(['ArchiveTimeout','InterfaceProofError','ValueError','BadZipFile','EOFError',
  'TimeoutError','ConnectionError','ConnectionResetError','URLError','HTTPError','IncompleteRead',
  'OSError','FileNotFoundError','PermissionError','KeyError','JSONDecodeError','UnicodeDecodeError',
  'NodeTimeout','invalid_reply','transport','invalid_receipt','registration_unknown','registration_denied',
  'registration_authority_lost','registration_unconfirmed','registration_failed','hard_timeout',
  'sync_failed','unverified_interface','local_archive_failure','local_journal_failure','runtime_failed',
  'agent_timeout','agent_failed','unverified_agent_tools','rpc_disconnected','completion_unconfirmed',
  'bridge_timeout','bridge_closed','agent_cancelled','agent_stream_error','model_stop','invalid_decision']);
export const knownStage = key=>stages.has(key);
export const knownCause = key=>causes.has(key);
const number = value=>Number.isSafeInteger(value) && value>=0 ? value : undefined;
const elapsed = value=>Number.isFinite(value) && value>=0 ? Math.round(value*1000)/1000 : undefined;

export function syncTiming(folder,segment,now=()=>performance.now()) {
  const origin=now();
  let fd,n=0,firstFailure;
  try { fd=openSync(join(folder,'sync-timing-'+segment.segment+'.jsonl'),'wx',0o600); } catch {}
  function emit(row) {
    if (fd===undefined) return;
    try {
      if (!row.ok) firstFailure??={n:row.n,phase:row.phase,reason:row.reason,detail:row.detail,stage:row.stage};
      writeFileSync(fd,JSON.stringify({...row,firstFailure})+'\n');
    } catch { /* Diagnostics are not authorization or evidence. */ }
  }
  function begin(phase,turn,sequence) {
    const start=now(),toolsBefore=number(segment.agent?.tools);
    let trace;
    return {
      capture(value) { trace=value; },
      finish(reason,detail) {
        if (fd===undefined) return;
        try {
          const steps=Array.isArray(trace?.steps)?trace.steps.slice(0,256)
            .filter(t=>knownStage(t?.stage) && elapsed(t.elapsedMs)!==undefined)
            .map(t=>({stage:t.stage,elapsedMs:elapsed(t.elapsedMs)})):undefined;
          emit({n:++n,phase:phases.has(phase)?phase:'other',turn:number(turn),sequence:number(sequence),
            toolsBefore,startMs:elapsed(start-origin),elapsedMs:elapsed(now()-start),ok:!reason,
            reason:reason?(knownCause(reason)?reason:'other'):undefined,
            detail:knownCause(detail)?detail:undefined,stage:knownStage(trace?.stage)?trace.stage:undefined,
            budgetMs:number(trace?.budgetMs),pipeMs:elapsed(trace?.elapsedMs),steps});
        } catch {}
      },
      failed(fallback) { return knownCause(trace?.reason)?trace.reason:fallback; },
    };
  }
  return {
    begin,
    fail(reason,detail) {
      if (!firstFailure) begin(detail?'interruption':'failure',segment.interruption?.turn).finish(reason,detail);
    },
    close() {
      try { if (fd!==undefined) closeSync(fd); } catch {}
      fd=undefined;
    },
  };
}

function atomic(path, data) {
  const tmp = path + '.' + randomUUID();
  const fd = openSync(tmp,'wx',0o600);
  try {
    writeFileSync(fd, JSON.stringify(data,null,2)+'\n');
    fsyncSync(fd);
  } finally { closeSync(fd); }
  renameSync(tmp,path);
}
function checked(value,code) {
  if (!value) throw Object.assign(new Error(code),{lifecycle:code});
}
function location(dir, name, attempt) {
  checked(typeof name === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(name),'invalid_task_name');
  let root = join(dir,name);
  if (attempt!==undefined) {
    checked(Number.isSafeInteger(attempt) && attempt>0,'invalid_attempt');
    const family = join(dir,name+'.attempts');
    root = join(family,String(attempt));
    checked(lstatSync(family).isDirectory() && lstatSync(root).isDirectory(),'invalid_attempt_path');
  }
  return {root,file:join(root,'task.json'),lock:join(root,'runner.lock'),request:join(root,'request.json')};
}
function load({root,file}) {
  checked(lstatSync(root).isDirectory() && lstatSync(file).isFile(),'invalid_task_path');
  const task = read(file);
  checked(task.schema === 1 && ['managed','generic'].includes(task.recordMode) && task.task_id === task.title && /^civ2-[a-f0-9-]{36}$/.test(task.task_id),'invalid_task');
  return task;
}
function acquire(lock) {
  // A stale runner is not evidence of an idle game. Even after acquiring a
  // local lock the gateway and last committed game must agree before grant.
  if (existsSync(lock)) {
    const pid = read(lock).pid;
    checked(Number.isSafeInteger(pid) && pid>0,'invalid_lock');
    try { process.kill(pid,0); checked(false,'runner_active'); }
    catch (e) { if (e.code !== 'ESRCH') throw e; }
    unlinkSync(lock);
  }
  writeFileSync(lock, JSON.stringify({pid:process.pid}),{flag:'wx',mode:0o600});
}

async function command(control, task, op, args={}) {
  const result = await control({op,task_id:task.task_id,...(task.id && {id:task.id}),
    ...(op !== 'status' && {request_id:randomUUID()}),...args});
  checked(result?.ok === true && result.task_id === task.task_id &&
    Number.isSafeInteger(result.generation) && typeof result.granted==='boolean' &&
    typeof result.held==='boolean' && typeof result.busy==='boolean' &&
    typeof result.recovery_required==='boolean',op + '_rejected');
  return result;
}
// Only the original grant may be stopped or revoked. A status check alone is
// insufficient when two supervisors compete between inspection and grant.
const generationOf = grant => ({generation:grant.generation});
// A transport error can follow a committed revoke. Persist intent before
// dispatch so even a restarted supervisor cannot send a second write.
function revokeOnce(files,task,control,grant,id) {
  const segment = task.segments.at(-1);
  checked(!segment.revoke_request_id,'revoke_unconfirmed');
  segment.revoke_request_id = randomUUID();
  atomic(files.file,task);
  return command(control,{...task,id},'revoke',{...generationOf(grant),request_id:segment.revoke_request_id});
}
function verifyRemote(remote, expected, status) {
  if (status!=='absent') checked(remote.record_mode===expected.recordMode,'different_record_mode');
  checked(remote.status === status && !remote.held && !remote.busy && !remote.recovery_required,
    'remote_not_ready');
  if (status === 'absent') return;
  checked(remote.generation === expected.generation &&
    remote.grant_request_id===expected.grant_request_id &&
    remote.id === expected.id && remote.instance_id === expected.instance_id &&
    remote.turn === expected.turn && remote.title === expected.title && remote.created === expected.created &&
    remote.latest_save === expected.latest_save && (status !== 'active' || remote.game_pid === expected.game_pid),
    'remote_mismatch');
}

// Publish a complete request exactly once, even if two pause clients race.
// Only the matching stop receipt permits publishing the immutable segment copy.
function publish(path, request) {
  const tmp = path+'.'+randomUUID();
  writeFileSync(tmp,JSON.stringify(request)+'\n',{mode:0o600,flag:'wx',flush:true});
  try { linkSync(tmp,path); }
  catch (e) {
    if (e.code==='EEXIST') checked(false,'request_pending');
    throw e;
  } finally { unlinkSync(tmp); }
}
const requestPath = (folder,s) => join(folder,'request-'+s.segment+'.json');
const userStop = op => op==='pause' || op==='stop';
function requestFor(s,op,request_id) {
  const {invocation,segment,runId,generation,grant_request_id} = s;
  return {op,invocation,segment,runId,request_id,generation,grant_request_id};
}
function readRequest(path,s) {
  const info = lstatSync(path);
  checked(info.isFile() && info.size<=2048,'invalid_stop_request');
  const raw = readFileSync(path,'utf8'), request = JSON.parse(raw);
  checked(userStop(request?.op) && typeof request.request_id==='string' &&
    /^[a-f0-9-]{36}$/.test(request.request_id) && request.request_id!==s.grant_request_id &&
    request.request_id!==s.revoke_request_id && Number.isSafeInteger(s.segment) &&
    Number.isSafeInteger(s.generation) && s.grant_request_id && s.invocation && s.runId &&
    raw===JSON.stringify(requestFor(s,request.op,request.request_id))+'\n','invalid_stop_request');
  return {request,hash:digest(raw)};
}
function pending(files,s) {
  if (!lstatSync(files.request,{throwIfNoEntry:false})) return;
  return readRequest(files.request,s).request;
}

// Offline verification also covers old requests retained in descendant copies.
// A pending file is never consumed by a fresh invocation.
export function verifyStopRequests(folder,task) {
  const files = new Set(readdirSync(folder).filter(n=>n.startsWith('request-') || n.startsWith('request.json')));
  const seen = new Set();
  const last = task.segments.at(-1);
  if (last && ['verified','interrupted'].includes(last.status))
    checked(task.reason===last.reason,'stop_reason_mismatch');
  for (const s of task.segments) {
    if (!userStop(s.reason)) {
      checked(!Object.hasOwn(s,'stopRequest') && !Object.hasOwn(s,'stopRequestHash'),'unexpected_stop_request');
      if (s.status==='verified') {
        const expected = s.timed || (s.protect?'protected':s.finish==='change'?'changed':s.closed?'target':'turn_budget');
        checked(s.reason===expected && (s.reason!=='target' || s.turn===s.target) &&
          (!s.timed || s.timed==='deadline' || s.timed==='rotation'),'stop_reason_mismatch');
      }
      continue;
    }
    checked(s.status==='verified' && s.runtime==='completed' && s.closed && !s.protect && !s.timed &&
      (s.stopping || s.turn===s.limit) && s.revoked && s.revocation?.status==='paused' &&
      s.revocation.granted===false && s.revocation.generation===s.generation &&
      s.revocation.request_id===s.revoke_request_id && s.revocation.grant_request_id===s.grant_request_id &&
      digest(JSON.stringify(s.revocation))===s.revocationHash &&
      s.stopRequest?.op===s.reason && !seen.has(s.stopRequest.request_id) &&
      files.delete('request-'+s.segment+'.json'),'stop_request_mismatch');
    const {request,hash} = readRequest(requestPath(folder,s),s);
    checked(isDeepStrictEqual(request,s.stopRequest) && s.stopRequestHash===hash,
      'stop_request_mismatch');
    seen.add(request.request_id);
  }
  checked(files.size===0,'request_pending');
  return true;
}

export async function inspectTask({dir,name,control,op='status',attempt}) {
  const files = location(dir,name,attempt);
  const task = load(files);
  checked(['status','pause','stop'].includes(op),'invalid_operation');
  let remote = await command(control,task,'status');
  if (op !== 'status' && task.status === 'running') {
    const last = task.segments.at(-1);
    checked(remote.granted && last && last.grant_request_id===remote.grant_request_id &&
      last.generation===remote.generation,'unknown_generation');
    const fresh = load(files), current = fresh.segments.at(-1);
    checked(fresh.status==='running' && fresh.invocation===task.invocation &&
      current?.runId===last.runId && last.invocation===task.invocation && current.status==='running' &&
      !current.runtime && !current.revoke_request_id && !current.fence && !current.protect && !remote.recovery_required,
      'stop_unavailable');
    const request = requestFor(last,op,randomUUID());
    publish(files.request,request);
    remote = await command(control,task,'stop',{...generationOf(remote),request_id:request.request_id});
    checked(remote.request_id===request.request_id && remote.generation===request.generation &&
      remote.grant_request_id===request.grant_request_id && remote.stopping===true && remote.granted,
      'stop_unconfirmed');
    publish(requestPath(files.root,last),request);
    return {task,remote,requested:op};
  }
  return {task,remote,requested:pending(files,task.segments.at(-1))?.op??null};
}

function validate({target,budget,changeAt,timeMs,segmentMs,graceMs}) {
  const turn = t => Number.isSafeInteger(t) && t >= 1 && t <= 9999;
  const duration = t => Number.isSafeInteger(t) && t > 0 && t <= 2147483647;
  checked(turn(budget) && (target === undefined ? duration(timeMs) : turn(target)), 'invalid_goal');
  checked(changeAt===undefined || (turn(changeAt) && changeAt < target),'invalid_change_turn');
  checked((timeMs===undefined || duration(timeMs)) && duration(segmentMs) &&
    duration(graceMs) && segmentMs+graceMs <= 86370000,'invalid_timeout');
}

// Only the player can prove that its private history agrees with this exact
// archive. Keep policy, paths and validator diagnostics out of product logs.
async function verifyPlayer(task, verifyPrivate) {
  if (task.recordMode!=='managed') return;
  try {
    if (typeof verifyPrivate==='function' && await verifyPrivate(structuredClone(task))!==false) return;
  } catch { /* Report only the fixed failure code. */ }
  checked(false,'private_verification_failed');
}

// The player owns the independent goal, attempt lineage and private evidence.
// Always give it the original paused task, including after the working
// copy has acquired its own invocation, preflight receipt and grant request.
async function recheckContinuation(source, verifyContinuation) {
  try {
    const proof = await verifyContinuation(structuredClone(source));
    if (proof===true || proof?.ok===true) return;
  } catch { /* An exception could contain private decisions or credentials. */ }
  checked(false,'continuation_verification_failed');
}

function continuationPoint(files, task, name, op) {
  const s = task.segments.at(-1);
  if (op==='resume') {
    checked(task.status==='paused' && s?.status==='verified' && s.runtime==='completed' &&
      userStop(task.reason) && s.stopRequest?.op===task.reason &&
      !s.interruption && !s.fence && !s.failure && !s.timed && !s.interruptionSeal,'invalid_attempt');
  } else {
    checked(task.status==='interrupted' && task.pause_verified===true && s?.pause_verified===true &&
      s.status==='interrupted' && s.runtime==='interrupted' &&
      s.fence?.turn===task.turn && s.interruption?.failure===task.reason,'not_continuable');
  }
  checked(s && task.name===name && task.id && task.closed===true && !s.protect &&
    s.segment===task.segments.length && s.reason===task.reason &&
    s.revoked===true && s.revocation?.granted===false && s.revocation?.status==='paused' &&
    task.segments.every((r,i)=>r.segment===i+1 && !r.protect && ['verified','interrupted'].includes(r.status)) &&
    ['id','turn','generation','grant_request_id','instance_id','game_pid','sequence','latest_save',
     'invocation','state_sha256','continuity_sha256','target','budget','closed','recordMode']
      .every(k=>task[k]!=null && task[k]===s[k]),'not_continuable');
  verifyStopRequests(files.root,task);
  checked(task.target>task.turn && task.timeMs===undefined && task.deadline===undefined &&
    task.changeAt===undefined,'invalid_continuation_goal');
  const path = join(files.root,'archive.jsonl');
  checked(lstatSync(path).isFile(),'invalid_archive_log');
  const rows = readFileSync(path,'utf8').split('\n');
  checked(rows.pop()==='' && rows.length>0,'invalid_archive_log');
  const final = JSON.parse(rows.at(-1));
  checked(final.ok===true && final.phase==='final' && final.status==='paused' &&
    final.segment===s.segment && final.runId===s.runId && final.version===task.version &&
    final.pause_state_sha256===task.state_sha256 && /^[a-f0-9]{64}$/.test(final.save_sha256) &&
    final.pause?.instance_id===task.instance_id && final.pause.turn===task.turn &&
    final.pause.seq===task.sequence && final.pause.hash===task.hash && final.pause.save===task.latest_save,
    'invalid_continuation_archive');
  return final;
}

// Match the server's protection-only claim against the original Mac
// registration and the last verified public prefix. Never upgrade a failed
// player segment or use a page answer as evidence of an AI decision.
function protectionSource(files,task,last,known,remote) {
  const mark=remote.protection, origin=mark?.origin;
  const traced=last.protect ? task.segments.at(-2) : last;
  checked(remote.protection_only===true && task.recordMode==='managed' && mark && origin && traced &&
    traced.status==='unverified' && traced.revoked && mark.revoked===traced.revoke_request_id &&
    mark.generation===traced.generation && mark.grant===traced.grant_request_id &&
    origin.id===remote.id && origin.instance_id===remote.instance_id && origin.game_pid===remote.game_pid &&
    origin.turn===traced.observed?.turn && remote.turn===mark.turn &&
    (remote.turn===origin.turn || remote.turn===origin.turn+1) && remote.turn<=traced.limit &&
    typeof mark.reply==='string' && mark.reply && mark.reply!==origin.request &&
    (!mark.close || typeof mark.close==='string' && mark.close!==mark.reply && mark.close!==origin.request) &&
    known.id===origin.id && known.game_pid===origin.game_pid && known.instance_id===origin.instance_id &&
    Number.isSafeInteger(origin.seq) && origin.seq>=2 && traced.observed.sequence>=origin.seq &&
    Number.isSafeInteger(mark.seq) && mark.seq>=traced.observed.sequence+3 &&
    /^[0-9a-f]{64}$/.test(origin.hash) && /^[0-9a-f]{64}$/.test(mark.hash),'unverified_protection');
  const rows=name=>readFileSync(join(files.root,name+'.jsonl'),'utf8').trimEnd().split('\n')
    .map(line=>JSON.parse(line)).filter(r=>r.runId===traced.runId && r.segment===traced.segment);
  const reg=rows('registrations').filter(r=>r.action_request_id===origin.request);
  const events=rows('events').filter(r=>r.phase==='completed' && r.request_id===origin.request);
  const archives=rows('archive').filter(r=>r.verified_modal===origin.request);
  const a=archives[0], e=events[0], r=reg[0];
  checked(reg.length===1 && events.length===1 && archives.length===1 && r.id===origin.id &&
    r.instance_id===origin.instance_id && r.generation===traced.generation && r.turn===origin.turn &&
    r.action_digest===origin.action && r.action===e.name && e.session_id===origin.id &&
    e.instance_id===origin.instance_id && e.game_pid===origin.game_pid && e.pending_window_request===origin.request &&
    e.dispatched===true && e.effect==='unknown' && e.record_seq===origin.seq && e.turn_after===origin.turn &&
    a.id===origin.id && a.instance_id===origin.instance_id && a.ok===true && a.executions?.seq===origin.seq &&
    a.executions.hash===origin.hash && a.executions.pending===0,'unverified_protection_prefix');
  return mark;
}

// A later inspection can authorize a new segment, never rewrite a failed
// verdict. Inspect only the game bound by the gateway to the original task.
async function reconcile(files, task, control, sync, protect, verifyPrivate) {
  const last = task.segments.at(-1);
  checked(!protect || !last?.game_result,'terminal_notice');
  const pending = ['running','recovery_required'].includes(task.status);
  checked(last && (pending || (protect && task.status==='active')),'nothing_to_reconcile');
  const report = {op:protect?'protect':'reconcile',time:new Date().toISOString(),runId:last.runId,ok:false};
  try {
    let remote = await command(control,task,'status');
    checked(remote.record_mode===task.recordMode,'different_record_mode');
    const known = last.observed?.id ? last.observed : task;
    // The grant response may be lost before the generation reaches disk. A
    // persisted server request ID proves which attempt won that reservation.
    const matched = last.grant_request_id && last.grant_request_id===remote.grant_request_id;
    const generation = last.generation ?? (matched ? remote.generation : task.generation);
    const grant_request_id = last.generation || matched ? last.grant_request_id : task.grant_request_id;
    checked(generation && generation===remote.generation && grant_request_id &&
      remote.grant_request_id===grant_request_id,'unknown_generation');
    if (matched && remote.status==='new' && !known.id && !remote.id && !remote.busy && !remote.recovery_required) {
      if (remote.granted || remote.expires_at) remote = await revokeOnce(files,task,control,remote,remote.id);
      checked(!remote.granted && !remote.held && !remote.busy && remote.status==='new','grant_outstanding');
      Object.assign(report,{ok:true,generation,unstarted:true});
      return {generation,grant_request_id,status:'not_started',reason:'grant_reconciled'};
    }
    checked(remote.title===task.title && remote.id &&
      remote.created && (!task.created || task.created===remote.created) &&
      (!known.id || known.id===remote.id) && (!task.id || task.id===remote.id),'unknown_game');
    if (!protect && remote.status==='interrupted' && remote.exit) {
      const {id,turn,created,instance_id,game_pid,latest_save,exit} = remote;
      const identity={id,turn,created,instance_id,game_pid,latest_save,generation,grant_request_id,
        title:task.title,recordMode:task.recordMode};
      checked(known.instance_id===instance_id && known.game_pid===game_pid && remote.restored===true &&
        remote.progress_gap===true && !remote.granted && !remote.pending_request_id && exit?.request_id &&
        Number.isSafeInteger(exit.seq) && exit.seq>=Math.max(known.sequence??0,task.sequence) &&
        Math.abs(known.turn-turn)<=1,'unverified_exit');
      verifyRemote(remote,identity,'interrupted');
      const proof=await sync({id,title:task.title,turn,sequence:exit.seq,phase:'reconcile',exit,
        record_mode:task.recordMode,runId:last.runId});
      checked(proof.status==='interrupted' && proof.version && proof.id===id && proof.instance_id===instance_id &&
        proof.game_pid===game_pid && proof.created===created && proof.record_mode===task.recordMode &&
        proof.latest_save===latest_save && proof.turn===turn && proof.verified_exit===exit.request_id &&
        proof.executions?.format==='v2' && proof.executions.seq===exit.seq && proof.executions.hash===exit.hash,
        'unverified_exit_archive');
      const after=await command(control,task,'status');
      verifyRemote(after,identity,'interrupted');
      checked(!after.granted && after.restored===true && after.progress_gap===true &&
        after.game_pid===game_pid && isDeepStrictEqual(after.exit,exit),'unverified_exit');
      Object.assign(report,{ok:true,id,turn,generation,exit,archive:proof});
      if(last.game_result)checked(isDeepStrictEqual(last.game_result,proof.game_result),'changed_game_result');
      return {...identity,exit,status:'interrupted',reason:'process_exited',progress_gap:true,closed:true,
        ...(proof.game_result && {game_result:proof.game_result}),
        pause_verified:false,version:proof.version,hash:exit.hash,sequence:exit.seq,
        state_sha256:undefined,continuity_sha256:undefined,protection:undefined};
    }
    checked(protect || !remote.protection_only,'protection_only');
    const mark=remote.protection ? protectionSource(files,task,last,known,remote) : undefined;
    const external=protect && remote.status==='paused' && !!mark?.close;
    checked(remote.status==='active' || external || (!protect && ['paused','ended'].includes(remote.status)),'not_recoverable');
    checked(!mark || external===Boolean(mark.close),'unverified_protection');
    checked(!remote.busy && !remote.recovery_required,'remote_not_ready');
    if (remote.granted || remote.expires_at) {
      // Only the matching generation's own lease can be released by revoke.
      // Any independent desktop or admin holder must still prevent takeover.
      remote = await revokeOnce(files,task,control,remote,remote.id);
      checked(!remote.granted && remote.generation===generation,'revoke_unconfirmed');
    }
    checked(!remote.held && !remote.busy && !remote.recovery_required,'remote_not_ready');
    const {id,turn,game_pid,instance_id,created,status,latest_save} = remote;
    checked(id && Number.isSafeInteger(turn) && turn>0 && game_pid>0 && (latest_save || status==='ended') &&
      /^[a-f0-9]{32}$/.test(instance_id),'incomplete_remote');
    const identity = {recordMode:task.recordMode,id,turn,game_pid,instance_id,created,status,latest_save,title:task.title,generation,grant_request_id};
    const observed = known.instance_id===instance_id && known.turn===turn && known.game_pid===game_pid;
    const proof = await sync({id,title:task.title,turn,sequence:observed?known.sequence:0,
      record_mode:task.recordMode,phase:report.op,runId:last.runId,...(mark && {protection:mark})});
    const head = proof.executions;
    checked(!Object.hasOwn(proof,'decisions') && proof.id===id && proof.created===created && proof.status===status && proof.instance_id===instance_id &&
      proof.turn===turn && proof.latest_save===latest_save && proof.version && proof.record_mode===task.recordMode && head?.format==='v2' &&
      Number.isSafeInteger(head.seq) && head.seq>=task.sequence && head.pending===0 &&
      (head.seq===0 ? head.hash==='' : /^[a-f0-9]{64}$/.test(head.hash)),'unconfirmed_archive');
    if(mark) checked(proof.verified_protection===mark.reply && head.seq===mark.seq && head.hash===mark.hash &&
      (!external || (proof.pause?.instance_id===instance_id && proof.pause.save===latest_save &&
        proof.pause.turn===turn && proof.pause.seq===head.seq && proof.pause.hash===head.hash &&
        [proof.save_sha256,proof.pause_state_sha256,proof.pause_continuity_sha256].every(h=>/^[a-f0-9]{64}$/.test(h)))),
      'unverified_protection_archive');
    const initial = turn===1 && head.seq===0 && status==='active' && latest_save==='T0001.SAV';
    // A lost close reply can leave the last local observation pointing at a T
    // save. Only the exact paused player snapshot can attest a new P save.
    const pauseMatches = status==='paused' && proof.pause?.save===latest_save && proof.pause.turn===turn &&
      proof.pause.instance_id===instance_id && proof.pause.seq===head.seq && proof.pause.hash===head.hash &&
      proof.pause_state_sha256===known.state_sha256;
    const complete = observed && known.state_sha256 && known.continuity_sha256 &&
      known.sequence===head.seq && (known.latest_save===latest_save || (pauseMatches && latest_save.startsWith('P'))) &&
      (known!==task || task.hash===head.hash);
    if (status==='ended') {
      checked(['victory','defeat'].includes(remote.outcome) && remote.outcome===proof.outcome &&
        remote.restored===true,'outcome_unconfirmed');
      identity.outcome = remote.outcome;
      if (last.game_result || proof.game_result) {
        const f=last.game_result;
        checked(f && last.revoked===true && last.revoke_request_id && last.reason==='terminal_notice' &&
          isDeepStrictEqual(f,proof.game_result) && f.effect==='applied' && f.unresolved===0 &&
          f.outcome===remote.outcome && f.id===id && f.turn===turn && f.game_pid===game_pid &&
          f.instance_id===instance_id && f.hash===head.hash && f.sequence===head.seq &&
          last.raw_evidence?.seq===head.seq && last.raw_evidence.hash===head.hash,'outcome_unconfirmed');
        identity.game_result=f;
      }
    } else if (!protect) {
      checked(!last.game_result,'terminal_notice');
      checked(complete,'missing_observation');
      if (status==='paused') checked(pauseMatches,'pause_unconfirmed');
    }
    const after = await command(control,task,'status');
    verifyRemote(after,identity,status);
    if(mark) checked(after.protection_only===true && isDeepStrictEqual(after.protection,mark),'unverified_protection');
    checked(!after.granted && after.generation===generation,'grant_outstanding');
    if (status==='ended') checked(after.outcome===identity.outcome && after.restored===true,'outcome_unconfirmed');
    const evidence = {...identity,generation,hash:head.hash,sequence:head.seq,version:proof.version,
      state_sha256:complete?known.state_sha256:undefined,continuity_sha256:complete?known.continuity_sha256:undefined,
      closed:status==='paused' || status==='ended',stopping:false,
      ...(mark && {protection:mark}),
      reason:external?'protected':'reconciled'};
    if (!protect) await verifyPlayer({...task,...evidence},verifyPrivate);
    Object.assign(report,{ok:true,id,turn,version:proof.version,sequence:head.seq,generation,initial,
      baseline:Boolean(complete),outcome:identity.outcome,...(mark && {protection:mark})});
    if(external) {
      Object.assign(report,{administrative_pause:true,archive:proof});
      Object.assign(evidence,{state_sha256:proof.pause_state_sha256,continuity_sha256:proof.pause_continuity_sha256,
        pause_verified:true,administrative_pause:digest(JSON.stringify(report))});
    }
    return evidence;
  } catch (e) {
    report.error = e.lifecycle || 'inspection_failed';
    throw e;
  } finally {
    appendFileSync(join(files.root,'recovery.jsonl'),JSON.stringify(report)+'\n',{mode:0o600,flush:true});
  }
}

// Time limits use a soft gate stop followed by a separate hard cancellation.
// The next executor cannot start before release, archive and revoke all agree.
export async function runTask({dir,name,op,target,timeMs,budget,changeAt,segmentMs,graceMs,attempt,verifyContinuation,
    control,sync,execute,stateDigest,recordMode,verifyPrivate,yieldOnHandoff=false,singleSession=false,progress=()=>{},clock=realClock}) {
  checked(typeof singleSession==='boolean' && (!singleSession || (op==='new' && target!==undefined &&
    timeMs===undefined && changeAt===undefined && (budget??9999)>=target-1)), 'invalid_single_session');
  const continuing = attempt!==undefined;
  checked(continuing ? op==='continue-interrupted' || op==='resume' : op!=='continue-interrupted','invalid_attempt');
  const files = location(dir,name,attempt);
  const protect = op==='protect';
  checked(['managed','generic'].includes(recordMode),'invalid_record_mode');
  checked(continuing || ['new','resume','reconcile','protect'].includes(op),'invalid_operation');
  if (!continuing && op!=='resume') {
    if (budget===undefined) budget=9999;
    if (segmentMs===undefined) segmentMs=42*60000;
    if (graceMs===undefined) graceMs=3*60000;
  }
  if (op==='new') {
    checked(recordMode!=='managed' || typeof verifyPrivate==='function','missing_private_verifier');
    validate({target,budget,changeAt,timeMs,segmentMs,graceMs});
    mkdirSync(dir,{recursive:true,mode:0o700});
    mkdirSync(files.root,{mode:0o700});
    const task_id = 'civ2-'+randomUUID();
    atomic(files.file,{schema:1,recordMode,name,task_id,title:task_id,status:'new',segments:[],sequence:0,hash:''});
  }
  acquire(files.lock);
  let task, source, point;
  const family=join(dir,name+'.attempts');
  function latest() {
    const members = readdirSync(family).filter(n=>n!=='continue.lock');
    checked(members.length===attempt && members.every((_,i)=>
      lstatSync(join(family,String(i+1)),{throwIfNoEntry:false})?.isDirectory()),'stale_attempt');
  }
  try {
    task = load(files);
    checked(task.recordMode===recordMode,'different_record_mode');
    checked(!lstatSync(files.request,{throwIfNoEntry:false}),'request_pending');
    if (continuing) {
      checked([target,budget,timeMs,changeAt,segmentMs,graceMs].every(v=>v===undefined) && !yieldOnHandoff,
        'continuation_override');
      checked(typeof verifyContinuation==='function' &&
        (recordMode!=='managed' || typeof verifyPrivate==='function'),'missing_continuation_verifier');
      latest();
      point = continuationPoint(files,task,name,op);
      checked(isDeepStrictEqual(task,load(location(dir,name,attempt>1?attempt-1:undefined))),'changed_source');
      ({target,budget,segmentMs,graceMs}=task);
      validate({target,budget,segmentMs,graceMs});
      source = structuredClone(task);
      await recheckContinuation(source,verifyContinuation);
      task.status = 'paused';
      delete task.pause_verified;
    }
    if (op==='reconcile' || protect) {
      const evidence = await reconcile(files,task,control,sync,protect,verifyPrivate);
      Object.assign(task,evidence,{updated:new Date(clock.now()).toISOString()});
      if (!protect || evidence.status==='not_started' || evidence.administrative_pause) {
        atomic(files.file,task);
        return task;
      }
      target = task.turn;
      changeAt = timeMs = undefined;
      budget = 1;
    }
    if (op==='resume' && !continuing) {
      checked(task.id && !task.protection && task.reason!=='protected' &&
        ['active','paused'].includes(task.status),'reconciliation_required');
      // A later protect or rewritten summary cannot make an interrupted
      // history eligible for ordinary resume. Check under the task lock.
      checked(!task.segments.some(s=>s.status==='interrupted' || s.runtime==='interrupted' ||
        s.interrupted || Object.hasOwn(s,'fence') || Object.hasOwn(s,'interruption')),'reconciliation_required');
      checked(!lstatSync(family,{throwIfNoEntry:false}) || readdirSync(family).length===0,'stale_attempt');
      verifyStopRequests(files.root,task);
      if (target===undefined && timeMs===undefined) target=task.target;
      if (budget===undefined) budget=task.budget;
      if (segmentMs===undefined) segmentMs=task.segmentMs;
      if (graceMs===undefined) graceMs=task.graceMs;
      validate({target,budget,changeAt,timeMs,segmentMs,graceMs});
      checked(!(target < task.turn) && !(changeAt < task.turn),'past_goal');
      checked(target!==task.turn,'goal_reached');
      await verifyPlayer(task,verifyPrivate);
    }
    const now = () => new Date(clock.now()).toISOString();
    const deadline = timeMs ? clock.now()+timeMs : undefined;
    task.invocation = randomUUID();
    if (!protect) Object.assign(task,{target,budget,timeMs,segmentMs,graceMs,changeAt,deadline});
    function save() {
      task.updated = now();
      atomic(files.file,task);
    }
    function requested() {
      return pending(files,task.segments.at(-1));
    }
    for (;;) {
      const mode = task.status;
      const reload = continuing && mode==='paused';
      const start = task.turn ?? 1;
      const limit = Math.min(target ?? 9999,start+budget,changeAt ?? 9999);
      const finish = start===changeAt ? 'change' : limit===target || limit===9999 ? 'pause' : 'handoff';
      const segment = {recordMode,runId:'civ2-'+randomUUID(),segment:task.segments.length+1,mode,start,limit,finish,
        ...(singleSession && {singleSession:true}),
        invocation:task.invocation,target,budget,deadline,...(reload && {continuedFrom:source.segments.length}),
        started:now(),status:'starting',protect,grant_request_id:randomUUID()};
      const {runId} = segment;
      const previous = {...task};
      task.segments.push(segment);
      task.status = 'running';
      task.reason = undefined;
      save();
      const eventsHash = createHash('sha256'), archiveHash = createHash('sha256');
      let eventCount = 0;
      function log(file, payload) {
        const row = {...payload,runId,segment:segment.segment,time:now()};
        const line = JSON.stringify(row)+'\n';
        appendFileSync(join(files.root,file+'.jsonl'),line,{mode:0o600,flush:true});
        if (file==='events') { eventsHash.update(line); eventCount++; }
        if (file==='archive') archiveHash.update(line);
        progress(row);
        return line;
      }
      let error, granted, stopPromise, softTimer, hardTimer, timed, final, interruption, syncedHead;
      const timing=syncTiming(files.root,segment);
      let queue = Promise.resolve();
      const aborter = new AbortController();
      const stop = (rotate=false) => {
        if (granted && !segment.revoke_request_id && !existsSync(files.request)) stopPromise ??= command(control,task,'stop',{...generationOf(granted),...(rotate && {rotate:true})})
          .catch(()=>{ error ??= 'stop_unconfirmed'; aborter.abort(); });
      };
      function fail(code) {
        timing.fail(code);
        error ??= code;
        stop();
      }
      function archive({id,turn,sequence,instance_id,phase,latest_save,refusal,window_step,modal_step,turn_step,pending_save}) {
        const pre = phase==='preflight';
        const boundary = pre || ['handoff','close_game','final'].includes(phase);
        const args = {id,title:task.title,turn,sequence,runId,phase,record_mode:recordMode};
        if(protect && task.protection && (phase==='close_game' || phase==='final'))args.protection=task.protection;
        queue = queue.then(async () => {
          const sample=timing.begin(phase,turn,sequence);
          let receipt, valid = false, reason='sync_failed';
          try {
            if (refusal) {
              checked(phase==='record' && syncedHead?.pending===0 && syncedHead.seq===sequence-2,
                'unverified_window_prefix');
              args.refusal={...refusal,prev:syncedHead.hash};
            }
            if (turn_step) {
              checked(!window_step && !modal_step && !refusal && phase==='record' &&
                syncedHead?.pending===0 && syncedHead.seq===sequence-1,'unverified_turn_prefix');
              args.turn_step={...turn_step,prev:syncedHead.hash};
            }
            if (window_step) {
              checked(!refusal && phase===(window_step.final?'checkpoint':'record') && syncedHead?.pending===0 &&
                syncedHead.seq===sequence-2-(window_step.final?window_step.requests.length:0),'unverified_window_prefix');
              args.window_step={...window_step,prev:syncedHead.hash};
            }
            if (modal_step) {
              checked(!window_step && ['record','checkpoint'].includes(phase) && syncedHead?.pending===0 &&
                syncedHead.seq===sequence-2-Number(modal_step.final)-Number(modal_step.advanced),'unverified_modal_prefix');
              args.modal_step={...modal_step,prev:syncedHead.hash};
            }
            if (pending_save) {
              checked(!window_step && !refusal && !turn_step && phase==='record' &&
                syncedHead?.pending===0 && syncedHead.seq===sequence-2-Number(pending_save.advanced)-Number(!!modal_step),
                'unverified_checkpoint_prefix');
              args.pending_save={...pending_save,prev:syncedHead.hash};
            }
            receipt = await sync(args,sample.capture);
            const proof = receipt?.executions;
            valid = Boolean(receipt?.id===id && receipt.instance_id===instance_id && receipt.created &&
              (!previous.created || previous.created===receipt.created) && receipt.version &&
              (phase==='record' ? receipt.turn>=turn : receipt.turn===turn) &&
              !Object.hasOwn(receipt,'decisions') && receipt.record_mode===recordMode && proof?.format==='v2' && Number.isSafeInteger(proof.seq) && proof.seq>=sequence &&
              (proof.seq===0 ? proof.hash==='' : /^[a-f0-9]{64}$/.test(proof.hash)) &&
              (!refusal || (proof.pending===0 && proof.seq===sequence && receipt.turn===turn &&
                receipt.status==='active' && receipt.verified_refusal===refusal.request_id)) &&
              (!turn_step || (receipt.verified_turn===turn_step.request_id && proof.pending===0 &&
                proof.seq===sequence && proof.hash===turn_step.record_hash && receipt.turn===turn && receipt.status==='active')) &&
              (!modal_step || (receipt.verified_modal===modal_step.request_id && proof.pending===0 &&
                proof.seq===sequence && receipt.turn===turn && receipt.status==='active')) &&
              (!pending_save || (receipt.verified_pending_save===pending_save.request_id && proof.pending===0 &&
                proof.seq===sequence && receipt.turn===turn && receipt.latest_save===latest_save && receipt.status==='active')) &&
              (!window_step || (receipt.verified_window===window_step.request_id && proof.pending===0 &&
                proof.seq===sequence && receipt.turn===turn && receipt.status==='active')) &&
              (!args.protection || (receipt.verified_protection===task.protection.reply &&
                proof.seq===task.protection.seq && proof.hash===task.protection.hash)) &&
              (!boundary || (proof.pending===0 && proof.seq===sequence)) &&
              (!pre || (proof.hash===previous.hash && receipt.latest_save===previous.latest_save &&
                receipt.status===mode)) &&
              (!pre || !reload || (receipt.version===point.version && receipt.save_sha256===point.save_sha256 &&
                receipt.pause_state_sha256===point.pause_state_sha256 && isDeepStrictEqual(receipt.pause,point.pause))) &&
              (phase!=='handoff' || receipt.status==='active') &&
              (!['close_game','final'].includes(phase) || (receipt.status==='paused' &&
                receipt.pause?.instance_id===instance_id && receipt.pause.turn===turn &&
                receipt.pause.save===receipt.latest_save && receipt.pause.seq===proof.seq &&
                receipt.pause.hash===proof.hash)));
          } catch (exception) {
            if (exception?.lifecycle==='unverified_interface') reason=exception.lifecycle;
          }
          sample.finish(valid?undefined:sample.failed(receipt?'invalid_receipt':reason));
          log('archive',{...receipt,phase,sequence,turn:receipt?.turn??turn,id:receipt?.id??id,ok:valid});
          if (!valid) fail(reason);
          else {
            if (phase==='record' && receipt.game_result) {
              // Stop before any reply, even if the window is about to disappear.
              // An outcome is neither an action acknowledgement nor a checkpoint.
              fail('terminal_notice');
            }
            syncedHead = receipt.executions;
            segment.archive = {version:receipt.version,sequence:receipt.executions.seq,turn:receipt.turn};
            if (boundary && !pre) final = receipt;
            save();
          }
        }).catch(()=>fail('local_archive_failure'));
        return queue;
      }
      const audit = observeSegment({task:previous,segment,stateDigest,fail,archive,event(row) {
        try {
          log('events',row);
          // Pin the session and lease before transport hands off the POST.
          if (row.phase==='started' && row.intent_sha256) save();
          if (row.phase==='completed' && (row.request_id || row.saved_turn || row.state_sha256)) {
            segment.observed = audit.progress();
            save();
          }
        } catch { fail('local_journal_failure'); }
      }});
      try {
        const remote = await command(control,task,'status');
        verifyRemote(remote,task,mode==='new'?'absent':mode);
        checked(!remote.granted,'grant_outstanding');
        if(task.protection)checked(protect && remote.protection_only===true &&
          isDeepStrictEqual(task.protection,remote.protection),'unverified_protection');
        if (reload) checked(remote.game_pid===task.game_pid && !remote.pending_request_id &&
          !remote.pending_command && !remote.verification_required,'remote_not_ready');
        if (mode!=='new' && !protect) await archive({...task,phase:'preflight'});
        if (reload && !error) {
          await recheckContinuation(source,verifyContinuation);
          latest();
          verifyStopRequests(files.root,source);
        }
        checked(!error && !requested(),error || 'interrupted');
        const token = randomBytes(32).toString('hex');
        const grant = await command(control,task,'grant',{token_sha256:digest(token),request_id:segment.grant_request_id,
          ...(mode!=='new' && generationOf(remote)),
          ...(protect && {protect:true}),record_mode:recordMode,
          turn_limit:protect ? 1 : finish==='change' ? start+1 : limit,...(finish==='change' && {action_turn_limit:start}),
          ttl_seconds:Math.ceil((segmentMs+graceMs)/1000)+30});
        checked(grant.record_mode===recordMode && grant.granted && !grant.busy && !grant.held &&
          grant.grant_request_id===segment.grant_request_id &&
          grant.generation>(task.generation??0),'grant_mismatch');
        granted = grant;
        segment.generation = grant.generation;
        const softMs = Math.min(segmentMs,deadline===undefined ? segmentMs : Math.max(0,deadline-clock.now()));
        segment.stopAt = new Date(clock.now()+softMs).toISOString();
        segment.status = 'running';
        save();
        softTimer = clock.setTimeout(()=>{
          timed = singleSession || softMs < segmentMs || deadline<=clock.now() ? 'deadline' : 'rotation';
          stop(timed==='rotation');
        },softMs);
        const timeout = new Promise(resolve=>{
          hardTimer = clock.setTimeout(()=>{
            fail('hard_timeout');
            aborter.abort();
            resolve({status:'timed_out'});
          },softMs+graceMs);
        });
        checked(!requested(),'interrupted');
        // The executor must await the audit before sending the next request.
        // Stop/rotation still permits necessary window answers and cleanup.
        function authorized() {
          checked(!error && !aborter.signal.aborted,error || 'executor_cancelled');
        }
        function advancing() {
          checked(!timed && !requested() && !audit.progress().stopping,'interrupted');
        }
        function onSession(id) {
          authorized();
          audit.onSession(id);
          authorized();
        }
        async function onTool(name,phase,value) {
          if (aborter.signal.aborted) return;
          if (phase==='started' && name!=='release') {
            await queue;
            authorized();
            if (needsRunningGrant(name)) advancing();
          }
          audit.onTool(name,phase,value);
          if (name!=='release') {
            await queue;
            authorized();
          }
        }
        // Only this supervisor holds management credentials. Action parameters
        // travel to the gateway, never to the public progress stream.
        let registering = false;
        // A failed model may still have an active, uncontested game grant.
        // Fence it before any further write. This is never a new grant or a
        // relaxation of the read-only protect path.
        const onInterruption = failure => {
          authorized();
          checked(!interruption && !protect && !registering && granted &&
            typeof failure==='string' && /^[a-z_]{1,60}$/.test(failure) &&
            failure===segment.failure && segment.interruption?.failure===failure &&
            syncedHead?.pending===0 && syncedHead.seq===audit.progress().sequence,'unsafe_interruption');
          const marker = audit.interrupt();
          authorized();
          interruption = failure;
          timing.fail(failure,segment.interruption.detail);
          segment.fence = {time:now(),event_count:eventCount,...marker};
          save();
        };
        const register = async ({id,instance_id,turn,action_request_id,action,parameters}) => {
          await queue;
          if (needsRunningGrant(action)) advancing();
          checked(recordMode==='managed' && !protect && !error && !aborter.signal.aborted && granted && !registering,
            'registration_unavailable');
          registering = true;
          const request = {id,instance_id,turn,action_request_id,action,parameters};
          const request_id = randomUUID();
          let failure = 'registration_unknown';
          const sample=timing.begin('register',turn);
          try {
            checked(audit.mayRegister(request),'unsafe_shutdown');
            const action_digest = actionDigest(request);
            const ack = await control({op:'register',task_id:task.task_id,request_id,...request,generation:grant.generation});
            authorized();
            const matched = ack?.request_id===request_id && ack.task_id===task.task_id &&
              ack.action_request_id===action_request_id && ack.action_digest===action_digest &&
              ack.record_mode===recordMode && ack.generation===grant.generation &&
              ack.grant_request_id===grant.grant_request_id && ack.id===id && ack.instance_id===instance_id &&
              ack.turn===turn && ack.game_pid===audit.progress().game_pid && ack.granted===true &&
              ack.busy===false && ack.held===true && ack.held_by_task===true && typeof ack.recovery_required==='boolean';
            const result={id,instance_id,turn,action_request_id,action,action_digest,generation:grant.generation};
            if (ack?.ok===false) {
              if (ack.error==='stale_dialog') {
                // This is a refusal of this specific control request, not a
                // completed action. A missing response never enters this path.
                checked(matched && ack.admitted===false && ack.registered===false && ack.dispatched===false &&
                  (turn===audit.progress().turn
                    ? ack.status==='active' && ack.recovery_required===Boolean(audit.pendingWindow())
                    : ack.status==='recovery_required' && ack.recovery_required) && !interruption &&
                  !ack.pending_request_id && !ack.pending_command &&
                  syncedHead?.pending===0 && syncedHead.seq===audit.progress().sequence &&
                  audit.refusedWindow(request),'unconfirmed_refusal');
                const receipt=log('registration-refusals',{...result,grant_request_id:grant.grant_request_id,
                  request_id,error:'stale_dialog',registered:false,dispatched:false});
                sample.finish();
                return {ok:false,action_request_id,action_digest,error:'stale_dialog',
                  registered:false,dispatched:false,receiptHash:digest(receipt.slice(0,-1))};
              }
              if (['forbidden','wrong_generation','wrong_game','desktop_paused'].includes(ack.error))
                failure='registration_authority_lost';
              else if (ack.admitted===false && ack.dispatched===false &&
                ['busy','recovery_required','verification_required','usage','protected','registration_pending',
                  'segment_stopped','turn_limit_reached'].includes(ack.error)) failure='registration_denied';
              checked(false,failure);
            }
            checked(matched && ack.ok===true && ack.registered===true && !ack.error &&
              audit.registered(request),'registration_unconfirmed');
            log('registrations',result);
            sample.finish();
            return {ok:true,action_request_id,action_digest};
          } catch (e) {
            sample.finish(failure,e?.syncReason);
            segment.registrationFailure={code:failure,request_id,action_request_id};
            fail('registration_failed');
            checked(false,failure);
          } finally { registering = false; }
        };
        const switches = createSwitches({folder:files.root,task,segment,control,signal:aborter.signal});
        const running = execute({segment,task:previous,token,switches,...(recordMode==='managed' && !protect && {register}),signal:aborter.signal,timeoutMs:softMs+graceMs,
          onSession,onTool,onInterruption});
        const result = await Promise.race([running,timeout]);
        // No event or in-flight registration may alter evidence during final verification.
        aborter.abort();
        if (registering) fail('unmatched_registration');
        clock.clearTimeout(softTimer);
        clock.clearTimeout(hardTimer);
        segment.runtime = result.status;
        segment.blocked = result.blocked;
        if (interruption) {
          if (result.status!=='interrupted' || result.failure!==interruption || segment.failure!==interruption ||
              result.blocked) fail('interruption_mismatch');
        } else if (result.status!=='completed' || segment.interruption || result.blocked)
          fail(result.blocked ? 'model_blocked' : 'runtime_failed');
        if (recordMode==='managed' && !protect && !interruption) {
          const head = segment.privateHead;
          if (!head || !Number.isSafeInteger(head.seq) || head.seq<1 || !/^[a-f0-9]{64}$/.test(head.hash))
            fail('missing_private_head');
        }
        const evidence = audit.finish();
        Object.assign(segment,evidence);
        segment.timed = timed;
        save();
        const request = requested();
        if (interruption) {
          if (request) fail('conflicting_stop');
          if (!evidence.closed || evidence.turn!==segment.fence.turn) fail('interruption_not_paused');
        } else {
          if (request && (timed || (!evidence.stopping && evidence.turn!==limit))) fail('stop_unconfirmed');
          if (!timed && !request && evidence.turn !== limit) fail('wrong_turn');
          if (!evidence.closed && (request || timed==='deadline' || (finish!=='handoff' && !timed))) fail('pause_missing');
          if (evidence.closed && !timed && !request && finish==='handoff') fail('unexpected_close');
        }
        await queue;
        if (!error) await archive({...evidence,phase:evidence.closed?'final':'handoff'});
        checked(!error && final, error || 'missing_archive');
        checked(final.latest_save===evidence.latest_save,'wrong_save');
        if (interruption || request) checked(final.pause_state_sha256===evidence.state_sha256,'pause_unconfirmed');
        const next = {...evidence,recordMode,title:task.title,created:final.created,generation:segment.generation,
          grant_request_id:segment.grant_request_id,status:evidence.closed?'paused':'active'};
        const after = await command(control,{...task,id:evidence.id},'status');
        verifyRemote(after,next,next.status);
        await stopPromise;
        const revoked = await revokeOnce(files,task,control,grant,evidence.id);
        verifyRemote(revoked,next,next.status);
        checked(!revoked.granted,'revoke_unconfirmed');
        granted = false;
        checked(!error,error);
        Object.assign(next,{version:final.version,
          hash:final.executions.hash});
        checked(revoked.request_id===segment.revoke_request_id && revoked.game_pid===evidence.game_pid,'revoke_unconfirmed');
        const revocation = revocationReceipt(revoked);
        Object.assign(segment,{revoked:true,
          revocation,revocationHash:digest(JSON.stringify(revocation)),
          hostEventsHash:eventsHash.digest('hex'),hostArchiveHash:archiveHash.digest('hex')});
        checked(isDeepStrictEqual(requested(),request),'conflicting_stop');
        if (request) {
          const path = requestPath(files.root,segment);
          checked(existsSync(path),'stop_unconfirmed');
          const receipt = readRequest(path,segment);
          checked(isDeepStrictEqual(receipt.request,request),'stop_unconfirmed');
          segment.stopRequest=request;
          segment.stopRequestHash=receipt.hash;
          unlinkSync(files.request);
        }
        if (interruption) {
          // The host pause is verified. Never certify interrupted private
          // memory, a completed turn goal or a resumable segment.
          Object.assign(next,{status:'interrupted',pause_verified:true});
          Object.assign(segment,{status:'interrupted',reason:interruption,pause_verified:true});
        } else {
          if (!protect) await verifyPlayer({...task,...next},verifyPrivate);
          segment.reason = request?.op || timed || (protect?'protected':finish==='change'?'changed':evidence.closed?'target':'turn_budget');
          segment.status = 'verified';
        }
        Object.assign(task,next,{reason:segment.reason},protect?{pause_verified:true}:{});
      } catch (e) {
        fail(e.lifecycle || 'operation_interrupted');
        await queue;
        await stopPromise;
        segment.status = 'unverified';
        task.status = 'recovery_required';
        segment.reason = task.reason = error;
        // Never infer grant release or progress from a failed executor.
        // Retain its remote identity to support read-only reconciliation.
        try {
          const actual = await command(control,task,'status');
          segment.remote = actual;
          const matches = actual.grant_request_id===segment.grant_request_id;
          if (!segment.revoke_request_id && !actual.busy && matches && actual.granted &&
              (segment.generation===undefined || actual.generation===segment.generation)) {
            const revoked = await revokeOnce(files,task,control,actual,actual.id);
            segment.revoked = !revoked.granted && !revoked.held && !revoked.busy && revoked.generation===actual.generation;
            // Capture otherwise lost results only after fencing the same
            // writer. This path cannot advance syncedHead or authorize play.
            const observed=audit.progress();
            if (segment.revoked && ['terminal_notice','unsupported_interface','unverified_interface','unverified_modal',
                'unverified_window_follow','unverified_window_prefix','unverified_modal_prefix','unverified_turn','unverified_turn_prefix'].includes(error) &&
                revoked.id && revoked.id===observed.id && revoked.instance_id===observed.instance_id &&
                revoked.game_pid===observed.game_pid && revoked.grant_request_id===segment.grant_request_id &&
                revoked.title===task.title && revoked.created && revoked.turn>0) {
              const {id,turn,game_pid,created,instance_id}=revoked;
              const sequence=Math.max(1,observed.sequence??0,syncedHead?.seq??0);
              const sample=timing.begin('evidence',turn,sequence);
              try {
                const raw=await sync({phase:'evidence',id,turn,sequence,instance_id,game_pid,created,
                  title:task.title,record_mode:recordMode,runId},sample.capture);
                checked(raw?.raw_only===true && raw.id===id && raw.turn===turn && raw.created===created &&
                  raw.instance_id===instance_id && raw.game_pid===game_pid && raw.record_mode===recordMode &&
                  raw.status==='active' && raw.version && raw.executions?.format==='v2' &&
                  raw.executions.seq>=sequence && /^[0-9a-f]{64}$/.test(raw.executions.hash),'invalid_raw_evidence');
                segment.raw_evidence={version:raw.version,seq:raw.executions.seq,hash:raw.executions.hash};
                const fact=raw.game_result;
                if (fact && ['victory','defeat'].includes(fact.outcome) && fact.id===id && fact.turn===turn &&
                  fact.instance_id===instance_id && fact.game_pid===game_pid && fact.sequence===raw.executions.seq &&
                  fact.hash===raw.executions.hash) segment.game_result=fact;
              } catch { segment.raw_evidence_failed=true; }
              sample.finish(segment.raw_evidence_failed?sample.failed('sync_failed'):undefined);
              log('archive',{phase:'evidence',ok:false,raw_only:true,reason:error,id,turn,
                captured:!!segment.raw_evidence,...segment.raw_evidence});
            }
          }
        } catch { segment.remote_unverified = true; }
      } finally {
        timing.close();
        aborter.abort();
        clock.clearTimeout(softTimer);
        clock.clearTimeout(hardTimer);
        segment.ended = now();
        save();
      }
      if (singleSession || task.status!=='active' || yieldOnHandoff || requested()) return task;
    }
  } catch (e) {
    if (task && e.lifecycle==='private_verification_failed' && task.status!=='recovery_required') {
      Object.assign(task,{status:'recovery_required',reason:e.lifecycle,updated:new Date(clock.now()).toISOString()});
      atomic(files.file,task);
    }
    throw e;
  } finally { unlinkSync(files.lock); }
}
