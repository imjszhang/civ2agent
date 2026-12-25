/** A result with an unknown effect owns the debt. The target of a reply
 * belongs to a fresh observation, never to a mutation of that result. */
import { createHash } from "node:crypto";
import path from "node:path";
import { canLeave, arrivalPrompt, promptEnded, currentPrompt, dialogType, modalOrigin, responsePrompt, windowSample, type Sample } from "../../cli/window-follow.mjs";
import { digest, rows, text } from "./arrival-proof.js";
import type { CliResult } from "./cli.js";
import { isStoredGame } from "./format.js";
import type { Gate, GateSource } from "./gate.js";
import { fingerprint } from "./journal.js";
import type { CheckpointDialog } from "./checkpoint-dialog.js";
import type { Match } from "./player.js";

export type Anchor = {
  id: string; instance_id: string; game_pid: number; turn: number;
  request: string; seq: number; hash: string; action: string; generic?:true;
};
export type Prompt = Anchor & {
  latest: string; head: number; tail: string; target: Sample; option?: number;
};
type Receipt = NonNullable<ReturnType<Gate["writeStatus"]>["last_write"]>;

function requireProof(ok: unknown): asserts ok {
  if (!ok) throw Error("unverified_modal");
}

function at(root: string, origin: Anchor, active: boolean) {
  const { id, instance_id, game_pid } = origin;
  requireProof(/^[a-zA-Z0-9_-]{1,80}$/.test(id) && /^[a-f0-9]{32}$/.test(instance_id) &&
    Number.isSafeInteger(game_pid) && game_pid > 0);
  const dir = path.join(root, id);
  const s = JSON.parse(text(path.join(dir,"session.json")));
  requireProof(isStoredGame(dir,s) && s.id === id && s.instance_id === instance_id && s.game_pid === game_pid &&
    !s.progress_gap && s.record_mode === (origin.generic ? "generic" : "managed"));
  if (active) {
    const lock = JSON.parse(text(path.join(root,".active")));
    requireProof(s.status === "active" && lock.id === id && lock.instance_id === instance_id &&
      path.resolve(lock.dir) === path.resolve(dir));
  }
  return {dir,s,head:JSON.parse(text(path.join(dir,"executions","head.json")))};
}

function pair(gate: Gate, origin: Pick<Anchor, "id" | "instance_id" | "turn">,
    intent: CliResult, row: CliResult, source: GateSource): Receipt {
  const {id,instance_id,turn} = origin;
  const key = intent.request_id;
  requireProof(typeof key === "string" && gate.durableReceipt(key));
  const receipt = gate.writeStatus(key).requested_write;
  requireProof(receipt?.id === id && receipt.instance_id === instance_id && receipt.turn === turn &&
    receipt.source === source && receipt.phase === "returned" && receipt.command === row.command &&
    intent.kind === "intent" && row.kind === "result" && row.request_id === key &&
    row.command === intent.command && intent.source === source && row.source === source &&
    intent.turn === turn && row.turn === turn && row.turn_before === turn && !row.observation_error);
  const {edits,...args} = intent.args as CliResult;
  if (edits !== undefined) args.edit = edits;
  const body = source === "mcp" ? {id,instance_id,turn,...args} :
    {op:"act",tool:"respond",id,instance_id,turn,args,dialog_id:args.dialog_id};
  requireProof(fingerprint(source,receipt.command,body) === receipt.digest);
  for (const k of ["effect","raw_ok","raw_error","dispatched","acknowledgement","action_applied",
      "requires_response","turn_before","turn_after","turn_advanced","dialog_id","error"])
    requireProof((row[k] ?? null) === (receipt as CliResult)[k]);
  return receipt;
}

// Verify just the contiguous suffix from the original action, including
// every refusal and intermediate reply, against the immutable v2 head.
export function traceModal(root: string, gate: Gate, origin: Anchor,
    finish?: {source:GateSource; turn:number; active:boolean; prompt?:boolean; resolved?:boolean; deferred?:boolean}) {
  const {turn,game_pid:pid,request,seq} = origin;
  const {dir,s,head} = at(root,origin,finish?.active ?? true);
  const end = finish?.turn ?? turn;
  requireProof(Number.isSafeInteger(seq) && seq >= 2 && Number.isSafeInteger(turn) && turn > 0 &&
    turn <= 9999 && (end === turn || end === turn+1 && end <= 9999) &&
    s.turn === (finish?.prompt || finish?.deferred ? turn : end) && s.saved_turn === s.turn &&
    typeof s.saved_seq === "number" && Number.isSafeInteger(s.saved_seq) && s.saved_seq >= 0 && typeof s.saved_hash === "string" &&
    (s.saved_seq === 0 ? s.saved_hash === "" : /^[0-9a-f]{64}$/.test(s.saved_hash)));
  const list = rows(dir,turn,seq-2);
  if (end > turn) list.push(...rows(dir,end,seq-2));
  list.sort((a,b)=>Number(a.seq)-Number(b.seq));
  const [intent,first] = list;
  let prev = intent.prev;
  for (const [i,item] of list.entries()) {
    requireProof(item.v === 2 && item.id === origin.id && item.instance_id === origin.instance_id &&
      item.seq === seq-1+i && item.prev === prev && item.hash === digest(item));
    prev = item.hash;
  }
  requireProof(head.seq === seq-2+list.length && head.hash === prev && first.hash === origin.hash &&
    first.request_id === request && !(intent.args as CliResult).dialog_id &&
    (origin.generic ? !("action_digest" in intent) : intent.action_digest === origin.action) &&
    /^[0-9a-f]{64}$/.test(origin.action) &&
    (s.saved_seq !== seq-2 || s.saved_hash === intent.prev) &&
    (finish || s.saved_seq <= seq-2));
  const old = pair(gate,origin,intent,first,"mcp");
  let target = modalOrigin(old.command,first,pid,turn,true);
  requireProof((!origin.generic || old.digest === origin.action) && target && old.dialog_id === target.id && old.status === "unknown" && old.ok === null &&
    old.resolved === !!finish?.resolved);
  let latest = request, page = false;
  const seen = new Set([request]);
  const length = list.length - (finish ? 1+end-turn : 0);
  requireProof(length >= (finish ? 4 : 2) && length%2 === 0);
  for (let i=2;i<length;i+=2) {
    const [a,r] = [list[i],list[i+1]];
    const key = a.request_id, src = a.source;
    const final = !!finish && i+2 === length;
    requireProof(typeof key === "string" && !seen.has(key) && a.command === "respond" &&
      (src === "page" || !page && src === "mcp") && (!final || src === finish?.source));
    seen.add(key);
    page ||= src === "page";
    const proof = pair(gate,origin,a,r,src);
    const args = a.args as CliResult;
    const ctx = {city_window:null,tax_window:null,...a.context as CliResult,dialog_id:args.dialog_id};
    const before = windowSample(ctx,pid,true);
    const vanished = !final && src === "mcp" && !origin.generic && intent.command === "end-turn" &&
      intent.turn_key === turnKey(origin) && r.expired_dialog_id === target.id && r.dialog_id === null &&
      promptEnded(target,r,pid,false);
    requireProof(proof.status === "completed" && r.ok === proof.ok &&
      (src === "mcp" && !origin.generic ? a.action_digest === proof.digest : !("action_digest" in a)) &&
      r.turn_after === (final ? end : turn) && r.turn_advanced === (final && end > turn) &&
      r.acknowledgement === false && r.requires_response === (!vanished && (!final || !!finish?.prompt)));
    latest = key;
    if (r.expired_dialog_id) {
      const next = windowSample(r,pid,true);
      requireProof(!final && src === "mcp" && r.expired_dialog_id === args.dialog_id &&
        r.dispatched === false && r.error === "stale_dialog" && r.raw_error === r.error &&
        r.ok === false && r.raw_ok === false && r.effect === "blocked" && r.action_applied === false &&
        (vanished || next && next.serial > Number(String(args.dialog_id).split("-")[1]) && currentPrompt(target,next,true)));
      if (!vanished && next) target = next;
      continue;
    }
    requireProof(before && currentPrompt(target,before,true) && r.ok === true && r.dispatched === true &&
      r.action_applied === true && (r.effect === "applied" || !final && r.effect === "partial") &&
      (r.raw_ok === true && r.raw_error === null || r.raw_ok === false && r.raw_error === "modal_open"));
    if (src === "page") requireProof(onlyConfirmation(ctx) === args.option &&
      Object.keys(args).length === 2 && Number.isSafeInteger(args.option));
    if (!final) {
      const next = windowSample(r,pid,true);
      requireProof(next && responsePrompt(before,next,r,true));
      target = next;
    } else if (finish?.prompt) {
      requireProof(end===turn+1 && arrivalPrompt(before,windowSample(r,pid,true),true));
    } else {
      requireProof(promptEnded(before,r,pid,end>turn));
    }
  }
  if (finish) {
    const resolution = list.at(-1)!;
    requireProof(resolution.kind === "resolution" && resolution.turn === turn && resolution.request_id === request &&
      resolution.source === finish.source && resolution.observed_turn === end && resolution.effect === "unknown" &&
      resolution.evidence_request_id === latest);
    if (end !== turn) {
      const arrival = list.at(-2)!;
      requireProof(arrival.kind === "arrival" && arrival.from_turn === turn && arrival.turn === end &&
        arrival.source === finish.source && arrival.request_id === latest);
      if (finish.deferred) requireProof(!page && finish.source === "mcp" && s.saved_seq <= seq-2 &&
        intent.command === "end-turn" && intent.turn_key === turnKey(origin) && nativeArrival(origin, arrival));
      else if (!finish.prompt) requireProof(s.saved_seq === head.seq && s.saved_hash === head.hash &&
        s.latest_save === "T"+String(end).padStart(4,"0")+".SAV");
    }
  }
  return {latest,head:head.seq as number,tail:head.hash as string,target,page};
}

export function onlyConfirmation(menu: CliResult) {
  const dialog = menu.dialog as CliResult;
  const options = dialog?.options as CliResult[];
  const type = dialogType(dialog,true);
  if (type && type !== "controls" && type !== "list") return 0;
  if (type === "controls" && options?.length === 1 && options[0].text === "确定" &&
      !options[0].disabled && !("checked" in options[0]) && !("buttons" in dialog) && !("edits" in dialog) && !("input" in dialog) && Number.isSafeInteger(options[0].index))
    return Number(options[0].index);
}

/** An imported or generic game has no registered private intent. Accept
 * only the original MCP holder's explicit inspection, never a takeover. */
export function genericAnchor(root: string, gate: Gate, old: Receipt, pid: number): Anchor | undefined {
  try {
    const {id,instance_id,turn,request_id} = old;
    requireProof(id && /^[a-zA-Z0-9_-]{1,80}$/.test(id) && instance_id && turn && request_id);
    const head = JSON.parse(text(path.join(root,id,"executions","head.json")));
    const anchor:Anchor = {id,instance_id,game_pid:pid,turn,request:request_id,seq:head.seq,hash:head.hash,
      generic:true,action:old.digest};
    const proof = traceModal(root,gate,anchor);
    requireProof(proof.latest===request_id);
    return anchor;
  } catch { return; }
}

export function modalAnchor(root: string, gate: Gate, result: CliResult, action: string): Anchor | undefined {
  try {
    const id = result.session_id, key = result.request_id;
    requireProof(typeof id === "string" && /^[a-zA-Z0-9_-]{1,80}$/.test(id) && typeof key === "string");
    const head = JSON.parse(text(path.join(root,id,"executions","head.json")));
    requireProof(head.seq === result.record_seq && !result.record_error && result.recovery_required === true);
    const anchor = {id,instance_id:String(result.instance_id),game_pid:Number(result.game_pid),
      turn:Number(result.turn_before),request:key,seq:head.seq,hash:head.hash,action};
    const proof = traceModal(root,gate,anchor);
    requireProof(proof.latest === key && proof.target.id === result.dialog_id);
    return anchor;
  } catch { return; }
}

/** An observed crossing is only a candidate. In particular, an empty menu
 * never authorizes a reply, an ordinary action or a checkpoint. */
export type TurnCandidate = Anchor & {
  head: number; tail: string; latest: string; window: string | null;
};

export function turnCandidate(root: string, gate: Gate, origin: Anchor, sample?: Sample, floor?: Sample) {
  const trace = traceModal(root, gate, origin);
  const file = path.join(root, origin.id);
  const [intent] = rows(file, origin.turn, origin.seq - 2);
  requireProof(!trace.page && !origin.generic && intent.command === "end-turn" &&
    intent.turn_key === turnKey(origin) && gate.writeStatus().last_write?.request_id === trace.latest);
  requireProof(canLeave(trace.target) && (!floor || canLeave(floor)) &&
    (!sample || arrivalPrompt(trace.target,sample,true) && (!floor || arrivalPrompt(floor,sample,true))));
  return { ...origin, head: trace.head, tail: trace.tail, latest: trace.latest, window: sample?.id ?? null };
}

type Advance = Pick<Anchor, "id" | "instance_id" | "turn" | "game_pid" | "request">;
function turnKey(origin: Advance) {
  return createHash("sha256").update(origin.instance_id + ":" + origin.request).digest("hex").slice(0,32);
}

function nativeArrival(origin: Advance, row: CliResult) {
  const native = row.turn_proof as CliResult;
  return native?.origin === origin.request && native.turn_key === turnKey(origin) &&
    native.game_pid === origin.game_pid && native.from_turn === origin.turn && native.turn === origin.turn+1 &&
    native.arrived === true && typeof native.ready === "boolean" &&
    (native.input === "menu" || native.input === "enter") &&
    (native.confirmations === 0 || native.input === "menu" && native.confirmations === 1);
}

/** A delayed read is not proof of either a crossing or a save. Verify the
 * original native arrival and the write that led to this read against the
 * exact unsaved suffix. A resolved operation retains its unknown effect. */
export function deferredHead(dir: string, gate: Gate, match: Match, p: CheckpointDialog, hash: string,
    previous?: CheckpointDialog & {hash:string}) {
  try {
    const {id, instance_id, turn} = match;
    const s = JSON.parse(text(path.join(dir, "session.json")));
    requireProof(s.turn === turn-1 && s.saved_turn === s.turn && Number.isSafeInteger(s.saved_seq) && s.saved_seq >= 0 &&
      (s.saved_seq === 0 ? s.saved_hash === "" : /^[0-9a-f]{64}$/.test(s.saved_hash)));
    const suffix = [...rows(dir, turn-1, s.saved_seq), ...rows(dir, turn, s.saved_seq)]
      .sort((a,b) => Number(a.seq)-Number(b.seq));
    let prev = s.saved_hash;
    for (const [i,row] of suffix.entries()) {
      requireProof(row.v === 2 && row.id === id && row.instance_id === instance_id && row.source === "mcp" &&
        row.seq === s.saved_seq+i+1 && row.prev === prev && row.hash === digest(row));
      prev = row.hash;
    }
    const arrivals = suffix.filter(r => r.kind === "arrival");
    const arrival = arrivals[0];
    requireProof(s.saved_seq+suffix.length === p.sequence && prev === hash && arrivals.length === 1 &&
      arrival.from_turn === turn-1 && arrival.turn === turn && (arrival.confirmed_by ?? arrival.request_id) === p.arrival);
    const request = (arrival.turn_proof as CliResult)?.origin;
    requireProof(typeof request === "string");
    const origin = {...match, turn:turn-1, request};
    const first = suffix.findIndex(r => r.kind === "intent" && r.request_id === request);
    requireProof(first >= 0 && nativeArrival(origin, arrival) && suffix[first].command === "end-turn" &&
      suffix[first].turn_key === turnKey(origin));
    const advance = pair(gate, origin, suffix[first], suffix[first+1], "mcp");
    requireProof(advance.dispatched === true && advance.acknowledgement === false &&
      (s.record_mode === "managed" ? suffix[first].action_digest === advance.digest : !("action_digest" in suffix[first])) &&
      (advance.resolved || advance.turn_advanced === true && advance.action_applied === true && advance.turn_after === turn));
    if (previous) {
      const intent = suffix.at(-2)!, row = suffix.at(-1)!;
      const reply = pair(gate, match, intent, row, "mcp");
      requireProof(intent.prev === previous.hash && intent.request_id === p.request &&
        (intent.args as CliResult).dialog_id === previous.observed?.id && row.ok === true &&
        (s.record_mode === "managed" ? intent.action_digest === reply.digest : !("action_digest" in intent)));
    } else requireProof(arrival.seq === p.sequence || advance.resolved && arrival.seq === p.sequence-1 &&
      suffix.at(-1)?.kind === "resolution" && suffix.at(-1)?.evidence_request_id === p.request &&
      suffix.at(-1)?.request_id === request && suffix.at(-1)?.observed_turn === turn && suffix.at(-1)?.effect === "unknown");
    return true;
  } catch { return false; }
}

/** Reconcile only the single appended arrival. No action result or receipt
 * is fabricated and the earlier result still has its original record_seq. */
export function verifyTurnAppend(root: string, proof: TurnCandidate, request: string, value: CliResult) {
  const {dir,s,head} = at(root, proof, true);
  const suffix = rows(dir,proof.turn+1,proof.head);
  const row = suffix[0], native = row?.turn_proof as CliResult;
  requireProof(s.turn === proof.turn && s.saved_turn === s.turn && typeof s.saved_seq === "number" && s.saved_seq < proof.seq-1 &&
    value.ok === true && value.dispatched === false && value.verified === true &&
    value.id === proof.id && value.instance_id === proof.instance_id && value.game_pid === proof.game_pid &&
    value.turn === proof.turn + 1 && value.turn_before === proof.turn && value.turn_after === value.turn &&
    value.origin_request_id === proof.request && value.observed_dialog_id === proof.window &&
    suffix.length === 1 && row.kind === "arrival" && row.v === 2 && row.source === "mcp" &&
    row.id === proof.id && row.instance_id === proof.instance_id && row.from_turn === proof.turn &&
    row.turn === value.turn && row.confirmed_by === request && row.request_id === proof.request &&
    row.dialog_id === proof.window && row.prev === proof.tail && row.hash === digest(row) &&
    row.seq === proof.head+1 && row.seq === head.seq && head.hash === row.hash &&
    head.seq === value.record_seq && head.hash === value.record_hash &&
    nativeArrival(proof,row) && native.ready === (proof.window === null));
}
