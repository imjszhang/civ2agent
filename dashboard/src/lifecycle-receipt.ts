/** A lifecycle query is a read of an existing write, never a retry or a recovery.
 * Match the scoped result against both durable logs before returning any data. */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import type { CliResult } from "./cli.js";
import { fingerprint } from "./journal.js";
import { isStoredGame } from "./format.js";
import { digest as executionDigest, rows } from "./arrival-proof.js";
import type { Gate } from "./gate.js";
import type { Match, RecordMode } from "./player.js";

const commands = { start_game: "session new", resume_game: "session resume", close_game: "session close" };
export type SwitchCommand = keyof typeof commands;
export const isSwitch = (name: string): name is SwitchCommand => Object.hasOwn(commands, name);
export type SwitchRequest = {
  command: SwitchCommand; request_id: string; generation: number; grant_request_id: string;
  digest: string; previous_instance?: string; previous_save?: string; result_hash?: string;
};
type Owner = { task_id: string; created?: string; record_mode: RecordMode; memory: { match?: Match } };

const hash = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const validSave = (v: unknown, turn: number): v is string => typeof v === "string" &&
  /^(?:T\d{4}|P\d{4}(?:-[a-f0-9]{8})?)\.SAV$/.test(v) && Number(v.slice(1, 5)) === turn;
const positive = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) > 0;
const object = (v: unknown): CliResult => v && typeof v === "object" && !Array.isArray(v) ? v as CliResult : {};
function check(ok: unknown): asserts ok {
  if (!ok) throw Error("receipt_mismatch");
}
function bytes(file: string) {
  check(lstatSync(file).isFile());
  return readFileSync(file);
}
const read = (file: string) => JSON.parse(bytes(file).toString("utf8"));

// Canonical projection common to the scoped MCP response and the session log.
// Never return arbitrary strings, board data, file paths, or a cached response.
function project(q: SwitchRequest, data: CliResult, fromLog: boolean): CliResult {
  const { command, request_id } = q;
  const { id, instance_id, turn, game_pid, year, record_seq } = data;
  check(data.ok === true && !data.warning && !data.warnings && !data.record_error &&
    !data.save_error && !data.checkpoint_error && !data.recovery_required &&
    (fromLog || (data.request_id === request_id && data.recovery_required === false)) &&
    typeof id === "string" && /^[a-zA-Z0-9_-]+$/.test(id) &&
    typeof instance_id === "string" && /^[a-f0-9]{32}$/.test(instance_id) &&
    positive(turn) && positive(game_pid));
  const base = { ok: true, request_id, id, instance_id, game_pid, turn, recovery_required: false };
  if (command !== "start_game") check(Number.isSafeInteger(record_seq) && Number(record_seq) >= 0);
  if (command === "close_game") {
    const files = object(data.files);
    check(data.active === false && data.saved === true && data.exited === true && data.restored === true &&
      data.unlocked === true && data.pause_verified === true && validSave(data.latest_save, turn) &&
      files.verified === true && !files.warning && !files.note && object(data.quit).exited === true &&
      (fromLog || data.session_id === id));
    return { ...base, session_id: id, active: false, saved: true, exited: true, restored: true, unlocked: true,
      latest_save: data.latest_save, pause_verified: true, record_seq, files: { verified: true } };
  }
  check(data.player_view === 1 && Number.isSafeInteger(year));
  if (command === "resume_game") {
    check(data.attached === false && data.pause_verified === true && typeof data.loaded === "string" &&
      validSave(q.previous_save, turn) && path.win32.basename(data.loaded) === q.previous_save &&
      (!fromLog || data.latest_save === q.previous_save) && q.previous_instance !== instance_id);
    return { ...base, year, player_view: 1, record_seq, loaded: q.previous_save, attached: false, pause_verified: true };
  }
  const cp = object(data.checkpoint);
  check(turn === 1 && cp.ok === true && cp.verified === true && cp.id === id &&
    cp.instance_id === instance_id && cp.turn === turn && cp.year === year && cp.latest_save === "T0001.SAV");
  return { ...base, year, player_view: 1, checkpoint: { ok: true, verified: true, id, instance_id, turn,
    year, latest_save: cp.latest_save } };
}

export function sealSwitch(q: SwitchRequest, response: CliResult): void {
  // A missing projection leaves the original request queryable but unconfirmed.
  try { q.result_hash = hash(JSON.stringify(project(q, response, false))); } catch { /* fail closed */ }
}

function currentGame(root: string, owner: Owner) {
  const m = owner.memory.match;
  if (!m || !/^[a-zA-Z0-9_-]+$/.test(m.id)) return;
  const dir = path.join(root, m.id);
  const row = read(path.join(dir, "session.json"));
  check(isStoredGame(dir, row) && row.record_mode === owner.record_mode && row.id === m.id &&
    row.instance_id === m.instance_id && row.game_pid === m.game_pid && row.turn === m.turn &&
    row.title === m.title && !!owner.created && row.created === owner.created && !row.progress_gap);
  const active = path.join(root, ".active");
  if (row.status === "active") {
    const lock = read(active);
    check(!m.pausedSave && lock.id === m.id && lock.instance_id === m.instance_id && path.resolve(lock.dir) === path.resolve(dir));
  } else {
    check(row.restored_instance === m.instance_id && !lstatSync(active, { throwIfNoEntry: false }) &&
      ((row.status === "paused" && validSave(row.latest_save, m.turn) && row.latest_save === m.pausedSave)
        || (row.status === "ended" && (row.outcome === "victory" || row.outcome === "defeat"))));
  }
  return { dir, row };
}

function checkSave(dir: string, row: CliResult, result: CliResult, q: SwitchRequest) {
  const { latest_save: save, turn } = row;
  verifiedSave(dir,row);
  const head = read(path.join(dir, "executions/head.json"));
  check(head.seq === (q.command === "start_game" ? 0 : result.record_seq) &&
    (head.seq === 0 ? head.hash === "" : /^[0-9a-f]{64}$/.test(head.hash)));
  if (q.command === "start_game") {
    check(save === object(result.checkpoint).latest_save && row.saved_seq === 0 && row.saved_hash === "");
    return;
  }
  const pause = object(row.pause);
  const reloading = q.command === "resume_game";
  check((reloading ? result.loaded : result.latest_save) === save && pause.save === save && pause.turn === turn &&
    pause.instance_id === (reloading ? q.previous_instance : result.instance_id) &&
    pause.seq === head.seq && pause.hash === head.hash && typeof pause.snapshot === "string" &&
    /^pauses\/[a-f0-9]{32}\.json\.gz$/.test(pause.snapshot) && lstatSync(path.join(dir, "pauses")).isDirectory() &&
    pause.sha256 === hash(bytes(path.join(dir, pause.snapshot))));
}

export function inspectSwitch(root: string, gate: Gate, owner: Owner, q: SwitchRequest,
    live: () => boolean): CliResult {
  const { request_id, generation, grant_request_id, command, digest } = q;
  const base = { ok: true, receipt_version: 1, task_id: owner.task_id, generation, grant_request_id,
    record_mode: owner.record_mode, request_id, command, digest, live: false, game_status: "unknown" };
  try {
    const game = currentGame(root, owner);
    if (game) base.game_status = String(game.row.status);
    const journal = gate.writeStatus(request_id);
    const proof = journal.requested_write;
    if (journal.journal_error || !proof || proof.status !== "completed")
      return { ...base, outcome: "unknown" };
    check(gate.durableReceipt(request_id) && proof.command === command && proof.source === "mcp" &&
      proof.digest === digest && proof.request_id === request_id && !proof.resolved);
    if (proof.ok === false && proof.dispatched === false) return { ...base, outcome: "failed" };
    if (proof.phase !== "returned" || proof.ok !== true || !q.result_hash || !game)
      return { ...base, outcome: "unknown" };
    const { dir, row } = game;
    check(row.id === proof.id && row.instance_id === proof.instance_id);
    const matches = bytes(path.join(dir, "log.jsonl")).toString("utf8").trimEnd().split("\n")
      .map(line => JSON.parse(line)).filter(item => item.request_id === request_id);
    const entry = matches[0];
    check(matches.length === 1 && entry.command === commands[command] &&
      entry.session_id === proof.id && entry.instance_id === proof.instance_id);
    const result = project(q, entry.response, true);
    check(result.id === proof.id && result.instance_id === proof.instance_id && result.game_pid === row.game_pid &&
      hash(JSON.stringify(result)) === q.result_hash);
    const same = result.turn === row.turn && row.status === (command === "close_game" ? "paused" : "active");
    if (same) checkSave(dir, row, result, q);
    return { ...base, outcome: "confirmed", result, live: same && live() };
  } catch {
    return { ...base, outcome: "conflict" };
  }
}

/** A trusted operator may already have closed this protected game. Verify
 * that actual administration request and snapshot. No player switch, receipt
 * or grant is created for a close that the player did not perform. */
export function administrativePause(root: string, gate: Gate, owner: Owner, key: string) {
  const game = currentGame(root,owner);
  check(game && game.row.status === "paused" && gate.durableReceipt(key));
  const {dir,row} = game;
  const w = gate.writeStatus(key).requested_write;
  const {id,instance_id,turn} = row;
  check(w?.command === "close_game" && w.source === "mcp" && w.id === id && w.instance_id === instance_id &&
    w.turn === turn && w.status === "completed" && w.phase === "returned" && w.ok === true && !w.resolved &&
    [{},{status:"paused"},{keep_running:false},{status:"paused",keep_running:false}]
      .some(opts=>fingerprint("mcp","close_game",{id,instance_id,turn,...opts})===w.digest));
  const records = bytes(path.join(dir,"log.jsonl")).toString("utf8").trimEnd().split("\n")
    .map(line=>JSON.parse(line)).filter(x=>x.request_id===key);
  check(records.length===1 && records[0].command==="session close" &&
    records[0].session_id===id && records[0].instance_id===instance_id);
  const q: SwitchRequest = {command:"close_game",request_id:key,digest:w.digest,generation:0,grant_request_id:""};
  const result = project(q,records[0].response,true);
  check(result.id===id && result.instance_id===instance_id && result.turn===turn && result.game_pid===row.game_pid);
  checkSave(dir,row,result,q);
  return key;
}

export function verifiedSave(dir: string, row: CliResult) {
  const name = row.latest_save;
  check(positive(row.turn) && validSave(name,row.turn) && lstatSync(path.join(dir,"saves")).isDirectory());
  const data = bytes(path.join(dir,"saves",name));
  const receipt = object(object(row.save_receipts)[name]);
  check(data.length > 0 && receipt.bytes === data.length && receipt.sha256 === hash(data));
  return name;
}

/** A verified process-exit recovery retires this instance, never the unknown
 * game effect. It cannot be used as a pause or as permission to resume. */
export function verifiedExit(dir: string, gate: Gate, row: CliResult) {
  const {id,instance_id,game_pid,turn,saved_seq,saved_hash} = row;
  check(row.status==="interrupted" && row.restored_instance===instance_id && row.progress_gap===true &&
    row.saved_turn===turn && positive(turn) && turn<=9999 && Number.isSafeInteger(saved_seq) &&
    Number(saved_seq)>=0 && (saved_seq===0 ? saved_hash==="" : /^[a-f0-9]{64}$/.test(String(saved_hash))));
  const latest_save = verifiedSave(dir,row);
  const log = bytes(path.join(dir,"log.jsonl")).toString("utf8").trimEnd().split("\n").map(line=>JSON.parse(line));
  const [entry,...others] = log.filter(e=>e.command==="session recover-exited" &&
    e.session_id===id && e.instance_id===instance_id && e.response?.ok===true && !e.response.already_recovered);
  const key = entry?.request_id;
  check(typeof key==="string" && !!key && !others.length && log.filter(e=>e.request_id===key).length===1 &&
    gate.durableReceipt(key));
  const journal = gate.writeStatus(key);
  const w = journal.requested_write;
  check(!journal.journal_error && !journal.unresolved.some(x=>x.id===id) &&
    w?.command==="recover_exited" && w.source==="mcp" && w.status==="completed" && w.phase==="returned" &&
    w.ok===true && !w.error && !w.resolved && w.id===id && w.instance_id===instance_id &&
    w.digest===fingerprint("mcp","recover_exited",{id,instance_id}));
  const r = entry.response, files = r.files;
  check(r.id===id && r.instance_id===instance_id && r.game_pid===game_pid && r.turn===turn &&
    r.status==="interrupted" && r.progress_gap===true && r.interruption===row.interruption &&
    r.exited===true && r.active===false && r.unlocked===true && r.restored===true && r.saved===false &&
    r.latest_save===latest_save && files?.verified===true && positive(files.total) && files.checked===files.total &&
    !files.warning && !files.note && !r.warning && !r.warnings && !r.save_error &&
    (r.record_error==="result_unverified" ? positive(r.pending_records) : !r.record_error && !r.pending_records));
  const head = read(path.join(dir,"executions","head.json"));
  check(head.seq===r.record_seq && Number.isSafeInteger(head.seq) && head.seq>=Number(saved_seq));
  // The last save may predate several actions, including a crossing whose
  // arrival and resolution are recorded in different turn files.
  let seq = Number(saved_seq), tail = saved_hash;
  if (head.seq > seq) {
    const suffix = rows(dir,turn,seq);
    const next = path.join(dir,"executions","T"+String(turn+1).padStart(4,"0")+".jsonl");
    if (lstatSync(next,{throwIfNoEntry:false})) suffix.push(...rows(dir,turn+1,seq));
    for (const item of suffix.sort((a,b)=>Number(a.seq)-Number(b.seq))) {
      check(item.id===id && item.instance_id===instance_id && item.v===2 && item.seq===++seq &&
        item.prev===tail && item.hash===executionDigest(item));
      tail = item.hash;
    }
  }
  check(seq===head.seq && tail===head.hash);
  return {request_id:key,seq,hash:tail,saved_seq,saved_hash,pending:r.pending_records ?? 0};
}
