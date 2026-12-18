// The supervisor owns control and sync. A segment has one player MCP session
// and can span any number of model calls. Only the transport supplies receipts.
import { appendFileSync, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { digest, needsRunningGrant, observeSegment, revocationReceipt } from './lifecycle-evidence.mjs';

// Same wire fingerprint as the gateway. Bind opaque player references before
// their translation to native city/unit slots, without hashing credentials.
function actionDigest({id,instance_id,turn,action,parameters}) {
  const payload = {...parameters,id,instance_id,turn};
  return digest(JSON.stringify(['mcp',action,payload], (_,v) =>
    v && typeof v==='object' && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])) : v));
}

const realClock = {now:Date.now,setTimeout,clearTimeout};
const read = path => JSON.parse(readFileSync(path,'utf8'));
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
function location(dir, name) {
  checked(typeof name === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(name),'invalid_task_name');
  const root = join(dir,name);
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

export async function inspectTask({dir,name,control,op='status'}) {
  const files = location(dir,name);
  const task = load(files);
  checked(['status','pause','stop'].includes(op),'invalid_operation');
  let remote = await command(control,task,'status');
  if (op !== 'status' && task.status === 'running') {
    const last = task.segments.at(-1);
    if (remote.granted) checked(last && last.grant_request_id===remote.grant_request_id &&
      (last.generation===undefined || last.generation===remote.generation),'unknown_generation');
    atomic(files.request,{op,invocation:task.invocation});
    if (remote.granted) remote = await command(control,task,'stop',generationOf(remote));
  }
  return {task,remote,requested:existsSync(files.request) ? read(files.request).op : null};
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

// A later inspection can authorize a new segment, never rewrite a failed
// verdict. Inspect only the game bound by the gateway to the original task.
async function reconcile(files, task, control, sync, protect, verifyPrivate) {
  const last = task.segments.at(-1);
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
      if (remote.granted || remote.expires_at) remote = await command(control,task,'revoke',generationOf(remote));
      checked(!remote.granted && !remote.held && !remote.busy && remote.status==='new','grant_outstanding');
      Object.assign(report,{ok:true,generation,unstarted:true});
      return {generation,grant_request_id,status:'not_started',reason:'grant_reconciled'};
    }
    checked(remote.title===task.title && remote.id &&
      remote.created && (!task.created || task.created===remote.created) &&
      (!known.id || known.id===remote.id) && (!task.id || task.id===remote.id),'unknown_game');
    checked(remote.status==='active' || (!protect && ['paused','ended'].includes(remote.status)),'not_recoverable');
    checked(!remote.busy && !remote.recovery_required,'remote_not_ready');
    if (remote.granted || remote.expires_at) {
      // Only the matching generation's own lease can be released by revoke.
      // Any independent desktop or admin holder must still prevent takeover.
      remote = await command(control,{...task,id:remote.id},'revoke',generationOf(remote));
      checked(!remote.granted && remote.generation===generation,'revoke_unconfirmed');
    }
    checked(!remote.held && !remote.busy && !remote.recovery_required,'remote_not_ready');
    const {id,turn,game_pid,instance_id,created,status,latest_save} = remote;
    checked(id && Number.isSafeInteger(turn) && turn>0 && game_pid>0 && (latest_save || status==='ended') &&
      /^[a-f0-9]{32}$/.test(instance_id),'incomplete_remote');
    const identity = {recordMode:task.recordMode,id,turn,game_pid,instance_id,created,status,latest_save,title:task.title,generation,grant_request_id};
    const observed = known.instance_id===instance_id && known.turn===turn && known.game_pid===game_pid;
    const proof = await sync({id,title:task.title,turn,sequence:observed?known.sequence:0,
      record_mode:task.recordMode,phase:report.op,runId:last.runId});
    const head = proof.executions;
    checked(!Object.hasOwn(proof,'decisions') && proof.id===id && proof.created===created && proof.status===status && proof.instance_id===instance_id &&
      proof.turn===turn && proof.latest_save===latest_save && proof.version && proof.record_mode===task.recordMode && head?.format==='v2' &&
      Number.isSafeInteger(head.seq) && head.seq>=task.sequence && head.pending===0 &&
      (head.seq===0 ? head.hash==='' : /^[a-f0-9]{64}$/.test(head.hash)),'unconfirmed_archive');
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
    } else if (!protect) {
      checked(complete,'missing_observation');
      if (status==='paused') checked(pauseMatches,'pause_unconfirmed');
    }
    const after = await command(control,task,'status');
    verifyRemote(after,identity,status);
    checked(!after.granted && after.generation===generation,'grant_outstanding');
    if (status==='ended') checked(after.outcome===identity.outcome && after.restored===true,'outcome_unconfirmed');
    const evidence = {...identity,generation,hash:head.hash,sequence:head.seq,version:proof.version,
      state_sha256:complete?known.state_sha256:undefined,continuity_sha256:complete?known.continuity_sha256:undefined,
      closed:status==='paused' || status==='ended',stopping:false,
      reason:'reconciled'};
    if (!protect) await verifyPlayer({...task,...evidence},verifyPrivate);
    Object.assign(report,{ok:true,id,turn,version:proof.version,sequence:head.seq,generation,initial,
      baseline:Boolean(complete),outcome:identity.outcome});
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
export async function runTask({dir,name,op,target,timeMs,budget=9999,changeAt,segmentMs=42*60000,graceMs=3*60000,
    control,sync,execute,stateDigest,recordMode,verifyPrivate,yieldOnHandoff=false,progress=()=>{},clock=realClock}) {
  const files = location(dir,name);
  const protect = op==='protect';
  checked(['managed','generic'].includes(recordMode),'invalid_record_mode');
  checked(['new','resume','reconcile','protect'].includes(op),'invalid_operation');
  if (op==='new') {
    checked(recordMode!=='managed' || typeof verifyPrivate==='function','missing_private_verifier');
    validate({target,budget,changeAt,timeMs,segmentMs,graceMs});
    mkdirSync(dir,{recursive:true,mode:0o700});
    mkdirSync(files.root,{mode:0o700});
    const task_id = 'civ2-'+randomUUID();
    atomic(files.file,{schema:1,recordMode,name,task_id,title:task_id,status:'new',segments:[],sequence:0,hash:''});
  }
  acquire(files.lock);
  let task;
  try {
    task = load(files);
    checked(task.recordMode===recordMode,'different_record_mode');
    if (op==='reconcile' || protect) {
      const evidence = await reconcile(files,task,control,sync,protect,verifyPrivate);
      Object.assign(task,evidence,{updated:new Date(clock.now()).toISOString()});
      if (!protect || evidence.status==='not_started') {
        atomic(files.file,task);
        return task;
      }
      target = task.turn;
      changeAt = timeMs = undefined;
      budget = 1;
    }
    if (op==='resume') {
      checked(task.id && ['active','paused'].includes(task.status),'reconciliation_required');
      // A later protect or rewritten summary cannot make an interrupted
      // history eligible for ordinary resume. Check under the task lock.
      checked(!task.segments.some(s=>s.status==='interrupted' || s.runtime==='interrupted' ||
        s.interrupted || Object.hasOwn(s,'fence') || Object.hasOwn(s,'interruption')),'reconciliation_required');
      if (target===undefined && timeMs===undefined) target=task.target;
      validate({target,budget,changeAt,timeMs,segmentMs,graceMs});
      checked(!(target < task.turn) && !(changeAt < task.turn),'past_goal');
      await verifyPlayer(task,verifyPrivate);
    }
    const now = () => new Date(clock.now()).toISOString();
    const deadline = timeMs ? clock.now()+timeMs : undefined;
    task.invocation = randomUUID();
    if (!protect) Object.assign(task,{target,budget,timeMs,segmentMs,graceMs,changeAt,deadline});
    if (existsSync(files.request)) unlinkSync(files.request);
    function save() {
      task.updated = now();
      atomic(files.file,task);
    }
    function requested() {
      if (!existsSync(files.request)) return;
      const r = read(files.request);
      if (r.invocation===task.invocation) return r.op;
    }
    for (;;) {
      const mode = task.status;
      const start = task.turn ?? 1;
      const limit = Math.min(target ?? 9999,start+budget,changeAt ?? 9999);
      const finish = start===changeAt ? 'change' : limit===target || limit===9999 ? 'pause' : 'handoff';
      const segment = {recordMode,runId:'civ2-'+randomUUID(),segment:task.segments.length+1,mode,start,limit,finish,
        invocation:task.invocation,target,budget,deadline,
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
      }
      let error, granted, stopPromise, softTimer, hardTimer, timed, final, interruption, syncedHead;
      let queue = Promise.resolve();
      const aborter = new AbortController();
      const stop = (rotate=false) => {
        if (granted) stopPromise ??= command(control,task,'stop',{...generationOf(granted),...(rotate && {rotate:true})})
          .catch(()=>{ error ??= 'stop_unconfirmed'; aborter.abort(); });
      };
      function fail(code) {
        error ??= code;
        stop();
      }
      function archive({id,turn,sequence,instance_id,phase}) {
        const pre = phase==='preflight';
        const boundary = pre || ['handoff','close_game','final'].includes(phase);
        const args = {id,title:task.title,turn,sequence,runId,phase,record_mode:recordMode};
        queue = queue.then(async () => {
          let receipt, valid = false;
          try {
            receipt = await sync(args);
            const proof = receipt?.executions;
            valid = Boolean(receipt?.id===id && receipt.instance_id===instance_id && receipt.created &&
              (!previous.created || previous.created===receipt.created) && receipt.version &&
              (phase==='record' ? receipt.turn>=turn : receipt.turn===turn) &&
              !Object.hasOwn(receipt,'decisions') && receipt.record_mode===recordMode && proof?.format==='v2' && Number.isSafeInteger(proof.seq) && proof.seq>=sequence &&
              (proof.seq===0 ? proof.hash==='' : /^[a-f0-9]{64}$/.test(proof.hash)) &&
              (!boundary || (proof.pending===0 && proof.seq===sequence)) &&
              (!pre || (proof.hash===previous.hash && receipt.latest_save===previous.latest_save &&
                receipt.status===mode)) &&
              (phase!=='handoff' || receipt.status==='active') &&
              (!['close_game','final'].includes(phase) || (receipt.status==='paused' &&
                receipt.pause?.instance_id===instance_id && receipt.pause.turn===turn &&
                receipt.pause.save===receipt.latest_save && receipt.pause.seq===proof.seq &&
                receipt.pause.hash===proof.hash)));
          } catch { /* Missing synchronous evidence is permanent for this attempt. */ }
          log('archive',{...receipt,phase,sequence,turn:receipt?.turn??turn,id:receipt?.id??id,ok:valid});
          if (!valid) fail('sync_failed');
          else {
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
        if (mode!=='new' && !protect) await archive({...task,phase:'preflight'});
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
          timed = softMs < segmentMs || deadline<=clock.now() ? 'deadline' : 'rotation';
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
          try {
            checked(audit.mayRegister(request),'unsafe_shutdown');
            const action_digest = actionDigest(request);
            const ack = await command(control,task,'register',{...request,generation:grant.generation});
            checked(ack.registered===true && ack.action_request_id===action_request_id &&
              ack.action_digest===action_digest && ack.record_mode===recordMode &&
              ack.generation===grant.generation && ack.granted && !aborter.signal.aborted &&
              audit.registered(request),'registration_unconfirmed');
            log('registrations',{id,instance_id,turn,action_request_id,action,action_digest,generation:grant.generation});
            return {ok:true,action_request_id,action_digest};
          } catch (e) {
            fail('registration_failed');
            throw e;
          } finally { registering = false; }
        };
        const running = execute({segment,task:previous,token,...(recordMode==='managed' && !protect && {register}),signal:aborter.signal,timeoutMs:softMs+graceMs,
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
        const request = requested();
        if (interruption) {
          if (!evidence.closed || evidence.turn!==segment.fence.turn) fail('interruption_not_paused');
        } else {
          if (!timed && !request && evidence.turn !== limit) fail('wrong_turn');
          if (!evidence.closed && (request || timed==='deadline' || (finish!=='handoff' && !timed))) fail('pause_missing');
          if (evidence.closed && !timed && !request && finish==='handoff') fail('unexpected_close');
        }
        await queue;
        if (!error) await archive({...evidence,phase:evidence.closed?'final':'handoff'});
        checked(!error && final, error || 'missing_archive');
        checked(final.latest_save===evidence.latest_save,'wrong_save');
        if (interruption) checked(final.pause_state_sha256===evidence.state_sha256,'pause_unconfirmed');
        const next = {...evidence,recordMode,title:task.title,created:final.created,generation:segment.generation,
          grant_request_id:segment.grant_request_id,status:evidence.closed?'paused':'active'};
        const after = await command(control,{...task,id:evidence.id},'status');
        verifyRemote(after,next,next.status);
        await stopPromise;
        const revokeId = randomUUID();
        const revoked = await command(control,{...task,id:evidence.id},'revoke',{...generationOf(grant),request_id:revokeId});
        verifyRemote(revoked,next,next.status);
        checked(!revoked.granted,'revoke_unconfirmed');
        granted = false;
        checked(!error,error);
        Object.assign(next,{version:final.version,
          hash:final.executions.hash});
        if (interruption) {
          // The host pause is verified. Never certify interrupted private
          // memory, a completed turn goal or a resumable segment.
          checked(revoked.request_id===revokeId && revoked.game_pid===evidence.game_pid,'revoke_unconfirmed');
          const revocation = revocationReceipt(revoked);
          Object.assign(next,{status:'interrupted',pause_verified:true});
          Object.assign(segment,{status:'interrupted',reason:interruption,pause_verified:true,revoked:true,
            revoke_request_id:revokeId,revocation,revocationHash:digest(JSON.stringify(revocation)),
            hostEventsHash:eventsHash.digest('hex'),hostArchiveHash:archiveHash.digest('hex')});
        } else {
          if (!protect) await verifyPlayer({...task,...next},verifyPrivate);
          segment.reason = request || timed || (protect?'protected':finish==='change'?'changed':evidence.closed?'target':'turn_budget');
          segment.status = 'verified';
        }
        Object.assign(task,next,{reason:segment.reason});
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
          if (!actual.busy && matches && (actual.granted || granted && actual.generation===segment.generation)) {
            const revoked = await command(control,{...task,id:actual.id},'revoke',generationOf(actual));
            segment.revoked = !revoked.granted && !revoked.held && !revoked.busy && revoked.generation===actual.generation;
          }
        } catch { segment.remote_unverified = true; }
      } finally {
        aborter.abort();
        clock.clearTimeout(softTimer);
        clock.clearTimeout(hardTimer);
        segment.ended = now();
        save();
      }
      if (task.status!=='active' || yieldOnHandoff || requested()) return task;
    }
  } catch (e) {
    if (task && e.lifecycle==='private_verification_failed' && task.status!=='recovery_required') {
      Object.assign(task,{status:'recovery_required',reason:e.lifecycle,updated:new Date(clock.now()).toISOString()});
      atomic(files.file,task);
    }
    throw e;
  } finally { unlinkSync(files.lock); }
}
