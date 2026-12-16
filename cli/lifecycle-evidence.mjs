// A player segment is accepted from native MCP receipts, never model prose.
// Credentials and complete tool payloads must not enter the task or event log.
import { createHash } from 'node:crypto';

export const digest = value => createHash('sha256').update(value).digest('hex');
const actions = new Set(['end-turn','found-city','move','goto','close-city','respond','activate','order','produce','rates','revolt']);
const writes = new Set([...actions,'start_game','resume_game','write_strategy','write_notes','close_game']);
const popup = new Set(['respond','close-city']);
const identifiers = ['id','record_mode','request_id','session_id','instance_id','plan_id','latest_save','loaded','error','raw_error','effect','pending_action'];
const flags = ('ok turn year player_view turn_records execution_records busy running connected inGame in_game recovery_required admitted dispatched ' +
  'verified record_seq game_pid active attached pause_verified saved exited restored unlocked status turn_limit action_turn_limit ' +
  'stopping turn_limit_reached turn_before turn_after turn_ended turn_advanced action_applied requires_response raw_ok acknowledgement ' +
  'steps_count step changed').split(' ');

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
  if (name === 'read_game') row.held = value.holder !== null || value.source !== null;
  if (name === 'server_info' && value.access === 'player') row.access = 'player';
  if (name === 'close_game') row.files_verified = value.files?.verified === true;
  if (name === 'state') {
    if (Array.isArray(value.cities)) row.cities = value.cities.length;
    if (Array.isArray(value.units)) row.units = value.units.length;
  }
  return row;
}

export function observeSegment({task, segment, stateDigest, event, archive, fail}) {
  const {mode,start,limit,runId} = segment;
  const v2 = Boolean(task.recordMode);
  const registrations = new Set();
  let pending;
  function registered({action_request_id:key, action, id:gid, instance_id:game, turn:expected}) {
    if (!lease || !bound || released || closed || task.recordMode!=='managed' ||
        game!==instance || gid!==id || pending || inflight || !key || registrations.has(key) ||
        !actions.has(action) || !Number.isSafeInteger(expected) || expected<1 || expected>limit) {
      fail('invalid_registration');
      return false;
    }
    registrations.add(key);
    pending={key,action,expected};
    return true;
  }
  const previous = task.segments.slice(0,-1);
  const switches = new Set();
  let id = task.id, pid = task.game_pid, instance = task.instance_id;
  let turn = mode === 'new' ? 0 : start, sequence = task.sequence;
  let latest = task.latest_save, planTurn = task.planTurn, planId, inflight;
  let player, lease, bound, resumed, context, active, dialog, notes, strategy, checked, changed;
  let baseline, board, continuity, noteTurn, closed, released, idle, exitRead, exitStatus, stopping;
  const unique = (field, value) => !previous.some(s => s[field] === value);
  const ready = () => player && lease && bound && checked &&
    (mode === 'new' || (resumed && active && dialog &&
      (v2 || (context && (segment.protect || task.bootstrap || (notes && (!task.planTurn || strategy)))))));
  const progress = () => ({id,game_pid:pid,instance_id:instance,turn,sequence,planTurn,
    latest_save:latest,state_sha256:board,continuity_sha256:continuity,changed:Boolean(changed),closed:Boolean(closed)});
  const sync = phase => archive({...progress(),phase});
  function onSession(nativeId) {
    if (!nativeId || typeof nativeId !== 'string' || segment.session_sha256) return fail('invalid_session');
    segment.session_sha256 = digest(nativeId);
    if (!unique('session_sha256', segment.session_sha256)) fail('reused_session');
  }

  // Observe both starts and completions. A refused or lost attempt must never
  // qualify as proof of a successful operation.
  function onTool(name,phase,value) {
    const row = {name,phase};
    if (v2 && ['write_notes','write_strategy','read_record','read_rule','read_guide'].includes(name))
      fail('unexpected_private_tool');
    if (writes.has(name)) {
      if (phase==='started') {
        if (inflight) fail('overlapping_writes');
        if (['start_game','resume_game','close_game'].includes(name)) {
          if (switches.has(name)) fail('repeated_game_switch');
          switches.add(name);
        }
        inflight = name;
      } else if (phase==='completed') {
        if (inflight!==name) fail('unmatched_write');
        inflight = undefined;
      }
    }
    if (segment.protect && (actions.has(name) || name==='write_strategy')) fail('protection_violation');
    if (writes.has(name) && (!lease || released || closed)) fail('write_without_lease');
    if ((name === 'start_game' && (mode !== 'new' || bound)) ||
        (name === 'resume_game' && (mode !== 'paused' || bound))) fail('unexpected_game_switch');
    if ((actions.has(name) || name === 'write_strategy') && !ready() &&
        !(popup.has(name) && bound && (checked || mode === 'new'))) fail('write_before_verification');
    if (name === 'close_game' && (!ready() || !board || (!v2 && noteTurn !== turn))) fail('close_without_evidence');
    if (phase === 'started') return event(row);
    if (phase !== 'completed') return;
    if (typeof value?.ok !== 'boolean') {
      event({...row,unverified:true});
      // A compact context is mandatory for a handoff. Optional long library
      // text can be truncated by the harness and is never positive evidence.
      if (!['read_rule','read_guide','list_guides','list_rules','get_context'].includes(name)) fail('missing_' + name);
      return;
    }
    Object.assign(row,summary(name,value));
    if (name === 'server_info') {
      player = row.ok && row.access === 'player' && row.player_view === 1 && row.turn_records === 1 && (!v2 || (row.execution_records === 2 && row.record_mode===task.recordMode));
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
        if (row.id !== id || row.instance_id === instance || row.loaded !== latest ||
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
      if (name === 'get_context' && value.compact) row.context_verified = context =
        row.id === id && row.turn === start && value.status === 'active' &&
          (segment.protect || task.bootstrap || value.notes?.includes(task.marker) === true);
      if (name === 'read_record' && value.truncated === false) {
        if (typeof value.notes === 'string') row.notes_verified = notes = value.notes.includes(task.marker);
        if (typeof value.strategy === 'string') {
          row.strategy_sha256 = digest(value.strategy.replace(/\r\n?/g,'\n'));
          row.strategy_verified = strategy = row.strategy_sha256 === task.strategy_sha256;
        }
      }
      if (name === 'dialog') row.clear = dialog = row.in_game && value.dialog === null &&
        value.city_window === null && value.tax_window === null;
    }
    if (actions.has(name) && task.recordMode==='managed') {
      // A rejected parameter substitution can echo the registered request ID
      // without consuming it. Even an admitted, blocked attempt needs a new
      // execution record, corroborated against the archive at the boundary.
      if (!pending || pending.key!==row.request_id || pending.action!==name) fail('unregistered_action');
      else if (row.admitted===false || value.record_error || typeof row.dispatched!=='boolean' ||
          !Number.isSafeInteger(row.record_seq) || row.record_seq<=sequence ||
          (row.turn_before!=null && row.turn_before!==pending.expected)) fail('unconfirmed_action');
      else pending=undefined;
    }
    if (actions.has(name) && row.dispatched) {
      if (!v2 && !popup.has(name) && (row.plan_id !== planId || !planId || !(row.step >= 1))) fail('decision_missing');
      if (row.turn_after > limit || row.turn_after > turn+1 && turn > 0) fail('turn_out_of_range');
      if (row.action_applied && row.turn_before === start && row.turn_after === start &&
          !popup.has(name) && name!=='activate' && name!=='end-turn') changed = true;
      board = continuity = undefined;
      noteTurn = undefined;
    }
    if (name === 'write_strategy' && row.ok) {
      if (!row.plan_id || row.plan_id !== row.request_id || row.turn !== turn) fail('invalid_plan');
      planTurn = turn;
      planId = row.plan_id;
    }
    const old = sequence;
    if (Number.isSafeInteger(row.record_seq)) {
      if (row.record_seq < sequence) fail('decision_regression');
      sequence = Math.max(sequence,row.record_seq);
    }
    const cp = value.checkpoint;
    let phaseToSync;
    if (cp?.verified === true && (actions.has(name) || ['start_game','recover_game'].includes(name))) {
      if (!cp.ok || cp.id !== id || cp.instance_id !== instance || cp.turn !== turn+1 ||
          cp.turn > limit || cp.latest_save !== 'T'+String(cp.turn).padStart(4,'0')+'.SAV') fail('invalid_checkpoint');
      else {
        if (turn && !baseline) fail('missing_checkpoint_state');
        row.saved_turn = turn = cp.turn;
        row.latest_save = latest = cp.latest_save;
        board = continuity = baseline = planId = noteTurn = undefined;
        phaseToSync = name === 'start_game' ? 'start_game' : 'checkpoint';
      }
    }
    if (name === 'state' && row.ok && Array.isArray(value.tiles) && Array.isArray(value.units) &&
        Array.isArray(value.cities) && value.civ) {
      if (!bound || !row.in_game || row.player_view !== 1 || row.game_pid !== pid)
        fail('invalid_full_state');
      else if (row.turn===turn) {
        try {
          row.state_sha256 = board = stateDigest(value);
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
    if (name === 'write_notes' && row.ok && board) {
      noteTurn = turn;
      if (turn===limit || stopping) phaseToSync = 'notes';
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
    if (phaseToSync || (sequence > old && turn)) sync(phaseToSync ?? 'record');
  }
  function finish() {
    if (inflight) fail('missing_completion');
    if (pending) fail('unmatched_registration');
    if (!ready() || !baseline || !board || (!v2 && noteTurn !== turn)) fail('incomplete_evidence');
    if (!released || !idle) fail('missing_release');
    if (closed && (!exitRead || !exitStatus)) fail('exit_unverified');
    if (segment.finish === 'change' && (!changed || continuity === baseline || !latest?.startsWith('P'))) fail('missing_change');
    return {...progress(),stopping:Boolean(stopping)};
  }
  return {onSession,onTool,finish,progress,registered};
}
