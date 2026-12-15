import { randomInt, randomUUID } from "node:crypto";
import type { CliResult } from "./cli.js";

export type GateSource = "mcp" | "page";
export type GateLast = { command: string; source: GateSource; client: string; ok: boolean; reason: string };

export type GateView = {
  holder: string | null;
  source: GateSource | null;
  revision: number;
  recovery_required: boolean;
  command: string | null;
  since: string | null;
  last: GateLast | null;
};

const LABELS: Record<string, string> = {
  start_game: "开局",
  resume_game: "续玩",
  checkpoint: "存盘",
  close_game: "收尾",
  recover_game: "核对局面",
};

export function validRequestId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9._:-]{1,96}$/.test(value);
}

const HISTORY_SIZE = 512;
const UNCERTAIN = new Set(["timeout", "not_connected", "cli_fault", "game_fault"]);

/** Only protocol fields, never the command body, holder, lease, or free-form CLI output. */
function receipt(requestId: string | undefined, command: string, source: GateSource, result?: CliResult) {
  const error = typeof result?.error === "string" && /^[a-z_]{1,48}$/.test(result.error) ? result.error : null;
  const unknown = result && result.ok !== true && (!error || UNCERTAIN.has(error));
  const flag = (value: unknown) => typeof value === "boolean" ? value : null;
  return {
    request_id: requestId ?? null, command, source,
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
  private recoveryRequired = false;
  private readonly history = new Map<string, Receipt>();
  // A confirmation left open across a server restart must not match a new first holder.
  private revision = randomInt(1, 2 ** 48);

  constructor(
    private readonly idleMs: number,
    private readonly now: () => number = Date.now,
    private readonly onHolder: (
      holder: { lease: string; client: string } | null,
      released: string | null,
    ) => void = () => {},
  ) {}

  private stamp(): string {
    return new Date(this.now()).toISOString();
  }

  private changeHolder(next: Holder | null): void {
    const released = this.holder?.lease ?? null;
    this.holder = next;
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

  /** Why a mutation holds the pipe, or null when a read may start. */
  activity(): string | null {
    this.expire();
    return this.current ? busyReason(this.current) : null;
  }

  view(): GateView {
    this.expire();
    return {
      holder: this.holder?.client ?? null,
      source: this.holder?.source ?? null,
      revision: this.revision,
      recovery_required: this.recoveryRequired,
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
    return { ok: true, lease, client, since };
  }

  claim(client: string, source: GateSource, lease?: string): CliResult {
    this.expire();
    const name = client.trim();
    if (!name) return { ok: false, error: "usage", reason: "claim 需要调用方的名字" };
    // A truncated MCP name might accidentally recover another client's lease.
    if (name.length > 80) return { ok: false, error: "usage", reason: "调用方的名字不能超过 80 个字符" };
    if (!this.holder) return this.grant(name, source);
    const held = this.holder;
    // MCP clients can recover by name. Browsers must present their original lease.
    if (held.source === source && (source === "mcp" ? held.client === name : held.lease === lease)) {
      held.touched = this.now();
      return { ok: true, lease: held.lease, client: held.client, since: held.since };
    }
    return { ok: false, error: "busy", reason: `操作权在 ${held.client} 手里`, holder: held.client, source: held.source };
  }

  /** Only transfer the exact idle lease the page saw before requesting takeover. */
  takeover(expected: number): CliResult {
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

  /** Only MCP supports recovering a lease by the holder's name. */
  releaseNamed(client: string): CliResult {
    this.expire();
    if (!this.holder || this.holder.client !== client.trim()) return { ok: false, error: "illegal", reason: "没有这张租约" };
    return this.release(this.holder.lease, "mcp");
  }

  writeStatus(requestId?: string) {
    return {
      recovery_required: this.recoveryRequired,
      current_write: this.currentWrite,
      last_write: this.lastWrite,
      ...(requestId === undefined ? {} : {
        requested_write: this.currentWrite?.request_id === requestId ? this.currentWrite : this.history.get(requestId) ?? null,
      }),
    };
  }

  /** Reserve a request before yielding, including across different MCP transports. */
  begin(command: string, lease: string, source: GateSource, requestId?: string): CliResult {
    if (!this.owns(lease, source) || !this.holder) return { ok: false, error: "illegal", reason: "没有这张租约，先 claim" };
    if (requestId !== undefined) {
      if (!validRequestId(requestId)) return { ok: false, error: "usage", reason: "request_id 格式错误" };
      if (this.currentWrite?.request_id === requestId || this.history.has(requestId))
        return { ok: false, error: "duplicate_request", reason: "请求已受理，请用 read_game 核对结果，勿重发" };
    }
    if (this.current) return { ok: false, error: "busy", reason: busyReason(this.current) };
    if (command !== "recover_game") {
      if (this.recoveryRequired)
        return { ok: false, error: "recovery_required", reason: "上次操作结果不确定，先用 recover_game 核对现场" };
      this.currentWrite = receipt(requestId, command, source);
    }
    this.holder.touched = this.now();
    this.current = { command, client: this.holder.client, since: this.stamp() };
    return { ok: true };
  }

  end(command: string, result: CliResult): void {
    this.current = null;
    if (!this.holder) return;
    this.holder.touched = this.now();
    if (command === "recover_game") {
      if (result.ok === true) this.recoveryRequired = false;
      return;
    }
    const requestId = this.currentWrite?.request_id ?? undefined;
    this.currentWrite = null;
    this.lastWrite = receipt(requestId, command, this.holder.source, result);
    if (this.lastWrite.status === "unknown") this.recoveryRequired = true;
    if (requestId) {
      this.history.set(requestId, this.lastWrite);
      if (this.history.size > HISTORY_SIZE) this.history.delete(this.history.keys().next().value!);
    }
    const reason = String(result.reason ?? (result.ok === true ? "完成" : result.error ?? ""));
    this.last = { command, source: this.holder.source, client: this.holder.client, ok: result.ok === true, reason };
  }

}

export async function runMutation(
  gate: Gate,
  command: string,
  lease: string,
  source: GateSource,
  run: () => Promise<CliResult>,
  onActivity?: () => void,
  requestId?: string,
): Promise<CliResult> {
  const begun = gate.begin(command, lease, source, requestId);
  if (begun.ok !== true) return begun;
  onActivity?.();
  let result: CliResult;
  try {
    result = await run();
  } catch (cause) {
    result = { ok: false, error: "cli_fault", reason: cause instanceof Error ? cause.message : "命令失败" };
  }
  gate.end(command, result);
  onActivity?.();
  return result;
}

/** Run a read unless a mutation holds the pipe. A read does not block a later write. */
export async function whenIdle<T>(gate: Gate, read: () => Promise<T>, skipped: (reason: string) => T): Promise<T> {
  const reason = gate.activity();
  if (reason) return skipped(reason);
  return read();
}
