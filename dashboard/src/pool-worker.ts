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

export class Admission {
  private until = 0;
  private reason: string | null = "starting";
  private draining = false;

  constructor(private readonly clock = Date.now) {}

  update(frame: {at: number; reason: string | null}) {
    const now = this.clock();
    if (!Number.isSafeInteger(frame.at) || frame.at > now || now - frame.at >= 8000 ||
        frame.at + 8000 < this.until ||
        (frame.reason !== null && !reasons.has(frame.reason))) {
      this.reason = "offline";
      this.until = 0;
      return;
    }
    this.until = frame.at + 8000;
    this.reason = frame.reason;
  }

  drain() { this.draining = true; }

  blocked = (): string | null => {
    if (this.draining) return "draining";
    if (!this.until) return this.reason;
    const now = this.clock();
    return now >= this.until || now < this.until - 8000 ? "offline" : this.reason;
  };
}

async function run() {
  const slot = selectedSlot();
  if (!slot) throw Error();
  const channel = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const lines = channel[Symbol.asyncIterator]();
  const init = await lines.next();
  if (init.done) return;
  const { poolId, id, host, port, token, python } = JSON.parse(init.value);
  if (slot.id !== id || !isIPv4(host) || !path.isAbsolute(python)) throw Error();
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
  process.stdout.write(JSON.stringify({ ready: id, port: dashboard.port }) + "\n");
  try {
    for await (const frame of lines) admission.update(JSON.parse(frame));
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
