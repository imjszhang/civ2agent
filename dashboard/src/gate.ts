import { randomUUID } from "node:crypto";
import type { CliResult } from "./cli.js";

export type GateLast = { command: string; ok: boolean; reason: string };

export type GateView = {
  holder: string | null;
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

type Holder = { lease: string; client: string; since: string; touched: number; pinned: boolean };
type Current = { command: string; client: string; since: string };

/** One writer at a time. A second mutation is rejected; it does not wait. */
export class Gate {
  private holder: Holder | null = null;
  private current: Current | null = null;
  private last: GateLast | null = null;
  private published: string | null = null;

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

  private publishHolder(): void {
    const next = this.holder?.lease ?? null;
    if (next === this.published) return;
    const released = next === null ? this.published : null;
    this.published = next;
    this.onHolder(this.holder ? { lease: this.holder.lease, client: this.holder.client } : null, released);
  }

  private expire(): void {
    if (this.holder && !this.holder.pinned && !this.current && this.now() - this.holder.touched >= this.idleMs) {
      this.holder = null;
      this.publishHolder();
    }
  }

  /** The lease the dashboard's own child processes must present, or null. */
  leaseId(): string | null {
    this.expire();
    return this.holder?.lease ?? null;
  }

  private busyReason(): string {
    if (this.current) {
      const label = LABELS[this.current.command];
      return label ? `${this.current.client} 正在${label}` : `${this.current.client} 正在执行 ${this.current.command}`;
    }
    return "网关正忙";
  }

  /** Why a mutation holds the pipe, or null when a read may start. */
  activity(): string | null {
    this.expire();
    return this.current ? this.busyReason() : null;
  }

  view(): GateView {
    this.expire();
    return {
      holder: this.holder?.client ?? null,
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

  claim(client: string): CliResult {
    this.expire();
    const name = client.trim().slice(0, 80);
    if (!name) return { ok: false, error: "usage", reason: "claim 需要调用方的名字" };
    if (this.holder) {
      if (this.holder.client === name) {
        this.holder.touched = this.now();
        return { ok: true, lease: this.holder.lease, client: name, since: this.holder.since };
      }
      return {
        ok: false, error: "busy", reason: `租约在 ${this.holder.client} 手里`,
        holder: this.holder.client, lease: this.holder.lease,
      };
    }
    const since = this.stamp();
    const lease = randomUUID();
    this.holder = { lease, client: name, since, touched: this.now(), pinned: false };
    this.publishHolder();
    return { ok: true, lease, client: name, since };
  }

  /**
   * Keep this lease while a runner plays with it. The runner's writes go to
   * the game directly and never touch this gate, so idle time says nothing.
   */
  pin(lease: string, pinned: boolean): boolean {
    if (!this.holder || this.holder.lease !== lease) return false;
    this.holder.pinned = pinned;
    this.holder.touched = this.now();
    return true;
  }

  release(lease: string): CliResult {
    this.expire();
    if (!this.holder || this.holder.lease !== lease) return { ok: false, error: "illegal", reason: "没有这张租约" };
    if (this.current) return { ok: false, error: "busy", reason: this.busyReason() };
    this.holder = null;
    this.publishHolder();
    return { ok: true };
  }

  /** Give back an idle lease by the holder's name, without the lease id. */
  releaseNamed(client: string): CliResult {
    this.expire();
    const name = client.trim();
    if (!this.holder || this.holder.client !== name) return { ok: false, error: "illegal", reason: "没有这张租约" };
    if (this.current) return { ok: false, error: "busy", reason: this.busyReason() };
    this.holder = null;
    this.publishHolder();
    return { ok: true };
  }

  /** Drop whoever holds an idle lease. The page uses this when the lease id was lost. */
  releaseCurrent(): CliResult {
    this.expire();
    if (this.current) return { ok: false, error: "busy", reason: this.busyReason() };
    if (!this.holder) return { ok: true };
    this.holder = null;
    this.publishHolder();
    return { ok: true };
  }

  /** Drop a holder that is not running a command. The caller decides when that is safe. */
  releaseIdle(): boolean {
    if (!this.holder || this.current) return false;
    this.holder = null;
    this.publishHolder();
    return true;
  }

  /** Take the write lock. The caller must `end` it, including when the command fails. */
  begin(command: string, lease: string): CliResult {
    this.expire();
    if (!this.holder || this.holder.lease !== lease) return { ok: false, error: "illegal", reason: "没有这张租约，先 claim" };
    if (this.current) return { ok: false, error: "busy", reason: this.busyReason() };
    this.holder.touched = this.now();
    this.current = { command, client: this.holder.client, since: this.stamp() };
    return { ok: true };
  }

  end(command: string, result: CliResult): void {
    this.current = null;
    if (this.holder) this.holder.touched = this.now();
    const reason = String(result.reason ?? (result.ok === true ? "完成" : result.error ?? ""));
    this.last = { command, ok: result.ok === true, reason };
  }

}

export async function runMutation(
  gate: Gate,
  command: string,
  lease: string,
  run: () => Promise<CliResult>,
  onActivity?: () => void,
): Promise<CliResult> {
  const begun = gate.begin(command, lease);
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
