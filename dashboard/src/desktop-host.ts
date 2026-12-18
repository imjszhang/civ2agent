import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { readActive } from "./follow.js";
import { pipeRequest } from "./pipe.js";
import { inspectGame } from "./recovery.js";
import type { CliResult } from "./cli.js";
import type { DashboardOptions } from "./server.js";

export type Match = { id: string; instance_id: string; game_pid: number };
export type Target = Match & { session: number; created: string; desktop: string };
export type Companion = {
  next(ms?: number): Promise<string>;
  send(line: string): void;
  stop(): void;
};
export type DesktopHost = {
  active(): Promise<Match>;
  inspect(match: Match, switchId?: string): Promise<CliResult>;
  control(target: Target, action: "freeze" | "resume", switchId: string, lease?: string, client?: string): Promise<CliResult>;
  board(target: Target): Promise<CliResult>;
  exited(match: Match): Promise<boolean>;
  open(target: Target): Companion;
};

export function companion(file: string, cwd: string, target: Target): Companion {
  // Arguments come only from the authenticated local state and DLL. Neither
  // a browser nor an MCP caller can choose a desktop, HWND, PID or response.
  const proc = spawn(file, [String(process.pid), String(target.session), String(target.game_pid),
    target.created, target.desktop], { cwd, stdio: ["pipe", "pipe", "ignore"], windowsHide: false });
  const lines = createInterface({ input: proc.stdout });
  const iterator = lines[Symbol.asyncIterator]();
  proc.on("error", () => lines.close());
  proc.stdin.on("error", () => lines.close());
  return {
    async next(ms) {
      let timer: NodeJS.Timeout | undefined;
      try {
        const row = iterator.next().then(({ done, value }) => {
          if (done) throw Error("本机助手已断开");
          return String(value);
        });
        if (ms === undefined) return await row;
        return await Promise.race([row, new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(Error("本机确认超时")), ms);
        })]);
      } finally { clearTimeout(timer); }
    },
    send(line) { proc.stdin.write(line + "\n"); },
    stop() {
      // EOF requests a safe return. Do not kill a process holding the way home.
      if (!proc.stdin.writableEnded) proc.stdin.end("stop\n");
    },
  };
}

export function desktopHost(options: DashboardOptions, pipe: string, file: string): DesktopHost {
  const { gamesDir } = options;
  async function active() {
    const lock = await readActive(gamesDir);
    if (!lock?.instance_id || !/^[a-f0-9]{32}$/.test(lock.instance_id)) throw Error("没有已核实的对局");
    const session = JSON.parse(await readFile(path.join(lock.dir, "session.json"), "utf8"));
    if (session.id !== lock.id || session.instance_id !== lock.instance_id || session.status !== "active" ||
        !Number.isSafeInteger(session.game_pid) || session.game_pid <= 0) throw Error("无法核对对局实例");
    return { id: lock.id, instance_id: lock.instance_id, game_pid: Number(session.game_pid) };
  }
  async function request(payload: CliResult) {
    const result = await pipeRequest(payload, { path: pipe, connectMs: 400, timeoutMs: 1200 });
    if (!result.ok) throw Error("游戏管道未确认");
    return result.response;
  }
  return {
    active,
    inspect: (match, switch_id) => request({ op: "desktop", action: "inspect", expected_pid: match.game_pid, switch_id }),
    control: (target, action, switch_id, lease, client) => request({ op: "desktop", action,
      expected_pid: target.game_pid, created: target.created, switch_id, lease, client, idle_ms: options.idleMs }),
    async board(target) {
      const snapshot = await request({ op: "snapshot", tiles: true, omit_reports: true, timeout_ms: 900 });
      const lock = await readActive(gamesDir);
      if (!lock || lock.id !== target.id || lock.instance_id !== target.instance_id) throw Error("活动局已变化");
      const session = JSON.parse(await readFile(path.join(lock.dir, "session.json"), "utf8"));
      const want = session.identity;
      const civ = snapshot.civ as CliResult | undefined;
      if (!want?.civ || !want.leader || want.civ !== civ?.name || want.leader !== civ?.leader ||
          want.human !== snapshot.human || want.difficulty !== snapshot.difficulty ||
          Number(snapshot.turn) < Number(session.turn)) throw Error("文明、领袖或回合不符");
      return snapshot;
    },
    async exited(match) {
      const status = await inspectGame(options, match.id, undefined, null, match.instance_id);
      return status.ok === true && status.active === true && status.running === false;
    },
    open: target => companion(file, gamesDir, target),
  };
}
