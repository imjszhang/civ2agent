import { PlayerScope, playerTools } from "./player.js";
import { PlayerLifecycle } from "./player-lifecycle.js";
import { GAME_PROTOCOL } from "./game.js";
import { library } from "./library.js";
import { timingSafeEqual, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { ServerNotification, ServerRequest } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod/v4";
import type { CliResult } from "./cli.js";
import { runCli } from "./cli.js";
import { inspectGame } from "./recovery.js";
import { Gate, runMutation, validRequestId, whenIdle } from "./gate.js";
import type { CtlTool, SchemaProp } from "./play.js";
import { actTimeoutMs, callArgs, needsLease, toolDescription, visiblePlayTools } from "./play.js";
import { packGame } from "./pack.js";
import { readRecord } from "./record.js";
import { CHECKPOINT_MS, SESSION_MS, expectedArgs, closeArgs, openGame, resolveGameDir, runSession, sessionEnv, startArgs } from "./session.js";
import type { GameView } from "./types.js";
import type { PipeResult } from "./pipe.js";

type Extra = RequestHandlerExtra<ServerRequest, ServerNotification>;

export type McpDeps = {
  poolBlock?: () => string | null;
  onRevoked?: () => void;
  python: string;
  ctl: string;
  session: string;
  gamesDir: string;
  gate: Gate;
  playTools: CtlTool[];
  readSnapshot: () => GameView;
  /** Query the DLL directly. A cached dashboard snapshot cannot authorize a response. */
  readMenu?: () => Promise<CliResult>;
  readPlayerStatus?: (pid: number, lease: string) => Promise<PipeResult>;
  onActivity: (command?: string, result?: CliResult) => void;
};

export function bindAllowed(host: string, token: string): boolean {
  return host === "127.0.0.1" || host === "::1" || host === "localhost" || token.length > 0;
}

export function bearerOk(authorization: string | undefined, token: string): boolean {
  if (!token) return true;
  const given = authorization?.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : "";
  return secretOk(given, token);
}

export const PAGE_COOKIE = "civ2agent";
export const LEASE_COOKIE = "civ2agent_lease";
/** How long the browser keeps a successful page login. */
export const PAGE_COOKIE_MAX_AGE = 180 * 24 * 60 * 60;

export function cookieValue(header: string | undefined, name: string): string {
  if (!header) return "";
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    try { return decodeURIComponent(part.slice(eq + 1).trim()); }
    catch { return ""; }
  }
  return "";
}

function secretOk(given: string, token: string): boolean {
  const left = Buffer.from(given);
  const right = Buffer.from(token);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** A page, event stream or /play call. Bearer or the login cookie. No token means loopback. */
export function pageAllowed(authorization: string | undefined, cookie: string | undefined, token: string, pageCookie = PAGE_COOKIE): boolean {
  if (!token) return true;
  return bearerOk(authorization, token) || secretOk(cookieValue(cookie, pageCookie), token);
}

export function setCookie(name: string, value: string, maxAge?: number): string {
  const body = value ? `${name}=${encodeURIComponent(value)}` : `${name}=`;
  const lifetime = value ? (maxAge === undefined ? "" : `; Max-Age=${maxAge}`) : "; Max-Age=0";
  return `${body}; HttpOnly; SameSite=Lax; Path=/${lifetime}`;
}

function asTool(value: CliResult) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }], isError: value.ok !== true };
}

function gameBrief(game: GameView, reason: string | null) {
  return {
    ok: true,
    id: game.id, instance_id: game.instance_id, state_version: game.state_version, fresh: game.fresh,
    running: game.running, game_pid: game.process_id, dialog_id: game.dialog_id,
    connected: game.connected,
    busy: game.busy || reason !== null,
    reason: reason ?? game.reason,
    inGame: game.inGame,
    turn: game.turn,
    year: game.year,
    civ: game.civ,
    dialog: game.dialog,
    cityWindow: game.cityWindow,
    taxWindow: game.taxWindow,
  };
}

async function notify(extra: Extra, message: string) {
  const progressToken = extra._meta?.progressToken;
  if (progressToken === undefined) return;
  try {
    await extra.sendNotification({ method: "notifications/progress", params: { progressToken, progress: 1, message } });
  } catch { /* opening the game still proceeds when the client is not listening */ }
}

function field(prop: SchemaProp): z.ZodType {
  if (prop.enum && prop.enum.length > 0) return z.enum(prop.enum as [string, ...string[]]);
  if (prop.type === "integer") return z.number().int();
  if (prop.type === "number") return z.number();
  if (prop.type === "boolean") return z.boolean();
  if (prop.type === "array") return z.array(prop.items?.type === "integer" ? z.number().int() : z.string());
  if (prop.type === "object") return z.record(z.string(), z.unknown());
  return z.string();
}

export function shapeFrom(schema: { properties?: Record<string, SchemaProp>; required?: string[] }): Record<string, z.ZodType> {
  const required = new Set(schema.required ?? []);
  const shape: Record<string, z.ZodType> = {};
  for (const [name, prop] of Object.entries(schema.properties ?? {})) {
    let entry = field(prop);
    if (prop.description) entry = entry.describe(prop.description);
    if (!required.has(name)) entry = entry.optional();
    shape[name] = entry;
  }
  return shape;
}

export function inputShape(tool: CtlTool): Record<string, z.ZodType> {
  const doc = mcpTools([tool]).find(t => t.name === tool.name);
  return shapeFrom(doc?.input_schema ?? tool.input_schema);
}

const REQUEST_PROP = {
  type: "string", description: "全局唯一操作编号（1–96 位字母、数字或 . _ : -）。跨网关重启保留。超时后用 read_game 查询，勿重发。",
};
const LEASE_PROP: SchemaProp = { type: "string", description: "claim 返回的租约" };

export type McpToolDoc = {
  name: string;
  description: string;
  /** 这一调用会改局面，或取走事件队列，所以必须先 claim。 */
  lease: boolean;
  input_schema: {
    type: "object";
    properties: Record<string, SchemaProp>;
    required: string[];
  };
};

function toolDoc(name: string, description: string, lease: boolean, properties: Record<string, SchemaProp>, required: string[]): McpToolDoc {
  if (lease && name !== "recover_game") {
    properties = { ...properties, request_id: REQUEST_PROP };
    required = [...required, "request_id"];
    if (!["start_game", "resume_game", "import_save"].includes(name)) {
      properties.id ??= { type: "string", description: "预期当前局号" };
      properties.instance_id = { type: "string", description: "当前运行实例，来自 game_status.session 或开局回执" };
      if (!required.includes("id")) required.push("id");
      required.push("instance_id");
      if (name !== "recover_exited") {
        properties.turn = { type: "integer", description: "预期现场回合" };
        required.push("turn");
      }
      if (name === "respond" && !required.includes("dialog_id")) {
        properties.dialog_id = { type: "string", description: "最新 dialog 返回的窗口编号" };
        required.push("dialog_id");
      }
    }
  }
  return { name, description, lease, input_schema: { type: "object", properties, required } };
}

/** Session tools. Play tools are appended from civ2ctl at startup. */
export function sessionTools(): McpToolDoc[] {
  return [
    toolDoc("server_info", "发现网关能力和版本。", false, {}, []),
    toolDoc("lifecycle_control", "仅管理端。receipt 按原 action_request_id、任务和授权只读查证开局、重载或退出。status 查看任务。grant 分段授权，stop 停止推进，revoke 注销本段。变更需要新的 request_id。", false, {
      op: { type: "string", enum: ["status", "receipt", "grant", "stop", "revoke", "register"] },
      task_id: { type: "string", description: "可信客户端持久保存的任务编号" },
      record_mode: { type: "string", enum: ["managed", "generic"], description: "grant 时必须指定。续玩时须与原模式一致。" },
      action: { type: "string", description: "register 时传入获准派发的游戏工具名" },
      action_request_id: REQUEST_PROP,
      grant_request_id: { type: "string", description: "receipt 必填，对应段的原授权请求号" },
      parameters: { type: "object", description: "动作的玩家视角参数，不含凭据、操作编号、局号、实例和回合" },
      instance_id: { type: "string" },
      turn: { type: "integer" },
      id: { type: "string", description: "已绑定对局再次 grant 时必填，首次 grant 不传" },
      request_id: REQUEST_PROP,
      token_sha256: { type: "string", description: "grant 时仅传随机玩家令牌的 SHA-256 小写十六进制摘要" },
      ttl_seconds: { type: "integer", description: "本段授权期限，默认 2700 秒" },
      turn_limit: { type: "integer", description: "从此回合起仅允许核对与收尾" },
      action_turn_limit: { type: "integer", description: "从此回合起不可结束回合" },
      rotate: { type: "boolean", description: "stop 时为 true 表示交接，不退出游戏" },
      protect: { type: "boolean", description: "grant 时为 true 仅允许核实本局、暂停退出" },
      generation: { type: "integer", description: "stop/revoke 时核对授权代次，拒绝迟到的旧段请求" },
    }, ["op", "task_id"]),
    toolDoc("list_presets", "列出开局预设", false, {}, []),
    toolDoc("read_preset", "读取开局预设", false, {name:{type:"string"}}, ["name"]),
    toolDoc("list_saves", "列出原生存档。", false, { id: { type: "string" } }, ["id"]),
    toolDoc("import_save", "导入用户提供的 base64 SAV 为独立新局，不启动游戏。", true,
      { id: { type: "string" }, data: { type: "string" }, record_mode: {type:"string", enum:["generic"]}, lease: LEASE_PROP }, ["id", "data", "record_mode", "lease"]),
    toolDoc("claim", "领取这台机器上的游戏租约。变更工具都要带返回的 lease。请使用唯一的 client 名字。续领须带原租约。别人持有时返回 busy。观察页手动接管后，请暂停操作，等对方交回后重新 claim 并核对局面。desktop_paused 时停止操作。desktop.phase 为 recheck 时，重新 claim 后先 recover_game。", false, {
      lease: LEASE_PROP,
      client: { type: "string", description: "调用方的唯一名称，最多 80 个字符，显示在观察页上" },
    }, ["client"]),
    toolDoc("release", "用原租约交回操作权。有命令在跑时返回 busy。", false, { lease: LEASE_PROP }, ["lease"]),
    toolDoc("recover_exited", "仅在本局进程确已退出时，核实备份后恢复文件并解锁。", true, { lease: LEASE_PROP }, ["lease"]),
    toolDoc("list_games", "列出 games 目录里的全部游戏局。", false, {}, []),
    toolDoc("game_status", "一局的状态。不给 id 时是进行中的那局。", false, {
      id: { type: "string", description: "games 目录下的一层目录名" },
    }, []),
    toolDoc("read_game", "读取操作权和状态，持权玩家在局内直接核验进程与回合。传 request_id 可查请求结果。查无记录不能证明未执行。source 为 page 时请等用户交回操作权。desktop 表示本机人工接管进度。recheck 时重新领权并用 recover_game 核对，丢弃先前计划。", false,
      { request_id: REQUEST_PROP }, []),
    toolDoc("recover_game", "持当前租约只读核对现场，检查 recovery_required 判断能否继续。核对结果再决定下一步，勿重放原命令。", true, {
      lease: LEASE_PROP, id: { type: "string", description: "预期当前局的 id，仅确认无活动局时用空字符串" },
      instance_id: { type: "string", description: "存在活动局时必填" },
      resolve_request_id: { type: "string", description: "核对中断前的开局、续局、存盘或导入，传原编号" },
      turn: { type: "integer", description: "预期的现场回合" },
    }, ["lease", "id"]),
    toolDoc("read_record", "读取一局目录里的复盘材料，不连游戏，也不需要租约。part 默认 index。存档只列名字，不读 .SAV。log 是命令摘要，每次最多 100 行。", false, {
      id: { type: "string", description: "games 目录下的一层目录名" },
      part: {
        type: "string",
        enum: ["index", "turns", "snapshot", "log"],
        description: "index 目录，turns 每回合一行，snapshot 快照，log 命令摘要",
      },
      turn: { type: "integer", description: "快照的回合" },
      offset: { type: "integer", description: "turns 或 log 从第几行开始，从 0 计。不给则取末尾" },
      limit: { type: "integer", description: "turns 最多 200 行，log 最多 100 行" },
    }, ["id"]),
    toolDoc("pack_game", "默认包含执行记录和存档。分享请用 review=true。返回下载路径，用同一令牌 GET。不含开局前备份的用户文件。不需要租约。", false, {
      id: { type: "string", description: "games 目录下的一层目录名" },
      review: { type: "boolean", description: "只导出对局摘要、回合和快照" },
    }, ["id"]),
    toolDoc("start_game", "按 spec 建一局并启动游戏、走完开局对话框。spec 的键与 civ2session 的 spec.json 相同。可能要数分钟。", true, {
      lease: LEASE_PROP,
      record_mode: { type: "string", enum:["generic"], description:"管理端独立开局使用通用模式" },
      spec: { type: "object", description: "开局设置" },
      title: { type: "string", description: "这局的名字" },
      id: { type: "string", description: "目录名里的英文标识" },
    }, ["lease", "spec", "record_mode"]),
    toolDoc("resume_game", "接入同局现场，或启动游戏并读最近存档。后续操作由 MCP 客户端逐步发出。id 是 games 下的一层目录名。", true, {
      lease: LEASE_PROP,
      id: { type: "string", description: "games 目录下的一层目录名" },
    }, ["lease", "id"]),
    toolDoc("checkpoint", "手动核实回合存档。新局在首次可操作时自动存盘，查看动作回执中的 checkpoint。", true, {
      lease: LEASE_PROP,
    }, ["lease"]),
    toolDoc("close_game", "收尾：存盘点，离开并退出游戏，恢复用户的文件，解锁。status 为 paused 或 ended。", true, {
      lease: LEASE_PROP,
      status: { type: "string", enum: ["paused", "ended"], description: "paused 暂停，ended 这局已经结束" },
      keep_running: { type: "boolean", description: "不退出游戏（用户的 CIV2.DAT、HALLFAME.DAT 不恢复）" },
    }, ["lease"]),
  ];
}

/** Every tool registered on /mcp, including the civ2ctl play tools loaded at startup. */
export function mcpTools(playTools: CtlTool[]): McpToolDoc[] {
  const play = visiblePlayTools(playTools).map((tool): McpToolDoc => {
    const properties = { ...(tool.input_schema.properties ?? {}) };
    const required = [...(tool.input_schema.required ?? [])];
    const lease = needsLease(tool);
    if (lease && !required.includes("lease")) {
      properties.lease = LEASE_PROP;
      required.push("lease");
    }
    return toolDoc(tool.name, toolDescription(tool), lease, properties, required);
  });
  return [...sessionTools(), ...play];
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function optText(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function optInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) ? value : undefined;
}

function recordValue(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function leaseOf(args: Record<string, unknown>): string {
  return typeof args.lease === "string" ? args.lease : "";
}

export function createMcpServer(deps: McpDeps, player?: PlayerScope, lifecycle?: PlayerLifecycle,
    transportLive?: () => boolean): McpServer {
  const mcp = new McpServer({ name: "civ2agent", version: "2" });
  const env = (lease?: string) => sessionEnv(deps.gamesDir, lease);
  const session = (args: string[], ms: number, lease?: string, request_id?: unknown) =>
    runSession(deps.python, deps.session, deps.gamesDir, args, ms, lease, { request_id });

  const mutate = (command: string, args: Record<string, unknown>, run: (owned: string) => Promise<CliResult>) => {
    const lease = leaseOf(args);
    return runMutation(deps.gate, command, lease, "mcp", () => run(lease), deps.onActivity, optText(args.request_id), args);
  };

  const docs = mcpTools(deps.playTools);
  if (player) docs.push(toolDoc("confirm_turn",
    "仅限原授权，核实先前结束回合的迟到结果。不会发出游戏输入或存档。",
    true, { lease: LEASE_PROP, origin_request_id: REQUEST_PROP }, ["lease", "origin_request_id"]));
  if (player) docs.push(toolDoc("settle_checkpoint",
    "仅在原段已核实跨回合、窗口自行清除且仍待存盘时，完成该回合的一次自动存档。",
    true, { lease: LEASE_PROP }, ["lease"]));
  const documented = new Map((player ? playerTools(docs) : docs).map(tool => [tool.name, tool]));
  const on = (name: string, handler: (args: CliResult, extra: Extra) => Promise<CliResult>) => {
    const tool = documented.get(name);
    if (!tool) return;
    mcp.registerTool(name, {
      description: tool.description,
      inputSchema: z.strictObject(shapeFrom(tool.input_schema)),
    }, async (args: CliResult, extra: Extra) => asTool(player
      ? await player.call(name, args, forwarded => handler(forwarded, extra), transportLive)
      : await handler(args, extra)));
  };

  on("server_info", async () => ({ ok: true, protocol: GAME_PROTOCOL, execution_records: 2, lifecycle_receipts: 1, game_reports: 2, lease_timing: 1, turn_progress: 1, action_paths: 1, turn_controls: 1,
    tools: [...documented.keys()],
    ...(player && { access: "player", player_view: 1, record_mode: player.recordMode }) }));
  on("lifecycle_control", async args => lifecycle?.controlLive(args) ?? { ok: false, error: "forbidden" });
  on("list_presets", async () => library(deps, "list", {kind:"presets"}));
  on("read_preset", async args => library(deps, "read", {kind:"presets",name:args.name}));
  on("list_saves", async args => library(deps, "saves", { id: args.id }));
  on("import_save", async args =>
    mutate("import_save", args, () => library(deps, "import_save", { id: args.id, data: args.data, record_mode: args.record_mode })));

  on("claim", async args => {
    const client = text(args.client);
    const result = deps.gate.claim(client, "mcp", optText(args.lease));
    deps.onActivity();
    return result;
  });

  on("release", async args => {
    const lease = text(args.lease).trim();
    const result = deps.gate.release(lease, "mcp");
    deps.onActivity();
    return result;
  });

  on("recover_exited", async args => mutate("recover_exited", args,
    lease => session(["recover-exited", ...expectedArgs(args)], SESSION_MS, lease, args.request_id)));
  on("list_games", async () => session(["list"], 8000));

  on("game_status", async args => {
    let argv = ["status"];
    const id = optText(args.id);
    if (id) {
      const found = openGame(deps.gamesDir, id);
      if (found.ok !== true) return found;
      argv = ["status", found.dir];
    }
    return whenIdle(
      deps.gate,
      () => session(argv, 8000),
      reason => ({ ok: false, error: "busy", reason, game: gameBrief(deps.readSnapshot(), reason) }),
    );
  });

  on("read_game", async args => {
    const requestId = optText(args.request_id);
    if (requestId !== undefined && !validRequestId(requestId))
      return { ok: false, error: "usage", reason: "request_id 格式错误" };
    const { holder, source, revision } = deps.gate.view();
    return { ...gameBrief(deps.readSnapshot(), deps.gate.activity()), holder, source, revision,
      ...deps.gate.writeStatus(requestId) };
  });

  on("recover_game", async args => mutate("recover_game", args,
    () => inspectGame(deps, args.id, args.turn, deps.gate.writeStatus().last_write, args.instance_id)));

  on("read_record", async args => readRecord(deps.gamesDir, {
    id: text(args.id),
    part: optText(args.part),
    turn: optInt(args.turn),
    offset: optInt(args.offset),
    limit: optInt(args.limit),
  }));

  on("pack_game", async args => {
    const id = text(args.id);
    const found = openGame(deps.gamesDir, id);
    if (found.ok !== true) return found;
    try {
      const archive = await packGame(found.dir, args.review === true);
      return {
        ok: true, id, files: archive.files, bytes: archive.bytes, sha256: archive.sha256,
        path: `/pack/${encodeURIComponent(id)}${args.review === true ? "?mode=review" : ""}`,
      };
    } catch (cause) {
      return { ok: false, error: "usage", reason: cause instanceof Error ? cause.message : "打不成包" };
    }
  });

  on("start_game", async (args, extra) => {
    if (deps.poolBlock && !player) return { ok: false, error: "forbidden", dispatched: false };
    const id = optText(args.id);
    if (id) {
      const found = resolveGameDir(deps.gamesDir, id);
      if (found.ok !== true) return found;
    }
    const mode = player ? player.recordMode : args.record_mode;
    if (mode !== "managed" && mode !== "generic") return {ok:false,error:"usage"};
    const result = await mutate("start_game", args, async lease => {
      await notify(extra, "正在开局");
      if (deps.poolBlock?.()) return { ok: false, error: "busy", dispatched: false, effect: "blocked" };
      const argv = startArgs(recordValue(args.spec), mode, optText(args.title), id);
      return session(argv, SESSION_MS, lease, args.request_id);
    });
    return result;
  });

  on("resume_game", async args => {
    if (deps.poolBlock && !player) return { ok: false, error: "forbidden", dispatched: false };
    const found = openGame(deps.gamesDir, text(args.id));
    if (found.ok !== true) return found;
    return mutate("resume_game", args, lease => deps.poolBlock?.()
      ? Promise.resolve({ ok: false, error: "busy", dispatched: false, effect: "blocked" })
      : session(["resume", found.dir], SESSION_MS, lease, args.request_id));
  });

  on("checkpoint", async args => mutate("checkpoint", args, lease => session(["checkpoint", ...expectedArgs(args)], CHECKPOINT_MS, lease, args.request_id)));

  on("confirm_turn", async args => mutate("confirm_turn", args, lease => {
    const auth = player && lifecycle?.dispatchAuthorization(player, "confirm_turn", args);
    if (!auth?.ok) return Promise.resolve({ok:false,error:"forbidden",dispatched:false});
    return session(["confirm-turn", ...expectedArgs(args), "--proof", JSON.stringify(auth.proof)],
      CHECKPOINT_MS, lease, args.request_id);
  }));

  on("settle_checkpoint", async args => mutate("settle_checkpoint", args, lease => {
    const auth = player && lifecycle?.dispatchAuthorization(player, "settle_checkpoint", args);
    if (!auth?.ok) return Promise.resolve({ ok: false, error: "forbidden", dispatched: false });
    return session(["checkpoint", ...expectedArgs(args), "--settle-pending",
      String(auth.game_pid), String(auth.sequence), String(auth.head)], CHECKPOINT_MS, lease, args.request_id);
  }));

  on("close_game", async args => mutate("close_game", args, lease => session(
    [...closeArgs(args.status === "ended" ? "ended" : "paused", args.keep_running === true), ...expectedArgs(args)], SESSION_MS, lease, args.request_id,
  )));

  for (const tool of visiblePlayTools(deps.playTools)) {
    const doc = documented.get(tool.name);
    if (!doc) continue;
    const leased = doc.lease;
    on(tool.name, async args => {
      if (!leased) {
        return whenIdle(
          deps.gate,
          () => runCli(deps.python, deps.ctl, callArgs(tool.name, args, 2), 8000, env()),
          reason => ({ ok: false, error: "busy", reason, game: gameBrief(deps.readSnapshot(), reason) }),
        );
      }
      const timeout = tool.kind === "act" ? actTimeoutMs(args) + CHECKPOINT_MS : 8000;
      const connect = tool.kind === "act" ? 10 : 2;
      return mutate(tool.name, args, lease => {
        const actionEnv = Object.assign(sessionEnv(deps.gamesDir, lease, args, "mcp"),deps.gate.modalEnv());
        if (player) {
          // The lease synchronization can yield. Recheck before launching the worker.
          const auth = lifecycle?.dispatchAuthorization(player, tool.name, args);
          if (!auth?.ok) return Promise.resolve({ ok: false, error: "forbidden", dispatched: false });
          if (typeof auth.action_digest === "string") actionEnv.CIV2_ACTION_DIGEST = auth.action_digest;
        }
        return runCli(deps.python, deps.ctl, callArgs(tool.name, args, connect), timeout, actionEnv);
      });
    });
  }

  return mcp;
}

type Session = { transport: StreamableHTTPServerTransport; seen: number; player?: PlayerScope };

/** A client that leaves without DELETE keeps its session; these bound how many stay. */
export const MCP_SESSION_LIMIT = 32;
export const MCP_SESSION_IDLE_MS = 30 * 60_000;

export type McpHandlerLimits = { maxSessions?: number; idleMs?: number; now?: () => number };

function header(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 24 * 1024 * 1024) {
        reject(new Error("请求太大"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      if (!text) { resolve(undefined); return; }
      try { resolve(JSON.parse(text) as unknown); }
      catch { reject(new Error("请求不是 JSON")); }
    });
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  if (res.headersSent) return;
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

/** Streamable HTTP at /mcp. One MCP session per client; the game lease is separate. */
export function createMcpHandler(deps: McpDeps, token: string, limits: McpHandlerLimits = {}) {
  const lifecycle = new PlayerLifecycle(deps, token, limits.now);
  const credential = (auth?: string) => auth?.startsWith("Bearer ") ? auth.slice(7) : "";
  // Even a stale or unknown player token must never inherit an admin cookie.
  const isPlayerBearer = (auth?: string) => !!auth && !bearerOk(auth, token);
  const sessions = new Map<string, Session>();
  const maxSessions = limits.maxSessions ?? MCP_SESSION_LIMIT;
  const idleMs = limits.idleMs ?? MCP_SESSION_IDLE_MS;
  const now = limits.now ?? Date.now;

  async function drop(id: string) {
    const item = sessions.get(id);
    sessions.delete(id);
    await item?.transport.close().catch(() => undefined);
  }

  /** Before a new session: idle ones go, then the least recently used while full. */
  async function makeRoom() {
    const at = now();
    for (const [id, item] of [...sessions]) if (at - item.seen > idleMs) await drop(id);
    while (sessions.size >= maxSessions) {
      const oldest = [...sessions].sort((a, b) => a[1].seen - b[1].seen)[0];
      if (!oldest) break;
      await drop(oldest[0]);
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const auth = header(req, "authorization");
    const player = lifecycle.authenticate(credential(auth));
    if (!player && !bearerOk(auth, token)) {
      res.writeHead(401, {
        "content-type": "application/json; charset=utf-8",
        "www-authenticate": "Bearer",
      });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    try {
      const sid = header(req, "mcp-session-id");
      // Allow a trusted launcher to check scope before giving any credential
      // to its model, without creating a transport or touching the game.
      if (!sid && req.method === "HEAD") {
        res.writeHead(204, { "cache-control": "no-store", "x-civ2-access": player ? "player" : "admin" });
        res.end();
        return;
      }
      if (sid) {
        const found = sessions.get(sid);
        if (!found || found.player !== player) {
          sendJson(res, 404, { jsonrpc: "2.0", error: { code: -32001, message: "Session not found" }, id: null });
          return;
        }
        found.seen = now();
        const body = req.method === "POST" ? await readBody(req) : undefined;
        await found.transport.handleRequest(req, res, body);
        return;
      }
      if (req.method !== "POST") {
        sendJson(res, 400, { jsonrpc: "2.0", error: { code: -32000, message: "需要先初始化会话" }, id: null });
        return;
      }
      const body = await readBody(req);
      await makeRoom();
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: id => { sessions.set(id, { transport, seen: now(), player }); },
      });
      transport.onclose = () => { if (transport.sessionId) sessions.delete(transport.sessionId); };
      const mcp = createMcpServer(deps, player, lifecycle, () => {
        const item = transport.sessionId && sessions.get(transport.sessionId);
        return !!item && item.transport === transport && item.player === player && now() - item.seen <= idleMs;
      });
      await mcp.connect(transport);
      await transport.handleRequest(req, res, body);
      if (!transport.sessionId) await transport.close();
    } catch (cause) {
      sendJson(res, 400, { jsonrpc: "2.0", error: { code: -32700, message: cause instanceof Error ? cause.message : "请求无法处理" }, id: null });
    }
  }

  async function close() {
    for (const item of sessions.values()) await item.transport.close().catch(() => undefined);
    sessions.clear();
  }

  return { handle, close, sessionCount: () => sessions.size, isPlayerBearer,
    idleForRestart: () => lifecycle.idleForRestart() };
}
