// A player segment is accepted from native MCP receipts, never model prose.
// Credentials and complete tool payloads must not enter the task or event log.
import { canLeave, arrivalPrompt, promptEnded, currentPrompt, modalOrigin, responsePrompt, followWindow, windowSample, generation } from './window-follow.mjs';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

export const digest = value => createHash('sha256').update(value).digest('hex');
// Same wire fingerprint as the gateway. Bind opaque player references before
// their translation to native city/unit slots, without hashing credentials.
export function actionDigest({id,instance_id,turn,action,parameters}) {
  const payload = {...parameters,id,instance_id,turn};
  return digest(JSON.stringify(['mcp',action,payload], (_,v) =>
    v && typeof v==='object' && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])) : v));
}

// No raw selections or credentials enter host events. Keep the identity of
// this one window request until the matching completion is validated.
export function windowBinding(action, args) {
  const {lease, request_id, id, instance_id, turn, ...parameters} = args;
  if (action==='settle_checkpoint') return {id,instance_id,turn,request_id,
    lease_sha256:typeof lease==='string'?digest(lease):undefined};
  if (action==='confirm_turn') return {id,instance_id,turn,request_id,origin_request_id:parameters.origin_request_id,
    lease_sha256:typeof lease==='string'?digest(lease):undefined};
  if (action!=='labor' && (!parameters.dialog_id || !['respond','close-city','rates','produce'].includes(action))) return;
  return {id, instance_id, turn, request_id, ...(action==='labor'?{parameters}:{dialog_id:parameters.dialog_id}),
    lease_sha256:typeof lease==='string' ? digest(lease) : undefined,
    action_digest:actionDigest({id,instance_id,turn,action,parameters})};
}

const actions = new Set(['end-turn','found-city','move','goto','close-city','respond','activate','order','produce','rates','labor','revolt']);
const writes = new Set([...actions,'confirm_turn','settle_checkpoint','start_game','resume_game','close_game']);
const popup = new Set(['respond','close-city']);

// Preserve only fields needed to prove that this exact grant was revoked.
const revokeKeys = ['ok','request_id','task_id','generation','grant_request_id','record_mode',
  'id','instance_id','game_pid','title','created','turn','latest_save','status',
  'granted','held','busy','recovery_required'];
export const revocationReceipt = reply => Object.fromEntries(revokeKeys.map(k=>[k,reply[k]]));

function requireProof(valid, reason) {
  if (!valid) throw Object.assign(Error(reason), {lifecycle:reason});
}

// Consume the entire transcript in task order before checking the last run's
// digest. Filtering by the last run first would hide foreign writes.
function transcript(lines, segments, key, reason) {
  requireProof(Array.isArray(lines) && Array.isArray(segments) && segments.length>0,reason);
  const runs = new Set();
  let cursor = 0, start, lastEnd;
  for (const [i,segment] of segments.entries()) {
    const prior = segments[i-1];
    if (prior?.status==='interrupted' || segment?.continuedFrom!==undefined) {
      const source = prior?.status==='interrupted'
        ? prior.runtime==='interrupted' && prior.pause_verified && prior.fence?.turn===prior.turn &&
          prior.interruption?.failure===prior.failure
        : prior?.status==='verified' && prior.runtime==='completed' && ['pause','stop'].includes(prior.reason) &&
          prior.stopRequest?.op===prior.reason && prior.stopRequest.invocation===prior.invocation &&
          prior.stopRequest.generation===prior.generation && !!prior.stopRequestHash;
      requireProof(source && prior.closed && prior.revoked &&
        segment?.continuedFrom===prior.segment && segment.mode==='paused' && segment.start===prior.turn &&
        segment.target===prior.target && segment.budget===prior.budget && segment.id===prior.id &&
        segment.invocation!==prior.invocation && segment.instance_id!==prior.instance_id &&
        segment.generation>prior.generation && segment.grant_request_id!==prior.grant_request_id &&
        segment.session_sha256!==prior.session_sha256 && segment.lease_sha256!==prior.lease_sha256,
        'continuation_history_mismatch');
    } else requireProof(segment?.continuedFrom===undefined,'continuation_history_mismatch');
    requireProof(segment?.segment===i+1 && typeof segment.runId==='string' && segment.runId.length>0 &&
      !runs.has(segment.runId) && typeof segment.started==='string' && typeof segment.ended==='string' &&
      (i===0 || lastEnd<=segment.started) && ['interrupted','verified'].includes(segment.status),reason);
    runs.add(segment.runId);
    start = cursor;
    let previous = segment.started;
    while (lines[cursor]?.segment===segment.segment) {
      const row = lines[cursor++];
      requireProof(row.runId===segment.runId && typeof row.time==='string' &&
        previous<=row.time && row.time<=segment.ended,reason);
      previous = row.time;
    }
    requireProof(cursor>start,reason);
    if (segment.status==='interrupted' || segment[key]!==undefined) {
      const hash = createHash('sha256');
      for (let j=start;j<cursor;j++) hash.update(JSON.stringify(lines[j])+'\n');
      requireProof(hash.digest('hex')===segment[key],reason);
    }
    lastEnd = segment.ended;
  }
  requireProof(cursor===lines.length,reason);
  return lines.slice(start);
}

// Only a public pause proof. This cannot establish private history, authorize
// resumption or turn an interrupted invocation into a completed one.
export function verifyInterruptedPause(task, proof, events, archive) {
  const s = task.segments.at(-1);
  const same = (a,b,keys) => keys.every(k=>a[k]!=null && a[k]===b[k]);
  requireProof(s && s.segment===task.segments.length && s.runtime==='interrupted' && !s.protect &&
    task.status==='interrupted' && s.status===task.status && task.closed===true && task.pause_verified===true &&
    s.failure===s.interruption?.failure && s.failure===s.reason && s.reason===task.reason &&
    s.fence?.turn===task.turn && s.interruption.turn===task.turn && task.task_id===task.title &&
    same(task,s,['id','instance_id','game_pid','turn','sequence','latest_save','state_sha256',
      'continuity_sha256','recordMode','closed','pause_verified','generation','grant_request_id','invocation']),
    'interruption_identity_mismatch');
  requireProof(proof.ok===true && proof.status==='paused' && proof.pause_state_sha256===task.state_sha256 &&
    proof.pause_continuity_sha256===task.continuity_sha256 && /^[0-9a-f]{64}$/.test(proof.save_sha256) &&
    same(task,proof,['id','title','created','instance_id','turn','sequence','hash','latest_save','version']),
    'pause_mismatch');
  const rev = s.revocation;
  requireProof(s.revoked===true && rev && rev.ok===true && rev.request_id===s.revoke_request_id &&
    typeof rev.request_id==='string' && rev.request_id.length>0 && rev.request_id!==s.grant_request_id &&
    rev.status==='paused' && rev.record_mode===task.recordMode && rev.granted===false && rev.held===false &&
    rev.busy===false && rev.recovery_required===false &&
    same(task,rev,['task_id','generation','grant_request_id','id','instance_id','game_pid','title','created','turn','latest_save']) &&
    isDeepStrictEqual(rev,revocationReceipt(rev)) && digest(JSON.stringify(rev))===s.revocationHash,
    'revocation_mismatch');

  const receipts = transcript(archive,task.segments,'hostArchiveHash','archive_history_mismatch');
  const final = receipts.at(-1);
  requireProof(receipts.every(r=>r.ok===true) && final.phase==='final' && final.status==='paused' &&
    final.record_mode===task.recordMode && final.executions?.format==='v2' && final.executions.pending===0 &&
    final.executions.seq===task.sequence && final.executions.hash===task.hash &&
    final.save_sha256===proof.save_sha256 && final.pause_state_sha256===task.state_sha256 &&
    isDeepStrictEqual(final.pause,proof.pause) &&
    same(task,final,['id','created','turn','sequence','instance_id','latest_save','version']),
    'final_archive_mismatch');
  const log = transcript(events,task.segments,'hostEventsHash','event_history_mismatch');
  const offset = s.fence.event_count;
  const owner = log[offset-1];
  requireProof(Number.isSafeInteger(offset) && offset>0 && offset<log.length && offset%2===0 &&
    owner.name==='read_game' && owner.ok===true && owner.held===true && owner.busy===false &&
    owner.recovery_required===false && owner.time<=s.fence.time && s.fence.time<=log[offset].time && log.length%2===0,
    'interruption_fence_mismatch');
  const tail = [];
  for (let i=0;i<log.length;i+=2) {
    const start = log[i], end = log[i+1];
    requireProof(start.phase==='started' && end.phase==='completed' && start.name===end.name &&
      !end.unverified, 'missing_tool_completion');
    if (i>=offset) {
      requireProof(end.session_id===task.id && end.instance_id===task.instance_id,'shutdown_identity_mismatch');
      tail.push(end);
    }
  }
  const city = s.fence.city_window;
  const writesAfter = tail.filter(r=>writes.has(r.name));
  requireProof(typeof city==='boolean' && s.shutdown?.city===city &&
    isDeepStrictEqual(writesAfter.map(r=>r.name),city?['close-city','close_game']:['close_game']),
    'unexpected_shutdown_write');
  const close = writesAfter.at(-1);
  const dialog = tail.find(r=>r.name==='dialog');
  requireProof(dialog?.ok && dialog.turn===task.turn && tail.indexOf(dialog)<tail.indexOf(writesAfter[0]),
    'missing_shutdown_observation');
  if (city) {
    const action = writesAfter[0];
    requireProof(action.request_id && action.request_id===s.shutdown.request_id && action.request_id!==close.request_id &&
      action.ok===true && action.effect==='applied' && action.action_applied===true && action.dispatched===true &&
      action.turn_before===task.turn && action.turn_after===task.turn && action.record_seq===s.shutdown.sequence &&
      action.record_seq===task.sequence && action.record_seq>s.fence.sequence,'shutdown_action_mismatch');
  } else requireProof(s.fence.sequence===task.sequence && !s.shutdown.request_id,'unexpected_shutdown_write');
  const before = tail.slice(city?tail.indexOf(writesAfter[0])+1:0,tail.indexOf(close));
  const board = before.findLast(r=>r.name==='state');
  requireProof(board?.ok && board.player_view===1 && board.turn===task.turn &&
    board.state_sha256===task.state_sha256 && board.continuity_sha256===task.continuity_sha256 &&
    close.ok && close.request_id && close.saved && close.exited && close.restored && close.unlocked &&
    close.files_verified && close.pause_verified && close.record_seq===task.sequence &&
    same(task,close,['id','turn','latest_save']),'shutdown_pause_mismatch');
  const after = tail.slice(tail.indexOf(close)+1);
  const release = after.findIndex(r=>r.name==='release');
  const idle = r=>r.name==='read_game' && r.ok && r.busy===false && r.running===false &&
    r.connected===false && r.inGame===false && r.recovery_required===false;
  requireProof(release>0 && after[release].ok && after.filter(r=>r.name==='release').length===1 &&
    after.slice(0,release).some(idle) && after.slice(0,release).some(r=>r.name==='game_status' &&
      r.ok===false && r.error==='illegal') && after.slice(release+1).some(r=>idle(r) && r.held===false) &&
    after.at(-1).time<=final.time,'release_mismatch');
  return {...proof,released:true,revoked:true,shutdown_request_id:city?s.shutdown.request_id:null};
}
// A stop can only drain an already active window and close the game.
export const needsRunningGrant = name => (writes.has(name) && !popup.has(name) && name!=='close_game');
const identifiers = ['id','record_mode','request_id','session_id','instance_id','latest_save','loaded','error','raw_error','effect','pending_action','action_path'];
const flags = ('ok turn year player_view protocol execution_records lifecycle_receipts game_reports lease_timing turn_progress action_paths busy running connected inGame in_game recovery_required admitted dispatched ' +
  'verified record_seq game_pid active attached pause_verified saved exited restored unlocked status turn_limit action_turn_limit ' +
  'stopping turn_limit_reached turn_before turn_after turn_ended turn_advanced action_applied requires_response raw_ok acknowledgement ' +
  'changed').split(' ');

function summary(name, value) {
  const row = {};
  for (const field of identifiers) {
    const v = value[field];
    if (v === null || (typeof v === 'string' && /^[a-zA-Z0-9._:-]{1,120}$/.test(v))) row[field] = v;
  }
  for (const field of flags) {
    const v = value[field];
    if (v === null || typeof v === 'boolean' || Number.isSafeInteger(v)) row[field] = v;
  }
  if (name==='dialog' && typeof value.checkpoint_pending==='boolean') {
    row.checkpoint_pending=value.checkpoint_pending;
    if (Array.isArray(value.window_actions))
      row.window_actions=value.window_actions.filter(a=>['respond','close-city','produce','rates'].includes(a));
  }
  if (name === 'read_game') {
    row.held = value.holder !== null || value.source !== null;
    for (const key of ['fresh','live_probe','view_busy','desktop_paused'])
      if (typeof value[key]==='boolean') row[key]=value[key];
    if (Number.isSafeInteger(value.probe_ms) && value.probe_ms>=0) row.probe_ms=value.probe_ms;
    if (['writing','busy','timeout','not_connected','system_dialog','turn_changed'].includes(value.busy_reason))
      row.busy_reason=value.busy_reason;
  }
  if (name === 'server_info' && value.access === 'player') row.access = 'player';
  if (name === 'close_game') row.files_verified = value.files?.verified === true;
  if (name === 'state') {
    if (Array.isArray(value.cities)) row.cities = value.cities.length;
    if (Array.isArray(value.units)) row.units = value.units.length;
  }
  return row;
}

// Keep the actual window identity in memory. An unrelated prompt, even one
// over the city screen, can never authorize a cleanup action.
function visibleWindow(value) {
  if (!value.ok || !value.in_game || value.desktop_paused || value.unidentified_modal ||
      value.dialog !== null || value.tax_window !== null) return;
  const city = value.city_window;
  if (city === null && !value.dialog_id) return null;
  if (!city || city.modal !== true || typeof value.dialog_id!=='string' || !value.dialog_id ||
      !(typeof city.name==='string' && city.name.trim() || Number.isSafeInteger(city.city) && city.city>=0)) return;
  return JSON.stringify([value.dialog_id,city.name,city.city]);
}

// Timeouts while issuing or verifying a SAVE are not safe to retry. Only the
// read preceding the save can carry this explicit non-dispatch proof.
function preSave(cp,turn) {
  return cp?.stage==='pre_save' && cp.save_dispatched===false && cp.turn===turn &&
    cp.ok===false && cp.pending===true && cp.verified===false && !cp.latest_save && !cp.redirected &&
    ['timeout','modal_open','not_your_turn'].includes(cp.error);
}

export function observeSegment({task, segment, stateDigest, event, archive, fail}) {
  const {mode,start,limit,runId} = segment;
  if (!['managed','generic'].includes(task.recordMode)) throw Error('invalid_record_mode');
  const registrations = new Set();
  let pending, fence, answering, sample, follow, modal, crossing, registeredDigest;
  let arriving, observedWindow, observedAction, confirmedWindow, discardedWindow, cityLock;
  let arrivalRequest, windowFloor;
  let following, clearState, settleRequest, canSettle, needsSave;
  const currentTurn=()=>arriving??turn;
  let windowKey, freshBoard, owned;
  const mayCloseCity = () => fence?.windowKey && !fence.attempted &&
    fence.windowKey === windowKey && owned;
  function interrupt() {
    if (modal || arriving || follow || segment.protect || fence || !ready() || !owned || pending || inflight || released || closed ||
        windowKey===undefined || (windowKey===null && !freshBoard)) return fail('unsafe_interruption');
    fence = {turn,windowKey,board,attempted:false};
    // Require a second, independent observation after model cancellation.
    windowKey = undefined;
    freshBoard = owned = false;
    return {turn,sequence,city_window:Boolean(fence.windowKey)};
  }
  function mayRegister({action,parameters,turn:expected,action_request_id:key}) {
    if (discardedWindow || cityLock || registrations.has(key)) return false;
    if (arriving && (expected!==arriving || action!==observedAction || !observedWindow ||
        !confirmedWindow || parameters?.dialog_id!==observedWindow ||
        (windowFloor!==undefined && (!needsSave || stopping)))) return false;
    if (modal && (!confirmedWindow || stopping || fence || !ready() || needsSave ||
        action!=='respond' || parameters?.dialog_id!==modal.target.id ||
        expected!==turn || sample?.signature!==modal.target.signature)) return false;
    if (follow && (!confirmedWindow || stopping || fence || !ready() || !needsSave ||
        action!==follow.target.action || parameters?.dialog_id!==follow.target.id ||
        expected!==arriving || sample?.signature!==follow.target.signature)) return false;
    if (segment.continuedFrom && !ready()) return false;
    return !fence || Boolean(!pending && !inflight && !released && action==='close-city' && mayCloseCity() && expected===fence.turn &&
      parameters?.dialog_id===JSON.parse(fence.windowKey)[0]);
  }
  // The old window may expire before registration. Never synthesize a game
  // action or attach its ID to an unrelated, subsequently observed window.
  function refusedWindow({action_request_id:key,action,id:gid,instance_id:game,turn:expected,parameters}) {
    if (follow || task.recordMode!=='managed' || segment.protect || !(ready() || (mode==='new' && bound && lease && player)) ||
        fence || released || closed ||
        pending || inflight || !key || registrations.has(key) || gid!==id || game!==instance ||
        expected!==currentTurn() || expected>limit || !confirmedWindow || !observedWindow ||
        parameters.dialog_id!==observedWindow ||
        !(action===observedAction || (action==='produce' && observedAction==='close-city' && !arriving))) return false;
    registrations.add(key);
    discardedWindow={id:observedWindow,key};
    following=undefined;
    confirmedWindow=false;
    return true;
  }
  function registered(request) {
    const {action_request_id:key, action, id:gid, instance_id:game, turn:expected} = request;
    if (!lease || !bound || released || closed || task.recordMode!=='managed' ||
        game!==instance || gid!==id || pending || inflight || !key || registrations.has(key) ||
        !actions.has(action) || !Number.isSafeInteger(expected) || expected<1 || expected>limit) {
      fail('invalid_registration');
      return false;
    }
    registrations.add(key);
    pending={key,action,expected,digest:actionDigest(request)};
    return true;
  }
  const previous = task.segments.slice(0,-1);
  const switches = new Set();
  let switching;
  let id = task.id, pid = task.game_pid, instance = task.instance_id;
  let turn = mode === 'new' ? 0 : start, sequence = task.sequence;
  let latest = task.latest_save, inflight;
  let player, lease, bound, resumed, active, dialog, checked, changed;
  let baseline, board, continuity, closed, released, idle, exitRead, exitStatus, stopping;
  const unique = (field, value) => !previous.some(s => s[field] === value);
  const ready = () => player && lease && bound && checked &&
    (mode === 'new' || (resumed && active && dialog));
  const progress = () => ({id,game_pid:pid,instance_id:instance,turn,sequence,
    latest_save:latest,state_sha256:board,continuity_sha256:continuity,changed:Boolean(changed),closed:Boolean(closed)});
  const sync = (phase,refusal,window_step,modal_step,turn_step,pending_save) =>
    archive({...progress(),phase,...(refusal && {refusal}),...(window_step && {window_step}),
      ...(modal_step && {modal_step}),...(turn_step && {turn_step}),...(pending_save && {pending_save})});
  function onSession(mcpSessionId) {
    if (!mcpSessionId || typeof mcpSessionId !== 'string' || segment.session_sha256) return fail('invalid_session');
    segment.session_kind = 'mcp';
    segment.session_sha256 = digest(mcpSessionId);
    if (!unique('session_sha256', segment.session_sha256)) fail('reused_session');
  }

  // Observe both starts and completions. A refused or lost attempt must never
  // qualify as proof of a successful operation.
  function onTool(name,phase,value) {
    const row = {name,phase};
    if (fence && phase==='started' && writes.has(name)) {
      if (name==='close-city' && mayCloseCity()) fence.attempted = true;
      else if (name!=='close_game' || !owned || !freshBoard || windowKey!==null || turn!==fence.turn ||
               pending || (fence.windowKey ? !fence.applied : board!==fence.board)) fail('unsafe_shutdown');
    }
    if (['get_context','list_rules','list_guides','write_notes','write_strategy','read_record','read_rule','read_guide'].includes(name))
      fail('unexpected_private_tool');
    if (writes.has(name)) {
      if (phase==='started') {
        if (discardedWindow && name!=='confirm_turn') fail('unverified_window_change');
        answering = undefined;
        if (name==='labor' && value?.parameters && ready() && !fence && !stopping && !arriving && !modal &&
            value.turn===turn && value.id===id && value.instance_id===instance &&
            value.lease_sha256===lease && value.request_id &&
            (task.recordMode==='generic' || (pending?.key===value.request_id && pending.digest===value.action_digest)))
          answering=value;
        if (actions.has(name) && value?.dialog_id && !fence && !segment.protect && ready() && !stopping &&
            confirmedWindow && observedWindow && observedWindow===value.dialog_id &&
            (observedAction===name || (name==='produce' && observedAction==='close-city' && !arriving)) &&
            value.turn===currentTurn() && value.id===id && value.instance_id===instance &&
            value.lease_sha256===lease && value.request_id && /^[a-f0-9]{64}$/.test(value.action_digest) &&
            (task.recordMode==='generic' || (pending?.key===value.request_id && pending.digest===value.action_digest)))
          answering = {...value,sample,needsSave};
        if (name==='confirm_turn') {
          if (!modal || !crossing || crossing.request || !ready() || pending || segment.protect || stopping ||
              fence || follow || arriving || task.recordMode!=='managed' || !value ||
              value.id!==id || value.instance_id!==instance || value.lease_sha256!==lease ||
              value.origin_request_id!==modal.request || value.turn!==turn+1 || value.turn>limit ||
              !/^[a-f0-9-]{36}$/.test(value.request_id) || registrations.has(value.request_id))
            return fail('unverified_turn');
          registrations.add(value.request_id);
          row.request_id=crossing.request=value.request_id;
          row.origin_request_id=modal.request;
          row.turn=turn+1;
        } else if (modal && (!answering || name!=='respond' || needsSave ||
            !sample || sample.signature!==modal.target.signature || value.dialog_id!==modal.target.id))
          return fail('unverified_modal');
        if (follow && (!answering || name!==follow.target.action || !needsSave ||
            sample?.signature!==follow.target.signature || value.dialog_id!==follow.target.id))
          return fail('unverified_window_follow');
        if (name==='settle_checkpoint') {
          if (segment.protect || fence || !ready() || pending || !canSettle || arriving!==turn+1 ||
              windowFloor!==undefined && (value?.id!==id || value.instance_id!==instance ||
                value.turn!==arriving || value.lease_sha256!==lease) ||
              !/^[a-f0-9-]{36}$/.test(value?.request_id) || registrations.has(value.request_id))
            return fail('unsafe_checkpoint');
          row.request_id=settleRequest=value.request_id;
          registrations.add(settleRequest);
        }
        if (arriving && name!=='settle_checkpoint' && (!['respond','close-city','rates'].includes(name) ||
            windowFloor!==undefined && !answering?.needsSave))
          return fail('unsettled_checkpoint');
        if (name!=='settle_checkpoint') following=undefined;
        canSettle=clearState=needsSave=false;
        confirmedWindow=false;
        observedWindow=undefined;
        windowKey = undefined;
        freshBoard = owned = false;
        if (inflight) fail('overlapping_writes');
        if (['start_game','resume_game','close_game'].includes(name)) {
          if (switches.has(name)) fail('repeated_game_switch');
          switches.add(name);
          const hex = field => typeof field==='string' && /^[0-9a-f]{64}$/.test(field);
          if (!hex(value?.digest) || !hex(value?.intent_sha256) ||
              typeof value?.request_id!=='string' || !/^[0-9a-f-]{36}$/.test(value.request_id)) {
            return fail('invalid_switch_intent');
          }
          switching = value.request_id;
          Object.assign(row,{request_id:switching,digest:value.digest,intent_sha256:value.intent_sha256});
        }
        inflight = name;
      } else if (phase==='completed') {
        if (inflight!==name) fail('unmatched_write');
        if (switching) {
          if (value?.request_id!==switching) return fail('switch_request_mismatch');
          switching = undefined;
          if (value.receipt_source==='lookup') {
            if (!['player_transport','player_timeout'].includes(value.transport_error) ||
                typeof value.lookup_sha256!=='string' || !/^[0-9a-f]{64}$/.test(value.lookup_sha256))
              return fail('invalid_lookup_evidence');
            Object.assign(row,{transport_error:value.transport_error,lookup_sha256:value.lookup_sha256});
          } else if (value.receipt_source!=='wire') return fail('invalid_receipt_source');
          row.receipt_source=value.receipt_source;
        }
        inflight = undefined;
      }
    }
    if (segment.protect && actions.has(name)) fail('protection_violation');
    if (writes.has(name) && (!lease || released || closed)) fail('write_without_lease');
    if ((name === 'start_game' && (mode !== 'new' || bound)) ||
        (name === 'resume_game' && (mode !== 'paused' || bound))) fail('unexpected_game_switch');
    if (actions.has(name) && !ready() &&
        !(popup.has(name) && bound && (checked || mode === 'new'))) fail('write_before_verification');
    if (phase==='started' && task.recordMode==='managed' && actions.has(name) && pending?.action!==name)
      fail('unregistered_action');
    if (name === 'close_game' && (!ready() || !board)) fail('close_without_evidence');
    if (phase === 'started') return event(row);
    if (phase !== 'completed') return;
    if (typeof value?.ok !== 'boolean') {
      event({...row,unverified:true});
      fail('missing_' + name);
      return;
    }
    Object.assign(row,summary(name,value));
    if ((name==='dialog' || actions.has(name)) && (value.interface_error==='unsupported_interface' ||
        value.error==='unsupported_interface')) {
      event({...row,unverified:true,interface_error:'unsupported_interface'});
      return fail('unsupported_interface');
    }
    if (name==='dialog') {
      confirmedWindow=false;
      // A bare city lock can precede the actual window. A dialog covering
      // that lock is still a valid target for respond.
      const city=value.city_window;
      cityLock=Boolean(!value.dialog && city && !(typeof city.name==='string' && city.name.trim()));
      // The normal player may close a bound modeless city after a
      // production prompt. This is not an interruption cleanup permit.
      const modeless=city?.modal===false && Number.isSafeInteger(city.city) && city.city>0 &&
        value.dialog===null && value.tax_window===null &&
        Array.isArray(value.window_actions) && value.window_actions.includes('close-city');
      observedAction=value.dialog ? 'respond' :
        city && !cityLock && (city.modal===true || modeless) && !value.tax_window ? 'close-city' :
        !city && value.tax_window ? 'rates' : undefined;
      clearState=canSettle=false;
      const local=row.turn===currentTurn() && row.game_pid===pid && row.ok && row.in_game &&
        !value.unidentified_modal && !value.desktop_paused;
      observedWindow=local && observedAction && typeof value.dialog_id==='string' && value.dialog_id
        ? value.dialog_id : local && visibleWindow(value)===null ? '' : undefined;
      needsSave=local && value.checkpoint_pending===true && arriving===row.turn;
      sample=local && value.window_actions?.length===1 && value.window_actions[0]===observedAction
        ? windowSample(value,pid) : undefined;
      if (windowFloor!==undefined && row.ok) {
        if (!needsSave) return fail('unverified_checkpoint');
        if (observedWindow) {
          const serial=generation(observedWindow,pid);
          if (!serial || serial<windowFloor || (!sample && !modeless) ||
              value.window_actions?.length!==1 || value.window_actions[0]!==observedAction)
            return fail('unverified_window_change');
          windowFloor=serial;
        } else if (observedWindow==='' && (value.dialog_id!==null || value.dialog_open ||
            value.window_actions?.length!==0)) return fail('unverified_checkpoint');
      }
      crossing=undefined;
      if (value.turn_candidate!==undefined || value.waiting_turn_request!==undefined) {
        const later=value.turn_candidate!==undefined;
        const current=windowSample(value,pid);
        const clear=visibleWindow(value)===null && value.dialog_id===null && !value.dialog_open;
        if (!modal || !modal.endTurn || !ready() || segment.protect || stopping || pending || fence || follow ||
            arriving || !row.ok || !row.in_game || row.game_pid!==pid || value.unidentified_modal ||
            value.desktop_paused || !canLeave(modal.target) || row.turn!==turn+Number(later) || row.turn>limit ||
            value.checkpoint_pending!==false || value.window_actions?.length!==0 || value.pending_window_request!==undefined ||
            (later ? value.turn_candidate!==modal.request || value.waiting_turn_request!==undefined ||
              !clear && !arrivalPrompt(modal.target,current) : value.waiting_turn_request!==modal.request || !clear))
          return fail('unverified_turn');
        if (later) {
          crossing={window:current?.id??null};
          row.turn_candidate=modal.request;
          if(current) row.prompt_sha256=digest(current.id);
        } else row.waiting_turn_request=modal.request;
      } else if (modal) {
        if (!local || !sample || needsSave || value.pending_window_request!==modal.request ||
            !currentPrompt(modal.target,sample) || segment.protect || fence || stopping)
          return fail('unverified_modal');
        row.pending_window_request=modal.request;
        row.prompt_sha256=digest(sample.id);
        modal.target=sample;
      } else if(value.pending_window_request!==undefined) return fail('unverified_modal');
      windowKey = row.turn===turn && row.game_pid===pid ? visibleWindow(value) : undefined;
      freshBoard = owned = false;
      if (fence && windowKey!==(fence.applied ? null : fence.windowKey)) fail('shutdown_window_changed');
    }
    if (name==='state') {
      clearState=Boolean(observedWindow==='' && row.ok && row.game_pid===pid && row.turn===currentTurn() &&
        row.in_game && row.player_view===1 && visibleWindow(value)===null && !value.dialog_open &&
        (windowFloor===undefined || value.human_turn===true) &&
        Array.isArray(value.tiles) && Array.isArray(value.units) && Array.isArray(value.cities) && value.civ);
      canSettle=confirmedWindow=false;
    }
    if (name==='read_game' && !closed && !released) {
      const verifiedTarget=modal ? row.recovery_required===true && value.pending_dialog===true &&
        !row.stopping && !value.rotating && !needsSave && sample?.signature===modal.target.signature :
        follow ? row.recovery_required===true && value.pending_dialog===true &&
        !row.stopping && !value.rotating && needsSave && sample?.signature===follow.target.signature :
        row.recovery_required===false && value.pending_dialog===false;
      confirmedWindow=Boolean((observedWindow || clearState) && row.ok && row.busy===false && verifiedTarget &&
        (windowFloor===undefined || (!row.stopping && !value.rotating)) &&
        row.connected===true && row.inGame===true && !value.desktop_paused &&
        value.holder===runId && value.source==='mcp' && row.id===id && row.instance_id===instance &&
        (row.turn==null || row.turn===currentTurn()));
      if (modal && confirmedWindow) row.pending_window_request=modal.request;
      canSettle=!modal && !follow && confirmedWindow && clearState && needsSave && !row.stopping && !value.rotating;
      const prior=discardedWindow??following;
      if (prior && confirmedWindow && !row.stopping && !value.rotating && observedWindow!==prior.id &&
          observedWindow!==prior.last) {
        row.reobserved_action_request_id=prior.key;
        row.reobserved_dialog_sha256=digest(observedWindow);
        following={...prior,last:observedWindow};
        discardedWindow=undefined;
      }
      owned = row.ok && row.busy===false && row.recovery_required===false && !value.pending_dialog &&
        row.connected===true && row.inGame===true && !value.desktop_paused && value.holder===runId && value.source==='mcp' &&
        row.id===id && row.instance_id===instance && (row.turn==null || row.turn===turn);
    }
    if (fence && name==='close-city') {
      if (!fence.attempted || !row.ok || !row.dispatched || !row.action_applied || row.effect!=='applied' ||
          row.turn_before!==fence.turn || row.turn_after!==fence.turn || row.requires_response ||
          row.recovery_required || value.pending_dialog || value.record_error || row.admitted===false ||
          !Number.isSafeInteger(row.record_seq) || row.record_seq<=sequence) fail('unconfirmed_city_close');
      else fence.applied = true;
    }
    if (name === 'server_info') {
      player = row.ok && row.access === 'player' && row.player_view === 1 && row.protocol===6 &&
        !Object.hasOwn(value,'turn_records') && row.lifecycle_receipts===1 && row.game_reports===2 && row.lease_timing===1 && row.turn_progress===1 && row.action_paths===1 && row.execution_records===2 && row.record_mode===task.recordMode;
      if (!player) fail('invalid_player_scope');
    } else if (!player) fail('unverified_player_scope');
    if (name === 'claim' && row.ok) {
      if (!value.lease || value.client !== runId || !segment.session_sha256 || released) fail('claim_identity');
      else {
        const hash = digest(value.lease);
        if (!unique('lease_sha256',hash) || (lease && lease !== hash)) fail('reused_lease');
        row.lease_sha256 = segment.lease_sha256 = lease = hash;
      }
    }
    if (name === 'read_game' && row.ok && row.stopping) stopping = true;
    if (writes.has(name) && (row.ok || row.dispatched) && !row.request_id) fail('missing_request_id');
    if (row.ok && (name === 'start_game' || name === 'resume_game')) {
      if (!row.id || row.player_view !== 1 || !/^[a-f0-9]{32}$/.test(row.instance_id)
          || !Number.isSafeInteger(row.game_pid) || row.game_pid < 1 || row.turn !== start) fail('invalid_binding');
      if (mode === 'paused') {
        if (row.id !== id || row.instance_id === instance || !unique('instance_id',row.instance_id) || row.loaded !== latest ||
            row.attached !== false || row.pause_verified !== true || row.record_seq !== sequence) fail('wrong_reload');
        else resumed = true;
      }
      id = row.id;
      instance = row.instance_id;
      pid = row.game_pid;
      bound = true;
    }
    if (name === 'recover_game' && row.ok && mode === 'active' && !bound) {
      if (!lease || row.id !== id || row.instance_id !== instance || row.turn !== start ||
          row.recovery_required !== false || !row.active || !row.running || !row.in_game ||
          value.state?.game_pid !== pid || value.state?.player_view !== 1 || value.dialog !== null) fail('wrong_recovery');
      else bound = resumed = true;
    }
    if (bound && ((row.session_id && row.session_id !== id) || (row.id && row.id !== id)
        || (row.instance_id && row.instance_id !== instance) || (row.game_pid && row.game_pid !== pid))) fail('identity_changed');
    if (row.ok && resumed && !ready()) {
      if (name === 'game_status') active = value.active === true && value.session?.id === id &&
        value.session.instance_id === instance && value.session.turn === start && value.session.status === 'active'
        && value.game?.running === true && value.game.in_game === true;
      if (name === 'dialog') row.clear = dialog = row.in_game && value.dialog === null &&
        value.city_window === null && value.tax_window === null;
    }
    let refusal;
    if (value.labor_verified!==undefined || value.error==='labor_blocked' ||
        (name==='labor' && row.dispatched===false && (value.labor_attempt || row.raw_error==='game_fault'))) {
      const p=value.labor_attempt, args=answering?.parameters;
      if (name!=='labor' || !args || !p || value.labor_verified!==true || row.request_id!==answering.request_id ||
          value.action_path!=='game_resources' || !['owner','point','ready'].includes(p.stage) || !isDeepStrictEqual(p,{
            v:2,city:args.city,x:args.x,y:args.y,assignment:args.assignment,game_pid:pid,turn,
            input:'none',closed:true,stage:p.stage}) ||
          row.session_id!==id || row.instance_id!==instance || row.game_pid!==pid || row.admitted===false ||
          row.turn_before!==turn || row.turn_after!==turn || row.turn_advanced!==false ||
          row.ok!==false || row.raw_ok!==false || row.error!=='labor_blocked' || row.raw_error!=='game_fault' ||
          row.effect!=='blocked' || row.dispatched!==false || row.action_applied!==false || row.acknowledgement!==false ||
          row.recovery_required!==false || row.requires_response!==false || row.record_seq!==sequence+2 ||
          value.pending_action!==null || value.record_error || value.unidentified_modal || value.window_resolved ||
          value.checkpoint || value.expired_dialog_id!==undefined ||
          ['dialog_id','dialog','city_window','tax_window'].some(k=>value[k]!==null))
        return fail('unverified_labor_refusal');
      const {city, ...labor}=p;
      refusal={request_id:row.request_id,command:name,turn,instance_id:instance,labor,
        ...(task.recordMode==='managed' && {action_digest:answering.action_digest})};
      row.labor_stage=p.stage;
      board=continuity=undefined;
    }
    if (actions.has(name) && value.expired_dialog_id!==undefined) {
      if (follow) return fail('unverified_window_follow');
      const cp=value.checkpoint, expected=currentTurn();
      if (!answering || row.request_id!==answering.request_id || value.expired_dialog_id!==answering.dialog_id ||
          row.session_id!==id || row.instance_id!==instance || row.game_pid!==pid || row.admitted===false ||
          row.turn_before!==expected || row.turn_after!==expected || row.turn_advanced!==false ||
          row.ok!==false || row.raw_ok!==false || row.error!=='stale_dialog' || row.raw_error!=='stale_dialog' ||
          row.effect!=='blocked' || row.dispatched!==false || row.action_applied!==false || row.acknowledgement!==false ||
          row.recovery_required!==Boolean(modal) || value.record_error || value.pending_action || value.unidentified_modal ||
          value.window_resolved || typeof value.requires_response!=='boolean' || row.record_seq!==sequence+2 ||
          (value.dialog_id!==null && (typeof value.dialog_id!=='string' || value.dialog_id===answering.dialog_id)) ||
          (cp && !(arriving && cp.turn===arriving && cp.error==='modal_open' &&
            cp.pending===true && cp.verified===false && cp.ok===false))) return fail('unverified_window_change');
      refusal={request_id:row.request_id,command:name,turn:expected,instance_id:instance,
        expired_dialog_id:answering.dialog_id,dialog_id:value.dialog_id,
        ...(task.recordMode==='managed' && {action_digest:answering.action_digest})};
      row.expired_dialog_sha256=digest(answering.dialog_id);
      discardedWindow={id:answering.dialog_id,key:row.request_id};
      board=continuity=undefined;
    }
    if (actions.has(name) && task.recordMode==='managed') {
      // A rejected parameter substitution can echo the registered request ID
      // without consuming it. Even an admitted, blocked attempt needs a new
      // execution record, corroborated against the archive at the boundary.
      if (!pending || pending.key!==row.request_id || pending.action!==name) fail('unregistered_action');
      else if (row.admitted===false || value.record_error || typeof row.dispatched!=='boolean' ||
          !Number.isSafeInteger(row.record_seq) || row.record_seq<=sequence ||
          (row.turn_before!=null && row.turn_before!==pending.expected)) fail('unconfirmed_action');
      else {
        registeredDigest=pending.digest;
        pending=undefined;
      }
    }
    if (actions.has(name) && row.dispatched) {
      if (row.turn_after > limit || row.turn_after > turn+1 && turn > 0) fail('turn_out_of_range');
      if (row.action_applied && row.turn_before === start && row.turn_after === start &&
          !popup.has(name) && name!=='activate' && name!=='end-turn') changed = true;
      board = continuity = undefined;
    }
    const old = sequence;
    if (Number.isSafeInteger(row.record_seq)) {
      if (row.record_seq < sequence) fail('execution_regression');
      sequence = Math.max(sequence,row.record_seq);
    }
    if (name==='settle_checkpoint') {
      if (!row.ok || !row.verified || row.request_id!==settleRequest || !settleRequest ||
          row.id!==id || row.instance_id!==instance || row.game_pid!==pid ||
          row.turn!==arriving || row.recovery_required || 'record_seq' in value)
        return fail('unverified_checkpoint');
      settleRequest=arriving=undefined;
    }
    const cp = name==='settle_checkpoint' ? value : value.checkpoint;
    let windowStep, modalStep, turnStep, pendingSave;
    if (name==='confirm_turn') {
      if (!crossing?.request || !modal?.endTurn || value.origin_request_id!==modal.request ||
          row.request_id!==crossing.request || value.observed_dialog_id!==crossing.window ||
          !row.ok || row.verified!==true || row.recovery_required!==false || row.dispatched!==false ||
          row.id!==id || row.session_id!==id || row.instance_id!==instance || row.game_pid!==pid ||
          row.turn!==turn+1 || row.turn_after!==row.turn || row.turn_before!==turn || row.record_seq!==old+1 ||
          value.checkpoint || value.effect || value.turn_advanced || value.record_error || value.admitted===false ||
          !/^[a-f0-9]{64}$/.test(value.record_hash)) return fail('unverified_turn');
      row.origin_request_id=modal.request;
      row.record_hash=value.record_hash;
      row.arrived_turn=arriving=row.turn;
      arrivalRequest=row.request_id;
      if(crossing.window)row.prompt_sha256=digest(crossing.window);
      const {request,seq,action}=modal;
      turnStep={request,seq,action,id,instance_id:instance,game_pid:pid,turn,request_id:row.request_id,
        dialog_id:crossing.window,record_hash:row.record_hash};
      crossing=modal=board=continuity=undefined;
    }
    if (actions.has(name) && (modal || value.pending_window_request!==undefined)) {
      const first = !modal;
      if (follow || arriving || task.recordMode!=='managed' || segment.protect || fence ||
          row.game_pid!==pid || row.session_id!==id || row.instance_id!==instance || !registeredDigest ||
          !ready() || value.record_error || row.admitted===false || row.turn_before!==turn)
        return fail('unverified_modal');
      if (first) {
        const target=modalOrigin(name,value,pid,turn);
        if (!target || value.pending_window_request!==row.request_id || row.record_seq!==old+2 ||
            row.recovery_required!==true || answering) return fail('unverified_modal');
        modal={request:row.request_id,seq:sequence,action:registeredDigest,target,endTurn:name==='end-turn'};
      } else if (!answering || answering.sample?.signature!==modal.target.signature ||
          name!=='respond' || row.request_id!==answering.request_id ||
          !refusal && !(row.ok===true && row.dispatched===true && row.action_applied===true &&
          row.acknowledgement===false && (row.effect==='applied' || row.effect==='partial')))
        return fail('unverified_modal');
      const vanished=refusal && modal.endTurn && value.dialog_id===null && promptEnded(modal.target,value,pid,false);
      const advanced=row.turn_advanced===true, final=advanced || !vanished && row.requires_response===false;
      if (row.turn_after!==turn+Number(advanced) || row.turn_advanced!==advanced ||
          row.recovery_required!==!final || sequence!==old+2+Number(final)+Number(advanced) ||
          advanced && !(cp?.turn===turn+1 && (cp.verified===true || preSave(cp,turn+1) ||
            row.requires_response===true && cp.pending===true && cp.error==='modal_open')))
        return fail('unverified_modal');
      const {target,endTurn,...origin}=modal;
      modalStep={...origin,id,instance_id:instance,turn,game_pid:pid,request_id:row.request_id,
        action_digest:registeredDigest,advanced,final,prompt:final && row.requires_response===true,
        ...(!first && {reply:target.id}),dialog_id:value.dialog_id};
      row.pending_window_request=modal.request;
      if (final) {
        if (modalStep.prompt ? !advanced || !arrivalPrompt(target,windowSample(value,pid)) :
            !promptEnded(target,value,pid,advanced))
          return fail('unverified_modal');
        modal=undefined;
      }
      else if (!first && !vanished) {
        const next=windowSample(value,pid);
        if (refusal ? (!currentPrompt(target,next) || next.serial<=target.serial) :
            !responsePrompt(target,next,value)) return fail('unverified_modal');
        modal.target=next;
      }
    }
    if (actions.has(name) && (follow || (arriving && (name==='close-city' || name==='rates') && row.effect==='unknown'))) {
      const next=followWindow(follow,answering?.sample,name,value,pid,arriving);
      if (next===undefined || !answering?.needsSave || !arriving || arriving!==turn+1 ||
          row.session_id!==id || row.instance_id!==instance || row.request_id!==answering.request_id ||
          row.record_seq!==old+2+(next?0:follow.requests.length) || (next===null && (cp.id!==id || cp.instance_id!==instance)))
        return fail('unverified_window_follow');
      windowStep={request_id:row.request_id,instance_id:instance,game_pid:pid,turn:arriving,command:name,
        requests:(next??follow).requests,target:answering.dialog_id,dialog_id:value.dialog_id,
        action_digest:answering.action_digest,final:next===null};
      follow=next;
      if (!follow) arriving=undefined;
    } else if (actions.has(name) && !refusal) {
      const advanced=row.turn_before===turn && row.turn_advanced===true;
      const follow=arriving===turn+1 && row.turn_before===arriving && row.turn_advanced===false;
      const applied=(advanced || follow) && row.turn_after===turn+1 && row.ok===true && row.dispatched===true &&
        row.action_applied===true && row.recovery_required===false &&
        (row.effect==='applied' || (follow && name==='respond' && row.effect==='partial')) &&
        row.game_pid===pid && !row.acknowledgement && !value.record_error && !value.unidentified_modal;
      if (preSave(cp,turn+1)) {
        // The arriving turn stays anchored to the advance. An answer can
        // retire one window, but is not itself a new arrival or a save.
        const prior=answering && generation(answering.dialog_id,pid);
        const next=generation(value.dialog_id,pid);
        if (!applied || !ready() || segment.protect || fence || stopping ||
            row.session_id!==id || row.instance_id!==instance || row.admitted===false ||
            row.acknowledgement!==false || row.pending_action || row.error ||
            (advanced ? arriving || name!=='end-turn' && !modalStep?.advanced :
              !arrivalRequest || !answering?.needsSave || !prior || answering.request_id!==row.request_id) ||
            row.record_seq!==old+2+Number(advanced)+Number(!!modalStep) ||
            (row.requires_response===true ? !next || prior && next<prior :
              row.requires_response!==false || row.effect!=='applied' || value.dialog_id!==null ||
              value.dialog!==null || value.city_window!==null || value.tax_window!==null))
          return fail('unverified_checkpoint');
        if (advanced) arrivalRequest=row.request_id;
        arriving=turn+1;
        windowFloor=next ?? (prior ? prior+1 : 0);
        row.checkpoint_stage=cp.stage;
        row.checkpoint_error=cp.error;
        row.save_dispatched=false;
        // Reuse the regular archive sync. Only an exceptional transition
        // needs to corroborate the missing/late prompt against the v2 log.
        if (!row.requires_response || cp.error!=='modal_open')
          pendingSave={id,instance_id:instance,game_pid:pid,turn:arriving,arrival:arrivalRequest,
            request_id:row.request_id,command:name,advanced,error:cp.error,target:answering?.dialog_id,
            action_digest:registeredDigest,dialog_id:value.dialog_id,effect:row.effect};
      } else if (cp?.stage!==undefined || cp?.save_dispatched!==undefined ||
          windowFloor!==undefined && !(follow && applied && cp?.verified===true) ||
          (advanced || follow) && cp?.verified!==true && !(cp?.error==='modal_open' && row.requires_response===true)) {
        return fail('unverified_checkpoint');
      } else {
        arriving=applied && row.requires_response===true &&
          cp?.ok===false && cp.verified===false && cp.pending===true && cp.turn===turn+1 &&
          cp.error==='modal_open' ? turn+1 : undefined;
        if (advanced && arriving) arrivalRequest=row.request_id;
      }
    }
    let phaseToSync;
    if (cp?.verified === true && (actions.has(name) || ['start_game','recover_game','settle_checkpoint'].includes(name))) {
      if (cp.ok!==true || cp.pending || cp.error || cp.id !== id || cp.instance_id !== instance || cp.turn !== turn+1 ||
          cp.turn > limit || cp.latest_save !== 'T'+String(cp.turn).padStart(4,'0')+'.SAV') fail('invalid_checkpoint');
      else {
        if (turn && !baseline) fail('missing_checkpoint_state');
        row.saved_turn = turn = cp.turn;
        row.latest_save = latest = cp.latest_save;
        windowFloor=arrivalRequest=undefined;
        board = continuity = baseline = undefined;
        phaseToSync = name === 'start_game' ? 'start_game' : 'checkpoint';
      }
    }
    if (name === 'state') freshBoard = owned = false;
    if (name === 'state' && row.ok && Array.isArray(value.tiles) && Array.isArray(value.units) &&
        Array.isArray(value.cities) && value.civ) {
      if (!bound || !row.in_game || row.player_view !== 1 || row.game_pid !== pid)
        fail('invalid_full_state');
      else if (row.turn===turn) {
        try {
          row.state_sha256 = board = stateDigest(value);
          freshBoard = windowKey===null && visibleWindow(value)===null;
          const {notice,...stable} = value;
          row.continuity_sha256 = continuity = stateDigest(stable);
          baseline ??= continuity;
          if (!checked && mode === 'paused') row.notice_changed = board !== task.state_sha256;
          if (!checked && ((mode === 'active' && (!segment.protect || task.state_sha256) && board !== task.state_sha256) ||
              (mode === 'paused' && continuity !== task.continuity_sha256))) fail('state_mismatch');
          else checked = true;
          row.entry_verified = Boolean(ready());
        } catch { fail('invalid_state_graph'); }
      }
    }
    if (name === 'close_game' && row.ok) {
      if (row.id !== id || row.turn !== turn || !row.saved || !row.exited || !row.restored || !row.unlocked ||
          !row.files_verified || !row.latest_save || !row.pause_verified || !Number.isSafeInteger(row.record_seq) ||
          value.warning || value.warnings || value.files?.warning ||
          value.files?.note || row.recovery_required) fail('closure_unverified');
      else {
        latest = row.latest_save;
        closed = true;
        phaseToSync = 'close_game';
      }
    }
    if (name === 'read_game' && row.ok && row.busy===false && row.recovery_required===false) {
      if (closed && row.running === false && row.connected === false && row.inGame === false) exitRead = true;
      if (released) idle = !row.held && (closed ? exitRead && !row.inGame && !row.connected && row.running === false
        : row.connected === true && row.inGame === true);
    }
    if (exitRead && name === 'game_status' && value.error === 'illegal' &&
        value.reason === '没有进行中的游戏局；给出目录') exitStatus = true;
    if (name === 'release' && row.ok && lease) released = true;
    if (bound) {
      row.session_id ??= id;
      row.instance_id ??= instance;
    }
    event(row);
    if (phaseToSync || (sequence > old && turn)) sync(phaseToSync ?? 'record',refusal,windowStep,modalStep,turnStep,pendingSave);
  }
  function finish() {
    if (discardedWindow) fail('unverified_window_change');
    if (inflight) fail('missing_completion');
    if (pending) fail('unmatched_registration');
    if (modal || follow || arriving || settleRequest || !ready() || !baseline || !board) fail('incomplete_evidence');
    if (!released || !idle) fail('missing_release');
    if (closed && (!exitRead || !exitStatus)) fail('exit_unverified');
    if (!fence && segment.finish === 'change' && (!changed || continuity === baseline || !latest?.startsWith('P'))) fail('missing_change');
    return {...progress(),stopping:Boolean(stopping)};
  }
  return {onSession,onTool,finish,progress,registered,refusedWindow,interrupt,mayRegister,pendingWindow:()=>modal?.request};
}
