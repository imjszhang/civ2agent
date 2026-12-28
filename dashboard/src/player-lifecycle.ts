/** The trusted controller can rotate credentials but cannot adopt an arbitrary
 * directory. Only a successful scoped start establishes ownership. The registry
 * lives beside the gateway journal, outside every game and export. */
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { CliResult } from "./cli.js";
import { checkpointDialog, clearMenu, dialogTarget, retiredWindow, type CheckpointDialog, type WindowTarget } from "./checkpoint-dialog.js";
import { deferredHead, modalAnchor, traceModal, type Anchor } from "./modal-proof.js";
import { currentPrompt, windowSample, type Sample } from "../../cli/window-follow.mjs";
import { followWindowHead, windowRefusalHead } from "./arrival-proof.js";
import { validRequestId } from "./gate.js";
import type { McpDeps } from "./mcp.js";
import { fingerprint } from "./journal.js";
import { administrativePause, verifiedExit, verifiedSave, inspectSwitch, isSwitch, sealSwitch, type SwitchRequest } from "./lifecycle-receipt.js";
import { matchesFormat, PlayerScope, type PlayerMemory, type RecordMode, type Run } from "./player.js";

type WindowGuard = { sample?: Sample; target: WindowTarget; prefix: CliResult; native: CliResult; revision: number };
type Registration = {
  generation: number; request_id: string; action_digest: string; lease_revision: number;
  consumed: boolean;
};
type Debt = {origin: Anchor; generation: number; grant: string; revoked?: string};
type Protection = Debt & {reply:string; turn:number; seq:number; hash:string; close?:string};
type Task = {
  record_mode: RecordMode;
  registrations?: Registration[];
  debt?: Debt;
  protection?: Protection;
  protection_only?: boolean;
  switches?: SwitchRequest[];
  task_id: string;
  generation: number;
  grant_request_id?: string;
  created?: string;
  memory: PlayerMemory;
  pending?: { command: string; request_id: string };
};
type Registry = { version: 1; tasks: Task[]; controls: string[]; used: string[] };
type Grant = {
  task: Task; scope: PlayerScope; digest: string; expires: number; stopping: boolean;
  rotating?: boolean; protect: boolean;
  turn_limit?: number; action_turn_limit?: number;
  claimedVia?: () => boolean;
  lastSwitch?: { request: SwitchRequest; epoch: string };
  checkpoint?: CheckpointDialog & { via?: () => boolean; hash: string };
  observation?: { epoch: string; turn: number; sample?: Sample; target?: WindowTarget; clear: boolean; ready?: boolean; via?: () => boolean };
  cursor?: { instance: string; latestWindow: number };
  unchanged?: Set<string>;
};

const denied = (error: string): CliResult => ({ ok: false, error, admitted: false, dispatched: false });
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const identifier = /^[a-zA-Z0-9_-]+$/;
const instance = /^[a-f0-9]{32}$/;
const sha = /^[a-f0-9]{64}$/;
const taskName = /^[a-zA-Z0-9._:-]{1,100}$/;
const positive = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) > 0;
const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));
const save = (v: unknown, turn: number) => typeof v === "string" &&
  /^(?:T\d{4}|P\d{4}(?:-[a-f0-9]{8})?)\.SAV$/.test(v) && Number(v.slice(1,5)) === turn;
const actions = new Set(["activate", "move", "goto", "order", "found-city", "produce", "close-city",
  "respond", "rates", "labor", "revolt", "end-turn"]);
const writes = new Set([...actions, "start_game", "resume_game", "close_game", "settle_checkpoint", "confirm_turn"]);

export class PlayerLifecycle {
  private readonly file: string;
  private db: Registry = { version: 1, tasks: [], controls: [], used: [] };
  private broken = false;
  private current?: Grant;
  private busy = 0;
  private exclusive = false;

  constructor(private readonly deps: McpDeps, private readonly admin: string,
      private readonly now = Date.now) {
    this.file = path.join(deps.gamesDir, ".player-lifecycle.json");
    try {
      if (existsSync(this.file)) {
        const { registry, checksum } = read(this.file);
        if (registry.version !== 1 || checksum !== digest(JSON.stringify(registry))) throw Error();
        if (!Array.isArray(registry.tasks) || registry.tasks.some((task: Task) =>
          !["managed","generic"].includes(task.record_mode))) throw Error();
        this.db = registry;
        for (const task of this.db.tasks) {
          this.reconcileIfIdle(task);
          if (task.debt?.revoked) this.deps.gate.trackModal(task.debt.origin,true);
        }
      }
    } catch { this.broken = true; }
  }

  private persist() {
    const temp = this.file + "." + randomUUID() + ".tmp";
    try {
      const fd = openSync(temp, "wx", 0o600);
      try {
        writeFileSync(fd, JSON.stringify({ registry: this.db, checksum: digest(JSON.stringify(this.db)) }));
        fsyncSync(fd);
      } finally { closeSync(fd); }
      renameSync(temp, this.file);
      if (process.platform !== "win32") {
        const dir = openSync(this.deps.gamesDir, "r");
        try { fsyncSync(dir); } finally { closeSync(dir); }
      }
    } catch (e) { this.broken = true; throw e; }
  }

  /** A crash between the journal write and updating this registry can be
   * reconciled only with the exact reserved request and its verified outcome. */
  private reconcileIfIdle(task: Task) {
    if (this.current || this.busy || this.deps.gate.activity()) return;
    try {
      if (task.pending) this.reconcile(task);
      if (!task.pending && (task.debt?.revoked || task.protection && !task.memory.match?.pausedSave))
        this.reconcileProtection(task);
    } catch { /* Missing or invalid evidence keeps the reservation. */ }
  }

  /** A page confirmation is not a player action. Reconcile only against a
   * revoked owner, one recorded resolution and the verified same-game save.
   * Only a protection grant may ever use the resulting active position. */
  private reconcileProtection(task: Task) {
    const {gate,gamesDir} = this.deps;
    const debt = task.debt ?? task.protection;
    const m = task.memory.match;
    const last = gate.writeStatus().last_write;
    if (!m || m.pausedSave || !debt?.revoked || !last || gate.holderName() ||
        gate.writeStatus().recovery_required || task.generation !== debt.generation ||
        task.grant_request_id !== debt.grant || !this.db.controls.includes(debt.revoked)) return;
    const {origin} = debt;
    const reg = task.registrations?.filter(r=>r.request_id===origin.request);
    if (m.id!==origin.id || m.instance_id!==origin.instance_id || m.game_pid!==origin.game_pid ||
        m.turn!==(task.protection?.turn ?? origin.turn) || reg?.length!==1 || !reg[0].consumed ||
        reg[0].generation!==debt.generation || reg[0].action_digest!==origin.action ||
        !task.memory.requests.includes(origin.request) ||
        task.registrations?.some(r=>r.generation===debt.generation && !r.consumed)) return;
    const dir = path.join(gamesDir,m.id);
    const row = read(path.join(dir,"session.json"));
    const active = row.status==="active";
    if (!active && row.status!=="paused" || row.title!==m.title || row.created!==task.created ||
        !matchesFormat(dir,row,task.record_mode) || !positive(row.turn)) return;
    const proof = traceModal(gamesDir,gate,origin,{turn:row.turn,source:"page",active,resolved:true});
    const latest = verifiedSave(dir,row);
    const match = {...m,turn:row.turn,...(!active && {pausedSave:latest})};
    const marker: Protection = {origin,generation:debt.generation,grant:debt.grant,revoked:debt.revoked,
      reply:proof.latest,turn:row.turn,seq:proof.head,hash:proof.tail};
    if (task.protection && JSON.stringify(task.protection)!==JSON.stringify(marker)) return;
    if (active) {
      if (task.protection || last.request_id!==proof.latest) return;
    } else {
      if (!last.request_id || task.memory.requests.includes(last.request_id)) return;
      marker.close = administrativePause(gamesDir,gate,{...task,memory:{match}},last.request_id);
    }
    task.memory.match = match;
    task.protection = marker;
    task.protection_only = true;
    delete task.debt;
    this.persist();
  }

  private reconcile(task: Task) {
    const pending = task.pending!;
    const { request_id, command } = pending;
    const journal = this.deps.gate.writeStatus(request_id);
    const proof = journal.requested_write;
    if (journal.journal_error) return;
    if (!proof || proof.dispatched === false) {
      delete task.pending;
      this.persist();
      return;
    }
    if (proof.command !== command || proof.source !== "mcp" || !proof.id || !identifier.test(proof.id) ||
        !proof.instance_id || !instance.test(proof.instance_id)) return;
    const mem = task.memory;
    const row = read(path.join(this.deps.gamesDir, proof.id, "session.json"));
    if (row.id !== proof.id || row.instance_id !== proof.instance_id || !matchesFormat(path.join(this.deps.gamesDir, proof.id), row, task.record_mode) ||
        !positive(row.turn) || !positive(row.game_pid) || !row.created || typeof row.title !== "string") return;
    if (command === "start_game" || command === "resume_game") {
      if (row.status !== "active" || (!proof.ok && !proof.resolved)) return;
      // A trusted recover_game may have corroborated a previously unknown
      // outcome. Check the exact returned binding and currently held lock as
      // well: a generic "resolved" (for example recover_exited) is not enough.
      const lock = read(path.join(this.deps.gamesDir, ".active"));
      if (lock.id !== row.id || lock.instance_id !== row.instance_id ||
          path.resolve(lock.dir) !== path.resolve(this.deps.gamesDir, row.id)) return;
      if (!proof.ok) {
        const entries = readFileSync(path.join(this.deps.gamesDir, row.id, "log.jsonl"), "utf8")
          .trim().split("\n").map(line => JSON.parse(line)).filter(r => r.request_id === request_id);
        const entry = entries[0], response = entry?.response;
        if (entries.length !== 1 || entry.session_id !== row.id || entry.instance_id !== row.instance_id ||
            entry.command !== (command === "start_game" ? "session new" : "session resume") ||
            response?.ok !== true || response.player_view !== 1 || response.id !== row.id ||
            response.instance_id !== row.instance_id || response.game_pid !== row.game_pid || response.turn !== row.turn ||
            (command === "resume_game" && (response.attached !== false || response.pause_verified !== true ||
              typeof response.loaded !== "string" || path.win32.basename(response.loaded) !== mem.match?.pausedSave))) return;
      }
      if (command === "start_game" ? mem.match || this.db.tasks.some(t => t.memory.match?.id === row.id)
        : !mem.match || mem.match.id !== row.id || row.created !== task.created || mem.match.title !== row.title ||
          row.instance_id === mem.match.instance_id || row.turn !== mem.match.turn || row.latest_save !== mem.match.pausedSave) return;
      task.created = row.created;
      mem.match = { id: row.id, title: row.title, instance_id: row.instance_id, game_pid: row.game_pid, turn: row.turn };
      mem.requests = [];
    } else {
      const match = mem.match;
      if (!match || match.id !== row.id || match.instance_id !== row.instance_id || match.game_pid !== row.game_pid ||
          task.created !== row.created || match.title !== row.title || match.turn > row.turn) return;
      if (command === "close_game") {
        if (!proof.ok || row.status !== "paused" || !save(row.latest_save, row.turn) ||
            row.restored_instance !== match.instance_id || existsSync(path.join(this.deps.gamesDir, ".active"))) return;
        match.pausedSave = row.latest_save;
      }
      match.turn = row.turn;
    }
    mem.requests.push(request_id);
    delete task.pending;
    this.persist();
  }

  idleForRestart() {
    if (this.busy || this.broken || this.db.tasks.some(task => task.pending)) return false;
    const g = this.current;
    // A worker can disappear between getting a token and even attempting
    // a launch. Only an expired, entirely unused grant may drain this way.
    // Never revoke on a status read, or clear the scheduler reservation.
    return !g || Boolean(this.deps.poolBlock && this.now() >= g.expires &&
      !g.task.memory.match && !g.task.memory.requests.length && !g.task.switches?.length &&
      !g.task.registrations?.length && !g.scope.ownsLease());
  }

  authenticate(token: string) {
    if (this.broken || !token) return;
    const grant = this.current;
    if (grant) {
      if (this.now() < grant.expires && timingSafeEqual(Buffer.from(grant.digest), Buffer.from(digest(token))))
        return grant.scope;
      return;
    }
  }

  private protectedActive() {
    return this.db.tasks.some(t => {
      // A completed administrator close may precede the next status poll.
      if (t.debt?.revoked || t.protection && !t.memory.match?.pausedSave) this.reconcileIfIdle(t);
      if (this.broken || t.pending) return true;
      if (!t.memory.match || t.memory.match.pausedSave) return false;
      const state = this.status(t.task_id, t);
      return !["ended","interrupted"].includes(String(state.status)) || !state.restored;
    });
  }

  private status(taskId: string, task?: Task): CliResult {
    const gate = this.deps.gate;
    const view = gate.view();
    const grant = task && this.current?.task === task ? this.current : undefined;
    const match = task?.memory.match;
    const result: CliResult = { ok: true, task_id: taskId, generation: task?.generation ?? 0,
      grant_request_id: task?.grant_request_id,
      ...(task?.record_mode && { record_mode: task.record_mode }),
      ...(task?.protection_only && { protection_only:true,protection:task.protection }),
      granted: !!grant && this.now() < grant.expires, stopping: grant?.stopping ?? false,
      held: !!view.holder, busy: !!this.busy || !!view.command, recovery_required: view.recovery_required,
      status: task ? "new" : "absent", ...(grant && this.budget(grant)) };
    if (match) {
      const { id, instance_id, game_pid, title, turn } = match;
      Object.assign(result, { id, instance_id, game_pid, title, turn, created: task?.created });
      try {
        const dir = path.join(this.deps.gamesDir, id);
        const row = read(path.join(dir, "session.json"));
        if (row.id !== id || row.instance_id !== instance_id || row.game_pid !== game_pid ||
            row.created !== task?.created || row.title !== title || !matchesFormat(dir, row, task.record_mode)) throw Error();
        const active = path.join(this.deps.gamesDir, ".active");
        if (row.status === "interrupted") {
          if (grant || match.pausedSave || task.pending || Math.abs(row.turn-turn)>1 ||
              (existsSync(active) && read(active).id===id)) throw Error();
          const exit = verifiedExit(dir,gate,row);
          return {...result, status:"interrupted", progress_gap:true, restored:true, exit,
            turn:row.turn, latest_save:row.latest_save, held_by_task:false, verification_required:null};
        }
        if (row.progress_gap || row.turn !== turn) throw Error();
        if (task?.debt?.revoked && !view.recovery_required && !grant) throw Error();
        if (task?.protection && !match.pausedSave) {
          const mark = task.protection;
          const proof = traceModal(this.deps.gamesDir,gate,mark.origin,{turn,source:"page",active:true,resolved:true});
          if (proof.head!==mark.seq || proof.tail!==mark.hash || proof.latest!==mark.reply ||
              mark.turn!==turn || mark.close || !verifiedSave(dir,row)) throw Error();
        }
        if (save(row.latest_save, turn)) result.latest_save = row.latest_save;
        if (row.status === "ended" && ["victory", "defeat"].includes(row.outcome)) {
          result.status = "ended";
          result.outcome = row.outcome;
          result.restored = row.restored_instance === instance_id && (!existsSync(active) || read(active).id !== id);
        }
        else if (match.pausedSave) {
          if (row.status !== "paused" || row.latest_save !== match.pausedSave ||
              row.restored_instance !== instance_id || (existsSync(active) && read(active).id === id)) throw Error();
          result.status = "paused";
        } else {
          const lock = read(active);
          if (row.status !== "active" || lock.id !== id || lock.instance_id !== instance_id ||
              path.resolve(lock.dir) !== path.resolve(dir)) throw Error();
          result.status = "active";
        }
      } catch { result.status = "recovery_required"; }
    }
    if (task?.pending) {
      result.pending_request_id = task.pending.request_id;
      result.pending_command = task.pending.command;
      if (!this.busy) result.status = "recovery_required";
    }
    if (result.status === "recovery_required") result.recovery_required = true;
    // held/busy describe the shared gateway. A paused game must never
    // appear to own the lease granted to a different running task.
    result.held_by_task = grant?.scope.ownsLease() ?? false;
    result.verification_required = grant?.scope.verificationRequired() ?? null;
    return result;
  }

  /** No grant mutation, implicit lease expiry or pending reconciliation here.
   * Transport ownership is process-local. A restart may prove a write but can
   * never resurrect permission to resume an interrupted player call. */
  private inspect(task: Task | undefined, args: CliResult): CliResult {
    const { action_request_id: key, generation, grant_request_id } = args;
    if (!positive(generation) || !validRequestId(key) || !validRequestId(grant_request_id)) return denied("usage");
    if (!task || task.generation !== generation || task.grant_request_id !== grant_request_id)
      return denied("wrong_generation");
    try {
      const { registry, checksum } = read(this.file);
      if (checksum !== digest(JSON.stringify(registry)) || checksum !== digest(JSON.stringify(this.db)))
        return denied("registry_error");
      const matches = task.switches?.filter(q => q.request_id === key);
      if (matches?.length !== 1) return denied("receipt_unknown");
      const q = matches[0];
      if (q.generation !== generation || q.grant_request_id !== grant_request_id ||
          !isSwitch(q.command) || !sha.test(q.digest)) return denied("receipt_conflict");
      return inspectSwitch(this.deps.gamesDir, this.deps.gate, task, q, () => {
        const g = this.current;
        return !!g && g.task === task && !task.pending && !this.busy && !g.stopping &&
          this.now() < g.expires && g.lastSwitch?.request === q && !!g.claimedVia?.() &&
          this.deps.gate.receiptLive(g.lastSwitch.epoch, key);
      });
    } catch { return denied("registry_error"); }
  }

  /** A second, uncached DLL sample closes the gap between observing a window
   * and registering its answer. Recheck all ownership and identity conditions
   * synchronously after the read. No client-supplied sample is accepted. */
  async controlLive(args: CliResult): Promise<CliResult> {
    const g = this.current;
    const observation = g?.observation;
    if (args.op !== "register" || !g || !observation?.target || !this.deps.readMenu ||
        args.id !== g.task.memory.match?.id || args.instance_id !== g.task.memory.match?.instance_id ||
        args.turn !== observation.turn || !this.observedAction(g, String(args.action), args.parameters as CliResult) ||
        args.task_id !== g.task.task_id || args.generation !== g.task.generation ||
        this.busy || this.exclusive || !this.observationLive(g)) return this.control(args);
    let menu: CliResult;
    this.busy++;
    this.exclusive = true;
    try { menu = await this.deps.readMenu(); }
    catch { return denied("recovery_required"); }
    finally { this.busy--; this.exclusive = false; }
    if (this.current !== g || observation !== g.observation) return denied("wrong_generation");
    return this.applyControl(args, menu);
  }

  private checkpointLive(g: Grant, p: NonNullable<Grant["checkpoint"]>) {
    return !this.broken && !g.stopping && !g.rotating && !g.protect && this.now() < g.expires && g.scope.ownsLease() &&
      g.claimedVia === p.via && (!p.via || p.via()) && (p.follow
        ? this.deps.gate.pendingWindowLive(p.epoch, p.request, p.follow)
        : this.deps.gate.receiptLive(p.epoch, p.request));
  }

  private observationLive(g: Grant) {
    const o = g.observation;
    return !!o && this.current === g && o.turn === g.task.memory.match?.turn &&
      g.scope.ownsLease() && !this.deps.gate.desktopPaused && this.now() < g.expires &&
      o.via === g.claimedVia && (!o.via || o.via()) && o.epoch === this.deps.gate.epoch() &&
      (!g.checkpoint || this.checkpointLive(g, g.checkpoint));
  }

  /** A player-provided city is opaque. The DLL check binds the raw city by the
   * same window generation. Never pass a raw slot to the player. */
  private observedAction(g: Grant, name: string, args: CliResult) {
    const target = g.observation?.target;
    const follow = g.checkpoint?.follow;
    if (follow && (g.observation?.sample?.signature !== follow.target.signature ||
        target?.id !== follow.target.id || name !== follow.target.action)) return false;
    // Neither a new request ID nor a freshly observed copy of the old
    // window authorizes repeating an unresolved close or rate change.
    if (!follow && this.deps.gate.writeStatus().unresolved.some(w =>
        w.command === "close-city" || w.command === "rates")) return false;
    // The unlocked city is ordinary play, never a shutdown/recovery exception.
    if (target?.modal === false && (g.stopping || g.protect || g.scope.verificationRequired() ||
        this.deps.gate.writeStatus().recovery_required || !g.scope.matchesCity(target.city, target.name))) return false;
    return !!target && target.id === args?.dialog_id && (name === target.action ||
      (!g.checkpoint && target.action === "close-city" && name === "produce" &&
        positive(target.city) && args.city === target.city));
  }

  /** An unsaved turn is the only exception to the normal active-game check.
   * Require the original dispatch, lease, grant and exact execution prefix. */
  private checkpointError(g: Grant) {
    const { task, checkpoint: p } = g;
    const match = task.memory.match;
    const gate = this.deps.gate;
    const last = gate.writeStatus().last_write;
    if (!match || !p || p.turn !== match.turn || !last || last.request_id !== p.request ||
        (p.confirmed ? last.command !== "confirm_turn" || last.dispatched !== false || last.ok !== true :
          p.expired ? last.error !== "stale_dialog" || last.dispatched !== false :
          !last.dialog_id && !(p.deferred && last.requires_response === false && last.action_applied === true)) ||
        last.turn_after !== match.turn || last.id !== match.id || last.instance_id !== match.instance_id ||
        !this.checkpointLive(g, p) || !gate.durableReceipt(p.request) ||
        (p.arrival !== p.request && !gate.durableReceipt(p.arrival))) return "recovery_required";
    const dir = path.join(this.deps.gamesDir, match.id);
    const lock = read(path.join(this.deps.gamesDir, ".active")), s = read(path.join(dir, "session.json"));
    const head = read(path.join(dir, "executions", "head.json"));
    if (lock.id !== match.id || lock.instance_id !== match.instance_id || path.resolve(lock.dir) !== path.resolve(dir) ||
        s.id !== match.id || s.instance_id !== match.instance_id || s.game_pid !== match.game_pid ||
        s.created !== task.created || s.title !== match.title || !matchesFormat(dir, s, task.record_mode) ||
        s.review_only || s.progress_gap || s.status !== "active" || s.turn !== match.turn - 1 ||
        s.saved_turn !== s.turn || !save(s.latest_save, s.turn) || head.seq !== p.sequence || head.hash !== p.hash)
      return "wrong_game";
  }

  /** Retain only the original authorization and proven arrival. A guard
   * refusal is never itself an advance, a fresh observation or a save. */
  private retireWindow(g: Grant, guard: WindowGuard, memory: PlayerMemory, request: string, name: string,
      args: CliResult, result: CliResult, via?: () => boolean) {
    const { match } = memory, { task, checkpoint } = g, { gate, gamesDir } = this.deps;
    const floor = match && retiredWindow(result, match, guard.target);
    const cp = result.checkpoint as CliResult | undefined;
    if (!floor || !match || g !== this.current || g.stopping || g.rotating || g.protect ||
        g.claimedVia !== via || (via && !via()) || !g.scope.ownsLease() || gate.desktopPaused ||
        gate.view().revision !== guard.revision || this.now() >= g.expires || !memory.requests.includes(request) ||
        (cp && !(checkpoint && cp.ok === false && cp.pending === true && cp.verified === false &&
          cp.error === "modal_open" && cp.turn === match.turn)) ||
        (checkpoint && (checkpoint.observed?.id !== guard.target.id || checkpoint.via !== via ||
          checkpoint.sequence !== guard.prefix.seq || checkpoint.hash !== guard.prefix.hash ||
          !gate.durableReceipt(checkpoint.request) || !gate.durableReceipt(checkpoint.arrival)))) return false;
    const head = windowRefusalHead(path.join(gamesDir, match.id), gate, guard.prefix, request, name, args,
      guard.native, task.record_mode === "managed", result);
    if (!head) return false;
    g.cursor = { instance: match.instance_id, latestWindow: floor };
    if (!checkpoint) return this.status(task.task_id, task).status === "active";
    g.checkpoint = { arrival: checkpoint.arrival, request, turn: match.turn, epoch: gate.epoch(), expired: true,
      deferred: checkpoint.deferred,
      via, latestWindow: floor, sequence: head.seq, hash: head.hash };
    return !this.checkpointError(g);
  }

  private turnLive(g: Grant, via?: () => boolean) {
    const {debt, memory, registrations, generation, grant_request_id} = g.task;
    return !!debt && !debt.revoked && debt.generation === generation && debt.grant === grant_request_id &&
      this.current === g && !g.stopping && !g.rotating && !g.protect && !g.checkpoint &&
      !g.scope.verificationRequired() && g.claimedVia === via && (!via || via()) && g.scope.ownsLease() &&
      this.now() < g.expires && g.task.record_mode === "managed" && memory.match?.turn === debt.origin.turn &&
      memory.match.instance_id === debt.origin.instance_id && memory.match.game_pid === debt.origin.game_pid &&
      memory.match.id === debt.origin.id && !memory.match.pausedSave &&
      this.deps.gate.modalRequest() === debt.origin.request && memory.requests.includes(debt.origin.request) &&
      registrations?.some(r => r.request_id === debt.origin.request && r.action_digest === debt.origin.action &&
        r.generation === generation && r.consumed && r.lease_revision === this.deps.gate.view().revision) &&
      !registrations.some(r => !r.consumed && r.generation === generation);
  }

  private modalLive(g: Grant, id: unknown) {
    const debt = g.task.debt;
    const p = this.deps.gate.modalTarget(id);
    return !!p && !!debt && !debt.revoked && !g.stopping && !g.rotating && !g.protect &&
      !g.checkpoint && !g.scope.verificationRequired() && debt.generation === g.task.generation &&
      debt.grant === g.task.grant_request_id && debt.origin.request === p.request &&
      g.observation?.sample?.signature === p.target.signature;
  }

  private windowActions(g: Grant) {
    const target = g.observation?.target;
    const match = g.task.memory.match;
    if (!target || !match || !this.observationLive(g) ||
        (g.checkpoint ? !!this.checkpointError(g) : this.status(g.task.task_id, g.task).status !== "active")) return [];
    const args = { dialog_id: target.id, city: target.city };
    const journal = this.deps.gate.writeStatus();
    if (g.task.debt && !this.modalLive(g,target.id)) return [];
    if (journal.journal_error || !g.task.debt && !g.checkpoint?.follow && journal.unresolved.some(w => w.id !== match.id ||
        w.instance_id !== match.instance_id || !w.requires_response || (w.dialog_id && w.dialog_id !== target.id))) return [];
    return [target.action, "produce"].filter(name => this.observedAction(g, name, args) &&
      g.scope.canVerifyWith(name, args) && !this.blocked(g, name, args) &&
      (!journal.recovery_required || name !== "produce"));
  }

  control(args: CliResult): CliResult { return this.applyControl(args); }

  private applyControl(args: CliResult, menu?: CliResult): CliResult {
    const { task_id, op, request_id, token_sha256, turn_limit, action_turn_limit, ttl_seconds = 2700 } = args;
    if (!this.admin.trim()) return denied("forbidden");
    if (this.broken) return denied("registry_error");
    if (typeof task_id !== "string" || !taskName.test(task_id)) return denied("usage");
    let task = this.db.tasks.find(t => t.task_id === task_id);
    if (op === "receipt") return this.inspect(task, args);
    // A trusted operator can resolve a lost response after startup. Reconcile
    // only an inactive grant; a stale live scope must never overwrite it.
    if (task) this.reconcileIfIdle(task);
    if (this.broken) return denied("registry_error");
    const status = this.status(task_id, task);
    if (op === "status") {
      if (task && validRequestId(args.action_request_id)) {
        const reg = task.registrations?.find(r => r.request_id === args.action_request_id);
        if (reg) return { ...status, action_request_id: reg.request_id, registered: true,
          registration_generation: reg.generation, action_digest: reg.action_digest, consumed: reg.consumed };
      }
      return status;
    }
    if (!validRequestId(request_id)) return denied("usage");
    if (this.db.controls.includes(request_id)) return denied("duplicate_request");
    if (args.id !== undefined && args.id !== status.id) return denied("wrong_game");
    if (args.generation !== undefined && args.generation !== task?.generation) return denied("wrong_generation");
    try {
      if (op === "grant") {
        // Preflight can race draining or pressure. Enforce the same check
        // synchronously at actual grant, never block cleanup or receipts.
        if (args.protect !== true && this.deps.poolBlock?.()) return denied("busy");
        const mode = args.record_mode;
        if (mode !== "managed" && (this.deps.poolBlock || mode !== "generic")) return denied("usage");
        if (task && task.record_mode !== mode) return denied("wrong_record_mode");
        if (!positive(ttl_seconds) || ttl_seconds > 86400 || (turn_limit !== undefined && !positive(turn_limit)) ||
            (action_turn_limit !== undefined && !positive(action_turn_limit)) ||
            typeof token_sha256 !== "string" || !sha.test(token_sha256)) return denied("usage");
        if (this.current && this.now() >= this.current.expires && !status.busy &&
            this.current.scope.releaseOwnedLease()) this.current = undefined;
        if (this.current || status.busy || this.deps.gate.holderName()) return denied("busy");
        if (task?.debt || task?.protection_only && (args.protect!==true || args.generation!==task.generation ||
            status.status!=="active" || task.protection && this.deps.gate.writeStatus().last_write?.request_id!==task.protection.reply))
          return denied("recovery_required");
        if (args.id !== status.id || status.status === "ended" || status.status === "interrupted") return denied("wrong_game");
        if (args.protect === true && status.status !== "active") return denied("wrong_game");
        const journal = this.deps.gate.writeStatus();
        if (status.status === "recovery_required" || this.deps.gate.desktopPaused || journal.journal_error ||
            journal.unresolved.some(w => !w.request_id || !task?.memory.requests.includes(w.request_id)) ||
            this.db.tasks.some(t => t.pending) ||
            (status.status !== "active" && (existsSync(path.join(this.deps.gamesDir, ".active")) || this.protectedActive())))
          return denied("recovery_required");
        if (token_sha256 === digest(this.admin) || token_sha256 === digest("") ||
            this.db.used.includes(token_sha256)) return denied("forbidden");
        if (!task) {
          task = { task_id, record_mode: mode, generation: 0, memory: { requests: [] } };
          this.db.tasks.push(task);
        }
        if (args.protect === true) task.protection_only = true;
        task.generation = this.db.used.push(token_sha256);
        task.grant_request_id = request_id;
        this.current = { scope: new PlayerScope(this.deps, this, task.generation, task.memory, task.record_mode),
          task, digest: token_sha256, turn_limit, action_turn_limit, stopping: false, protect: args.protect === true,
          expires: this.now() + ttl_seconds * 1000 };
      } else {
        if (!task || this.current?.task !== task) return denied("wrong_game");
        if (op === "register") {
          const result = this.register(this.current, status, args, menu);
          // Retire both ids for a conclusive refusal, without reserving a
          // game action. A new observation must use a new pair of ids.
          if (result.error === "stale_dialog") this.db.controls.push(String(result.action_request_id));
          else if (!result.ok) return result;
          this.db.controls.push(request_id);
          this.persist();
          return { ...status, ...result, request_id };
        }
        if (op === "stop") {
          this.current.rotating = args.rotate === true && (!this.current.stopping || this.current.rotating === true);
          this.current.stopping = true;
        }
        else if (op === "revoke") {
          if (status.busy || !this.current.scope.releaseOwnedLease()) return denied("busy");
          if (task.debt) {
            task.debt.revoked = request_id;
            this.deps.gate.trackModal(task.debt.origin,true);
          }
          this.current = undefined;
          this.deps.onRevoked?.();
        } else return denied("usage");
      }
      this.db.controls.push(request_id);
      this.persist();
      return { ...this.status(task_id, task), request_id };
    } catch { return denied("registry_error"); }
  }

  /** Register one player-facing request. A registration never grants game control.
   * Persist only a digest of the approved parameters, before translating object refs. */
  private register(g: Grant, status: CliResult, args: CliResult, menu?: CliResult): CliResult {
    const task = g.task;
    const { action, action_request_id: request, parameters, id, instance_id, turn } = args;
    const match = task.memory.match;
    if (args.grant_request_id !== undefined && args.grant_request_id !== task.grant_request_id)
      return denied("wrong_generation");
    if (task.record_mode !== "managed" || !status.granted || !status.held_by_task || this.deps.gate.desktopPaused)
      return denied("forbidden");
    if (this.busy || status.busy || this.exclusive || task.pending) return denied("busy");
    if (!match || match.pausedSave || !id || id !== match.id || instance_id !== match.instance_id ||
        turn !== match.turn || args.generation !== task.generation) return denied("wrong_game");
    if (typeof action !== "string" || !actions.has(action) || !validRequestId(request) || request === args.request_id ||
        !parameters || typeof parameters !== "object" || Array.isArray(parameters) ||
        Object.keys(parameters).some(k => ["request_id","lease","id","instance_id","turn","plan_id","step","decision",
          "record_mode","guide","rule","request"].includes(k))) return denied("usage");
    const payload: CliResult = { ...parameters, id, instance_id, turn };
    const refused = this.blocked(g, action, payload);
    if (refused) return refused;
    const answer = ["respond", "close-city", "rates"].includes(action) && !!payload.dialog_id;
    if (!g.scope.canVerifyWith(action, payload))
      return denied("verification_required");
    const gate = this.deps.gate;
    const journal = gate.writeStatus(request);
    const modal = task.debt && action === "respond" && this.modalLive(g,payload.dialog_id);
    if (task.debt && !modal) return denied("recovery_required");
    if (journal.journal_error || (!modal && !g.checkpoint?.follow && journal.recovery_required && !(answer && journal.unresolved.every(w =>
      w.id === id && w.instance_id === instance_id && w.requires_response === true &&
      (!w.dialog_id || w.dialog_id === payload.dialog_id))))) return denied("recovery_required");
    if (journal.requested_write || this.db.controls.includes(request) ||
        this.db.tasks.some(t => t.registrations?.some(r => r.request_id === request))) return denied("duplicate_request");
    const lease_revision = gate.view().revision;
    const registrations = task.registrations ?? [];
    if (registrations.some(r => r.generation === task.generation && !r.consumed && r.lease_revision === lease_revision))
      return denied("registration_pending");
    const action_digest = fingerprint("mcp", action, payload);
    if (g.unchanged?.has(action_digest)) return denied("duplicate_action");
    if (g.checkpoint) {
      if (status.status !== "recovery_required" || !answer) return denied("recovery_required");
      const error = this.checkpointError(g);
      if (error) return denied(error);
    } else if (status.status !== "active") return denied("recovery_required");
    const observed = g.observation?.target;
    if (payload.dialog_id || g.observation?.clear === false || action === "respond" || action === "close-city") {
      if (!menu || !observed || !this.observationLive(g) || !this.observedAction(g, action, payload))
        return denied("recovery_required");
      const cursor = g.checkpoint ?? g.cursor!;
      // The target may have gone away while its answer was in flight to
      // registration. Retire only that answer. The registration read cannot
      // confer a crossing permit, update the match or trigger a save.
      if (modal && this.turnLive(g,g.claimedVia)) {
        const seen = {...match,turn:match.turn+1};
        const clear = clearMenu(menu,seen,gate);
        const next = menu.turn === seen.turn && !clear && dialogTarget(menu,seen,{latestWindow:cursor.latestWindow},gate)
          ? windowSample(menu,match.game_pid,true) : undefined;
        if (clear || next || clearMenu(menu,match,gate)) {
          const origin = gate.observeTurn(menu.turn,!next,next);
          gate.clearTurnOffer();
          if (origin && origin === task.debt?.origin.request) {
            cursor.latestWindow++;
            delete g.observation;
            return { ...denied("stale_dialog"), registered: false, action_request_id: request, action_digest };
          }
          return denied("recovery_required");
        }
      }
      const target = dialogTarget(menu, match, cursor, gate);
      if (modal) {
        const next = windowSample(menu,match.game_pid,true);
        if (!target || !currentPrompt(g.observation?.sample,next,true)) return denied("recovery_required");
        if (target.id !== observed.id && !gate.observeModal(next)) return denied("recovery_required");
      }
      if (g.checkpoint?.follow &&
          windowSample(menu, match.game_pid, true)?.signature !== g.checkpoint.follow.target.signature)
        return denied("recovery_required");
      if (target?.id !== observed.id) {
        // A malformed, older, ambiguous or unowned sample cannot retire an
        // intent. In particular, an unresolved write cannot be replanned.
        if (journal.recovery_required && !modal || g.stopping || (!target && !clearMenu(menu, match, gate)))
          return denied("recovery_required");
        if (!target) cursor.latestWindow++;
        delete g.observation;
        if (g.checkpoint) delete g.checkpoint.observed;
        return { ...denied("stale_dialog"), registered: false, action_request_id: request, action_digest };
      }
      if (target.action === "respond" && (!g.observation?.sample ||
          g.observation.sample.signature !== windowSample(menu,match.game_pid,true)?.signature))
        return denied("recovery_required");
      if (target.action !== observed.action || target.modal !== observed.modal || target.name !== observed.name ||
          (target.modal === false && !g.scope.matchesCity(observed.city, observed.name, target.city)))
        return denied("recovery_required");
    }
    task.registrations = registrations;
    registrations.push({ generation: task.generation, request_id: request, action_digest, lease_revision, consumed: false });
    return { ok: true, registered: true, action_request_id: request, action_digest };
  }

  /** Recheck expiration and stop after the gate has synchronized the DLL lease.
   * The request is already reserved, so any refusal here remains non-replayable. */
  dispatchAuthorization(scope: PlayerScope, name: string, args: CliResult): CliResult {
    const g = this.current;
    if (!g || g.scope !== scope || !scope.ownsLease() || this.blocked(g, name, args) ||
        (g.claimedVia && !g.claimedVia()) || !scope.canVerifyWith(name, args)) return denied("forbidden");
    if (name === "confirm_turn") {
      const proof = this.deps.gate.turnProof(args);
      if (!proof || g.task.pending?.command !== name || g.task.pending.request_id !== args.request_id ||
          !this.turnLive(g,g.claimedVia)) return denied("forbidden");
      return {ok:true, proof};
    }
    if (name === "settle_checkpoint") {
      const p = g.checkpoint, match = g.task.memory.match;
      const journal = this.deps.gate.writeStatus();
      if (!p || !match || p.via !== g.claimedVia || (p.via && !p.via()) ||
          g.task.pending?.command !== name || g.task.pending.request_id !== args.request_id ||
          journal.current_write?.command !== name || journal.current_write.request_id !== args.request_id ||
          journal.last_write?.request_id !== p.request || journal.recovery_required ||
          args.id !== match.id || args.instance_id !== match.instance_id || args.turn !== p.turn)
        return denied("forbidden");
      return { ok: true, game_pid: match.game_pid, sequence: p.sequence, head: p.hash };
    }
    if (g.task.record_mode === "generic") return { ok: true };
    const approved = g.task.registrations?.at(-1);
    if (!approved?.consumed || approved.request_id !== args.request_id || g.task.pending?.command !== name ||
        g.task.pending.request_id !== args.request_id || approved.generation !== g.task.generation ||
        approved.lease_revision !== this.deps.gate.view().revision) return denied("forbidden");
    return { ok: true, action_digest: approved.action_digest };
  }

  private budget(g: Grant) {
    const turn = g.task.memory.match?.turn ?? 0;
    return { turn_limit: g.turn_limit, action_turn_limit: g.action_turn_limit, protect: g.protect,
      grant_remaining_ms: Math.max(0, g.expires - this.now()),
      expires_at: new Date(g.expires).toISOString(), stopping: g.stopping, rotating: g.rotating,
      turn_limit_reached: g.turn_limit !== undefined && turn >= g.turn_limit };
  }

  private blocked(g: Grant, name: string, args: CliResult) {
    if (this.broken || this.current !== g || this.now() >= g.expires) return denied("forbidden");
    if (!writes.has(name) || name === "close_game") return;
    if (g.protect) return denied("protected");
    if ((name === "start_game" || name === "resume_game") && this.deps.poolBlock?.()) return denied("busy");
    if (g.checkpoint?.follow && (g.stopping || g.rotating || name !== g.checkpoint.follow.target.action ||
        args.dialog_id !== g.checkpoint.follow.target.id)) return denied("recovery_required");
    if (g.stopping && g.observation?.target?.modal === false) return denied("segment_stopped");
    if ((name === "respond" || name === "close-city") && args.dialog_id) return;
    if (g.stopping) return denied("segment_stopped");
    // Finishing the arrival checkpoint does not advance or play the next turn.
    if (name === "settle_checkpoint") return;
    const turn = g.task.memory.match?.turn ?? 0;
    if (name !== "resume_game" && (this.budget(g).turn_limit_reached ||
        (name === "end-turn" && g.action_turn_limit !== undefined && turn >= g.action_turn_limit)))
      return denied("turn_limit_reached");
  }

  async invoke(scope: PlayerScope, name: string, args: CliResult, run: Run, authorize: (forward: Run) => Promise<CliResult>,
      transportLive?: () => boolean) {
    if (this.broken) return denied("registry_error");
    const g = this.current;
    if (!g || scope !== g.scope) return denied("forbidden");
    const refused = this.blocked(g, name, args);
    if (refused) return refused;
    if (name === "read_game") {
      // Receipt lookup must stay available during a write. A live status
      // read can span a revocation, expiry or transport disconnect.
      const result = await authorize(run);
      const stale = this.blocked(g, name, args);
      if (stale || (transportLive && !transportLive())) return stale ?? denied("forbidden");
      return { ...result, ...this.budget(g) };
    }
    // A renewal can keep the original transport alive. It cannot transfer a
    // pending decision to a different connection, even with the same token.
    if (name === "claim" && g.task.debt && (g.claimedVia !== transportLive ||
        transportLive && !transportLive())) return denied("recovery_required");
    const checkpoint = g.checkpoint;
    const exclusive = writes.has(name) || ["claim", "release", "recover_game", "dialog"].includes(name) || !!checkpoint;
    if (this.exclusive || (exclusive && this.busy)) return denied("busy");
    const task = g.task;
    if (task.pending && name !== "release") return denied("recovery_required");
    this.busy++;
    this.exclusive = exclusive;
    try {
      // Only a fresh, successful player dialog read can establish a target.
      if (["dialog", "state", "status", "recover_game", "release", "claim"].includes(name)) {
        this.deps.gate.clearTurnOffer();
        if (checkpoint) delete checkpoint.observed;
        if (name !== "state" || !g.observation?.clear) delete g.observation;
      }
      // Giving up the lease cannot settle (or erase) an uncertain operation.
      if (name === "release") return await authorize(run);
      let intent: SwitchRequest | undefined;
      let guard: WindowGuard | undefined;
      let sample: Sample | undefined;
      let unsupported = false;
      let nativeResult: CliResult | undefined;
      const result = await authorize(async input => {
        // Re-check after async identity checks, immediately before reserving the write.
        const refused = this.blocked(g, name, args);
        if (refused) return refused;
        if (writes.has(name)) {
          const request_id = args.request_id;
          if (!validRequestId(request_id)) return denied("usage");
          const prior = this.deps.gate.writeStatus(request_id).requested_write;
          const registration = task.registrations?.find(r => r.request_id === request_id);
          if (name === "confirm_turn" && (prior || registration || this.db.controls.includes(request_id) ||
              !this.turnLive(g,transportLive) || !this.deps.gate.turnPermit(args)))
            return denied("recovery_required");
          if (name === "settle_checkpoint") {
            const match = task.memory.match;
            if (prior || !checkpoint || !match || args.id !== match.id || args.instance_id !== match.instance_id ||
                args.turn !== match.turn || !g.observation?.clear || !this.observationLive(g) ||
                checkpoint.deferred && !g.observation.ready ||
                g.claimedVia !== transportLive || this.db.controls.includes(request_id) ||
                task.registrations?.some(r => !r.consumed && r.generation === task.generation) ||
                this.checkpointError(g)) return denied("recovery_required");
          }
          if (actions.has(name) && (args.dialog_id || g.observation?.clear === false || checkpoint ||
              name === "respond" || name === "close-city")) {
            if (!this.observationLive(g) || g.claimedVia !== transportLive ||
                !this.observedAction(g, name, args) || !this.windowActions(g).includes(name))
              return denied("recovery_required");
            if (g.unchanged?.has(fingerprint("mcp", name, args))) return denied("duplicate_action");
          }
          if (actions.has(name) && args.dialog_id && g.observation?.target && task.memory.match) {
            const dir = path.join(this.deps.gamesDir, task.memory.match.id);
            guard = { target: g.observation.target, sample: g.observation.sample, prefix: read(path.join(dir, "executions", "head.json")),
              native: input, revision: this.deps.gate.view().revision };
          }
          if (task.record_mode === "managed" && actions.has(name)) {
            if (!registration || registration.generation !== task.generation ||
                registration.lease_revision !== this.deps.gate.view().revision || !scope.ownsLease())
              return { ...denied("registration_required"), request_id };
            if (registration.action_digest !== fingerprint("mcp", name, args))
              return { ...denied("registration_mismatch"), request_id };
            if (registration.consumed || prior) return { ...denied("duplicate_request"), request_id };
            // Registration has already succeeded. A later refusal must never
            // look like a safe, pre-registration stale_dialog response.
            registration.consumed = true;
          } else if (registration) return { ...denied("registration_mismatch"), request_id };
          if (!prior) {
            if (isSwitch(name)) {
              if (!task.grant_request_id || task.switches?.some(q => q.request_id === request_id))
                return denied("duplicate_request");
              intent = { command: name, request_id, generation: task.generation, grant_request_id: task.grant_request_id,
                digest: fingerprint("mcp", name, args), ...(name === "resume_game" && {
                  previous_instance: task.memory.match?.instance_id, previous_save: task.memory.match?.pausedSave }) };
              (task.switches ??= []).push(intent);
              g.lastSwitch = undefined;
            }
            task.pending = { command: name, request_id };
            this.persist();
          }
        }
        const response = await run(input);
        if (guard) nativeResult = response;
        if ((name === "dialog" || actions.has(name)) && task.memory.match) {
          const current = windowSample(response, task.memory.match.game_pid, true);
          if (name === "dialog") sample = current;
          unsupported = (response.dialog != null || response.tax_window != null) && !current;
        }
        return response;
      });
      if (unsupported) result.interface_error = "unsupported_interface";
      if (name === "claim" && result.ok) {
        // Renewing the same lease from another transport must not transfer
        // the old transport's right to complete a lost lifecycle call.
        g.lastSwitch = undefined;
        if (checkpoint && g.claimedVia !== transportLive) delete checkpoint.observed;
        g.claimedVia = transportLive;
      }
      const memory = scope.snapshot();
      const match = memory.match;
      if (name === "dialog" && result.ok) {
        result.window_actions = [];
        result.checkpoint_pending = !!checkpoint;
        if (match && !unsupported && this.turnLive(g,transportLive) && result.in_game === true &&
            result.game_pid === match.game_pid && !result.unidentified_modal && !result.desktop_paused) {
          const seen = {...match,turn:match.turn+1};
          if (result.turn === seen.turn && (clearMenu(result,seen) || sample &&
              dialogTarget(result,seen,{latestWindow:g.cursor?.latestWindow ?? 0}))) {
            const origin = this.deps.gate.observeTurn(result.turn,clearMenu(result,seen),sample);
            if (origin) result.turn_candidate = origin;
          }
        }
        if (match && match.turn === result.turn && g.claimedVia === transportLive &&
            (!transportLive || transportLive()) && scope.ownsLease()) {
          if (g.cursor?.instance !== match.instance_id)
            g.cursor = { instance: match.instance_id, latestWindow: 0 };
          const clear = clearMenu(result, match);
          // A journal conflict must not consume a new generation which may
          // belong to a different, as yet unverified interaction.
          const cursor = checkpoint ?? (this.deps.gate.writeStatus().recovery_required && !task.debt ? {latestWindow: 0} : g.cursor);
          const target = unsupported ? undefined : dialogTarget(result, match, cursor);
          if (checkpoint && this.checkpointLive(g, checkpoint)) checkpoint.observed = target;
          g.observation = { epoch: this.deps.gate.epoch(), turn: match.turn, target, sample, clear, via: transportLive };
          if (task.debt && !task.debt.revoked && !g.stopping && !g.rotating && !g.protect && !checkpoint &&
              this.deps.gate.observeModal(sample) === task.debt.origin.request && this.modalLive(g,target?.id))
            result.pending_window_request = task.debt.origin.request;
          if (clear && this.turnLive(g,transportLive)) {
            const origin = this.deps.gate.observeTurn(result.turn,true);
            if (origin) result.waiting_turn_request = origin;
          }
          result.window_actions = this.windowActions(g);
        }
      }
      if (name === "state" && g.observation?.clear) {
        if (!match || !clearMenu(result, match)) delete g.observation;
        else g.observation.ready = result.human_turn === true && !args.only && !!result.civ &&
          Array.isArray(result.tiles) && Array.isArray(result.cities) && Array.isArray(result.units);
      }
      if (match && !task.memory.match) {
        const row = read(path.join(this.deps.gamesDir, match.id, "session.json"));
        if (name !== "start_game" || !result.ok || !row.created || !matchesFormat(path.join(this.deps.gamesDir, match.id), row, task.record_mode) ||
            typeof row.title !== "string" || this.db.tasks.some(t => t.memory.match?.id === match.id))
          return denied("recovery_required");
        task.created = row.created;
      }
      if (task.pending || JSON.stringify(memory) !== JSON.stringify(task.memory)) {
        const proof = this.deps.gate.writeStatus(String(args.request_id)).requested_write;
        if (name === "settle_checkpoint" && result.ok && task.pending) {
          // The CLI receipt, disk state and journal must all cover the same
          // prefix. On conflict preserve the reservation and refuse more writes.
          const row = match && read(path.join(this.deps.gamesDir, match.id, "session.json"));
          if (!checkpoint || !match || row?.turn !== checkpoint.turn || row.saved_turn !== checkpoint.turn ||
              row.latest_save !== result.latest_save || row.saved_seq !== checkpoint.sequence ||
              row.saved_hash !== checkpoint.hash || !proof?.ok || proof.command !== name ||
              !this.deps.gate.durableReceipt(task.pending.request_id))
            return { ok: false, error: "recovery_required", request_id: task.pending.request_id,
              dispatched: true, recovery_required: true };
        }
        if (task.pending && proof && !result.ok && proof.dispatched !== false &&
            (name === "start_game" || name === "resume_game" || (name === "close_game" && proof.ok)))
          return { ...result, recovery_required: true };
        if (intent && result.ok && proof?.ok && proof.digest === intent.digest && memory.requests.includes(intent.request_id)) {
          sealSwitch(intent, result);
          if (g.claimedVia === transportLive && scope.ownsLease())
            g.lastSwitch = { request: intent, epoch: this.deps.gate.epoch() };
        }
        if (task.pending) {
          const {gate,gamesDir} = this.deps;
          if (!checkpoint && actions.has(name) && task.record_mode === "managed" && match) {
            const reg = task.registrations?.at(-1);
            if (task.debt && gate.modalRequest() !== task.debt.origin.request) {
              if (name !== "respond" || result.recovery_required !== false || result.ok !== true ||
                  !gate.writeStatus(task.debt.origin.request).requested_write?.resolved)
                return {...result,ok:false,record_error:"unverified_window",recovery_required:true};
              delete task.debt;
            } else if (!task.debt && result.effect === "unknown" && !args.dialog_id && !g.protect &&
                reg?.request_id === task.pending.request_id && reg.consumed && reg.generation === task.generation &&
                reg.lease_revision === gate.view().revision && task.grant_request_id && scope.ownsLease() &&
                g.claimedVia === transportLive && (!transportLive || transportLive()) &&
                memory.requests.includes(reg.request_id)) {
              const origin = modalAnchor(gamesDir,gate,result,reg.action_digest);
              if (origin && origin.id === match.id && origin.instance_id === match.instance_id &&
                  origin.game_pid === match.game_pid && origin.turn === match.turn && gate.trackModal(origin)) {
                task.debt = {origin,generation:task.generation,grant:task.grant_request_id};
                result.pending_window_request = origin.request;
              }
            }
          }
          delete g.observation;
          if (name === "confirm_turn") {
            const request = task.pending.request_id;
            if (!match || !task.debt || task.debt.origin.request !== args.origin_request_id ||
                match.turn !== task.debt.origin.turn+1 || !result.ok || result.recovery_required !== false ||
                !proof?.ok || proof.command !== name || proof.dispatched !== false || !gate.durableReceipt(request) ||
                !memory.requests.includes(request) || !gate.writeStatus(task.debt.origin.request).requested_write?.resolved ||
                gate.modalRequest() || g.claimedVia !== transportLive || transportLive && !transportLive() ||
                !scope.ownsLease() || this.now() >= g.expires || g.stopping || g.rotating || g.protect)
              return {ok:false,error:"recovery_required",request_id:request,dispatched:false,recovery_required:true};
            g.checkpoint = {arrival:request,request,confirmed:true,epoch:gate.epoch(),turn:match.turn,via:transportLive,
              latestWindow:result.observed_dialog_id ? Number(String(result.observed_dialog_id).split("-")[1]) :
                g.cursor?.latestWindow ?? 0, sequence:Number(result.record_seq),hash:String(result.record_hash)};
            if (this.checkpointError({...g,task:{...task,memory}}))
              return {ok:false,error:"recovery_required",request_id:request,dispatched:false,recovery_required:true};
            delete task.debt;
          } else if (checkpoint && actions.has(name) && (checkpoint.follow ||
              ((name === "close-city" || name === "rates") && result.effect === "unknown"))) {
            // An unresolved effect may leave a different, verifiable prompt.
            // Only retain the existing arrival, never manufacture a new one.
            const { gate, gamesDir } = this.deps;
            const [revision, count] = checkpoint.epoch.split("/").map(Number);
            const request = task.pending.request_id;
            const proof = match && guard?.sample && checkpoint.observed?.id === guard.target.id &&
              guard.prefix.seq === checkpoint.sequence && guard.prefix.hash === checkpoint.hash &&
              checkpoint.via === transportLive && (!transportLive || transportLive()) && g.claimedVia === transportLive &&
              !g.protect && !g.stopping && !g.rotating && this.current === g && this.now() < g.expires && scope.ownsLease() &&
              guard.revision === revision && gate.epoch() === revision+"/"+(count+1) &&
              memory.requests.includes(request) && gate.durableReceipt(checkpoint.request) &&
              gate.durableReceipt(checkpoint.arrival) && result.game_pid === match.game_pid &&
              nativeResult && result.request_id === nativeResult.request_id && result.ok === nativeResult.ok &&
              followWindowHead(path.join(gamesDir, match.id), gate, guard.prefix, request, name, args, guard.native,
                task.record_mode === "managed", nativeResult, guard.sample, checkpoint.follow);
            if (!proof || !match)
              return { ...result, ok:false, record_error:"unverified_window", recovery_required:true };
            // The gate defers releasing multiple receipts until the entire
            // suffix and save have been verified by followWindowHead.
            result.recovery_required = gate.writeStatus().recovery_required;
            g.checkpoint = proof.follow ? { arrival:checkpoint.arrival, request, epoch:gate.epoch(),
              turn:match.turn, sequence:proof.seq, latestWindow:proof.follow.target.serial, via:transportLive,
              hash:proof.hash, follow:proof.follow } : undefined;
          } else if (actions.has(name) && result.expired_dialog_id !== undefined) {
            if (!guard || !this.retireWindow(g, guard, memory, task.pending.request_id, name, args, result, transportLive))
              return { ok: false, error: "recovery_required", record_error: "unverified_window",
                request_id: task.pending.request_id, recovery_required: true };
          } else {
            if (args.dialog_id && actions.has(name) && result.dispatched === true && result.effect === "unchanged")
              (g.unchanged ??= new Set()).add(fingerprint("mcp", name, args));
            const pending = actions.has(name) && g.claimedVia === transportLive && scope.ownsLease()
              ? checkpointDialog(gate, memory, name, task.pending.request_id, result, checkpoint, g.cursor?.latestWindow)
              : undefined;
            g.checkpoint = undefined;
            if (pending && match) {
              const dir = path.join(gamesDir, match.id);
              const head = read(path.join(dir, "executions", "head.json"));
              if (pending.deferred && (head.seq !== pending.sequence || !sha.test(head.hash) ||
                  !deferredHead(dir, gate, match, pending, head.hash, checkpoint)))
                return { ...result, ok:false, record_error:"unverified_checkpoint", recovery_required:true };
              if (head.seq === pending.sequence && sha.test(head.hash))
                g.checkpoint = { ...pending, via: transportLive, hash: head.hash };
            }
          }
        }
        task.memory = memory;
        delete task.pending;
        this.persist();
      }
      return result;
    } finally { this.busy--; this.exclusive = false; }
  }
}
