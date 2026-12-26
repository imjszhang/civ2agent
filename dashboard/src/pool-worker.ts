// Single-slot gateway. The supervisor passes credentials through anonymous
// stdin, never argv, the game environment, the URL or a listening control API.
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { isIPv4 } from "node:net";
import { selectedSlot } from "./slot.js";
import { startDashboard } from "./server.js";

const agent = fileURLToPath(new URL("../../", import.meta.url));
const reasons = new Set(["resource_pressure", "starting", "offline"]);
const protocol = "sample-poll-v1";
const maxAge = 8000;

export class Admission {
  private sequence = 0;
  private pending: number | null = null;
  private accepted: number | null = null;
  private reason: string | null = "starting";
  private draining = false;

  constructor(private readonly clock = () => performance.now()) {}

  // At most one request per pipe. The supervisor must sample *after* the
  // request. Both queueing and sampling time count against this deadline.
  poll() {
    if (this.pending !== null || this.draining) throw Error("unexpected admission poll");
    this.pending = this.clock();
    return { poll: ++this.sequence };
  }

  private fresh(start: number) {
    const age = this.clock() - start;
    return age >= 0 && age < maxAge;
  }

  update(frame: unknown) {
    const start = this.pending;
    this.pending = null;
    if (start === null || !this.fresh(start) ||
        !frame || typeof frame !== "object" || Object.keys(frame).length !== 2 ||
        !("poll" in frame) || frame.poll !== this.sequence || !("reason" in frame) ||
        (frame.reason !== null && (typeof frame.reason !== "string" || !reasons.has(frame.reason)))) {
      this.reason = "offline";
      this.accepted = null;
      return;
    }
    this.accepted = start;
    this.reason = frame.reason;
  }

  drain() { this.draining = true; }

  blocked = (): string | null => {
    if (this.draining) return "draining";
    if (this.accepted !== null && !this.fresh(this.accepted)) {
      this.accepted = null;
      this.reason = "offline";
    }
    if (this.pending !== null && !this.fresh(this.pending)) return "offline";
    return this.reason;
  };
}

async function run() {
  const slot = selectedSlot();
  if (!slot) throw Error();
  const channel = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const lines = channel[Symbol.asyncIterator]();
  const init = await lines.next();
  if (init.done) return;
  const { admission: version, poolId, id, host, port, token, python } = JSON.parse(init.value);
  if (version !== protocol || slot.id !== id || !isIPv4(host) || !path.isAbsolute(python)) throw Error();
  const admission = new Admission();
  const dashboard = await startDashboard({
    pool: { poolId, slotId: id, blocked: admission.blocked },
    host, port, token, python, gamesDir: slot.gamesDir,
    ctl: path.join(agent, "cli/civ2ctl.py"), session: path.join(agent, "cli/civ2session.py"),
    webDir: path.join(agent, "dashboard/dist"), idleMs: 600_000,
  });
  // A lost supervisor never authorizes another game or destroys an active one.
  let closing = false;
  const drain = async () => {
    admission.drain();
    if (closing) return;
    closing = true;
    for (;;) {
      try { if (await dashboard.requestShutdown()) break; } catch { /* ownership unknown */ }
      await new Promise(resolve => setTimeout(resolve, 1500));
    }
    channel.close();
    process.stdin.destroy();
  };
  process.on("SIGINT", drain);
  process.on("SIGTERM", drain);
  process.stdout.on("error", drain);
  try {
    process.stdout.write(JSON.stringify({ ready: id, port: dashboard.port, admission: protocol }) + "\n");
    while (!closing) {
      process.stdout.write(JSON.stringify(admission.poll()) + "\n");
      const frame = await lines.next();
      if (frame.done) break;
      admission.update(JSON.parse(frame.value));
    }
  } finally {
    await drain();
  }
}

const entry = process.argv[1] && path.resolve(process.argv[1]);
const self = fileURLToPath(import.meta.url);
if (process.platform === "win32" ? entry?.toLowerCase() === self.toLowerCase() : entry === self) {
  run().catch(() => {
    console.error("实例网关无法启动或控制通道已关闭，请检查实例状态");
    process.exitCode = 1;
    process.stdin.destroy();
  });
}
