import { existsSync } from "node:fs";
import path from "node:path";
import { runCli, type CliResult } from "./cli.js";
import { selectedSlot } from "./slot.js";

export const CHECKPOINT_MS = 120_000;
export const SESSION_MS = 600_000;

const ID_REASON = "局 id 只能是 games 目录下的一层名字";

type GameDir = { ok: true; dir: string } | { ok: false; error: "usage"; reason: string };

/** Reject absolute paths, `..`, and any separator. A game id is one path segment. */
export function resolveGameDir(gamesDir: string, id: string): GameDir {
  if (typeof id !== "string" || id.length === 0 || id.length > 80
    || id === "." || id === ".." || id.includes("..")
    || id.includes("/") || id.includes("\\") || id.includes(":")
    || path.win32.isAbsolute(id) || path.posix.isAbsolute(id)) {
    return { ok: false, error: "usage", reason: ID_REASON };
  }
  const root = path.resolve(gamesDir);
  const dir = path.resolve(root, id);
  if (path.dirname(dir) !== root) return { ok: false, error: "usage", reason: ID_REASON };
  return { ok: true, dir };
}

export function hasSession(dir: string): boolean {
  return existsSync(path.join(dir, "session.json"));
}

/** A game id plus the session file. Missing files are not a game. */
export function openGame(gamesDir: string, id: string): GameDir {
  const found = resolveGameDir(gamesDir, id);
  if (found.ok !== true) return found;
  if (!hasSession(found.dir)) return { ok: false, error: "usage", reason: `${id} 不是游戏局目录（没有 session.json）` };
  return found;
}

export function expectedArgs(args: Record<string, unknown>): string[] {
  const ids = ["--expected-id", String(args.id), "--expected-instance", String(args.instance_id)];
  if (args.turn !== undefined) ids.push("--expected-turn", String(args.turn));
  return ids;
}

export function sessionEnv(gamesDir: string, lease?: string | null, expected?: Record<string, unknown>,
                           source?: "page" | "mcp"): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, CIV2AGENT_GAMES_DIR: gamesDir };
  const slot = selectedSlot();
  if (slot) {
    if (gamesDir !== slot.gamesDir) throw Error("子命令的对局目录与实例不一致");
    delete env.DASHBOARD_TOKEN;
  }
  if (lease) env.CIV2AGENT_LEASE = lease;
  else delete env.CIV2AGENT_LEASE;
  // Only the CLI may bind a process ID from the validated active session.
  delete env.CIV2_EXPECTED_PID;
  delete env.CIV2_ACTION_DIGEST;
  delete env.CIV2_WINDOW_PROOF;
  delete env.CIV2_DECISION;
  // No expected context may leak into the next read or a different game.
  for (const [key, value] of Object.entries({
    CIV2_REQUEST_ID: expected?.request_id,
    CIV2_ACTION_SOURCE: source,
    CIV2_EXPECTED_ID: expected?.id,
    CIV2_EXPECTED_INSTANCE: expected?.instance_id,
    CIV2_EXPECTED_TURN: expected?.turn,
  })) {
    if (value == null) delete env[key];
    else env[key] = String(value);
  }
  return env;
}

export function runSession(
  python: string, script: string, gamesDir: string, args: string[], timeoutMs: number, lease?: string | null,
  expected?: Record<string, unknown>,
): Promise<CliResult> {
  return runCli(python, script, args, timeoutMs, sessionEnv(gamesDir, lease, expected));
}

export function startArgs(spec: unknown, mode: "generic" | "managed", title?: string, id?: string): string[] {
  const args = ["new", "--spec", JSON.stringify(spec)];
  if (title) args.push("--title", title);
  args.push("--record-mode", mode);
  if (id) args.push("--id", id);
  return args;
}

export function closeArgs(status: "paused" | "ended", keepRunning: boolean): string[] {
  const args = ["close", "--status", status];
  if (keepRunning) args.push("--keep-running");
  return args;
}
