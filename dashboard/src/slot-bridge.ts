import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { CliResult } from "./cli.js";

// The interpreter is reused, the Windows pipe handle and identity proof are not.
// Exactly one in-flight request per lane. Never replay a timed-out lease.
const failed = { ok: false, error: "cli_fault" };
const timedOut = { ok: false, error: "timeout" };
const limit = 24 * 1024 * 1024;

export class SlotBridge {
  private child?: ChildProcessWithoutNullStreams;
  private active?: { id: number; finish: (value: CliResult) => void };
  private sequence = 0;
  private idle?: NodeJS.Timeout;
  private closed = false;

  constructor(private readonly python: string, private readonly script: string,
              private readonly env: NodeJS.ProcessEnv) {}

  private discard(child = this.child) {
    if (!child || child !== this.child) return;
    this.child = undefined;
    clearTimeout(this.idle);
    child.stdin.destroy();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    this.active?.finish(failed);
  }

  close() {
    this.closed = true;
    this.discard();
  }

  private start() {
    const child = spawn(this.python, ["-B", "-u", this.script, "--stream"],
      { windowsHide: true, env: this.env, stdio: "pipe" });
    this.child = child;
    const fail = () => this.discard(child);
    child.once("error", fail).once("close", fail);
    child.stdin.on("error", fail);
    child.stdout.on("error", fail);
    child.stderr.on("error", fail).resume();
    let chunks: Buffer[] = [], size = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      if (child !== this.child) return;
      size += chunk.length;
      if (!this.active || size > limit) return fail();
      chunks.push(chunk);
      const lf = chunk.indexOf(10);
      if (lf < 0) return;
      if (lf !== chunk.length - 1) return fail();
      try {
        const row = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
        if (row?.id !== this.active.id || typeof row.value !== "object" || !row.value) return fail();
        chunks = [];
        size = 0;
        this.active.finish(row.value);
      } catch { fail(); }
    });
    return child;
  }

  request(payload: CliResult, timeoutMs: number): Promise<CliResult> {
    if (this.closed) return Promise.resolve(failed);
    if (this.active) return Promise.resolve({ ok: false, error: "busy" });
    clearTimeout(this.idle);
    return new Promise(resolve => {
      const id = ++this.sequence;
      const timer = setTimeout(() => {
        // Settle the old request before invalidating the worker. Its late
        // stdout or exit cannot complete a request in the next process.
        this.active?.finish(timedOut);
        this.discard();
      }, timeoutMs);
      this.active = { id, finish: value => {
        clearTimeout(timer);
        this.active = undefined;
        if (this.child) this.idle = setTimeout(() => this.discard(), 30_000).unref();
        resolve(value);
      }};
      try {
        const child = this.child ?? this.start();
        child.stdin.write(JSON.stringify({ id, ...payload }) + "\n");
      } catch {
        this.active?.finish(failed);
        this.discard();
      }
    });
  }
}
