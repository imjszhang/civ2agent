import { randomInt, randomUUID } from "node:crypto";
import type { CliResult } from "./cli.js";

export type GateSource = "mcp" | "page";
export type GateLast = { command: string; source: GateSource; client: string; ok: boolean; reason: string };

export type GateView = {
  holder: string | null;
  source: GateSource | null;
  revision: number;
  command: string | null;
  since: string | null;
  last: GateLast | null;
};

const LABELS: Record<string, string> = {
  start_game: "开局",
  resume_game: "续玩",
  checkpoint: "存盘",
  close_game: "收尾",
};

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

  /** Take the write lock. The caller must `end` it, including when the command fails. */
  begin(command: string, lease: string, source: GateSource): CliResult {
    if (!this.owns(lease, source) || !this.holder) return { ok: false, error: "illegal", reason: "没有这张租约，先 claim" };
    if (this.current) return { ok: false, error: "busy", reason: busyReason(this.current) };
    this.holder.touched = this.now();
    this.current = { command, client: this.holder.client, since: this.stamp() };
    return { ok: true };
  }

  end(command: string, result: CliResult): void {
    this.current = null;
    if (!this.holder) return;
    this.holder.touched = this.now();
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
): Promise<CliResult> {
  const begun = gate.begin(command, lease, source);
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
