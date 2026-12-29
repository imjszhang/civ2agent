// Trusted side of the player boundary. Never pass this client to a model.
import { execFile, spawn } from 'node:child_process';
import { validTurnControls } from './turn-controls.mjs';
import { validReports } from './reports.mjs';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import {knownCause, knownStage} from './lifecycle.mjs';
export { runTask, inspectTask, verifyStopRequests } from './lifecycle.mjs';
export { openPlayer } from './player-transport.mjs';
export { dialogType } from './window-follow.mjs';
export { inspectReceipt, verifySwitches } from './switch-receipts.mjs';
import { gatewayOrigin } from './player-transport.mjs';
import { verifyInterruptedPause } from './lifecycle-evidence.mjs';

// The gateway assigns globally unique opaque references on first observation.
// The private archive uses separate slot spaces for cities and units. Map
// both to owned-row ordinals, retaining order and every relationship.
function playerBoard(board) {
  const {game_pid, ...out} = board;
  const refs = new Set();
  const slots = {cities:new Map(),units:new Map()};
  for (const key of ['cities','units']) {
    out[key] = board[key].map((row,i) => {
      if (!Number.isSafeInteger(row.id) || row.id < 1 || row.index !== row.id || refs.has(row.id))
        throw Error('invalid player reference');
      refs.add(row.id);
      slots[key].set(row.index,i+1);
      return {...row,id:i+1,index:i+1};
    });
  }
  function lookup(key,ref) {
    if (!slots[key].has(ref)) throw Error('missing player reference');
    return slots[key].get(ref);
  }
  for (const row of out.units) if (row.home !== null) row.home = lookup('cities',row.home);
  if (out.active_unit !== -1) out.active_unit = lookup('units',out.active_unit);
  return out;
}

// Match the stable archive digest. Keep gameplay fields including transient notices.
export function stateDigest(state) {
  const {lease, desktop_paused, background, ...board} = state;
  if (Object.hasOwn(board, 'player_view') && board.player_view !== 1) throw Error('unknown player view');
  if (state.in_game === true && state.player_view === 1 && !validReports(state)) throw Error('invalid reports');
  if ('turn_controls' in state && !validTurnControls(state)) throw Error('invalid turn controls');
  const sorted = (_, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value;
  return createHash('sha256').update(JSON.stringify(board.player_view === 1 ? playerBoard(board) : board, sorted)).digest('hex');
}

export async function skillText() {
  const base = new URL('../skills/civ2agent/', import.meta.url);
  const files = ['SKILL.md', 'references/play.md'];
  return (await Promise.all(files.map(name => readFile(new URL(name, base), 'utf8')))).join('\n');
}

const script = fileURLToPath(new URL('./civ2lifecycle.py', import.meta.url));

function failure(op, stderr) {
  const reason = stderr.match(/^lifecycle failed: (\w+)\s*$/)?.[1] || 'transport';
  const error = Error(op + ' failed: ' + reason);
  if (op==='sync' && reason==='InterfaceProofError') error.lifecycle='unverified_interface';
  return error;
}

// A single ordered read-only pipe per managed segment. A cold, one-off
// sync uses the same framing and deadline but also requires a clean exit.
const syncBudgetMs=125000;
function syncError(reason){
  const code=knownCause(reason)?reason:'transport';
  const err=failure('sync','lifecycle failed: '+code);
  err.syncReason=code;
  return err;
}

function archiveReader(args,stream) {
  const child = spawn('python3', [...args,'--timed-sync'], {stdio:['pipe','pipe','pipe']});
  let pending, buffered='', closed=false;
  // An idle worker must not keep a finished/interrupted supervisor alive.
  child.unref();
  for (const pipe of child.stdio) pipe.unref?.();
  function stop(reason='transport') {
    if (closed) return;
    closed=true;
    child.stdin.end();
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(syncError(reason));
      pending=undefined;
      child.kill();
    }
  }
  function deliver() {
    if (pending.expired()) return stop('NodeTimeout');
    clearTimeout(pending.timer);
    pending.resolve(pending.receipt);
    pending=undefined;
  }
  child.on('error',()=>stop()).on('close',code=>{
    if (!stream && code===0 && pending?.receipt && !buffered) deliver();
    stop();
  });
  for (const pipe of child.stdio) pipe.on('error',()=>stop());
  child.stderr.resume(); // No stderr text is part of the diagnostic protocol.
  child.stdout.setEncoding('utf8').on('data',part=>{
    buffered+=part;
    if (!pending || buffered.length>1024*1024) return stop('invalid_reply');
    try {
      let end;
      while ((end=buffered.indexOf('\n'))>=0) {
        if (pending.receipt) return stop('invalid_reply');
        const row=JSON.parse(buffered.slice(0,end));
        buffered=buffered.slice(end+1);
        if (Array.isArray(row)) {
          const [key,value,stage]=row;
          if (key==='failed') {
            if (knownStage(stage)) pending.trace.stage=stage;
            return stop(value);
          }
          if (!knownStage(key) || !Number.isFinite(value) || (value<0 && value!==-1) ||
              pending.trace.steps.length>=256) return stop('invalid_reply');
          if (value===-1) pending.trace.stage=key;
          else pending.trace.steps.push({stage:key,elapsedMs:value});
        } else {
          if (!row || typeof row!=='object' || buffered) return stop('invalid_reply');
          pending.receipt=row;
          if (stream) return deliver();
        }
      }
    } catch { stop('invalid_reply'); }
  });
  return {
    stop,
    read(request,trace,start) {
      if (closed || pending) throw syncError('transport');
      const line=JSON.stringify(request)+'\n';
      const remaining=()=>trace.budgetMs-(performance.now()-start);
      return new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>stop('NodeTimeout'),Math.max(1,Math.ceil(remaining())));
        pending={resolve,reject,timer,trace,expired:()=>remaining()<=0};
        if (pending.expired()) return stop('NodeTimeout');
        if (stream) child.stdin.write(line);
        else child.stdin.end(line);
      });
    },
  };
}

export function createClient({url, credential, root, hostId, syncTimeoutMs=syncBudgetMs}) {
  if (!Number.isSafeInteger(syncTimeoutMs) || syncTimeoutMs<1 || syncTimeoutMs>syncBudgetMs)
    throw Error('invalid sync timeout');
  const origin = gatewayOrigin(url);
  if (typeof credential !== 'string' || !isAbsolute(credential) || typeof root !== 'string' ||
      !isAbsolute(root) || typeof hostId !== 'string' || !hostId.trim())
    throw Error('expected absolute credential and archive paths and a host ID');

  const argsFor = op => ['-E', '-s', '-B', '-X', 'utf8', script, op,
    '--url', origin, '--credential', credential, '--root', root, '--host-id', hostId];
  function invoke(op, payload) {
    return new Promise((resolve, reject) => {
      const input = JSON.stringify(payload);
      const child = execFile('python3', argsFor(op), { timeout: 125000 }, (error, stdout, stderr) => {
        if (error) {
          const problem=failure(op,stderr);
          problem.syncReason=error.killed?'NodeTimeout':'transport';
          return reject(problem);
        }
        try { resolve(JSON.parse(stdout)); }
        catch { reject(Error('invalid lifecycle receipt')); }
      });
      child.stdin.on('error', () => reject(Error('lifecycle input failed')));
      child.stdin.end(input);
    });
  }

  let reader, syncing = false;
  async function sync(payload,onTiming) {
    const start=performance.now(), sentAt=Date.now();
    const active=payload.record_mode==='managed' && ['start_game','record','checkpoint'].includes(payload.phase);
    const stream=payload.record_mode==='managed' && (active || !!reader);
    if (stream && syncing) throw Error('sync already in progress');
    const trace={budgetMs:syncTimeoutMs,stage:'startup',steps:[]};
    let keep=false, pipe;
    try {
      if (stream) syncing=true;
      pipe=stream?(reader??=archiveReader(argsFor('sync-stream'),true)):archiveReader(argsFor('sync'),false);
      const receipt=await pipe.read({sentAt,budgetMs:syncTimeoutMs,payload},trace,start);
      keep=active && receipt.status==='active';
      trace.stage='receipt';
      return receipt;
    } catch (error) {
      trace.reason=knownCause(error?.syncReason)?error.syncReason:'transport';
      throw error;
    } finally {
      if (stream) syncing=false;
      if (!keep) {
        pipe?.stop();
        if (stream) reader=undefined;
      }
      trace.elapsedMs=performance.now()-start;
      try {
        if (typeof onTiming==='function') Promise.resolve(onTiming(trace)).catch(()=>{});
      } catch { /* Diagnostics cannot change a receipt. */ }
    }
  }

  function verifyLocal({id, title, created, instance_id, turn, sequence, hash, latest_save, version, recordMode, state_sha256, protection, exit, game_pid}, shutdown, historical=false) {
    return invoke('verify-local', {id, title, created, instance_id, turn, sequence, hash, latest_save, version,
      record_mode:recordMode, state_sha256, protection, shutdown, historical, ...(exit && {exit,game_pid})});
  }

  return Object.freeze({
    control: payload => invoke('control', payload),
    sync,
    // Read-only proof of the last visible outcome. Cannot verify a pause.
    verifyTerminal: ({id,title,created,instance_id,game_pid,turn,sequence,hash,latest_save,version,recordMode}) =>
      invoke('verify-local',{id,title,created,instance_id,game_pid,turn,sequence,hash,latest_save,version,
        record_mode:recordMode,terminal_only:true}),
    verifyLocal: (task,{historical=false}={}) => verifyLocal(task,undefined,historical),
    async verifyInterruption(task, {events, archive, historical=false}) {
      const segment = task.segments.at(-1);
      const proof = await verifyLocal(task, {sequence:segment?.fence?.sequence, request_id:segment?.shutdown?.request_id}, historical);
      return verifyInterruptedPause(task, proof, events, archive);
    },
    preflight: (options = {}) => invoke('preflight', options),
  });
}
