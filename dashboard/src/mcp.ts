import { PlayerScope, playerTools, validatePlayerToken } from "./player.js";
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

type Extra = RequestHandlerExtra<ServerRequest, ServerNotification>;

export type McpDeps = {
  python: string;
  ctl: string;
  session: string;
  gamesDir: string;
  gate: Gate;
  playTools: CtlTool[];
  readSnapshot: () => GameView;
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
export function pageAllowed(authorization: string | undefined, cookie: string | undefined, token: string): boolean {
  if (!token) return true;
  return bearerOk(authorization, token) || secretOk(cookieValue(cookie, PAGE_COOKIE), token);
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
      if (!["write_notes", "write_strategy", "recover_exited"].includes(name)) {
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
    toolDoc("lifecycle_control", "仅管理端。status 查看任务；grant 给新任务或已绑定的指定局授予一段新的玩家权限；stop 停止推进；revoke 注销本段。除 status 外均需新的 request_id。", false, {
      op: { type: "string", enum: ["status", "grant", "stop", "revoke", "register"] },
      task_id: { type: "string", description: "可信客户端持久保存的任务编号" },
      record_mode: { type: "string", enum: ["managed", "generic"], description: "授权 v2 游戏时选择，不传为 v1。续玩时须与原模式一致。" },
      action: { type: "string", description: "register 时传入获准派发的游戏工具名" },
      action_request_id: REQUEST_PROP,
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
      protect: { type: "boolean", description: "grant 时为 true 仅允许核实本局、保全笔记、暂停退出" },
      generation: { type: "integer", description: "stop/revoke 时核对授权代次，拒绝迟到的旧段请求" },
    }, ["op", "task_id"]),
    toolDoc("get_context", "读取对局目标、最近存盘状态、攻略、法则、策略与笔记。实时局面另读 state。", false,
      { id: { type: "string" }, compact: { type: "boolean", description: "接续用精简版，省去 brief、guide、rule 长文，保留策略与笔记。" } }, ["id"]),
    ...["guides", "rules", "presets"].flatMap(kind => [
      toolDoc("list_" + kind, "列出资料库 " + kind, false, {}, []),
      toolDoc("read_" + kind.slice(0, -1), "按名称读取 " + kind, false, { name: { type: "string" } }, ["name"]),
    ]),
    toolDoc("write_notes", "全文替换当前局的笔记。先核对 id。", true,
      { id: { type: "string" }, text: { type: "string" }, lease: LEASE_PROP }, ["id", "text", "lease"]),
    toolDoc("write_strategy", "写入本回合策略。新局请同时给 turn、steps，返回 plan_id。改策时提交完整新顺序，保留旧版本。", true, {
      id: { type: "string" }, text: { type: "string" }, lease: LEASE_PROP,
      turn: { type: "integer", description: "已核验的当前回合" },
      steps: { type: "array", items: {type:"string"}, description: "按计划先后排列的非空步骤" },
      reason: { type: "string", description: "简述本次目标依据或修改原因" },
      skipped: { type: "array", items: {type:"integer"}, description: "本次跳过的上一版步骤编号，从 1 开始" },
      cancelled: { type: "array", items: {type:"integer"}, description: "本次取消的上一版步骤编号，从 1 开始" },
    }, ["id", "text", "lease"]),
    toolDoc("list_saves", "列出原生存档。", false, { id: { type: "string" } }, ["id"]),
    toolDoc("import_save", "导入用户提供的 base64 SAV 为独立新局，不启动游戏。", true,
      { id: { type: "string" }, data: { type: "string" }, lease: LEASE_PROP }, ["id", "data", "lease"]),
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
    toolDoc("read_game", "读取网关缓存和操作权，可查请求结果。查无记录不能证明未执行。source 为 page 时请等用户交回操作权。desktop 表示本机人工接管进度。recheck 时重新领权并用 recover_game 核对，丢弃先前计划。", false,
      { request_id: REQUEST_PROP }, []),
    toolDoc("recover_game", "持当前租约只读核对现场，检查 recovery_required 判断能否继续。核对结果再决定下一步，勿重放原命令。", true, {
      lease: LEASE_PROP, id: { type: "string", description: "预期当前局的 id，仅确认无活动局时用空字符串" },
      instance_id: { type: "string", description: "存在活动局时必填" },
      resolve_request_id: { type: "string", description: "核对中断前的开局、续局、存盘、导入、策略或笔记，传原编号" },
      turn: { type: "integer", description: "预期的现场回合" },
    }, ["lease", "id"]),
    toolDoc("read_record", "读取一局目录里的复盘材料，不连游戏，也不需要租约。part 默认 index。存档只列名字，不读 .SAV。log 是命令摘要，每次最多 100 行。", false, {
      id: { type: "string", description: "games 目录下的一层目录名" },
      part: {
        type: "string",
        enum: ["index", "turns", "notes", "strategy", "snapshot", "runs", "run", "log", "brief", "rule"],
        description: "index 目录，turns 每回合一行，notes 笔记，strategy 策略，snapshot 快照，runs 各段总结，run 一段的 result.json，log 命令摘要，brief 要求，rule 法则",
      },
      turn: { type: "integer", description: "strategy 或 snapshot 的回合。不给 turn 时 strategy 读当前 strategy.md" },
      run: { type: "string", description: "runs 下的一段目录名" },
      offset: { type: "integer", description: "turns 或 log 从第几行开始，从 0 计。不给则取末尾" },
      limit: { type: "integer", description: "turns 最多 200 行，log 最多 100 行" },
    }, ["id"]),
    toolDoc("pack_game", "默认完整包含私人记录和存档。分享请用 review=true。返回下载路径，用同一令牌 GET。不含开局前备份的用户文件。不需要租约。", false, {
      id: { type: "string", description: "games 目录下的一层目录名" },
      review: { type: "boolean", description: "只导出对局摘要、回合和快照" },
    }, ["id"]),
    toolDoc("start_game", "按 spec 建一局并启动游戏、走完开局对话框。spec 的键与 civ2session 的 spec.json 相同。可能要数分钟。", true, {
      lease: LEASE_PROP,
      guide: { type: "string", description: "攻略名" },
      rule: { type: "string", description: "法则名或 none" },
      spec: { type: "object", description: "开局设置" },
      title: { type: "string", description: "这局的名字" },
      request: { type: "string", description: "用户的原话，记进 brief.md" },
      id: { type: "string", description: "目录名里的英文标识" },
    }, ["lease", "spec"]),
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
    if (tool.kind === "act") {
      properties.plan_id = { type: "string", description: "本回合最新版 write_strategy 返回的 plan_id，搭配 step" };
      properties.step = { type: "integer", description: "对应计划步骤，从 1 开始" };
      properties.decision = { type: "string", description: "临时应答或计划外动作时简述目标与依据，或补充计划步骤" };
    }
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

export function createMcpServer(deps: McpDeps, player?: PlayerScope, lifecycle?: PlayerLifecycle): McpServer {
  const mcp = new McpServer({ name: "civ2agent", version: "1" });
  const env = (lease?: string) => sessionEnv(deps.gamesDir, lease);
  const session = (args: string[], ms: number, lease?: string, request_id?: unknown) =>
    runSession(deps.python, deps.session, deps.gamesDir, args, ms, lease, { request_id });

  const mutate = (command: string, args: Record<string, unknown>, run: (owned: string) => Promise<CliResult>) => {
    const lease = leaseOf(args);
    return runMutation(deps.gate, command, lease, "mcp", () => run(lease), deps.onActivity, optText(args.request_id), args,
      player?.needsLiveLease(command));
  };

  const docs = mcpTools(deps.playTools);
  const documented = new Map((player ? playerTools(docs, player.recordMode) : docs).map(tool => [tool.name, tool]));
  const on = (name: string, handler: (args: CliResult, extra: Extra) => Promise<CliResult>) => {
    const tool = documented.get(name);
    if (!tool) return;
    mcp.registerTool(name, {
      description: tool.description,
      inputSchema: player?.recordMode ? z.strictObject(shapeFrom(tool.input_schema)) : shapeFrom(tool.input_schema),
    }, async (args: CliResult, extra: Extra) => asTool(player
      ? await player.call(name, args, forwarded => handler(forwarded, extra))
      : await handler(args, extra)));
  };

  on("server_info", async () => ({ ok: true, protocol: GAME_PROTOCOL, turn_records: 1, execution_records: 2, ...(player?.recordMode && { record_mode: player.recordMode }), tools: [...documented.keys()], ...(player && { access: "player", player_view: 1 }) }));
  on("lifecycle_control", async args => lifecycle?.control(args) ?? { ok: false, error: "forbidden" });
  on("get_context", async args => {
    const result = await library(deps, "get_context", { id: args.id });
    if (args.compact !== true || result.ok !== true) return result;
    // Keep handoff evidence readable even when the client clips long guides.
    const { brief, guide, rule, ...context } = result;
    return { ...context, compact: true };
  });
  for (const kind of ["guides", "rules", "presets"]) {
    on("list_" + kind, async () => await library(deps, "list", { kind }));
    on("read_" + kind.slice(0, -1), async args => library(deps, "read", { kind, name: args.name }));
  }
  for (const op of ["write_notes", "write_strategy"]) {
    on(op, async args => mutate(op, args, () => library(deps, op, {
      id: args.id, instance_id: args.instance_id, text: args.text,
      ...(op === "write_strategy" && { request_id: args.request_id, source: "mcp", turn: args.turn,
        steps: args.steps, reason: args.reason, skipped: args.skipped, cancelled: args.cancelled }),
    })));
  }
  on("list_saves", async args => library(deps, "saves", { id: args.id }));
  on("import_save", async args =>
    mutate("import_save", args, () => library(deps, "import_save", { id: args.id, data: args.data })));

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
    run: optText(args.run),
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
    const id = optText(args.id);
    if (id) {
      const found = resolveGameDir(deps.gamesDir, id);
      if (found.ok !== true) return found;
    }
    const result = await mutate("start_game", args, async lease => {
      await notify(extra, "正在开局");
      const argv = startArgs(recordValue(args.spec), optText(args.title), optText(args.request), id);
      if (player?.recordMode) argv.push("--record-mode", player.recordMode);
      if (args.guide) argv.push("--guide", text(args.guide));
      if (args.rule) argv.push("--rule", text(args.rule));
      return session(argv, SESSION_MS, lease, args.request_id);
    });
    return result;
  });

  on("resume_game", async args => {
    const found = openGame(deps.gamesDir, text(args.id));
    if (found.ok !== true) return found;
    return mutate("resume_game", args, lease => session(["resume", found.dir], SESSION_MS, lease, args.request_id));
  });

  on("checkpoint", async args => mutate("checkpoint", args, lease => session(["checkpoint", ...expectedArgs(args)], CHECKPOINT_MS, lease, args.request_id)));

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
        const actionEnv = sessionEnv(deps.gamesDir, lease, args, "mcp");
        if (player?.recordMode) {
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

export type McpHandlerLimits = { playerToken?: string; maxSessions?: number; idleMs?: number; now?: () => number };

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
  validatePlayerToken(token, limits.playerToken);
  const lifecycle = new PlayerLifecycle(deps, token, limits.playerToken, limits.now);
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
      const mcp = createMcpServer(deps, player, lifecycle);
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

  return { handle, close, sessionCount: () => sessions.size, isPlayerBearer };
}
