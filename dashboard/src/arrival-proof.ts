import { followWindow, windowSample, type Sample, type WindowFollow } from "../../cli/window-follow.mjs";
/** A pending operation may be followed by several replies. The last reply can
 * advance the game and open an unrelated prompt before the first save. Only a
 * linked execution resolution closes the earlier uncertainty in this case. */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import type { CliResult } from "./cli.js";
import { isStoredGame } from "./format.js";
import { fingerprint } from "./journal.js";
import type { Gate } from "./gate.js";

type Receipt = NonNullable<ReturnType<Gate["writeStatus"]>["last_write"]>;
const replies = new Set(["respond", "close-city", "rates"]);
const hex = /^[a-f0-9]{64}$/;

function check(ok: unknown): asserts ok {
  if (!ok) throw Error("unverified_arrival");
}

export function text(file: string, limit = 1024 * 1024) {
  const stat = lstatSync(file);
  check(stat.isFile() && stat.size > 0 && stat.size <= limit);
  return readFileSync(file, "utf8");
}

export function rows(dir: string, turn: number, after: number): CliResult[] {
  const data = text(path.join(dir, "executions", "T" + String(turn).padStart(4, "0") + ".jsonl"), 16 * 1024 * 1024);
  check(data.endsWith("\n"));
  let previous = 0;
  return data.slice(0, -1).split("\n").map(line => {
    const row = JSON.parse(line);
    check(row.turn === turn && Number.isSafeInteger(row.seq) && row.seq > previous);
    previous = row.seq;
    return row;
  }).filter(row => row.seq > after);
}

// Matches civ2lib.record_check.digest on v2 execution objects.
export function digest(row: CliResult) {
  const { hash, ...fields } = row;
  return createHash("sha256").update(JSON.stringify(fields, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v)).digest("hex");
}

/** The CLI can reject a stale target at several read guards. A stale error
 * from the native write path is not such a proof. Match both the public
 * request (opaque city reference) and the journal's native arguments. */
export function windowRefusalHead(dir: string, gate: Gate, prefix: CliResult, request: string,
    command: string, args: CliResult, native: CliResult, managed: boolean, result: CliResult): {seq:number; hash:string} | undefined {
  try {
    const last = gate.writeStatus().last_write;
    const { id, instance_id, turn, dialog_id } = args;
    check(typeof turn === "number" && Number.isSafeInteger(turn) && turn > 0 && turn <= 9999 &&
      typeof dialog_id === "string" && dialog_id === result.expired_dialog_id &&
      result.session_id === id && result.instance_id === instance_id && result.request_id === request &&
      result.admitted !== false && !result.record_error && (result.recovery_required === false ||
        result.recovery_required === true && command === "respond" && gate.modalRefusal(gate.epoch(),request)) &&
      !result.unidentified_modal && !result.window_resolved && !result.pending_action &&
      last?.request_id === request && last.id === id && last.instance_id === instance_id &&
      last.turn === turn && last.status === "completed" && last.phase === "returned" &&
      last.command === command && last.source === "mcp" && last.digest === fingerprint("mcp", command, native) &&
      (gate.receiptLive(gate.epoch(), request) || gate.modalRefusal(gate.epoch(),request)) && gate.durableReceipt(request));
    const head = JSON.parse(text(path.join(dir, "executions", "head.json")));
    const seq = prefix.seq;
    check(typeof seq === "number" && Number.isSafeInteger(seq) && seq >= 0 &&
      (seq === 0 ? prefix.hash === "" : hex.test(String(prefix.hash))) &&
      head.seq === seq + 2 && head.seq === result.record_seq);
    const suffix = rows(dir, turn, seq);
    check(suffix.length === 2);
    const [intent, row] = suffix;
    check(intent.kind === "intent" && row.kind === "result" && intent.prev === prefix.hash &&
      intent.seq === seq + 1 && row.seq === head.seq && row.prev === intent.hash && row.hash === head.hash);
    for (const r of suffix)
      check(r.v === 2 && r.hash === digest(r) && r.id === id && r.instance_id === instance_id &&
        r.command === command && r.source === "mcp" && r.request_id === request);
    const { edits, ...params } = intent.args as CliResult;
    if (edits !== undefined) params.edit = edits;
    check(params.dialog_id === dialog_id && fingerprint("mcp", command, {id, instance_id, turn, ...params}) === last.digest &&
      (managed ? intent.action_digest === fingerprint("mcp", command, args) : !("action_digest" in intent)) &&
      row.expired_dialog_id === dialog_id && row.dialog_id !== dialog_id && !row.window_resolved);
    for (const r of [last, row, result])
      check(r.ok === false && r.raw_ok === false && r.error === "stale_dialog" && r.raw_error === "stale_dialog" &&
        r.dispatched === false && r.acknowledgement === false && r.effect === "blocked" && r.action_applied === false &&
        r.turn_before === turn && r.turn_after === turn && r.turn_advanced === false &&
        typeof r.requires_response === "boolean" && r.requires_response === row.requires_response && r.dialog_id === row.dialog_id);
    return {seq:head.seq, hash:head.hash};
  } catch { return; }
}

export function provesArrival(root: string, old: Receipt, current: Receipt, result: CliResult,
    args: CliResult, durable: (key: string) => Receipt | undefined): boolean {
  try {
    const { id, instance_id, turn } = old;
    check(id && /^[a-zA-Z0-9_-]{1,80}$/.test(id) && instance_id && /^[a-f0-9]{32}$/.test(instance_id) &&
      turn && turn > 0 && turn < 9999 && args.turn === turn && old.dialog_id && args.dialog_id === old.dialog_id &&
      old.status === "unknown" && !old.resolved && old.effect === "unknown" && old.error === "modal_open" &&
      old.dispatched === true && old.requires_response === true && old.acknowledgement === false &&
      old.turn_before === turn && old.turn_after === turn && old.turn_advanced === false &&
      current.request_id === result.request_id && current.dialog_id && current.dialog_id !== old.dialog_id &&
      current.turn_advanced === true && current.turn_after === turn + 1 && current.effect === "applied" &&
      result.ok === true && !result.record_error && !result.unidentified_modal &&
      result.session_id === id && result.instance_id === instance_id);
    const cp = result.checkpoint as CliResult;
    check(cp?.ok === false && cp.verified === false && cp.pending === true &&
      cp.error === "modal_open" && cp.turn === turn + 1);
    const dir = path.join(root, id);
    const lock = JSON.parse(text(path.join(root, ".active")));
    const s = JSON.parse(text(path.join(dir, "session.json")));
    check(lock.id === id && lock.instance_id === instance_id && path.resolve(lock.dir) === path.resolve(dir) &&
      s.id === id && s.instance_id === instance_id && s.status === "active" && !s.progress_gap &&
      s.game_pid === result.game_pid && Number.isSafeInteger(s.game_pid) && s.game_pid > 0 &&
      s.turn === turn && s.saved_turn === turn && Number.isSafeInteger(s.saved_seq) && s.saved_seq >= 0 &&
      (s.saved_seq === 0 ? s.saved_hash === "" : hex.test(s.saved_hash)) && isStoredGame(dir, s));
    check(typeof s.saved_seq === "number");
    const head = JSON.parse(text(path.join(dir, "executions", "head.json")));
    check(Number.isSafeInteger(head.seq) && head.seq === result.record_seq && hex.test(head.hash));
    // Python writes arrival into the new turn, then resolution into the old
    // one. Merge the suffix strictly against the last saved prefix.
    const suffix = [...rows(dir, turn, s.saved_seq), ...rows(dir, turn + 1, s.saved_seq)]
      .sort((a, b) => Number(a.seq) - Number(b.seq));
    let previous = s.saved_hash;
    for (const [i, row] of suffix.entries()) {
      check(row.v === 2 && row.id === id && row.instance_id === instance_id &&
        row.seq === s.saved_seq + i + 1 && row.prev === previous && row.hash === digest(row));
      previous = row.hash;
    }
    check(head.seq === s.saved_seq + suffix.length && head.hash === previous);
    const first = suffix.findIndex(row => row.request_id === old.request_id);
    const end = suffix.length - 2;
    check(first >= 0 && end - first >= 4 && (end - first) % 2 === 0 && end - first <= 256);
    const arrival = suffix[end], resolution = suffix[end + 1];
    check(arrival.kind === "arrival" && arrival.source === "mcp" && arrival.request_id === current.request_id &&
      arrival.from_turn === turn && arrival.turn === turn + 1 && resolution.kind === "resolution" &&
      resolution.request_id === old.request_id && resolution.source === "mcp" && resolution.turn === turn &&
      resolution.evidence_request_id === current.request_id && resolution.effect === "unknown" &&
      resolution.observed_turn === turn + 1);

    const seen = new Set<string>();
    let window: unknown;
    for (let i = first; i < end; i += 2) {
      const intent = suffix[i], row = suffix[i + 1], key = intent.request_id;
      const initial = i === first, final = i + 2 === end;
      check(typeof key === "string" && !seen.has(key) && intent.kind === "intent" && row.kind === "result" &&
        row.request_id === key && row.command === intent.command && row.turn === turn && intent.turn === turn &&
        intent.source === "mcp" && row.source === "mcp");
      seen.add(key);
      const proof = durable(key);
      check(proof && proof.id === id && proof.instance_id === instance_id && proof.source === "mcp" &&
        proof.phase === "returned" && proof.command === row.command && proof.turn === turn &&
        proof.dispatched === true && proof.acknowledgement === false && proof.requires_response === true &&
        row.dispatched === true && row.acknowledgement === false && row.requires_response === true &&
        proof.turn_before === turn && row.turn_before === turn && row.turn_advanced === final &&
        proof.turn_advanced === final && proof.turn_after === row.turn_after && row.turn_after === turn + Number(final) &&
        row.effect === proof.effect && row.action_applied === proof.action_applied &&
        typeof row.dialog_id === "string" && row.dialog_id.startsWith(s.game_pid + "-") &&
        /^[0-9]+-[1-9][0-9]*$/.test(row.dialog_id));
      const { edits, ...params } = intent.args as CliResult;
      if (edits !== undefined) params.edit = edits;
      check(proof.digest === fingerprint("mcp", proof.command, { ...params, id, instance_id, turn }));
      if (s.record_mode === "managed" && !("city" in params || "unit" in params))
        check(intent.action_digest === proof.digest);
      if (initial) {
        // The gateway tracks the latest required window on the pending receipt,
        // while the original execution row still names its first window.
        check(proof === old && row.ok === false && row.error === "modal_open");
      } else {
        check(replies.has(proof.command) && params.dialog_id === window && proof.dialog_id === row.dialog_id &&
          proof.status === "completed" && proof.ok === true && row.ok === true && row.action_applied === true &&
          (row.effect === "applied" || (!final && row.effect === "partial")) &&
          (!final || (proof === current && window === old.dialog_id)));
      }
      window = row.dialog_id;
    }
    return true;
  } catch { return false; }
}

/** Match a single window write against its exact v2 prefix, native request,
 * public authorization and journal. The last answer also needs the actual
 * resolution and the saved head. A read alone cannot discharge the debt. */
export function followWindowHead(dir: string, gate: Gate, prefix: CliResult, request: string, command: string,
    args: CliResult, native: CliResult, managed: boolean, result: CliResult, sample: Sample, previous?: WindowFollow) {
  try {
    const last = gate.writeStatus().last_write;
    const {id, instance_id, turn, dialog_id} = args;
    const pid = result.game_pid;
    check(typeof pid === "number" && typeof turn === "number" && sample.id === dialog_id &&
      result.session_id === id && result.instance_id === instance_id && result.request_id === request &&
      last?.request_id === request && last.id === id && last.instance_id === instance_id &&
      last.turn === turn && last.phase === "returned" && last.command === command && last.source === "mcp" &&
      last.digest === fingerprint("mcp", command, native) && gate.durableReceipt(request));
    const follow = followWindow(previous, sample, command, result, pid, turn, true);
    check(follow !== undefined && (previous ? last.ok === true && last.status === "completed" :
      last.ok === null && last.status === "unknown"));
    const head = JSON.parse(text(path.join(dir, "executions", "head.json")));
    const seq = prefix.seq;
    check(typeof seq === "number" && Number.isSafeInteger(seq) && seq > 0 && hex.test(String(prefix.hash)) &&
      head.seq === seq + (follow ? 2 : 3) && head.seq === result.record_seq);
    const suffix = rows(dir, turn, seq);
    check(suffix.length === head.seq-seq);
    let hash = prefix.hash;
    for (const [i, r] of suffix.entries()) {
      check(r.v === 2 && r.id === id && r.instance_id === instance_id && r.source === "mcp" &&
        r.seq === seq+i+1 && r.prev === hash && r.hash === digest(r));
      hash = r.hash;
    }
    check(hash === head.hash);
    const [intent,row,resolution] = suffix;
    const before = intent.snapshot as CliResult;
    check(intent.kind === "intent" && row.kind === "result" && intent.command === command &&
      row.command === command && intent.request_id === request && row.request_id === request &&
      before.turn === turn && before.game_pid === pid && before.in_game === true &&
      windowSample(before,pid,true)?.signature === sample.signature);
    const {edits,...params} = intent.args as CliResult;
    if (edits !== undefined) params.edit = edits;
    check(params.dialog_id === dialog_id && fingerprint("mcp",command,{id,instance_id,turn,...params}) === last.digest &&
      (managed ? intent.action_digest === fingerprint("mcp",command,args) : !("action_digest" in intent)));
    for (const key of ["effect","raw_ok","raw_error","turn_before","turn_after","turn_advanced","dispatched",
        "acknowledgement","action_applied","requires_response","dialog_id"])
      check(row[key] === result[key] && (last as CliResult)[key] === row[key]);
    check(row.ok === result.ok && row.error === result.error && row.window_resolved === result.window_resolved &&
      !row.expired_dialog_id && !row.unidentified_modal);
    if (follow) {
      check(windowSample(row,pid,true)?.signature === follow.target.signature &&
        gate.pendingWindowLive(gate.epoch(),request,follow.request,follow.target.id));
    } else {
      check(previous && row.dialog === null && row.city_window === null && row.tax_window === null &&
        resolution.kind === "resolution" && resolution.request_id === previous.request &&
        resolution.evidence_request_id === request && resolution.observed_turn === turn && resolution.effect === "unknown" &&
        gate.receiptLive(gate.epoch(),request) && gate.durableReceipt(previous.request) &&
        gate.writeStatus(previous.request).requested_write?.resolved === true);
      const s = JSON.parse(text(path.join(dir,"session.json")));
      const cp = result.checkpoint as CliResult;
      check(s.id === id && s.instance_id === instance_id && s.game_pid === pid && s.status === "active" &&
        !s.progress_gap && s.turn === turn && s.saved_turn === turn && s.saved_seq === head.seq && s.saved_hash === hash &&
        cp.id === id && cp.instance_id === instance_id && cp.latest_save === s.latest_save &&
        s.latest_save === "T"+String(turn).padStart(4,"0")+".SAV");
    }
    return {follow,seq:head.seq,hash:head.hash};
  } catch { return; }
}
