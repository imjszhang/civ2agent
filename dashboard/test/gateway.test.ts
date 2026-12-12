import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runCli } from "../src/cli.js";
import { Gate, runMutation, whenIdle } from "../src/gate.js";
import { listenLines } from "../src/lan.js";
import { PAGE_COOKIE_MAX_AGE, bindAllowed, createMcpHandler, inputShape, mcpTools } from "../src/mcp.js";
import { needsLease, toolDescription, visiblePlayTools, type CtlTool } from "../src/play.js";
import { openGame, resolveGameDir } from "../src/session.js";
import { startDashboard, type DashboardOptions } from "../src/server.js";

const fixture: CtlTool[] = [
  { name: "move", kind: "act", description: "走一步", input_schema: { properties: { unit: { type: "integer", description: "单位" }, x: { type: "integer" }, y: { type: "integer" } }, required: ["unit", "x", "y"] } },
  { name: "save-game", kind: "act", description: "存", input_schema: { properties: {}, required: [] } },
  { name: "load-game", kind: "act", description: "读", input_schema: { properties: {}, required: [] } },
  { name: "quit-game", kind: "act", description: "离开", input_schema: { properties: {}, required: [] } },
  { name: "wait-ready", kind: "session", description: "等", input_schema: { properties: {}, required: [] } },
  { name: "skip-intro", kind: "session", description: "跳过", input_schema: { properties: {}, required: [] } },
  { name: "events", kind: "observe", description: "事件", input_schema: { properties: {}, required: [] } },
  { name: "status", kind: "observe", description: "状态", input_schema: { properties: {}, required: [] } },
  { name: "respond", kind: "act", description: "回答当前对话框。", input_schema: { properties: {}, required: [] } },
];

test("a second mutation is rejected and observe does not spawn", async () => {
  const gate = new Gate(60_000, () => 0);
  const claimed = gate.claim("甲");
  assert.equal(claimed.ok, true);
  const lease = String(claimed.lease);
  let spawned = 0;
  let release = () => {};
  const hold = new Promise<void>(resolve => { release = resolve; });
  const running = runMutation(gate, "start_game", lease, async () => {
    spawned += 1;
    await hold;
    return { ok: true };
  });
  await Promise.resolve();
  const skipped = await whenIdle(gate, async () => { spawned += 10; return "ran"; }, reason => reason);
  assert.equal(spawned, 1);
  assert.match(skipped, /开局/);
  const second = await runMutation(gate, "close_game", lease, async () => { spawned += 100; return { ok: true }; });
  assert.equal(second.ok, false);
  assert.equal(second.error, "busy");
  assert.equal(spawned, 1);
  assert.equal(gate.pin(lease, true), false);
  release();
  assert.equal((await running).ok, true);
});

test("a mutation without a lease is rejected, and an idle lease can be claimed again", () => {
  const gate = new Gate(60_000, () => 0);
  const denied = gate.begin("start_game", "");
  assert.equal(denied.ok, false);
  assert.equal(denied.error, "illegal");

  let now = 1_000;
  const idle = new Gate(500, () => now);
  const first = idle.claim("甲");
  assert.equal(first.ok, true);
  assert.equal(idle.begin("start_game", String(first.lease)).ok, true);
  now = 10_000;
  assert.equal(idle.claim("乙").ok, false);
  idle.end("start_game", { ok: true });
  now = 20_000;
  const second = idle.claim("乙");
  assert.equal(second.ok, true);
  assert.notEqual(second.lease, first.lease);
});

test("a lease pinned for a runner outlives the idle time until it is unpinned", () => {
  let now = 0;
  const gate = new Gate(500, () => now);
  const held = gate.claim("观察页");
  const lease = String(held.lease);
  assert.equal(gate.pin("other", true), false);
  assert.equal(gate.pin(lease, true), true);
  now = 10_000;
  assert.equal(gate.leaseId(), lease);
  assert.equal(gate.claim("乙").ok, false);
  assert.equal(gate.pin(lease, false), true);
  now = 10_400;
  assert.equal(gate.leaseId(), lease);
  now = 10_600;
  assert.equal(gate.leaseId(), null);
});

test("a pinned runner blocks writes and lease releases while allowing live reads", async () => {
  const released: string[] = [];
  const gate = new Gate(60_000, () => 0, (_, id) => { if (id) released.push(id); });
  const lease = String(gate.claim("观察页").lease);
  assert.equal(gate.pin(lease, true), true);
  assert.equal(gate.pin(lease, true), false);
  assert.equal(gate.pin("other", false), false);
  assert.equal(gate.view().command, null);
  assert.equal(await whenIdle(gate, async () => "read", reason => reason), "read");
  // A page or MCP caller may already know the current lease.
  const same = gate.claim("观察页");
  assert.equal(same.lease, lease);
  const other = gate.claim("乙");
  assert.equal(other.error, "busy");
  for (const id of [same.lease, other.lease]) {
    const result = await runMutation(gate, "checkpoint", String(id), async () => assert.fail("unexpected write"));
    assert.equal(result.error, "busy");
    assert.match(String(result.reason), /Agent/u);
  }
  assert.equal(gate.release(lease).error, "busy");
  assert.equal(gate.releaseNamed("观察页").error, "busy");
  assert.equal(gate.releaseCurrent().error, "busy");
  assert.equal(gate.releaseIdle(), false);
  assert.equal(gate.leaseId(), lease);
  assert.deepEqual(released, []);

  assert.equal(gate.pin(lease, false), true);
  assert.equal(gate.release(lease).ok, true);
  assert.deepEqual(released, [lease]);
  const next = gate.claim("乙");
  assert.equal(gate.begin("checkpoint", String(next.lease)).ok, true);
  gate.end("checkpoint", { ok: true });
});

test("a read does not block a mutation", async () => {
  const gate = new Gate(60_000, () => 0);
  const held = gate.claim("甲");
  const result = await runMutation(gate, "resume_game", String(held.lease), async () => ({ ok: true }));
  assert.equal(result.ok, true);
  assert.equal(await whenIdle(gate, async () => "ran", reason => reason), "ran");
});

test("the same client gets its lease back, and a lost id can be given back by name", () => {
  const gate = new Gate(60_000, () => 0);
  const held = gate.claim("local-gateway");
  assert.equal(held.ok, true);
  const again = gate.claim("local-gateway");
  assert.equal(again.ok, true);
  assert.equal(again.lease, held.lease);
  const other = gate.claim("别人");
  assert.equal(other.ok, false);
  assert.equal(other.holder, "local-gateway");
  assert.equal(other.lease, held.lease);
  assert.equal(gate.begin("start_game", String(held.lease)).ok, true);
  assert.equal(gate.releaseNamed("local-gateway").ok, false);
  gate.end("start_game", { ok: true });
  assert.equal(gate.releaseNamed("local-gateway").ok, true);
  assert.equal(gate.leaseId(), null);
  assert.equal(gate.releaseCurrent().ok, true);
});

test("an idle lease can be dropped, and a running command keeps it", () => {
  const gate = new Gate(60_000, () => 0);
  const held = gate.claim("甲");
  assert.equal(gate.releaseIdle(), true);
  assert.equal(gate.leaseId(), null);
  const next = gate.claim("乙");
  assert.equal(next.ok, true);
  assert.notEqual(next.lease, held.lease);
  assert.equal(gate.begin("resume_game", String(next.lease)).ok, true);
  assert.equal(gate.releaseIdle(), false);
  assert.equal(gate.claim("丙").ok, false);
});

test("game ids stay inside one directory level", async () => {
  assert.equal(resolveGameDir("D:/games", "..").ok, false);
  assert.equal(resolveGameDir("D:/games", "D:/elsewhere").ok, false);
  assert.equal(resolveGameDir("D:/games", "a/b").ok, false);
  assert.equal(resolveGameDir("D:/games", "a\\b").ok, false);
  const named = resolveGameDir("D:/games", "romans-king");
  assert.equal(named.ok, true);
  if (named.ok === true) assert.equal(path.basename(named.dir), "romans-king");

  const root = await mkdtemp(path.join(tmpdir(), "civ2-games-"));
  try {
    assert.equal(openGame(root, "missing").ok, false);
    const dir = path.join(root, "kept-game");
    await mkdir(dir);
    await writeFile(path.join(dir, "session.json"), "{}\n");
    const opened = openGame(root, "kept-game");
    assert.equal(opened.ok, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("play tools omit saves, loads, quits and launch commands", () => {
  const visible = visiblePlayTools(fixture);
  const names = visible.map(tool => tool.name);
  for (const hidden of ["save-game", "load-game", "quit-game", "wait-ready", "skip-intro"]) {
    assert.equal(names.includes(hidden), false);
  }
  const move = visible.find(tool => tool.name === "move");
  assert.ok(move);
  assert.equal(needsLease(move), true);
  assert.ok(inputShape(move).lease);
  const events = visible.find(tool => tool.name === "events");
  const status = visible.find(tool => tool.name === "status");
  assert.ok(events && status);
  assert.equal(needsLease(events), true);
  assert.equal(needsLease(status), false);
  const respond = visible.find(tool => tool.name === "respond");
  assert.ok(respond);
  assert.match(toolDescription(respond), /鼠标/);
});

test("the MCP catalog documents every registered tool and hides the session commands", () => {
  const tools = mcpTools(fixture);
  const names = tools.map(tool => tool.name);
  assert.deepEqual(names.slice(0, 11), [
    "claim", "release", "list_games", "game_status", "read_game", "read_record",
    "pack_game", "start_game", "resume_game", "checkpoint", "close_game",
  ]);
  for (const hidden of ["save-game", "load-game", "quit-game", "wait-ready", "skip-intro"]) {
    assert.equal(names.includes(hidden), false);
  }
  const move = tools.find(tool => tool.name === "move");
  assert.equal(move?.lease, true);
  assert.ok(move?.input_schema.required.includes("lease"));
  assert.equal(move?.input_schema.properties.lease?.description, "claim 返回的租约");
  const status = tools.find(tool => tool.name === "status");
  assert.equal(status?.lease, false);
  assert.equal(status?.input_schema.properties.lease, undefined);
  const start = tools.find(tool => tool.name === "start_game");
  assert.equal(start?.lease, true);
  assert.equal(start?.input_schema.properties.spec?.type, "object");
  const respond = tools.find(tool => tool.name === "respond");
  assert.match(respond?.description ?? "", /鼠标/);
  assert.equal(tools.find(tool => tool.name === "read_record")?.input_schema.required.includes("id"), true);
});

test("a timed out command is killed", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "civ2-cli-"));
  const script = path.join(dir, "fake.mjs");
  await writeFile(script, "setInterval(() => {}, 1000);\n");
  try {
    const result = await runCli(process.execPath, script, [], 200);
    assert.equal(result.ok, false);
    assert.equal(result.error, "timeout");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a wildcard bind lists LAN addresses and never the token", () => {
  const lines = listenLines("0.0.0.0", 4732);
  assert.ok(lines[0]?.includes("http://127.0.0.1:4732/mcp"));
  for (const line of lines) assert.equal(line.includes("secret"), false);
  assert.deepEqual(listenLines("127.0.0.1", 9), ["civ2agent dashboard http://127.0.0.1:9  mcp http://127.0.0.1:9/mcp"]);
});

test("a LAN bind without a token is refused", async () => {
  assert.equal(bindAllowed("127.0.0.1", ""), true);
  assert.equal(bindAllowed("0.0.0.0", ""), false);
  await assert.rejects(() => startDashboard(options("0.0.0.0", "", "", "")), /DASHBOARD_TOKEN/);
});

test("MCP rejects a bad token and lists session tools without one", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "civ2-mcp-"));
  const script = path.join(dir, "fake.mjs");
  await writeFile(script, `const args = process.argv.slice(2);
if (args[0] === "tools") {
  console.log(JSON.stringify({ ok: true, tools: ${JSON.stringify(fixture)} }));
} else {
  console.log(JSON.stringify({ ok: true, args }));
}
`);
  const locked = await startDashboard(options("127.0.0.1", "secret", script, dir));
  const open = await startDashboard(options("127.0.0.1", "", script, dir));
  try {
    const denied = await post(locked.url, { authorization: "Bearer wrong" }, initialize());
    assert.equal(denied.status, 401);
    const hidden = await fetch(`${locked.url}/tools`);
    assert.equal(hidden.status, 401);
    const shown = await fetch(`${locked.url}/tools`, { headers: { authorization: "Bearer secret" } });
    assert.equal(shown.status, 200);
    const catalog = await shown.json() as { ok?: boolean; mcp?: string; tools?: { name: string }[] };
    assert.equal(catalog.ok, true);
    assert.equal(catalog.mcp, "/mcp");
    const init = await post(open.url, {}, initialize());
    assert.equal(init.status, 200, init.body);
    const session = init.headers.get("mcp-session-id");
    assert.ok(session);
    await post(open.url, { "mcp-session-id": session }, { jsonrpc: "2.0", method: "notifications/initialized" });
    const listed = await post(open.url, { "mcp-session-id": session, "mcp-protocol-version": "2025-03-26" }, {
      jsonrpc: "2.0", id: 2, method: "tools/list",
    });
    assert.equal(listed.status, 200, listed.body);
    const names = toolNames(listed.body);
    assert.ok(names.includes("list_games"));
    assert.ok(names.includes("start_game"));
    assert.equal(names.includes("save-game"), false);
    assert.ok(names.includes("move"));
    const posted = await fetch(`${open.url}/tools`, { method: "POST" });
    assert.equal(posted.status, 405);
    const openCatalog = await fetch(`${open.url}/tools`);
    assert.equal(openCatalog.status, 200);
    const openBody = await openCatalog.json() as { tools?: { name: string }[]; warning?: string };
    assert.equal(openBody.warning, undefined);
    assert.deepEqual(openBody.tools?.map(tool => tool.name), names);
    assert.deepEqual(catalog.tools?.map(tool => tool.name), names);
  } finally {
    await open.close();
    await locked.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("the page gives back a lease whose id was lost", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "civ2-release-"));
  const script = path.join(dir, "fake.mjs");
  await writeFile(script, `const args = process.argv.slice(2);
if (args[0] === "tools") console.log(JSON.stringify({ ok: true, tools: [] }));
else console.log(JSON.stringify({ ok: true }));
`);
  const dash = await startDashboard(options("127.0.0.1", "", script, dir));
  try {
    const first = await play(dash.url, "", { op: "claim", client: "local-gateway" });
    assert.equal(first.ok, true);
    const released = await play(dash.url, "", { op: "release" });
    assert.equal(released.ok, true, JSON.stringify(released));
    const again = await play(dash.url, "", { op: "claim", client: "观察页" });
    assert.equal(again.ok, true);
    assert.notEqual(again.lease, first.lease);
  } finally {
    await dash.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a claim takes an idle lease when the game is not running", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "civ2-down-"));
  const script = path.join(dir, "fake.mjs");
  await writeFile(script, `const args = process.argv.slice(2);
if (args.includes("status")) console.log(JSON.stringify({ ok: false, error: "not_connected", reason: "游戏没有开" }));
else if (args[0] === "tools") console.log(JSON.stringify({ ok: true, tools: [] }));
else console.log(JSON.stringify({ ok: true }));
`);
  const dash = await startDashboard(options("127.0.0.1", "", script, dir));
  try {
    const first = await play(dash.url, "", { op: "claim", client: "local-gateway" });
    assert.equal(first.ok, true);
    const second = await play(dash.url, "", { op: "claim", client: "启动检查" });
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.notEqual(second.lease, first.lease);
  } finally {
    await dash.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a token guards the page and the event stream, and play needs a lease", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "civ2-page-"));
  const script = path.join(dir, "fake.mjs");
  await writeFile(script, `const args = process.argv.slice(2);
if (args[0] === "tools") console.log(JSON.stringify({ ok: true, tools: [] }));
else console.log(JSON.stringify({ ok: true, args }));
`);
  const locked = await startDashboard(options("127.0.0.1", "secret", script, dir));
  try {
    const page = await fetch(`${locked.url}/`, { redirect: "manual" });
    assert.equal(page.status, 302);
    assert.equal(page.headers.get("location"), "/login");
    const events = await fetch(`${locked.url}/events`);
    assert.equal(events.status, 401);
    await events.body?.cancel();
    const login = await fetch(`${locked.url}/login`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "token=secret",
      redirect: "manual",
    });
    assert.equal(login.status, 302);
    const pageCookie = pair(login, "civ2agent");
    assert.ok(pageCookie.startsWith("civ2agent="));
    const stored = (typeof login.headers.getSetCookie === "function" ? login.headers.getSetCookie() : [])
      .find(item => item.startsWith("civ2agent="));
    assert.match(stored ?? "", new RegExp(`Max-Age=${PAGE_COOKIE_MAX_AGE}`));
    const byUrl = await fetch(`${locked.url}/?token=secret&keep=1`, { redirect: "manual" });
    assert.equal(byUrl.status, 302);
    assert.equal(byUrl.headers.get("location"), "/?keep=1");
    const urlCookie = (typeof byUrl.headers.getSetCookie === "function" ? byUrl.headers.getSetCookie() : [])
      .find(item => item.startsWith("civ2agent="));
    assert.match(urlCookie ?? "", new RegExp(`Max-Age=${PAGE_COOKIE_MAX_AGE}`));
    const badUrl = await fetch(`${locked.url}/login?token=nope`, { redirect: "manual" });
    assert.equal(badUrl.status, 401);
    assert.match(await badUrl.text(), /口令不对/);
    const mcp = await post(locked.url, { cookie: pageCookie }, initialize());
    assert.equal(mcp.status, 401);
    const catalog = await fetch(`${locked.url}/tools`, { headers: { cookie: pageCookie } });
    assert.equal(catalog.status, 200);
    const documented = await catalog.json() as { warning?: string; tools?: { name: string }[] };
    assert.match(documented.warning ?? "", /代打工具/);
    assert.equal(documented.tools?.some(tool => tool.name === "claim"), true);
    assert.equal(documented.tools?.some(tool => tool.name === "move"), false);
    const openEvents = await fetch(`${locked.url}/events`, { headers: { cookie: pageCookie } });
    assert.equal(openEvents.status, 200);
    await openEvents.body?.cancel();
    const bare = await play(locked.url, pageCookie, { op: "act", tool: "end-turn", args: {} });
    assert.equal(bare.ok, false);
    const claimed = await play(locked.url, pageCookie, { op: "claim", client: "观察页" });
    assert.equal(claimed.ok, true);
    assert.equal(typeof claimed.lease, "string");
    const acted = await play(locked.url, pageCookie, { op: "act", lease: claimed.lease, tool: "end-turn", args: {} });
    assert.equal(acted.ok, true, JSON.stringify(acted));
  } finally {
    await locked.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("run plays the requested number of games and refuses an empty request", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "civ2-run-"));
  const script = path.join(dir, "fake.mjs");
  const runner = path.join(dir, "play.mjs");
  const log = path.join(dir, "runs.txt");
  await writeFile(script, `if (process.argv[2] === "tools") console.log(JSON.stringify({ ok: true, tools: [] }));
else console.log(JSON.stringify({ ok: true }));
`);
  await writeFile(runner, `import { appendFileSync } from "node:fs";
if (!process.env.CIV2AGENT_LEASE) process.exit(2);
appendFileSync(process.env.RUN_LOG, process.argv.slice(2).join(" ") + "\\n");
console.log(JSON.stringify({ok:true,outcome:"completed",cleanup:{status:"closed"}}));
`);
  const locked = await startDashboard({ ...options("127.0.0.1", "", script, dir), runner });
  const previous = process.env.RUN_LOG;
  process.env.RUN_LOG = log;
  try {
    const missing = await play(locked.url, "", { op: "run" });
    assert.equal(missing.ok, false);
    for (const turns of [0, -1, 1.5, true, [2], "3x", "1e2"]) {
      const invalid = await play(locked.url, "", { op: "run", request: "开局", turns });
      assert.equal(invalid.ok, false);
    }
    const started = await play(locked.url, "", { op: "run", request: "罗马人，国王", games: 2, turns: 3, guide: "jin-yuan" });
    assert.equal(started.ok, true, JSON.stringify(started));
    let text = "";
    for (let i = 0; i < 50 && text.trim().split(/\n/u).length < 2; i += 1) {
      try { text = await (await import("node:fs/promises")).readFile(log, "utf8"); } catch { /* not written yet */ }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const lines = text.trim().split(/\n/u);
    assert.equal(lines.length, 2, text);
    assert.match(lines[0] ?? "", /new --request 罗马人，国王 --turns 3 --title 第 1 局 --guide jin-yuan/u);
    assert.match(lines[1] ?? "", /第 2 局/u);
  } finally {
    if (previous === undefined) delete process.env.RUN_LOG;
    else process.env.RUN_LOG = previous;
    await locked.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("GET /record reads a saved rule and refuses the command log", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "civ2-record-http-"));
  const script = path.join(dir, "fake.mjs");
  await writeFile(script, `const args = process.argv.slice(2);
if (args[0] === "tools") console.log(JSON.stringify({ ok: true, tools: [] }));
else console.log(JSON.stringify({ ok: true }));
`);
  const id = "kept";
  await mkdir(path.join(dir, id, "agent"), { recursive: true });
  await writeFile(path.join(dir, id, "session.json"), JSON.stringify({ id, title: "样例" }));
  await writeFile(path.join(dir, id, "agent", "rule.md"), "法则正文");
  const dash = await startDashboard(options("127.0.0.1", "", script, dir));
  try {
    const allowed = await fetch(`${dash.url}/record?id=${id}&part=rule`);
    assert.equal(allowed.status, 200);
    assert.equal((await allowed.json()).rule, "法则正文");
    const refused = await fetch(`${dash.url}/record?id=${id}&part=log`);
    assert.equal(refused.status, 400);
  } finally {
    await dash.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a write from another page, a foreign Host without a token, and a non-JSON body are refused", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "civ2-origin-"));
  const script = path.join(dir, "fake.mjs");
  await writeFile(script, `console.log(JSON.stringify({ ok: true, tools: [] }));\n`);
  const dash = await startDashboard(options("127.0.0.1", "", script, dir));
  try {
    const host = new URL(dash.url).host;
    const crossSite = await fetch(`${dash.url}/play`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://evil.example" },
      body: JSON.stringify({ op: "claim", client: "坏人" }),
    });
    assert.equal(crossSite.status, 403);
    assert.equal((await crossSite.json()).error, "forbidden");
    const samePage = await fetch(`${dash.url}/play`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: `http://${host}` },
      body: JSON.stringify({ op: "claim", client: "观察页" }),
    });
    assert.equal(samePage.status, 200);
    const simple = await fetch(`${dash.url}/play`, { method: "POST", headers: { "content-type": "text/plain" }, body: JSON.stringify({ op: "release" }) });
    assert.equal(simple.status, 415);
    const rule = await fetch(`${dash.url}/rule`, { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" });
    assert.equal(rule.status, 415);
    const pack = await fetch(`${dash.url}/pack`, { method: "POST", headers: { "content-type": "text/plain" }, body: "PK" });
    assert.equal(pack.status, 415);
    assert.equal(await rawStatus(dash.url, "/tools", "rebound.example:4732"), 403);
    assert.equal(await rawStatus(dash.url, "/tools", host), 200);
  } finally {
    await dash.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("MCP sessions are capped and idle ones expire", async () => {
  let now = 0;
  const handler = createMcpHandler({
    python: process.execPath, ctl: "", session: "", gamesDir: tmpdir(), gate: new Gate(60_000, () => 0),
    playTools: fixture, readSnapshot: () => ({}) as never, onActivity: () => {}, gameDown: () => true,
  }, "", { maxSessions: 2, idleMs: 1_000, now: () => now });
  const server = createServer((req, res) => { void handler.handle(req, res); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    for (let i = 0; i < 3; i += 1) assert.equal((await post(url, {}, initialize())).status, 200);
    assert.equal(handler.sessionCount(), 2);
    now = 5_000;
    assert.equal((await post(url, {}, initialize())).status, 200);
    assert.equal(handler.sessionCount(), 1);
  } finally {
    await handler.close();
    await new Promise(resolve => server.close(resolve));
  }
});

function rawStatus(base: string, pathname: string, host: string): Promise<number> {
  const target = new URL(pathname, base);
  return new Promise((resolve, reject) => {
    const req = request({ hostname: target.hostname, port: target.port, path: target.pathname, headers: { host } }, res => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end();
  });
}

function options(host: string, token: string, script: string, gamesDir: string): DashboardOptions {
  return {
    host, port: 0, token, python: process.execPath, ctl: script, session: script,
    gamesDir, webDir: path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "web"),
    idleMs: 60_000,
    pipe: "\\\\.\\pipe\\civ2agent-test-absent",
  };
}

function initialize() {
  return {
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "0" } },
  };
}

function pair(response: Response, name: string): string {
  const all = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [];
  const found = all.find(item => item.startsWith(`${name}=`));
  return found ? (found.split(";")[0] ?? "") : "";
}

async function play(url: string, cookie: string, body: unknown) {
  const response = await fetch(`${url}/play`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify(body),
  });
  return response.json() as Promise<{ ok?: boolean; lease?: unknown; reason?: string }>;
}

async function post(url: string, headers: Record<string, string>, body: unknown) {
  const response = await fetch(`${url}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, headers: response.headers, body: await response.text() };
}

function toolNames(body: string): string[] {
  const lines = body.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5).trim());
  for (const item of (lines.length ? lines : [body]).reverse()) {
    try {
      const message = JSON.parse(item) as { result?: { tools?: { name: string }[] } };
      if (message.result?.tools) return message.result.tools.map(tool => tool.name);
    } catch { /* a non-JSON SSE field */ }
  }
  return [];
}
