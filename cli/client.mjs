// Trusted side of the player boundary. Never pass this client to a model.
import { execFile } from 'node:child_process';
import { validTurnControls } from './turn-controls.mjs';
import { validReports } from './reports.mjs';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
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

export function createClient({url, credential, root, hostId}) {
  const origin = gatewayOrigin(url);
  if (typeof credential !== 'string' || !isAbsolute(credential) || typeof root !== 'string' ||
      !isAbsolute(root) || typeof hostId !== 'string' || !hostId.trim())
    throw Error('expected absolute credential and archive paths and a host ID');

  function invoke(op, payload) {
    return new Promise((resolve, reject) => {
      const input = JSON.stringify(payload);
      const args = ['-E', '-s', '-B', '-X', 'utf8', script, op,
        '--url', origin, '--credential', credential, '--root', root, '--host-id', hostId];
      const child = execFile('python3', args, { timeout: 125000 }, (error, stdout, stderr) => {
        if (error) {
          const reason = stderr.match(/^lifecycle failed: (\w+)\s*$/)?.[1] || 'transport';
          const failure=Error(op + ' failed: ' + reason);
          if (op==='sync' && reason==='InterfaceProofError') failure.lifecycle='unverified_interface';
          return reject(failure);
        }
        try { resolve(JSON.parse(stdout)); }
        catch { reject(Error('invalid lifecycle receipt')); }
      });
      child.stdin.on('error', () => reject(Error('lifecycle input failed')));
      child.stdin.end(input);
    });
  }

  function verifyLocal({id, title, created, instance_id, turn, sequence, hash, latest_save, version, recordMode, state_sha256, protection, exit, game_pid}, shutdown, historical=false) {
    return invoke('verify-local', {id, title, created, instance_id, turn, sequence, hash, latest_save, version,
      record_mode:recordMode, state_sha256, protection, shutdown, historical, ...(exit && {exit,game_pid})});
  }

  return Object.freeze({
    control: payload => invoke('control', payload),
    sync: payload => invoke('sync', payload),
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
