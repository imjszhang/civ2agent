import { library, libraryOps } from "./library.js";
import type { Desktop } from "./desktop.js";
import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { runCli } from "./cli.js";
import { FILE_TYPES, header, loginPage, loginToken, readBytes, readRaw, sendHtml, sendJson, withoutToken } from "./http.js";
import { inspectGame } from "./recovery.js";
import { Gate, runMutation, validRequestId } from "./gate.js";
import { LEASE_COOKIE, PAGE_COOKIE, PAGE_COOKIE_MAX_AGE, bearerOk, cookieValue, mcpTools, pageAllowed, setCookie } from "./mcp.js";
import { contentTypeIs, refusedOrigin } from "./origin.js";
import { packDelta, packGame, PACK_LIMIT, unpackGame } from "./pack.js";
import { actTimeoutMs, callArgs, type CtlTool } from "./play.js";
import { pageRecord } from "./atlas.js";
import { readActive } from "./follow.js";
import { CHECKPOINT_MS, expectedArgs, openGame, runSession, sessionEnv } from "./session.js";
import type { DashboardOptions } from "./server.js";
import type { Snapshot } from "./types.js";

const PAGE_TOOLS = new Set(["close-city", "respond", "end-turn", "move", "produce", "rates", "checkpoint"]);
const DELTA = /^\/pack\/([^/]+)\/delta$/u;
const FULL = /^\/pack\/([^/]+)$/u;

export type RouteDeps = {
  slotId?: string;
  options: DashboardOptions;
  playTools: CtlTool[];
  gate: Gate;
  desktop: Desktop;
  mcp: {
    handle: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
    isPlayerBearer: (auth: string | undefined) => boolean;
  };
  snapshot: Snapshot;
  clients: Set<ServerResponse>;
  send: (res: ServerResponse, event: string, data: unknown) => void;
  publish: () => void;
  markWrite: () => void;
};

export function createRouter(deps: RouteDeps) {
  const { options, gate } = deps;
  // Browsers share cookies across ports on the same host.
  const suffix = deps.slotId ? `_${deps.slotId}` : "";
  const pageCookie = PAGE_COOKIE + suffix;
  const leaseCookie = LEASE_COOKIE + suffix;
  const allowed = (req: IncomingMessage) =>
    pageAllowed(header(req, "authorization"), header(req, "cookie"), options.token, pageCookie);
  const deltaAdmin = (req: IncomingMessage) =>
    !!options.token && bearerOk(header(req, "authorization"), options.token);

  function deny(req: IncomingMessage, res: ServerResponse, page: boolean): boolean {
    if (allowed(req)) return false;
    if (page) {
      res.writeHead(302, { location: "/login" });
      res.end();
    } else sendJson(res, 401, { ok: false, error: "unauthorized", reason: "先登录" });
    return true;
  }

  async function handlePlay(req: IncomingMessage, res: ServerResponse) {
    if (req.method === "GET") {
      const held = cookieValue(header(req, "cookie"), leaseCookie);
      const id = new URL(req.url!, "http://localhost").searchParams.get("request_id");
      if (id !== null && !validRequestId(id)) return sendJson(res, 400, { ok: false, error: "usage" });
      sendJson(res, 200, { ok: true, holding: gate.owns(held, "page"), ...(id ? gate.writeStatus(id) : {}) });
      return;
    }
    if (req.method !== "POST") {
      sendJson(res, 405, { ok: false, error: "usage", reason: "用 POST" });
      return;
    }
    if (!contentTypeIs(req, "application/json")) {
      sendJson(res, 415, { ok: false, error: "usage", reason: "请求要用 Content-Type: application/json" });
      return;
    }
    let body: Record<string, unknown>;
    try {
      const text = await readRaw(req);
      const parsed: unknown = text ? JSON.parse(text) : {};
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("请求不是对象");
      body = parsed as Record<string, unknown>;
    } catch (cause) {
      sendJson(res, 400, { ok: false, error: "usage", reason: cause instanceof Error ? cause.message : "请求不是 JSON" });
      return;
    }
    const lease = (typeof body.lease === "string" && body.lease) || cookieValue(header(req, "cookie"), leaseCookie);
    if (body.op === "request_desktop") {
      const result = await deps.desktop.request(body);
      sendJson(res, 200, { ...result, holding: gate.owns(lease, "page") });
      return;
    }
    if (body.op === "claim" || body.op === "takeover") {
      if (body.op === "takeover" && !Number.isSafeInteger(body.revision)) {
        sendJson(res, 400, { ok: false, error: "usage", reason: "接管需要当前操作权的版本号" });
        return;
      }
      const client = typeof body.client === "string" && body.client.trim() ? body.client : "观察页";
      const result = body.op === "claim"
        ? gate.claim(client, "page", lease)
        : gate.takeover(body.revision as number);
      deps.publish();
      const extra = result.ok === true && typeof result.lease === "string"
        ? { "set-cookie": setCookie(leaseCookie, result.lease) } : undefined;
      sendJson(res, 200, { ...result, holding: result.ok === true }, extra);
      return;
    }
    if (body.op === "release") {
      const result = gate.release(lease, "page");
      deps.publish();
      const extra = result.ok === true ? { "set-cookie": setCookie(leaseCookie, "") } : undefined;
      sendJson(res, 200, { ...result, holding: gate.owns(lease, "page") }, extra);
      return;
    }
    if (body.op === "recover") {
      const result = await runMutation(gate, "recover_game", lease, "page",
        () => inspectGame(options, body.id, body.turn, gate.writeStatus().last_write, body.instance_id), deps.markWrite, undefined, body);
      sendJson(res, 200, { ...result, holding: gate.owns(lease, "page") });
      return;
    }
    if (body.request_id !== undefined && !validRequestId(body.request_id)) {
      sendJson(res, 400, { ok: false, error: "usage", reason: "request_id 格式错误" });
      return;
    }
    const tool = body.tool;
    if (body.op !== "act" || typeof tool !== "string" || !PAGE_TOOLS.has(tool)) {
      sendJson(res, 400, { ok: false, error: "usage", reason: "页面只能回答对话框、结束回合、存盘、移动、改产和设定税率" });
      return;
    }
    const args = body.args && typeof body.args === "object" && !Array.isArray(body.args)
      ? body.args as Record<string, unknown> : {};
    if (["decision","plan_id","step","guide","rule","record_mode"].some(k => k in body || k in args)) {
      sendJson(res, 400, {ok:false, error:"usage", dispatched:false});
      return;
    }
    const result = await runMutation(gate, tool, lease, "page", async () => {
      if (tool === "checkpoint") {
        return runSession(options.python, options.session, options.gamesDir, ["checkpoint", ...expectedArgs(body)], CHECKPOINT_MS, lease, { request_id: body.request_id });
      }
      return runCli(options.python, options.ctl, callArgs(tool, args, 10), actTimeoutMs(args) + CHECKPOINT_MS,
        Object.assign(sessionEnv(options.gamesDir, lease, body, "page"),gate.modalEnv()));
    }, deps.markWrite, body.request_id, { ...body, dialog_id: args.dialog_id });
    sendJson(res, 200, { ...result, holding: gate.owns(lease, "page") });
  }

  async function sideWrite(res: ServerResponse, operation: () => Promise<void>) {
    if (!gate.beginSideWrite()) {
      sendJson(res, 409, { ok: false, error: "desktop_paused", reason: "人工接管或核验中，写入暂停", dispatched: false });
      return;
    }
    try { await operation(); } finally { gate.endSideWrite(); }
  }

  const table: { test: (url: URL, req: IncomingMessage) => boolean; run: (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<void> }[] = [
    { test: url => url.pathname === "/mcp", run: async (req, res) => { await deps.mcp.handle(req, res); } },
    {
      test: (url, req) => req.method === "GET" && Boolean(options.token) && Boolean(url.searchParams.get("token")),
      run: async (_req, res, url) => {
        const given = url.searchParams.get("token") ?? "";
        if (!pageAllowed(`Bearer ${given}`, undefined, options.token)) {
          sendHtml(res, 401, loginPage(true));
          return;
        }
        sendHtml(res, 302, "", {
          location: withoutToken(url),
          "set-cookie": setCookie(pageCookie, options.token, PAGE_COOKIE_MAX_AGE),
        });
      },
    },
    {
      test: url => url.pathname === "/login",
      run: async (req, res) => {
        if (!options.token || (req.method === "GET" && allowed(req))) {
          res.writeHead(302, { location: "/" });
          res.end();
          return;
        }
        if (req.method === "GET") { sendHtml(res, 200, loginPage(false)); return; }
        if (req.method !== "POST") { sendJson(res, 405, { ok: false, error: "usage", reason: "用 POST" }); return; }
        const token = loginToken(header(req, "content-type"), await readRaw(req));
        if (!pageAllowed(`Bearer ${token}`, undefined, options.token)) {
          sendHtml(res, 401, loginPage(true));
          return;
        }
        sendHtml(res, 302, "", { location: "/", "set-cookie": setCookie(pageCookie, options.token, PAGE_COOKIE_MAX_AGE) });
      },
    },
    {
      test: url => url.pathname === "/tools",
      run: async (req, res) => {
        if (req.method !== "GET") {
          sendJson(res, 405, { ok: false, error: "usage", reason: "用 GET" });
          return;
        }
        if (deny(req, res, false)) return;
        sendJson(res, 200, {
          ok: true,
          mcp: "/mcp",
          usage: "POST /mcp 建立 MCP 会话后调用这些工具。会改局面的先 claim，把返回的 lease 放进参数。同一时刻只有一条变更。",
          tools: mcpTools(deps.playTools),
          ...(deps.playTools.length === 0 ? { warning: "没有读到 civ2ctl 工具表，代打工具未列入" } : {}),
        });
      },
    },
    {
      test: (url, req) => url.pathname === "/logout" && req.method === "POST",
      run: async (req, res) => {
        const lease = cookieValue(header(req, "cookie"), leaseCookie);
        if (lease) { gate.release(lease, "page"); deps.publish(); }
        const next = options.token ? "/login" : "/";
        res.writeHead(302, {
          location: next,
          "set-cookie": [setCookie(pageCookie, ""), setCookie(leaseCookie, "")],
        });
        res.end();
      },
    },
    {
      test: url => url.pathname === "/events",
      run: async (req, res) => {
        if (deny(req, res, false)) return;
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        res.write(": connected\n\n");
        deps.send(res, "snapshot", deps.slotId ? { ...deps.snapshot, slot_id: deps.slotId } : deps.snapshot);
        deps.clients.add(res);
        const beat = setInterval(() => res.write(": ping\n\n"), 15000);
        req.on("close", () => { clearInterval(beat); deps.clients.delete(res); });
      },
    },
    {
      test: url => url.pathname === "/library",
      run: async (req, res) => {
        if (deny(req, res, false)) return;
        if (req.method !== "POST" || !contentTypeIs(req, "application/json")) {
          sendJson(res, 415, { ok: false, error: "usage" });
          return;
        }
        try {
          const { op, ...args } = JSON.parse((await readBytes(req, 24 * 1024 * 1024)).toString("utf8"));
          if (!libraryOps.includes(op) ||
              (["list", "read", "put", "history"].includes(op) && args.kind !== "presets") ||
              (op === "import_save" && args.record_mode !== "generic")) throw new Error("无效资料操作");
          const call = async () => {
            const result = await library(options, op, args);
            sendJson(res, result.ok ? 200 : 400, result);
          };
          if (op === "import_save" || op === "put") await sideWrite(res, call);
          else await call();
        } catch (e) {
          sendJson(res, 400, { ok: false, reason: String(e) });
        }
      },
    },
    { test: url => url.pathname === "/play", run: async (req, res) => { if (!deny(req, res, false)) await handlePlay(req, res); } },
    {
      test: (url, req) => url.pathname === "/games" && req.method === "GET",
      run: async (req, res) => {
        if (deny(req, res, false)) return;
        if (deps.slotId) res.setHeader("X-Civ2-Slot", deps.slotId);
        const listed = await runSession(options.python, options.session, options.gamesDir, ["list"], 8000);
        sendJson(res, listed.ok === true ? 200 : 400, listed);
      },
    },
    {
      test: (url, req) => url.pathname === "/record" && req.method === "GET",
      run: async (req, res, url) => {
        if (deny(req, res, false)) return;
        if (deps.slotId) res.setHeader("X-Civ2-Slot", deps.slotId);
        const result = await pageRecord(options.gamesDir, url.searchParams);
        sendJson(res, result.ok === true ? 200 : 400, result);
      },
    },
    {
      test: (url, req) => (req.method === "GET" && FULL.test(url.pathname)) ||
        (req.method === "POST" && DELTA.test(url.pathname)),
      run: async (req, res, url) => {
        if (deny(req, res, false)) return;
        const delta = req.method === "POST";
        if (delta && !deltaAdmin(req)) return sendJson(res, 403, { ok: false, error: "forbidden" });
        if (delta && !contentTypeIs(req, "application/json"))
          return sendJson(res, 415, { ok: false, error: "usage", reason: "请求要用 Content-Type: application/json" });
        try {
          const packed = (delta ? DELTA : FULL).exec(url.pathname);
          const found = openGame(options.gamesDir, decodeURIComponent(packed?.[1] ?? ""));
          if (found.ok !== true) { sendJson(res, 400, found); return; }
          const modes = url.searchParams.getAll("mode");
          if (delta ? url.search : modes.length && (modes.length !== 1 || modes[0] !== "review"))
            throw Error("不支持的导出模式");
          const archive = delta
            ? await packDelta(found.dir, JSON.parse((await readBytes(req, 4 * 1024 * 1024)).toString("utf8")))
            : await packGame(found.dir, modes[0] === "review");
          const id = path.basename(found.dir);
          const etag = '"'+archive.sha256+'"';
          if (req.headers["if-match"] && req.headers["if-match"] !== etag) {
            sendJson(res, 412, { ok: false, reason: "export changed" });
            return;
          }
          res.writeHead(200, {
            etag,
            "X-Civ2-Pack-Ms": archive.metrics.server_total_ms.toFixed(3),
            ...(archive.delta && deltaAdmin(req) ? { "X-Civ2-Delta": "1" } : {}),
            "content-length": archive.zip.length,
            "content-type": "application/zip",
            "content-disposition": `attachment; filename="${id}${delta ? ".delta" : ""}.zip"`,
            "cache-control": "no-store",
          });
          res.end(archive.zip);
        } catch (cause) {
          sendJson(res, 400, { ok: false, error: "usage", reason: cause instanceof Error ? cause.message : "打不成包" });
        }
      },
    },
    {
      test: (url, req) => url.pathname === "/pack" && req.method === "POST",
      run: async (req, res) => {
        if (deny(req, res, false)) return;
        if (!contentTypeIs(req, "application/zip", "application/octet-stream")) {
          sendJson(res, 415, { ok: false, error: "usage", reason: "请求要用 Content-Type: application/zip" });
          return;
        }
        try {
          const body = await readBytes(req, PACK_LIMIT);
          await sideWrite(res, async () => {
            const active = await readActive(options.gamesDir);
            const result = await unpackGame(options.gamesDir, body, active?.id ?? null);
            sendJson(res, result.ok === true ? 200 : 400, result);
          });
        } catch (cause) {
          sendJson(res, 400, { ok: false, error: "usage", reason: cause instanceof Error ? cause.message : "包读不了" });
        }
      },
    },
  ];

  return async function route(req: IncomingMessage, res: ServerResponse) {
    const refused = refusedOrigin(req, options.token);
    if (refused) {
      sendJson(res, 403, { ok: false, error: "forbidden", reason: refused });
      return;
    }
    const url = new URL(req.url ?? "/", `http://${options.host}`);
    // Supervised slots have no writable web UI or browser admin cookies.
    // POST delta is a read with a manifest body, scoped to the host bearer.
    // Player operations must use lifecycle_control and the existing MCP scope.
    if (options.pool && url.pathname !== "/mcp" &&
        !(req.method === "POST" && DELTA.test(url.pathname) && deltaAdmin(req)) &&
        !(req.method === "GET" && (["/games", "/record", "/events"].includes(url.pathname) ||
          url.pathname.startsWith("/pack/")) && header(req, "authorization"))) {
      sendJson(res, 403, { ok: false, error: "forbidden" });
      return;
    }
    // Player credentials cannot inherit a page cookie or reach raw exports.
    if (url.pathname !== "/mcp" && deps.mcp.isPlayerBearer(header(req, "authorization"))) {
      sendJson(res, 403, { ok: false, error: "forbidden" });
      return;
    }
    for (const entry of table) {
      if (entry.test(url, req)) { await entry.run(req, res, url); return; }
    }
    const name = url.pathname === "/" ? "index.html" : path.basename(url.pathname);
    if (deny(req, res, true)) return;
    try {
      const body = await readFile(path.join(options.webDir, name));
      res.writeHead(200, { "content-type": FILE_TYPES[path.extname(name)] ?? "application/octet-stream", "cache-control": "no-cache" });
      res.end(body);
    } catch {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("没有这个页面");
    }
  };
}
