import { runCli, type CliResult } from "./cli.js";
import { sessionEnv } from "./session.js";
import { SLOT_PROFILE } from "./slot.js";

export type SchemaProp = {
  type?: string;
  items?: { type: string };
  description?: string;
  enum?: string[];
  default?: unknown;
};

export type CtlTool = {
  name: string;
  kind: string;
  description: string;
  input_schema: { properties?: Record<string, SchemaProp>; required?: string[] };
};

/** Session lifecycle and process control stay on the session tools. */
export const HIDDEN_TOOLS = new Set(["save-game", "load-game", "quit-game", "wait-ready", "skip-intro"]);

export function visiblePlayTools(tools: CtlTool[]): CtlTool[] {
  return tools.filter(tool => (tool.kind === "observe" || tool.kind === "act") && !HIDDEN_TOOLS.has(tool.name));
}

/** `events` consumes the game's queue, so only the lease holder may take it. */
export function needsLease(tool: CtlTool): boolean {
  return tool.kind === "act" || tool.name === "events";
}

export function toolDescription(tool: CtlTool): string {
  if (tool.name === "respond") return tool.description + " 仅在游戏专用桌面后台应答，不接管系统鼠标。重复名称用选项编号。";
  return tool.description;
}

export function actTimeoutMs(args: Record<string, unknown>): number {
  const asked = typeof args.timeout_ms === "number" && Number.isFinite(args.timeout_ms) ? args.timeout_ms : 120_000;
  return Math.min(600_000, Math.max(150_000, asked + 30_000));
}

export function callArgs(name: string, args: Record<string, unknown>, connectSeconds: number): string[] {
  const rest = { ...args };
  delete rest.lease;
  delete rest.request_id;
  delete rest.id;
  delete rest.instance_id;
  delete rest.turn;
  return ["--timeout", String(connectSeconds), "call", name, JSON.stringify(rest)];
}

function isTool(value: unknown): value is CtlTool {
  if (typeof value !== "object" || value === null) return false;
  const tool = value as CtlTool;
  return typeof tool.name === "string" && typeof tool.kind === "string"
    && typeof tool.description === "string" && typeof tool.input_schema === "object" && tool.input_schema !== null;
}

export async function loadPlayTools(python: string, ctl: string, gamesDir: string, slotId?: string): Promise<CtlTool[]> {
  const result: CliResult = await runCli(python, ctl, ["tools"], 8000, sessionEnv(gamesDir));
  // Even a default gateway can be misconfigured to point into a prepared slot.
  if (result.error === "usage") throw Error(String(result.reason ?? "civ2ctl 拒绝当前游戏目录"));
  if (result.slot_id !== slotId || (slotId && (result.ok !== true || result.profile !== SLOT_PROFILE ||
      !Array.isArray(result.tools)))) {
    throw Error("civ2ctl 未确认当前游戏实例，请核对副本、清单及 CLI 版本");
  }
  if (result.ok !== true || !Array.isArray(result.tools)) return [];
  return visiblePlayTools(result.tools.filter(isTool));
}
