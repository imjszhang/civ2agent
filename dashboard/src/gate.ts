import { randomInt, randomUUID } from "node:crypto";
import { currentPrompt, windowSample, type Sample, type WindowFollow } from "../../cli/window-follow.mjs";
import { turnCandidate, verifyTurnAppend, type TurnCandidate, genericAnchor, onlyConfirmation, traceModal, type Anchor, type Prompt } from "./modal-proof.js";
import { corroborate } from "./proof.js";
import { provesArrival } from "./arrival-proof.js";
import { deferredCheckpoint } from "./checkpoint-dialog.js";
import { fingerprint, Journal } from "./journal.js";
import type { CliResult } from "./cli.js";

export type GateSource = "mcp" | "page";
export type GateLast = { command: string; source: GateSource; client: string; ok: boolean; reason: string; effect: string | null; acknowledgement: boolean | null; requires_response: boolean | null };

export type DesktopView = {
  phase: "background" | "requested" | "freezing" | "foreground" | "checking" | "review" | "blocked" | "recheck";
  reason: string;
  changes?: string[];
  expires?: number;
  visit?: { id: string; instance_id: string; game_pid: number; enter_ms: number;
    via?: "button" | "hotkey" | "forced"; return_ms?: number };
};
type Readback = (result: CliResult, lease: string, client: string) => Promise<void>;

export type GateView = {
  desktop?: DesktopView;
  holder: string | null;
  source: GateSource | null;
  revision: number;
  recovery_required: boolean;
  pending_dialog: boolean;
  command: string | null;
  since: string | null;
  last: GateLast | null;
};

const LABELS: Record<string, string> = {
  start_game: "开局",
  resume_game: "续玩",
  checkpoint: "存盘",
  confirm_turn: "核验回合推进",
  settle_checkpoint: "完成回合存盘",
  close_game: "收尾",
  recover_game: "核对局面",
};

export function validRequestId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9._:-]{1,96}$/.test(value);
}

const HISTORY_SIZE = 512;
const ACTIONS = new Set(["move", "goto", "order", "produce", "respond", "activate", "close-city",
  "found-city", "rates", "labor", "revolt", "end-turn"]);
const UNCERTAIN = new Set(["timeout", "not_connected", "cli_fault", "game_fault"]);

// A city visit is already an interaction. Never let a bare "not sent"
// clear a failed visit before the CLI has verified a fresh board.
function verifiedLaborBlock(r: CliResult, a: CliResult) {
  const p = r.labor_attempt as CliResult | undefined;
  return r.error === "labor_blocked" && r.raw_error === "game_fault" && r.labor_verified === true &&
    r.action_path === "game_resources" && p?.v === 2 && p.input === "none" && p.closed === true && ["owner","point","ready"].includes(String(p.stage)) &&
    p.game_pid === r.game_pid && Number.isSafeInteger(r.game_pid) && p.turn === r.turn_before &&
    Number.isSafeInteger(p.turn) && p.turn === r.turn_after && (a.turn === undefined || a.turn === p.turn) &&
    ["city","x","y","assignment"].every(k => p[k] === a[k]) && r.effect === "blocked" &&
    ["ok","raw_ok","action_applied","dispatched","turn_advanced","acknowledgement","requires_response"].every(k => r[k] === false) &&
    ["dialog_id","dialog","city_window","tax_window","pending_action"].every(k => r[k] === null) &&
    !r.record_error && !r.observation_error && !r.unidentified_modal;
}

/** Only protocol fields, never the command body, holder, lease, or free-form CLI output. */
function receipt(requestId: string | undefined, command: string, source: GateSource, result?: CliResult, args: CliResult = {}) {
  const error = typeof result?.error === "string" && /^[a-z_]{1,48}$/.test(result.error) ? result.error : null;
  const unknown = result && result.dispatched !== false &&
    (result.effect === "unknown" || (result.ok !== true && (!error || UNCERTAIN.has(error))));
  const id = result?.id ?? args.id;
  const instance = result?.instance_id ?? args.instance_id;
  const flag = (value: unknown) => typeof value === "boolean" ? value : null;
  return {
    request_id: requestId ?? null, command, source,
    id: typeof id === "string" ? id : null,
    instance_id: typeof instance === "string" ? instance : null,
    turn: Number.isSafeInteger(args.turn) ? Number(args.turn) : null,
    digest: fingerprint(source, command, args),
    effect: typeof result?.effect === "string" && ["unknown","applied","partial","blocked","unchanged"].includes(result.effect) ? result.effect : null,
    dispatched: flag(result?.dispatched), acknowledgement: flag(result?.acknowledgement),
    raw_ok: flag(result?.raw_ok),
    raw_error: typeof result?.raw_error === "string" && /^[a-z_]{1,48}$/.test(result.raw_error) ? result.raw_error : null,
    dialog_id: typeof result?.dialog_id === "string" && /^[a-zA-Z0-9._:-]{1,96}$/.test(result.dialog_id) ? result.dialog_id : null,
    resolved: false, phase: result ? "returned" : "reserved",
    status: !result ? "running" : unknown ? "unknown" : "completed",
    ok: unknown ? null : flag(result?.ok), error,
    turn_before: Number.isSafeInteger(result?.turn_before) ? result?.turn_before : null,
    turn_after: Number.isSafeInteger(result?.turn_after) ? result?.turn_after : null,
    turn_advanced: flag(result?.turn_advanced), action_applied: flag(result?.action_applied),
    requires_response: flag(result?.requires_response),
  };
}

type Receipt = ReturnType<typeof receipt>;
type Holder = { lease: string; source: GateSource; client: string; since: string; touched: number };
type Current = { command: string; client: string; since: string };

function busyReason({ command, client }: Current): string {
  const label = LABELS[command];
  return label ? `${client} 正在${label}` : `${client} 正在执行 ${command}`;
}

/** One writer at a time. A second mutation is rejected; it does not wait. */
export class Gate {
  private holder: Holder | null = null;
  private current: Current | null = null;
  private last: GateLast | null = null;
  private currentWrite: Receipt | null = null;
  private lastWrite: Receipt | null = null;
  private readonly journal?: Journal<Receipt>;
  private broken = false;
  private readonly pending = new Set<Receipt>();
  // A shared target for overlapping closes exists only after v2 verification.
  // Keep each original receipt intact. Restart or loss of the lease invalidates it.
  private chain?: {epoch:string; latest:string; follow:WindowFollow};
  private readonly pendingLease = new WeakMap<Receipt, number>();
  // A modal debt is about the original write. Its current target is
  // process-local, scoped to a single lease epoch and never a new grant.
  private modal?: {origin: Anchor; page:boolean; floor?:Sample; observedAt?:string; offer?:Prompt; crossing?: TurnCandidate; epoch?:string};
  private answering?: Prompt;
  private desktop?: DesktopView;
  private readback?: Readback;
  private sideWrites = 0;
  get desktopPaused() {
    return !!this.desktop && !["background", "requested"].includes(this.desktop.phase);
  }
  private get recoveryRequired() { return this.broken || this.pending.size > 0 || this.desktopPaused; }
  private get pendingDialog() { return [...this.pending].some(w => w.requires_response === true); }
  private readonly history = new Map<string, Receipt>();
  // A confirmation left open across a server restart must not match a new first holder.
  private writes = 0;
  epoch(): string { this.expire(); return this.revision + "/" + this.writes; }
  idleForRestart(epoch: string) {
    return this.epoch() === epoch && !this.current && !this.holder && !this.sideWrites && !this.pending.size && !this.broken &&
      (!this.desktop || this.desktop.phase === "background");
  }
  private revision = randomInt(1, 2 ** 48);

  constructor(
    private readonly idleMs: number,
    private readonly now: () => number = Date.now,
    private readonly onHolder: (
      holder: { lease: string; client: string } | null,
      released: string | null,
    ) => void = () => {},
    private readonly confirmLease?: (lease: string) => Promise<boolean>,
    private readonly journalDir?: string,
  ) {
    if (journalDir) {
      this.journal = new Journal(journalDir);
      try {
        for (const item of this.journal.load()) {
          if (item.status === "running" && item.phase === "reserved") {
            // No worker can start before the second durable marker.
            Object.assign(item, { status: "completed", ok: false, error: "interrupted", dispatched: false, effect: "blocked" });
          } else if (item.status === "running") item.status = "unknown";
          if (item.status === "unknown" && !item.resolved) this.pending.add(item);
          this.history.set(item.request_id!, item);
          this.lastWrite = item;
        }
      } catch { this.broken = true; }
    }
  }

  // A pending local question has no control rights and does not stop play.
  // Check the same generation synchronously with revocation, before any await.
  canSwitch(epoch: string): boolean {
    return epoch === this.epoch() && !this.current && !this.sideWrites && !this.broken && !this.pending.size;
  }

  desktopState(view: DesktopView, readback?: Readback) {
    this.desktop = view;
    this.readback = readback;
  }

  freeze(epoch: string): boolean {
    if (!this.canSwitch(epoch)) return false;
    this.desktopState({ phase: "freezing", reason: "正在暂停自动操作并核对游戏桌面" });
    this.changeHolder(null);
    return true;
  }

  // Non-play imports and preset edits are not lease commands, but still must
  // exclude desktop transitions until the worker has finished.
  beginSideWrite(): boolean {
    if (this.desktopPaused) return false;
    this.sideWrites++;
    this.writes++;
    return true;
  }
  endSideWrite() { this.sideWrites--; }

  private paused(): CliResult {
    return { ok: false, error: "desktop_paused", reason: this.desktop?.reason, desktop: this.desktop,
      admitted: false, dispatched: false, recovery_required: true };
  }

  async afterReadback(result: CliResult) {
    if (!this.desktopPaused || result.ok !== true) return;
    if (!this.readback || !this.holder || this.current?.command !== "recover_game") throw Error("现场仍暂停");
    await this.readback(result, this.holder.lease, this.holder.client);
  }

  async ready(command: string, lease: string): Promise<boolean> {
    if (this.confirmLease && !["recover_game", "recover_exited", "start_game", "resume_game", "import_save"].includes(command) && !await this.confirmLease(lease)) return false;
    return true;
  }

  /** Synchronous with launching the child. Never run the worker if we cannot log this transition. */
  dispatch(): boolean {
    if (!this.currentWrite) return true;
    const item = { ...this.currentWrite, phase: "dispatching" };
    try { this.journal?.save(item); }
    catch { this.broken = true; return false; }
    this.currentWrite = item;
    return true;
  }

  private stamp(): string {
    return new Date(this.now()).toISOString();
  }

  private changeHolder(next: Holder | null): void {
    const released = this.holder?.lease ?? null;
    this.holder = next;
    this.chain = undefined;
    this.revision++;
    // On takeover the DLL must release the old lease before holding the new one.
    this.onHolder(next ? { lease: next.lease, client: next.client } : null, released);
  }

  private expire(): void {
    if (this.holder && !this.current && this.now() - this.holder.touched >= this.idleMs) {
      this.changeHolder(null);
    }
  }

  /** The lease the dashboard's own child processes must present, or null. */
  leaseId(): string | null {
    this.expire();
    return this.holder?.lease ?? null;
  }

  owns(lease: string, source: GateSource): boolean {
    this.expire();
    return this.holder?.source === source && this.holder.lease === lease;
  }

  /** Read-only, relative to the gateway clock. A write in flight has no
   * idle deadline until it settles. Never reveal another caller's window. */
  remainingLeaseMs(lease: string, source: GateSource): number | undefined {
    const current = this.holder;
    if (this.current || !current || current.lease !== lease || current.source !== source) return;
    const elapsed = this.now() - current.touched;
    if (elapsed < 0 || elapsed >= this.idleMs || !Number.isSafeInteger(this.idleMs)) return;
    return this.idleMs - elapsed;
  }

  /** Receipt inspection must never expire, renew, or transfer a lease. */
  private latestOwned(epoch: string, requestId: string): boolean {
    return !this.current && !this.sideWrites && !this.broken && !this.desktopPaused &&
      this.holder?.source === "mcp" && this.now() - this.holder.touched < this.idleMs &&
      this.lastWrite?.request_id === requestId && epoch === this.revision + "/" + this.writes;
  }

  receiptLive(epoch: string, requestId: string): boolean {
    return !this.recoveryRequired && this.latestOwned(epoch, requestId);
  }

  private pendingMatches(requests: string[]) {
    const last = this.lastWrite;
    return !!last && requests.length > 0 && this.pending.size === requests.length &&
      [...this.pending].every((item,i) => {
        const key = requests[i];
        return item.request_id === key && this.history.get(key) === item &&
          item.id === last.id && item.instance_id === last.instance_id && item.turn === last.turn &&
          this.pendingLease.get(item) === this.revision && item.source === "mcp" && item.phase === "returned" &&
          (item.command === "close-city" || requests.length === 1 && item.command === "rates") &&
          item.status === "unknown" && item.effect === "unknown" && item.error === "modal_open" &&
          item.raw_error === "modal_open" && item.raw_ok === false && item.dispatched === true &&
          item.acknowledgement === false && item.requires_response === true && item.action_applied === null &&
          !item.resolved && item.turn_advanced === false && item.turn === item.turn_before &&
          item.turn === item.turn_after && this.durableReceipt(key);
      });
  }

  /** A single live target, even when several closes await the same final save. */
  pendingWindowLive(epoch: string, latest: string, follow: WindowFollow): boolean {
    return this.latestOwned(epoch,latest) && this.lastWrite?.dialog_id === follow.target.id &&
      this.pendingMatches(follow.requests) && (follow.requests.length === 1 ?
        this.history.get(follow.requests[0])?.dialog_id === follow.target.id :
        this.chain?.follow === follow && this.chain.epoch === epoch && this.chain.latest === latest);
  }

  /** Called only after checking this write against the exact execution prefix.
   * A clear screen alone must never discharge two unrelated unknown writes. */
  commitWindows(latest: string, previous: WindowFollow | undefined, next: WindowFollow | null) {
    const epoch = this.epoch();
    if (!this.latestOwned(epoch,latest)) return false;
    if (previous && previous.requests.length > 1 &&
        (this.chain?.follow !== previous || this.chain.epoch !== this.revision + "/" + (this.writes-1))) return false;
    if (next) {
      if (next.requests.length > 1) {
        if (!previous || !next.stackable || !this.pendingMatches(next.requests) ||
            this.lastWrite?.dialog_id !== next.target.id) return false;
        this.chain = {epoch,latest,follow:next};
      }
      return this.pendingWindowLive(epoch,latest,next);
    }
    if (!previous) return false;
    if (previous.requests.length > 1) {
      if (!this.pendingMatches(previous.requests)) return false;
      try {
        for (const item of this.pending) {
          this.journal!.save({...item,resolved:true});
          item.resolved = true;
        }
        this.pending.clear();
        this.chain = undefined;
      } catch { this.broken = true; return false; }
    }
    return this.receiptLive(epoch,latest) && previous.requests.every(key =>
      this.history.get(key)?.resolved === true && this.durableReceipt(key));
  }

  trackModal(origin: Anchor, page = false) {
    const item = this.history.get(origin.request);
    if (this.pending.size !== 1 || !item || !this.pending.has(item) || !this.journalDir ||
        !this.durableReceipt(origin.request) || (!page && this.pendingLease.get(item) !== this.revision)) return false;
    if (this.modal && JSON.stringify(this.modal.origin) !== JSON.stringify(origin)) return false;
    this.modal = {origin,page,floor:this.modal?.floor,observedAt:this.modal?.observedAt};
    return true;
  }

  modalRequest() { return this.modal?.origin.request; }

  /** Retain the read separately from the immutable result. The page can
   * inspect after explicit revocation, but cannot use the old player's lease. */
  observeModal(sample?: Sample, page?: CliResult) {
    const debt = this.modal;
    if (!debt) return;
    delete debt.offer;
    delete debt.crossing;
    if (!sample || sample.action !== "respond" || !!page !== debt.page || this.current || this.sideWrites ||
        this.broken || this.desktopPaused || !this.journalDir || this.pending.size !== 1 ||
        !this.holder || this.holder.source !== (page ? "page" : "mcp")) return;
    try {
      const origin = debt.origin;
      const old = this.history.get(origin.request);
      if (!old || !this.pending.has(old) || (!page && this.pendingLease.get(old) !== this.revision)) return;
      const trace = traceModal(this.journalDir,this,origin);
      if (this.lastWrite?.request_id !== trace.latest || !currentPrompt(trace.target,sample,true) ||
          (debt.observedAt === trace.latest && debt.floor && !currentPrompt(debt.floor,sample,true)) || (!page && trace.page)) return;
      const option = page && onlyConfirmation(page);
      if (page && option === undefined) return;
      debt.floor = sample;
      debt.observedAt = trace.latest;
      debt.epoch = this.epoch();
      debt.offer = {...origin,latest:trace.latest,head:trace.head,tail:trace.tail,target:sample,option};
      return origin.request;
    } catch { return; }
  }

  clearTurnOffer() {
    if (this.modal) delete this.modal.crossing;
  }

  observeTurn(turn: unknown, clear: boolean, sample?: Sample) {
    const d = this.modal;
    if (!d || d.page || !this.journalDir || !this.lastWrite?.request_id ||
        !this.modalRefusal(this.epoch(),this.lastWrite.request_id)) return;
    delete d.offer;
    delete d.crossing;
    try {
      const next = turn === d.origin.turn+1;
      if (!clear && !(next && sample) || !next && turn !== d.origin.turn) return;
      const candidate = turnCandidate(this.journalDir,this,d.origin,sample,
        d.observedAt === this.lastWrite.request_id ? d.floor : undefined);
      if (next) {
        d.epoch = this.epoch();
        d.crossing = candidate;
      }
      return candidate.request;
    } catch { return; }
  }

  turnPermit(args: CliResult) {
    const d = this.modal, p = d?.crossing;
    return !!d && !!p && d.epoch === this.epoch() && !d.page && !this.sideWrites &&
      args.id === p.id && args.instance_id === p.instance_id && args.turn === p.turn+1 &&
      args.origin_request_id === p.request && this.modalRefusal(d.epoch,p.latest);
  }

  turnProof(args: CliResult) {
    const d = this.modal, p = d?.crossing, w = this.currentWrite;
    const old = p && this.history.get(p.request);
    if (!p || !d || d.page || !old || !this.pending.has(old) || this.pending.size !== 1 ||
        this.pendingLease.get(old) !== this.revision || d.epoch !== this.revision+"/"+(this.writes-1) ||
        !w || w.phase !== "dispatching" || w.command !== "confirm_turn" || w.source !== "mcp" ||
        w.request_id !== args.request_id || args.origin_request_id !== p.request || args.turn !== p.turn+1 ||
        w.digest !== fingerprint("mcp","confirm_turn",args) || this.broken || this.sideWrites ||
        this.desktopPaused || this.lastWrite?.request_id !== p.latest ||
        !this.durableReceipt(p.request) || !this.durableReceipt(p.latest)) return;
    return p;
  }

  modalTarget(id: unknown, source: GateSource = "mcp") {
    const d = this.modal, p = d?.offer;
    if (!d || !p || d.page !== (source === "page") || id !== p.target.id || d.epoch !== this.epoch() ||
        this.lastWrite?.request_id !== p.latest || this.pending.size !== 1 || this.broken || this.desktopPaused ||
        this.holder?.source !== source || !this.durableReceipt(p.request) || !this.durableReceipt(p.latest)) return;
    return p;
  }

  modalRefusal(epoch: string, request: string) {
    const d = this.modal;
    const old = d && this.history.get(d.origin.request);
    return !!d && !d.page && !!old && this.pending.has(old) && this.pending.size === 1 &&
      this.pendingLease.get(old) === this.revision && this.latestOwned(epoch,request) &&
      this.durableReceipt(d.origin.request);
  }

  // Only the gateway sets this variable, after reservation and DLL lease
  // synchronization. The writer rechecks the head and live screen under lock.
  modalEnv(): NodeJS.ProcessEnv {
    const p = this.answering, w = this.currentWrite;
    if (!p || !w) return {};
    if (w.phase !== "dispatching" || this.current?.command !== "respond" ||
        this.modal?.epoch !== this.revision+"/"+(this.writes-1) || this.sideWrites ||
        this.desktopPaused || !this.durableReceipt(p.request) || !this.durableReceipt(p.latest))
      throw Error("unverified_modal");
    return {CIV2_WINDOW_PROOF:JSON.stringify({...p,source:w.source,reply:w.request_id})};
  }

  durableReceipt(requestId: string): boolean {
    const proof = this.history.get(requestId);
    return !this.broken && !!proof && !!this.journal?.matches(proof);
  }

  /** Why a mutation holds the pipe, or null when a read may start. */
  activity(): string | null {
    this.expire();
    return this.current ? busyReason(this.current) : null;
  }

  view(): GateView {
    this.expire();
    return {
      ...(this.desktop && { desktop: this.desktop }),
      holder: this.holder?.client ?? null,
      source: this.holder?.source ?? null,
      revision: this.revision,
      recovery_required: this.recoveryRequired, pending_dialog: this.pendingDialog,
      command: this.current?.command ?? null,
      since: this.current?.since ?? null,
      last: this.last,
    };
  }

  /** The client that holds the lease, after an idle one has expired. */
  holderName(): string | null {
    this.expire();
    return this.holder?.client ?? null;
  }

  private grant(client: string, source: GateSource): CliResult {
    const since = this.stamp();
    const lease = randomUUID();
    this.changeHolder({ lease, client, source, since, touched: this.now() });
    return { ok: true, lease, client, since, ...(this.desktopPaused && { desktop: this.desktop, recovery_required: true }) };
  }

  claim(client: string, source: GateSource, lease?: string): CliResult {
    this.expire();
    if (this.desktopPaused && !this.readback) return this.paused();
    const name = client.trim();
    if (!name) return { ok: false, error: "usage", reason: "claim 需要调用方的名字" };
    if (name.length > 80) return { ok: false, error: "usage", reason: "调用方的名字不能超过 80 个字符" };
    if (!this.holder) return lease && source === "mcp"
      ? { ok: false, error: "illegal", reason: "原租约失效，请重新领取" } : this.grant(name, source);
    const held = this.holder;
    // Names are display labels only.
    if (held.source === source && held.lease === lease && (source === "page" || held.client === name)) {
      held.touched = this.now();
      return { ok: true, lease: held.lease, client: held.client, since: held.since };
    }
    return { ok: false, error: "busy", reason: `操作权在 ${held.client} 手里`, holder: held.client, source: held.source };
  }

  /** Only transfer the exact idle lease the page saw before requesting takeover. */
  takeover(expected: number): CliResult {
    if (this.desktopPaused) return this.paused();
    this.expire();
    if (!this.holder || expected !== this.revision)
      return { ok: false, error: "changed", reason: "操作权已变化，请重新确认持有者" };
    if (this.current) return { ok: false, error: "busy", reason: busyReason(this.current) };
    return this.grant("观察页", "page");
  }

  release(lease: string, source: GateSource): CliResult {
    if (!this.owns(lease, source)) return { ok: false, error: "illegal", reason: "没有这张租约" };
    if (this.current) return { ok: false, error: "busy", reason: busyReason(this.current) };
    this.changeHolder(null);
    return { ok: true };
  }

  writeStatus(requestId?: string) {
    return {
      ...(this.desktop && { desktop: this.desktop }),
      recovery_required: this.recoveryRequired, pending_dialog: this.pendingDialog,
      unresolved: [...this.pending], journal_error: this.broken,
      current_write: this.currentWrite,
      last_write: this.lastWrite,
      ...(requestId === undefined ? {} : {
        requested_write: this.currentWrite?.request_id === requestId ? this.currentWrite : this.history.get(requestId) ?? null,
      }),
    };
  }

  /** Reserve a request before yielding, including across different MCP transports. */
  begin(command: string, lease: string, source: GateSource, requestId?: string, args: CliResult = {}): CliResult {
    if (this.desktopPaused && (command !== "recover_game" || !this.readback)) return this.paused();
    if (!this.owns(lease, source) || !this.holder) return { ok: false, error: "illegal", reason: "没有这张租约，先 claim" };
    if (command !== "recover_game") {
      if ((this.journal || requestId !== undefined) && !validRequestId(requestId))
        return { ok: false, error: "usage", reason: "需要有效的 request_id" };
      const prior = requestId && (this.currentWrite?.request_id === requestId ? this.currentWrite : this.history.get(requestId));
      if (prior) return prior.digest === fingerprint(source, command, args)
        ? { ok: false, error: "duplicate_request", reason: "请求已受理，请查询原编号，勿重发" }
        : { ok: false, error: "request_conflict", reason: "此编号已用于其他操作、参数或对局" };
    }
    if (this.current) return { ok: false, error: "busy", reason: busyReason(this.current) };
    if (command !== "recover_game") {
      if (this.broken) return journalError;
      if (this.journal && !["start_game","resume_game","import_save"].includes(command)) {
        if (typeof args.id !== "string" || !args.id || typeof args.instance_id !== "string" ||
            !/^[a-f0-9]{32}$/.test(args.instance_id) ||
            (command !== "recover_exited" && !Number.isSafeInteger(args.turn)) ||
            (command === "respond" && !args.dialog_id))
          return { ok: false, error: "usage", reason: "需要预期对局、实例和适用的回合及窗口编号" };
      }
      const answer = command === "respond" && this.modalTarget(args.dialog_id,source);
      if (command === "confirm_turn") {
        if (source !== "mcp" || !this.turnPermit(args)) return {ok:false,error:"recovery_required"};
      } else if (this.modal && command !== "recover_exited") {
        const reply = args.args as CliResult | undefined;
        if (!answer || answer.id !== args.id || answer.instance_id !== args.instance_id || answer.turn !== args.turn ||
            source === "page" && (!reply || Object.keys(reply).length !== 2 ||
              reply.dialog_id !== args.dialog_id || reply.option !== answer.option))
          return {ok:false,error:"recovery_required",reason:"需要重新核对当前对话框"};
      } else if (this.pending.size > 1 && command !== "recover_exited") {
        const c = this.chain;
        if (!c || source !== "mcp" || command !== c.follow.target.action || args.dialog_id !== c.follow.target.id ||
            this.lastWrite?.id !== args.id || this.lastWrite?.instance_id !== args.instance_id ||
            this.lastWrite?.turn !== args.turn || !this.pendingWindowLive(c.epoch,c.latest,c.follow))
          return {ok:false,error:"recovery_required"};
      } else if (this.recoveryRequired && ![...this.pending].every(w => w.id === args.id && w.instance_id === args.instance_id &&
          (command === "recover_exited" || (["respond", "close-city", "rates"].includes(command) &&
           args.dialog_id && w.requires_response === true && (!w.dialog_id || w.dialog_id === args.dialog_id)))))
        return { ok: false, error: "recovery_required", reason: "上次操作结果不确定，请核对现场及未决编号" };
      const item = receipt(requestId, command, source, undefined, args);
      try { this.journal?.save(item, true); }
      catch { this.broken = true; return journalError; }
      this.currentWrite = item;
      this.answering = answer || undefined;
    }
    this.holder.touched = this.now();
    this.writes++;
    this.current = { command, client: this.holder.client, since: this.stamp() };
    return { ok: true };
  }

  private resolvePending(command: string, result: CliResult, args: CliResult) {
    // Overlapping closes are reconciled by commitWindows after the saved head
    // and *all* resolution rows have been proved. Reads never move this cursor.
    if (this.pending.size > 1 && command !== "recover_exited") return;
    if (command === "confirm_turn") {
      const d = this.modal, p = d?.crossing, request = this.lastWrite?.request_id;
      const item = p && this.history.get(p.request);
      if (!this.journalDir || !item || !p || !request || !this.pending.has(item) || this.pending.size !== 1 ||
          this.pendingLease.get(item) !== this.revision || d?.epoch !== this.revision+"/"+(this.writes-1) ||
          !this.durableReceipt(p.request) || !this.durableReceipt(p.latest) || !this.durableReceipt(request) ||
          this.lastWrite?.command !== command || this.lastWrite?.ok !== true ||
          this.sideWrites || this.desktopPaused || this.broken) throw Error("unverified_turn");
      verifyTurnAppend(this.journalDir,p,request,result);
      this.journal?.save({...item,resolved:true});
      item.resolved = true;
      this.pending.delete(item);
      this.modal = undefined;
      return;
    }
    for (const item of this.pending) {
      const corroborated = this.journalDir && command === "recover_game" && args.resolve_request_id === item.request_id
        ? corroborate(this.journalDir, item, result) : undefined;
      const sameGame = item.id === result.id && item.instance_id === result.instance_id;
      const advanced = item.turn !== null && Number(result.turn_after ?? result.turn) > item.turn;
      const interaction = ["respond", "close-city", "rates"].includes(command)
        && item.id === args.id && item.instance_id === args.instance_id;
      const state = result.state as CliResult | undefined;
      const city = state?.city_window as CliResult | undefined;
      // A fresh inspection can identify the only safe follow-up to a lost modal response.
      // Never infer that the original command succeeded from an unchanged turn.
      const observed = ACTIONS.has(item.command) && command === "recover_game" && sameGame && result.in_game === true &&
        result.turn === item.turn && (result.dialog || city?.modal || state?.tax_window);
      // The last response to an unresolved modal can itself advance the
      // turn. A new prompt then belongs to the arrival, not the old write.
      // Neither a restart nor a new lease can claim that earlier transition.
      const crossing = interaction && result.requires_response === true &&
        (result.turn_advanced === true || advanced);
      if (!this.modal && observed && this.journalDir && state && item.source==="mcp" &&
          this.holder?.source==="mcp" && this.pendingLease.get(item)===this.revision &&
          typeof result.game_pid==="number" && result.turn===args.turn && item===this.lastWrite &&
          typeof result.dialog_id==="string" && item.dialog_id!==result.dialog_id) {
        const origin = genericAnchor(this.journalDir,this,item,result.game_pid);
        if (origin) this.trackModal(origin);
      }
      if (this.modal?.origin.request === item.request_id && this.modal) {
        // Recovery reads cannot turn an unknown action into a success.
        if (observed && this.modal.page && this.holder?.source === "page" && state &&
            result.game_pid === this.modal.origin.game_pid && result.turn === args.turn && !result.unidentified_modal)
          this.observeModal(windowSample(state,this.modal.origin.game_pid,true),state);
        if (observed && this.modal.origin.generic && this.holder?.source === "mcp" && state &&
            result.game_pid === this.modal.origin.game_pid && result.turn === args.turn && !result.unidentified_modal)
          this.observeModal(windowSample(state,this.modal.origin.game_pid,true));
        if (command === "recover_game" || (interaction && !crossing && result.requires_response !== false)) continue;
        if (interaction) {
          const p = this.answering;
          if (!p || !this.journalDir || p.request !== item.request_id || !this.lastWrite ||
              result.game_pid !== p.game_pid || result.ok !== true || result.record_error ||
              result.unidentified_modal || (crossing && this.modal.page)) continue;
          const end = Number(result.turn_after);
          try {
            const cp = result.checkpoint as CliResult;
            const deferred = end === p.turn+1 && (!crossing || cp?.error !== "modal_open") &&
              this.lastWrite.source === "mcp" && !this.modal.page && deferredCheckpoint(result, end);
            const proof = traceModal(this.journalDir,this,this.modal.origin,
              {source:this.lastWrite.source,turn:end,active:true,prompt:crossing,deferred});
            if (proof.latest !== result.request_id || proof.head !== result.record_seq ||
                proof.head !== p.head+3+Number(end>p.turn) ||
                crossing && !deferred && !(cp?.turn === end && cp.ok === false && cp.pending === true &&
                  cp.verified === false && cp.error === "modal_open" && cp.save_dispatched !== true) ||
                end>p.turn && !crossing && !deferred && !(cp?.turn === end && cp.ok === true && cp.verified === true &&
                  cp.id === p.id && cp.instance_id === p.instance_id)) continue;
          } catch { continue; }
        }
      } else if (crossing) {
        if (!ACTIONS.has(item.command) || this.pending.size !== 1 || !this.journalDir || !this.lastWrite ||
            this.pendingLease.get(item) !== this.revision ||
            !provesArrival(this.journalDir, item, this.lastWrite, result, args,
              key => this.durableReceipt(key) ? this.history.get(key) : undefined)) continue;
      } else if ((observed || (interaction && result.requires_response === true)) &&
          typeof result.dialog_id === "string" && result.dialog_id) {
        const updated = { ...item, requires_response: true, dialog_id: result.dialog_id };
        this.journal?.save(updated);
        Object.assign(item, updated);
      }
      const answered = ACTIONS.has(item.command) && interaction &&
        result.dispatched === true && !result.acknowledgement &&
        (result.effect === "applied" || result.effect === "partial" || result.effect === "unchanged") &&
        item.requires_response === true && (result.action_applied === true || result.window_resolved === true) &&
        result.requires_response === false;
      const exited = command === "recover_exited" && sameGame && result.unlocked === true;
      const verified = ACTIONS.has(item.command) && command === "recover_game" && sameGame && result.in_game === true &&
        advanced && args.turn === result.turn;
      if (!crossing && !answered && !exited && !verified && !corroborated) continue;
      const resolution = { ...item, ...corroborated, resolved: true };
      this.journal?.save(resolution);
      Object.assign(item, resolution);
      this.pending.delete(item);
      if (this.modal?.origin.request === item.request_id) this.modal = undefined;
    }
  }

  end(command: string, result: CliResult, args: CliResult = {}): void {
    this.current = null;
    if (!this.holder) return;
    this.holder.touched = this.now();
    const prior = this.currentWrite;
    this.currentWrite = null;
    if (command === "labor" && (result.labor_verified !== undefined || result.error === "labor_blocked" ||
        (result.dispatched === false && (result.labor_attempt || result.error === "game_fault" || result.raw_error === "game_fault"))) &&
        !verifiedLaborBlock(result, args)) {
      Object.assign(result, {ok:false, error:"game_fault", effect:"unknown", dispatched:null, action_applied:null,
        record_error:"unverified_labor"});
    }
    try {
      if (prior) {
        const item = receipt(prior.request_id ?? undefined, command, this.holder.source, result, args);
        item.digest = prior.digest;
        this.journal?.save(item);
        this.lastWrite = item;
        if (item.status === "unknown") {
          this.pending.add(item);
          this.pendingLease.set(item, this.revision);
        }
        if (item.request_id) {
          this.history.set(item.request_id, item);
          if (!this.journal && this.history.size > HISTORY_SIZE) this.history.delete(this.history.keys().next().value!);
        }
      }
      if (result.ok === true || result.window_resolved === true) this.resolvePending(command, result, args);
    } catch {
      this.broken = true;
      Object.assign(result, journalError);
    }
    this.answering = undefined;
    if (command === "recover_game") {
      result.recovery_required = this.recoveryRequired;
      result.pending_dialog = this.pendingDialog;
      return;
    }
    const reason = String(result.reason ?? (result.ok === true ? "完成" : result.error ?? ""));
    this.last = { command, source: this.holder.source, client: this.holder.client, ok: result.ok === true, reason,
      effect: this.lastWrite?.effect ?? null, acknowledgement: this.lastWrite?.acknowledgement ?? null,
      requires_response: this.lastWrite?.requires_response ?? null };
  }

}

const journalError = { ok: false, error: "journal_error", reason: "写入记录不可用，已暂停操作，请核对现场和日志" };

export async function runMutation(
  gate: Gate,
  command: string,
  lease: string,
  source: GateSource,
  run: () => Promise<CliResult>,
  onActivity?: (command?: string, result?: CliResult) => void,
  requestId?: string,
  args: CliResult = {},
): Promise<CliResult> {
  const begun = gate.begin(command, lease, source, requestId, args);
  if (begun.ok !== true) {
    if ((begun.error === "recovery_required" || begun.error === "desktop_paused") && validRequestId(requestId)) {
      // Rejection precedes reservation. Preserve the caller's correlation fields
      // without turning this attempt into a second operation or exposing the body.
      return { ...begun, admitted:false, dispatched:false, request_id:requestId,
        session_id:args.id, instance_id:args.instance_id, turn:args.turn, recovery_required:true };
    }
    return begun;
  }
  onActivity?.(command);
  let result: CliResult;
  try {
    if (!await gate.ready(command, lease)) {
      result = { ok: false, error: "lease_unsynced", reason: "未确认游戏端操作权，未派发", dispatched: false, effect: "blocked" };
    } else if (!gate.dispatch()) {
      result = { ...journalError, dispatched: false, effect: "blocked" };
    } else {
      result = await run();
      if (command === "recover_game") {
        try { await gate.afterReadback(result); }
        catch {
          result = { ok: false, error: "desktop_paused", reason: gate.view().desktop?.reason,
            desktop: gate.view().desktop, dispatched: false, recovery_required: true };
        }
      }
    }
  } catch (cause) {
    result = { ok: false, error: "cli_fault", reason: cause instanceof Error ? cause.message : "命令失败" };
  }
  result = { ...result, ...(requestId ? { request_id: requestId } : {}) };
  if (requestId && typeof args.instance_id === "string") {
    result.session_id = args.id;
    result.instance_id ??= args.instance_id;
  }
  gate.end(command, result, args);
  if (requestId) result.recovery_required = gate.writeStatus().recovery_required;
  onActivity?.(command, result);
  return result;
}

/** Run a read unless a mutation holds the pipe. A read does not block a later write. */
export async function whenIdle<T>(gate: Gate, read: () => Promise<T>, skipped: (reason: string) => T): Promise<T> {
  const reason = gate.activity();
  if (reason) return skipped(reason);
  const epoch = gate.epoch();
  const value = await read();
  return gate.epoch() === epoch ? value : skipped("局面或操作权已变化，请重新读取");
}
