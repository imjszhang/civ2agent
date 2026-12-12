import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { runCli, type CliResult } from "./cli.js";
import { FILE_TYPES, count, header, loginPage, loginToken, readBytes, readRaw, sendHtml, sendJson, withoutToken } from "./http.js";
import { Gate, runMutation } from "./gate.js";
import { LEASE_COOKIE, PAGE_COOKIE, PAGE_COOKIE_MAX_AGE, cookieValue, mcpTools, pageAllowed, setCookie } from "./mcp.js";
import { contentTypeIs, refusedOrigin } from "./origin.js";
import { packGame, PACK_LIMIT, unpackGame } from "./pack.js";
import { actTimeoutMs, callArgs, type CtlTool } from "./play.js";
import { pageRecord, readTargets, runVariants } from "./atlas.js";
import { ruleHash } from "./record.js";
import { validWorld } from "./world.js";
import { readActive } from "./follow.js";
import { RunnerManager } from "./runner.js";
import { CHECKPOINT_MS, openGame, runSession, sessionEnv } from "./session.js";
import type { DashboardOptions } from "./server.js";
import type { Snapshot } from "./types.js";

const PAGE_TOOLS = new Set(["respond", "end-turn", "move", "produce", "rates", "checkpoint"]);

export type RouteDeps = {
  options: DashboardOptions;
  playTools: CtlTool[];
  gate: Gate;
  mcp: { handle: (req: IncomingMessage, res: ServerResponse) => Promise<void> };
  snapshot: Snapshot;
  clients: Set<ServerResponse>;
  send: (res: ServerResponse, event: string, data: unknown) => void;
  publish: () => void;
  claimClient: (client: string) => CliResult;
  runs: RunnerManager;
  runnerScript: string;
  markWrite: () => void;
};

export function createRouter(deps: RouteDeps) {
  const { options, gate, runs } = deps;
  const allowed = (req: IncomingMessage) =>
    pageAllowed(header(req, "authorization"), header(req, "cookie"), options.token);

  function deny(req: IncomingMessage, res: ServerResponse, page: boolean): boolean {
    if (allowed(req)) return false;
    if (page) {
      res.writeHead(302, { location: "/login" });
      res.end();
    } else sendJson(res, 401, { ok: false, error: "unauthorized", reason: "先登录" });
    return true;
  }

  // A stop also invalidates requests that are still reading the target catalog.
  let stopGeneration = 0;
  async function handlePlay(req: IncomingMessage, res: ServerResponse) {
    if (req.method === "GET") {
      const held = cookieValue(header(req, "cookie"), LEASE_COOKIE);
      const current = gate.leaseId();
      sendJson(res, 200, { ok: true, holding: Boolean(held && current && held === current) });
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
    if (body.op === "claim") {
      const client = typeof body.client === "string" && body.client.trim() ? body.client : "观察页";
      const result = deps.claimClient(client);
      deps.publish();
      const extra = result.ok === true && typeof result.lease === "string"
        ? { "set-cookie": setCookie(LEASE_COOKIE, result.lease) } : undefined;
      sendJson(res, 200, { ...result, holding: result.ok === true }, extra);
      return;
    }
    const fromBody = typeof body.lease === "string" ? body.lease : "";
    const lease = fromBody || cookieValue(header(req, "cookie"), LEASE_COOKIE);
    if (body.op === "stop") {
      stopGeneration++;
      runs.stop();
      deps.publish();
      sendJson(res, 200, {
        ok: true, stopping: runs.stopping, playing: runs.playing || null,
        holding: Boolean(lease && gate.leaseId() === lease),
      });
      return;
    }
    if (body.op === "release") {
      if (gate.view().command) {
        sendJson(res, 200, { ok: false, error: "busy", reason: gate.view().holder ? `${gate.view().holder} 正在执行` : "有命令在跑", holding: false });
        return;
      }
      const result = lease && gate.leaseId() === lease ? gate.release(lease) : gate.releaseCurrent();
      deps.publish();
      const extra = result.ok === true ? { "set-cookie": setCookie(LEASE_COOKIE, "") } : undefined;
      sendJson(res, 200, { ...result, holding: Boolean(lease && gate.leaseId() === lease), playing: runs.playing || null }, extra);
      return;
    }
    if (body.op === "run") {
      if (runs.busy) {
        sendJson(res, 200, { ok: false, error: "busy", reason: runs.playing || "已经在玩", holding: Boolean(lease && gate.leaseId() === lease), playing: runs.playing });
        return;
      }
      const request = typeof body.request === "string" ? body.request.trim() : "";
      const resume = typeof body.resume === "string" ? body.resume.trim() : "";
      const guide = typeof body.guide === "string" ? body.guide.trim() : "";
      const games = count(body.games, 20) ?? (body.games === undefined ? 1 : null);
      const turns = count(body.turns, 500) ?? (body.turns === undefined ? 10 : null);
      if (!resume && !request) {
        sendJson(res, 400, { ok: false, error: "usage", reason: "先写要怎么开局" });
        return;
      }
      if (guide && !/^[a-z0-9-]{1,40}$/u.test(guide)) {
        sendJson(res, 400, { ok: false, error: "usage", reason: "攻略名字只能是注册表里的英文标识" });
        return;
      }
      if (games === null || turns === null) {
        sendJson(res, 400, { ok: false, error: "usage", reason: "局数是 1 到 20，每局回合是 1 到 500" });
        return;
      }
      if (body.spec !== undefined && (resume || !validWorld(body.spec))) {
        sendJson(res, 400, { ok: false, error: "usage", reason: "请检查新对局的固定开局参数" });
        return;
      }
      const total = resume ? 1 : games;
      const generation = stopGeneration;
      const plan = await runVariants(deps.runnerScript, body, total, resume);
      if (!plan.ok) { sendJson(res, 400, plan); return; }
      // The target catalog lookup can yield to another request.
      if (generation !== stopGeneration || runs.shuttingDown) {
        sendJson(res, 409, { ok: false, error: "cancelled", reason: "已取消本次安排" });
        return;
      }
      if (runs.busy || gate.activity()) {
        sendJson(res, 409, { ok: false, error: "busy", reason: "已有任务正在运行" });
        return;
      }
      const found = resume ? openGame(options.gamesDir, resume) : null;
      if (found && !found.ok) { sendJson(res, 400, found); return; }
      const commands = plan.variants.map(({ target, rule }, index) => {
        const args = [deps.runnerScript];
        if (found) args.push("resume", found.dir, "--turns", String(turns));
        else {
          args.push("new", "--request", request, "--turns", String(turns), "--title", `第 ${index + 1} 局`);
          if (body.spec) args.push("--spec", JSON.stringify(body.spec));
          if (rule) args.push("--rule", rule);
        }
        if (guide) args.push("--guide", guide);
        if (target) args.push("--target", target);
        return args;
      });
      let owned = lease;
      let cookie: string | undefined;
      if (!owned || gate.leaseId() !== owned) {
        const claimed = deps.claimClient("观察页");
        if (claimed.ok !== true || typeof claimed.lease !== "string") {
          sendJson(res, 200, { ...claimed, holding: false });
          return;
        }
        owned = claimed.lease;
        cookie = setCookie(LEASE_COOKIE, owned);
      }
      if (!gate.pin(owned, true)) {
        sendJson(res, 409, { ok: false, error: "busy", reason: "操作权已被占用" });
        return;
      }
      const childEnv = sessionEnv(options.gamesDir, owned);
      childEnv.CIV2AGENT_PYTHON = options.python;
      runs.start(commands, childEnv, turns, deps.publish, () => {
        gate.pin(owned, false);
        gate.release(owned);
      });
      sendJson(res, 200, { ok: true, holding: true, playing: runs.playing, games: total, turns }, cookie ? { "set-cookie": cookie } : undefined);
      return;
    }
    const tool = body.tool;
    if (body.op !== "act" || typeof tool !== "string" || !PAGE_TOOLS.has(tool)) {
      sendJson(res, 400, { ok: false, error: "usage", reason: "页面只能回答对话框、结束回合、存盘、移动、改产和设定税率" });
      return;
    }
    const args = body.args && typeof body.args === "object" && !Array.isArray(body.args)
      ? body.args as Record<string, unknown> : {};
    const result = await runMutation(gate, tool, lease, async () => {
      const child = gate.leaseId();
      if (tool === "checkpoint") {
        return runSession(options.python, options.session, options.gamesDir, ["checkpoint"], CHECKPOINT_MS, child);
      }
      return runCli(options.python, options.ctl, callArgs(tool, args, 10), actTimeoutMs(args), sessionEnv(options.gamesDir, child));
    }, deps.markWrite);
    sendJson(res, 200, { ...result, holding: Boolean(lease) && gate.leaseId() === lease });
  }

  let writingRule = false;
  async function handleGameRule(req: IncomingMessage, res: ServerResponse, url: URL) {
    if (req.method === "POST" && !contentTypeIs(req, "application/json")) {
      sendJson(res, 415, { ok: false, error: "usage", reason: "请求要用 Content-Type: application/json" });
      return;
    }
    const active = await readActive(options.gamesDir);
    if (!active) {
      sendJson(res, 400, { ok: false, error: "usage", reason: "没有正在进行的局" });
      return;
    }
    const lease = gate.leaseId();
    if (req.method === "GET") {
      const version = url.searchParams.get("version");
      const args = ["rule", active.dir];
      if (version) args.push("--version", version);
      const result = await runSession(options.python, options.session, options.gamesDir, args, 8000, lease);
      sendJson(res, result.ok === true ? 200 : 400, result);
      return;
    }
    if (req.method !== "POST") {
      sendJson(res, 405, { ok: false, error: "usage", reason: "用 POST" });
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
    if (body.id !== undefined && body.id !== active.id) {
      sendJson(res, 409, { ok: false, error: "changed", reason: "现场已切换，请重新打开法则" });
      return;
    }
    if (writingRule) {
      sendJson(res, 409, { ok: false, error: "busy", reason: "正在写入法则，请稍后再试" });
      return;
    }
    writingRule = true;
    try {
      if (body.expectedHash !== undefined && body.expectedHash !== await ruleHash(active.dir)) {
        sendJson(res, 409, { ok: false, error: "changed", reason: "法则已被修改，请重新载入后对比草稿。" });
        return;
      }
      const lock = await readActive(options.gamesDir);
      if (!lock || active.dir !== lock.dir) {
        sendJson(res, 409, { ok: false, error: "changed", reason: "现场已切换，请重新打开法则" });
        return;
      }
      await writeRule(body, active.dir, lease, res);
    } finally {
      writingRule = false;
    }
  }

  async function writeRule(body: Record<string, unknown>, dir: string, lease: string | null, res: ServerResponse) {
    if (typeof body.use === "string") {
      const result = await runSession(options.python, options.session, options.gamesDir, ["rule", dir, "--use", body.use], 8000, lease);
      sendJson(res, result.ok === true ? 200 : 400, result);
      return;
    }
    if (typeof body.text !== "string") {
      sendJson(res, 400, { ok: false, error: "usage", reason: "要保存法则的全文，或用 use 换一套" });
      return;
    }
    const folder = await mkdtemp(path.join(tmpdir(), "civ2-rule-"));
    const file = path.join(folder, "rule.md");
    try {
      await writeFile(file, body.text, "utf8");
      const result = await runSession(options.python, options.session, options.gamesDir, ["rule", dir, "--file", file], 8000, lease);
      sendJson(res, result.ok === true ? 200 : 400, result);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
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
          "set-cookie": setCookie(PAGE_COOKIE, options.token, PAGE_COOKIE_MAX_AGE),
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
        sendHtml(res, 302, "", { location: "/", "set-cookie": setCookie(PAGE_COOKIE, options.token, PAGE_COOKIE_MAX_AGE) });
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
        const lease = cookieValue(header(req, "cookie"), LEASE_COOKIE);
        if (lease) gate.release(lease);
        const next = options.token ? "/login" : "/";
        res.writeHead(302, {
          location: next,
          "set-cookie": [setCookie(PAGE_COOKIE, ""), setCookie(LEASE_COOKIE, "")],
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
        deps.send(res, "snapshot", deps.snapshot);
        deps.clients.add(res);
        const beat = setInterval(() => res.write(": ping\n\n"), 15000);
        req.on("close", () => { clearInterval(beat); deps.clients.delete(res); });
      },
    },
    { test: url => url.pathname === "/play", run: async (req, res) => { if (!deny(req, res, false)) await handlePlay(req, res); } },
    {
      test: (url, req) => url.pathname === "/targets" && req.method === "GET",
      run: async (req, res) => {
        if (deny(req, res, false)) return;
        sendJson(res, 200, { ok: true, ...await readTargets(deps.runnerScript) });
      },
    },
    {
      test: (url, req) => url.pathname === "/games" && req.method === "GET",
      run: async (req, res) => {
        if (deny(req, res, false)) return;
        const listed = await runSession(options.python, options.session, options.gamesDir, ["list"], 8000);
        sendJson(res, listed.ok === true ? 200 : 400, listed);
      },
    },
    {
      test: (url, req) => url.pathname === "/record" && req.method === "GET",
      run: async (req, res, url) => {
        if (deny(req, res, false)) return;
        const result = await pageRecord(options.gamesDir, url.searchParams);
        sendJson(res, result.ok === true ? 200 : 400, result);
      },
    },
    {
      test: (url, req) => req.method === "GET" && /^\/pack\/([^/]+)$/u.test(url.pathname),
      run: async (req, res, url) => {
        if (deny(req, res, false)) return;
        const packed = /^\/pack\/([^/]+)$/u.exec(url.pathname);
        const found = openGame(options.gamesDir, decodeURIComponent(packed?.[1] ?? ""));
        if (found.ok !== true) { sendJson(res, 400, found); return; }
        try {
          const archive = await packGame(found.dir);
          const id = path.basename(found.dir);
          res.writeHead(200, {
            "content-type": "application/zip",
            "content-disposition": `attachment; filename="${id}.zip"`,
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
          const active = await readActive(options.gamesDir);
          const result = await unpackGame(options.gamesDir, body, active?.id ?? null);
          sendJson(res, result.ok === true ? 200 : 400, result);
        } catch (cause) {
          sendJson(res, 400, { ok: false, error: "usage", reason: cause instanceof Error ? cause.message : "包读不了" });
        }
      },
    },
    {
      test: (url, req) => url.pathname === "/rules" && req.method === "GET",
      run: async (req, res) => {
        if (deny(req, res, false)) return;
        const listed = await runSession(options.python, options.session, options.gamesDir, ["rules"], 8000, gate.leaseId());
        sendJson(res, listed.ok === true ? 200 : 400, listed);
      },
    },
    {
      test: (url, req) => url.pathname === "/guides" && req.method === "GET",
      run: async (req, res) => {
        if (deny(req, res, false)) return;
        const listed = await runSession(options.python, options.session, options.gamesDir, ["guides"], 8000, gate.leaseId());
        sendJson(res, listed.ok === true ? 200 : 400, listed);
      },
    },
    {
      test: url => url.pathname === "/rule",
      run: async (req, res, url) => { if (!deny(req, res, false)) await handleGameRule(req, res, url); },
    },
  ];

  return async function route(req: IncomingMessage, res: ServerResponse) {
    const refused = refusedOrigin(req, options.token);
    if (refused) {
      sendJson(res, 403, { ok: false, error: "forbidden", reason: refused });
      return;
    }
    const url = new URL(req.url ?? "/", `http://${options.host}`);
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
