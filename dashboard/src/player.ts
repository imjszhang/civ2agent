/** A credential belongs to one match. The scope is shared by this segment's
 * transports, never by other segments or admin transports.
 * No old match, import, pack, raw log, or arbitrary turn reader is registered.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { CliResult } from "./cli.js";
import { readActive, readSession } from "./follow.js";
import type { McpDeps, McpToolDoc } from "./mcp.js";
import type { PlayerLifecycle } from "./player-lifecycle.js";
import { validRequestId } from "./gate.js";
import { PlayerRefs } from "./player-refs.js";
import { visibleBoard, visibleDialog } from "./visible.js";

export function validatePlayerToken(admin: string, player?: string) {
  if (player && (!admin.trim() || player === admin || player !== player.trim() || admin !== admin.trim()))
    throw Error("DASHBOARD_PLAYER_TOKEN 需要单独的 DASHBOARD_TOKEN，且两者不能带首尾空格");
}

const actions = new Set(["activate", "move", "goto", "order", "found-city", "produce", "close-city",
  "respond", "rates", "revolt", "end-turn"]);
const catalog = new Set(["list_guides", "read_guide", "list_rules", "read_rule"]);
const allowed = new Set(["server_info", "read_game", "list_games", "game_status", "claim", "release",
  "start_game", "resume_game", "recover_game", "close_game", "list_saves",
  "get_context", "write_notes", "write_strategy", "read_record", "state", "status", "dialog",
  ...catalog, ...actions]);

export type RecordMode = "managed" | "generic";
const privateTools = new Set(["write_strategy", "write_notes", "read_record", ...catalog]);
const privateFields = new Set(["guide", "rule", "request", "plan_id", "step", "decision", "record_mode"]);

export function matchesFormat(row: CliResult, mode?: RecordMode) {
  return mode ? row.turn_records === 2 && row.record_mode === mode
    : row.turn_records === 1 && row.record_mode === undefined;
}

export function playerTools(docs: McpToolDoc[], mode?: RecordMode): McpToolDoc[] {
  if (mode) return docs.filter(d => allowed.has(d.name) && !privateTools.has(d.name)).map(d => {
    const properties = Object.fromEntries(Object.entries(d.input_schema.properties)
      .filter(([key]) => !privateFields.has(key)));
    return { ...d, ...(d.name === "get_context" && { description: "读取本局当前回合与状态。" }),
      input_schema: { ...d.input_schema, properties } };
  });
  return docs.filter(tool => allowed.has(tool.name)).map(doc => {
    if (doc.name !== "read_record") return doc;
    const { id, turn } = doc.input_schema.properties;
    return { ...doc, description: "仅核对本局已提交的最新笔记，或指定回合的本局策略。",
      input_schema: { type: "object", properties: { id, part: { type: "string", enum: ["notes", "strategy"] }, turn },
        required: ["id", "part"] } };
  });
}

export type Match = {
  id: string; instance_id: string; game_pid: number; turn: number; title: string;
  pausedSave?: string;
};
export type PlayerMemory = { match?: Match; notes?: string; strategies: [number, string][]; requests: string[] };
export type Run = (args: CliResult) => Promise<CliResult>;
const denied = { ok: false, error: "forbidden", admitted: false, dispatched: false };
const unavailable = { ok: false, error: "wrong_game", recovery_required: true };
const idle = { ok: false, error: "illegal", reason: "没有进行中的游戏局；给出目录" };
const pausedDesktop = { ok: false, error: "desktop_paused", admitted: false, dispatched: false, recovery_required: true };

function record(input: unknown): CliResult {
  return input && typeof input === "object" && !Array.isArray(input) ? input as CliResult : {};
}

/** Never put a nested object behind a scalar allowlist entry. */
function pick(value: unknown, keys: string) {
  const result: CliResult = {};
  const body = record(value);
  for (const key of keys.split(" ")) {
    const v = body[key];
    if (v === null || typeof v === "string" || typeof v === "boolean" || Number.isSafeInteger(v))
      result[key] = v;
  }
  return result;
}

function saveName(value: unknown, turn: number) {
  if (typeof value !== "string") return;
  const m = /^(?:T(\d{4})|P(\d{4})(?:-[a-f0-9]{8})?)\.SAV$/.exec(value);
  if (m && Number(m[1] ?? m[2]) === turn) return value;
}

function markdown(value: unknown) {
  if (typeof value !== "string") return;
  return createHash("sha256").update(value.replace(/\r\n?/g, "\n")).digest("hex");
}

function errorOf(body: CliResult) {
  // Free-form CLI errors can contain paths, another game's title or diagnostics.
  const code = body.error;
  return typeof code === "string" && /^[a-z_]{1,48}$/.test(code) ? code : "cli_fault";
}

function receipt(body: CliResult): CliResult {
  const clean = pick(body, "ok admitted dispatched request_id id instance_id session_id game_pid turn year player_view " +
    "turn_before turn_after turn_advanced turn_ended effect raw_ok raw_error acknowledgement action_applied " +
    "pending_action requires_response dialog_id window_resolved recovery_required pending_dialog record_seq record_error " +
    "unidentified_modal changed raw_changed arrived film selected palace_part plan_id attached status active running in_game " +
    "exited saved restored unlocked pause_verified");
  if (body.ok !== true) clean.error = errorOf(body);
  // Omit game filenames and paths from diagnostic fields; retain failure signals.
  if (typeof clean.saved !== "boolean") delete clean.saved;
  if (typeof clean.id !== "string") delete clean.id;
  for (const field of ["warning", "warnings", "save_error", "checkpoint_error"]) if (body[field]) clean[field] = true;
  if (body.checkpoint) {
    const cp = pick(body.checkpoint, "ok verified pending id instance_id turn year error redirected");
    cp.latest_save = saveName(record(body.checkpoint).latest_save, Number(cp.turn));
    clean.checkpoint = cp;
  }
  if ("dialog" in body) clean.dialog = visibleDialog(body.dialog);
  if ("city_window" in body) clean.city_window = body.city_window ? pick(body.city_window, "name city modal") : null;
  if ("tax_window" in body) clean.tax_window = body.tax_window ? pick(body.tax_window, "max_rate tax_rate science_rate lux_rate") : null;
  if ("notice" in body) clean.notice = body.notice ? pick(body.notice, "title text") : null;
  return clean;
}

export class PlayerScope {
  private match?: Match;
  private lease?: string;
  private notes?: string;
  private readonly strategies = new Map<number, string>();
  private readonly requests = new Set<string>();
  private readonly refs: PlayerRefs;
  private verification?: "recover_game" | "state";
  private plan?: { id: string; turn: number };

  constructor(private readonly deps: McpDeps, private readonly lifecycle?: PlayerLifecycle,
      private readonly generation = 0, previous?: PlayerMemory, readonly recordMode?: RecordMode) {
    this.match = previous?.match && { ...previous.match };
    this.notes = previous?.notes;
    this.strategies = new Map(previous?.strategies);
    this.requests = new Set(previous?.requests);
    this.refs = new PlayerRefs(generation, this.match?.instance_id);
    if (this.match && !this.match.pausedSave) this.verification = "recover_game";
  }

  snapshot(): PlayerMemory {
    return { match: this.match && { ...this.match }, notes: this.notes,
      strategies: [...this.strategies], requests: [...this.requests] };
  }

  /** Dynamic plans and handoff notes are live-game writes. Verify under the
   * gate's write lock. Start/load may precede DLL startup, and recover_game
   * must remain available during desktop recheck or loss of the game process. */
  needsLiveLease(command: string) {
    return !!this.generation && !!this.match && !this.match.pausedSave &&
      (command === "write_notes" || command === "write_strategy");
  }

  ownsLease() {
    return !!this.lease && this.deps.gate.owns(this.lease, "mcp");
  }

  verificationRequired() { return this.verification ?? null; }

  releaseOwnedLease() {
    if (this.lease && this.deps.gate.owns(this.lease, "mcp")) {
      if (!this.deps.gate.release(this.lease, "mcp").ok) return false;
      this.deps.onActivity();
    }
    return true;
  }

  private blockedByDesktop(name: string): boolean {
    const { gate } = this.deps;
    if (!gate.desktopPaused || name === "release") return false;
    return gate.view().desktop?.phase !== "recheck" || (name !== "claim" && name !== "recover_game");
  }

  /** A prior reservation in the global journal is not a player receipt.
   * Do not disclose whether the supplied parameters matched a private write.
   */
  private async execute(name: string, args: CliResult, run: Run): Promise<CliResult> {
    const request = typeof args.request_id === "string" ? args.request_id : undefined;
    const { gate } = this.deps;
    if (this.blockedByDesktop(name)) return pausedDesktop;
    if (request && !this.requests.has(request) && gate.writeStatus(request).requested_write) return denied;
    const result = await run(args);
    // Even a recover_game during recheck must complete the trusted readback
    // before any information from the game can be released.
    if (gate.desktopPaused) return unavailable;
    if ((result.error === "duplicate_request" || result.error === "request_conflict") &&
        (!request || !this.requests.has(request))) return denied;
    return result;
  }

  private remember(name: string, args: CliResult, result: CliResult, match: Match) {
    const request = args.request_id;
    if (typeof request !== "string" || request !== result.request_id || result.admitted === false) return;
    const issued = this.deps.gate.writeStatus(request).requested_write;
    if (issued?.source === "mcp" && issued.command === name &&
        issued.id === match.id && issued.instance_id === match.instance_id) this.requests.add(request);
  }

  private async live(match: Match): Promise<boolean> {
    const lock = await readActive(this.deps.gamesDir);
    if (!lock || lock.id !== match.id || lock.instance_id !== match.instance_id) return false;
    const s = await readSession(lock.dir, lock);
    return this.match === match && !match.pausedSave && s?.instance_id === match.instance_id
      && s.game_pid === match.game_pid && s.status === "active"
      && (this.recordMode ? s.turn_records === 2 && s.record_mode === this.recordMode : s.turn_records !== 2);
  }

  /** Reload only a pause produced by this credential, with its original identity. */
  private async resumable(match: Match) {
    if (!match.pausedSave) return false;
    const file = path.join(this.deps.gamesDir, match.id, "session.json");
    const saved = JSON.parse(await readFile(file, "utf8"));
    return saved.id === match.id && saved.instance_id === match.instance_id && saved.turn === match.turn
      && saved.status === "paused" && saved.latest_save === match.pausedSave && matchesFormat(saved, this.recordMode);
  }

  private readGame(request: unknown): CliResult {
    const { gate } = this.deps;
    const view = gate.view();
    // A manual load can replace a board without changing the process or
    // lock. The cached snapshot and even old request details stay private.
    if (gate.desktopPaused) return { ok: true, busy: true, desktop_paused: true,
      desktop: { phase: view.desktop?.phase }, recovery_required: true };
    const match = this.match;
    const snapshot = this.deps.readSnapshot();
    const current = match && !match.pausedSave && match.id === snapshot.id &&
      match.instance_id === snapshot.instance_id && match.game_pid === snapshot.process_id;
    const own = this.lease && gate.owns(this.lease, "mcp");
    const requested = typeof request === "string" && this.requests.has(request)
      ? gate.writeStatus(request).requested_write : null;
    // Never return the cached board. Only a request issued by this credential
    // can be looked up, not the gate's global journal or its request digest.
    const proof = requested && match && requested.id === match.id && requested.instance_id === match.instance_id
      ? pick(requested, "request_id id instance_id status phase command ok source turn turn_before turn_after " +
        "turn_advanced effect action_applied raw_ok error raw_error dispatched acknowledgement resolved requires_response dialog_id") : null;
    return { ok: true, busy: !!gate.activity() || snapshot.busy || (!current && (snapshot.inGame || !!snapshot.id)),
      holder: own ? view.holder : view.holder ? "occupied" : null, source: view.source,
      connected: snapshot.connected, inGame: snapshot.inGame, running: snapshot.running,
      recovery_required: view.recovery_required, pending_dialog: view.pending_dialog,
      ...(current && { id: match.id, instance_id: match.instance_id, fresh: snapshot.fresh,
        ...(snapshot.fresh && snapshot.turn !== null && snapshot.turn >= match.turn && { turn: snapshot.turn }) }),
      ...(request !== undefined && { requested_write: proof }) };
  }

  private async bind(name: string, args: CliResult, run: Run): Promise<CliResult> {
    const paused = this.match;
    if (name === "start_game") {
      if (paused || args.id !== undefined || record(args.spec).id !== undefined) return denied;
    } else if (!paused || args.id !== paused.id || !await this.resumable(paused)) return denied;
    if (existsSync(path.join(this.deps.gamesDir, ".active"))) return denied;
    const result = await this.execute(name, args, run);
    if (result.ok !== true) return { ok: false, error: errorOf(result), ...pick(result, "request_id recovery_required") };
    const { id, instance_id, game_pid, turn, loaded } = result;
    if (result.player_view !== 1 || typeof id !== "string" || !/^[a-zA-Z0-9_-]+$/.test(id)
        || typeof instance_id !== "string" || !/^[a-f0-9]{32}$/.test(instance_id)
        || typeof game_pid !== "number" || !Number.isSafeInteger(game_pid) || game_pid < 1
        || typeof turn !== "number" || !Number.isSafeInteger(turn) || turn < 1
        || (paused && (id !== paused.id || turn !== paused.turn || paused.instance_id === instance_id
          || result.attached !== false || (this.generation && result.pause_verified !== true)
          || typeof loaded !== "string" || path.win32.basename(loaded) !== paused.pausedSave)))
      return unavailable;
    const match = { id, instance_id, game_pid, turn, title: paused?.title ?? String(args.title ?? "") };
    if (this.generation) {
      const owner = JSON.parse(await readFile(path.join(this.deps.gamesDir, id, "session.json"), "utf8"));
      if (!matchesFormat(owner, this.recordMode) || owner.review_only || typeof owner.title !== "string" ||
          !owner.created || (paused && owner.title !== paused.title)) return unavailable;
      match.title = owner.title;
    }
    this.match = match;
    if (!await this.live(match)) { this.match = undefined; return unavailable; }
    this.requests.clear();
    if (this.generation) {
      this.verification = "state";
      this.plan = undefined;
    }
    this.remember(name, args, result, match);
    if (this.deps.gate.desktopPaused) return unavailable;
    const out = receipt(result);
    if (paused) out.loaded = paused.pausedSave;
    return this.refs.output(name, out);
  }

  private async memory(match: Match, name: string, args: CliResult, run: Run): Promise<CliResult> {
    if (name === "read_record") {
      const isPlan = args.part === "strategy";
      const turn = Number(args.turn);
      if (isPlan ? !this.strategies.has(turn) || turn > match.turn
        : args.part !== "notes" || args.turn !== undefined || !this.notes) return denied;
      const r = await run(args);
      const field = isPlan ? "strategy" : "notes";
      const expected = isPlan ? this.strategies.get(turn) : this.notes;
      if (!r.ok || r.truncated !== false || markdown(r[field]) !== expected) return unavailable;
      return pick(r, "ok truncated " + field);
    }
    const r = await run(args);
    if (!r.ok) return { ok: false, error: errorOf(r) };
    if (name === "game_status") {
      const session = pick(r.session, "id instance_id title status turn year");
      if (r.active !== true || session.id !== match.id || session.instance_id !== match.instance_id ||
          session.turn !== match.turn) return unavailable;
      return { ok: true, active: true, session, game: pick(r.game, "running in_game dialog_open") };
    }
    if (name === "list_saves") {
      const saves = Array.isArray(r.saves) ? r.saves.filter(n => typeof n === "string" &&
        /^T\d{4}\.SAV$/.test(n) && Number(n.slice(1, 5)) <= match.turn) : [];
      return { ok: true, saves };
    }
    if (r.id !== match.id || r.turn !== match.turn) return unavailable;
    if (this.recordMode) return pick(r, "ok id status turn year compact");
    const out = pick(r, "ok id status turn year compact guide rule");
    if (this.notes && markdown(r.notes) === this.notes) out.notes = r.notes;
    const latest = [...this.strategies.values()].at(-1);
    if (latest && markdown(r.strategy) === latest) out.strategy = r.strategy;
    return out;
  }

  async call(name: string, args: CliResult, run: Run): Promise<CliResult> {
    try {
      if (this.lifecycle) return await this.lifecycle.invoke(this, name, args, run,
        forward => this.authorized(name, args, forward));
      return await this.authorized(name, args, run);
    } catch {
      // Never expose thrown errors or turn an interrupted write into a retry.
      return unavailable;
    }
  }

  private async authorized(name: string, args: CliResult, run: Run): Promise<CliResult> {
    if (!allowed.has(name)) return denied;
    if (this.recordMode && (privateTools.has(name) || Object.keys(args).some(k => privateFields.has(k)))) return denied;
    if (name === "server_info") return run(args);
    if (name === "read_game") return this.readGame(args.request_id);
    if (this.blockedByDesktop(name)) return pausedDesktop;
    if (catalog.has(name)) {
      const r = await run(args);
      if (!r.ok) return { ok: false, error: errorOf(r) };
      return Array.isArray(r.items) ? { ok: true, items: r.items.map(v => pick(v, "name title")) } : pick(r, "ok text");
    }
    const match = this.match;
    const lock = existsSync(path.join(this.deps.gamesDir, ".active"));
    if (args.lease !== undefined && args.lease !== this.lease) return denied;
    if (name === "release" || name === "claim") {
      if (name === "claim" && lock && (!match || !await this.live(match))) return denied;
      const r = await run(args);
      if (!r.ok) return { ok: false, error: errorOf(r) };
      if (this.generation && match && !match.pausedSave && r.lease !== this.lease) {
        this.refs.reset(match.instance_id);
        this.verification = "recover_game";
        this.plan = undefined;
      }
      this.lease = name === "claim" && typeof r.lease === "string" ? r.lease : undefined;
      return pick(r, "ok lease client recovery_required");
    }
    if (name === "list_games") {
      return { ok: true, games: match ? [{ id: match.id, title: match.title,
        turn: match.turn, active: !match.pausedSave, status: match.pausedSave ? "paused" : "active" }] : [] };
    }
    if (name === "game_status" && args.id === undefined && !lock && (!match || match.pausedSave)) return idle;
    if (name === "start_game" || name === "resume_game") return this.bind(name, args, run);
    const { gate } = this.deps;
    const epoch = gate.epoch();
    if (!match || (args.id !== undefined && args.id !== match.id)
        || (args.instance_id !== undefined && args.instance_id !== match.instance_id)
        || args.file !== undefined || args.keep_running || args.status === "ended"
        || !await this.live(match)) return denied;
    if (this.blockedByDesktop(name)) return pausedDesktop;
    if (["get_context", "read_record", "list_saves", "game_status"].includes(name)) {
      const result = await this.memory(match, name, args, run);
      return await this.live(match) && !gate.desktopPaused && gate.epoch() === epoch ? result : unavailable;
    }
    if (name === "write_strategy" && args.turn !== match.turn) return denied;
    if (name === "recover_game" && args.resolve_request_id !== undefined &&
        !this.requests.has(String(args.resolve_request_id))) return denied;
    if (this.generation) {
      const answering = (name === "respond" || name === "close-city") && args.dialog_id &&
        (this.recordMode || (typeof args.decision === "string" && args.decision.trim()));
      if (this.verification && !(answering && this.verification === "state") &&
          (actions.has(name) || ["write_strategy","write_notes","close_game"].includes(name)))
        return { ...denied, error: "verification_required", next: this.verification };
      if (actions.has(name) && !this.recordMode) {
        if ((!answering || args.plan_id !== undefined || args.step !== undefined) &&
            (!this.plan || args.plan_id !== this.plan.id || this.plan.turn !== match.turn ||
             !Number.isSafeInteger(args.step) || Number(args.step) < 1)) return { ...denied, error: "plan_required" };
      }
    }

    const input = actions.has(name) ? this.refs.input(name, args) : args;
    if (!input) return denied;
    const result = await this.execute(name, input, run);
    // The gate echoes caller-supplied turn and request_id on a refusal.
    // Neither is evidence of a verified observation or reservation.
    if (result.admitted === false) return { ok: false, error: errorOf(result), admitted: false, dispatched: false,
      ...pick(result, "request_id recovery_required") };
    if (result.game_pid != null && result.game_pid !== match.game_pid) return unavailable;
    if (result.instance_id != null && result.instance_id !== match.instance_id) return unavailable;
    if (result.ok && name === "close_game" && result.exited === true && result.unlocked === true) {
      if (result.id !== match.id || result.turn !== match.turn) return unavailable;
      match.pausedSave = saveName(result.latest_save, match.turn);
      if (!match.pausedSave) return unavailable;
    } else if (!await this.live(match)) return unavailable;
    if (gate.desktopPaused) return unavailable;
    this.remember(name, args, result, match);
    if (name === "state" || name === "dialog" || name === "status") {
      if (gate.epoch() !== epoch) return unavailable;
      if (result.ok !== true) return { ok: false, error: errorOf(result) };
      if (result.game_pid !== match.game_pid || result.desktop_paused === true) return unavailable;
    }
    if ((name === "state" || name === "status") && result.ok && result.player_view !== 1) return unavailable;
    const state = record(result.state);
    if (name === "recover_game" && result.ok && (state.player_view !== 1 ||
        state.turn !== result.turn || state.game_pid !== match.game_pid)) return unavailable;
    const turn = !result.ok ? undefined : actions.has(name) && result.game_pid === match.game_pid
      ? result.turn_after : ["state", "dialog", "recover_game"].includes(name) ? result.turn : undefined;
    if (typeof turn === "number" && Number.isSafeInteger(turn)) {
      if (turn < match.turn) return unavailable;
      match.turn = turn;
    }
    if (name === "state" && result.ok) {
      const board = this.refs.output(name, visibleBoard(result));
      if (this.verification === "state" && !args.only && this.lease && gate.owns(this.lease, "mcp") &&
          result.in_game === true && result.civ && Array.isArray(result.cities) && Array.isArray(result.units) &&
          Array.isArray(result.tiles))
        this.verification = undefined;
      return board;
    }
    const out = receipt(result);
    if (name === "status") Object.assign(out, pick(result, "protocol background desktop_paused dialog_open"));
    if (actions.has(name)) {
      if ((result.ok || result.dispatched) && validRequestId(args.plan_id) && Number.isSafeInteger(args.step))
        Object.assign(out, { plan_id: args.plan_id, step: args.step });
      Object.assign(out, pick(result, "x y moves_left orders lost government tax_rate science_rate lux_rate max_rate " +
        "cities_before cities_after city building building_name skipped"));
      if (name === "produce" && Array.isArray(result.options))
        out.options = result.options.map(o => pick(o, "id building name text disabled"));
    }
    if (name === "recover_game" && result.ok) {
      if (state.turn !== match.turn) return unavailable;
      if (this.generation && this.verification === "recover_game") this.verification = "state";
      out.state = visibleBoard(state);
    }
    if (name === "close_game") {
      out.quit = pick(result.quit, "ok exited");
      out.files = pick(result.files, "verified total checked");
      for (const key of ["note","warning"]) if (record(result.files)[key]) record(out.files)[key] = true;
      out.latest_save = saveName(result.latest_save, match.turn);
    }
    if (result.ok && name === "write_notes") this.notes = markdown(args.text);
    if (result.ok && name === "write_strategy") {
      this.strategies.set(match.turn, markdown(args.text)!);
      if (validRequestId(result.plan_id) && result.plan_id === args.request_id && Array.isArray(args.steps)) {
        this.plan = { id: result.plan_id, turn: match.turn };
        out.steps_count = args.steps.length;
      }
    }
    return this.refs.output(name, out);
  }
}
