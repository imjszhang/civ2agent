import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { runCli } from "../src/cli.js";
import { Gate, runMutation, whenIdle } from "../src/gate.js";
import { listenLines } from "../src/lan.js";
import { PAGE_COOKIE_MAX_AGE, bindAllowed, createMcpHandler, inputShape, mcpTools, shapeFrom } from "../src/mcp.js";
import { callArgs, needsLease, toolDescription, visiblePlayTools, type CtlTool } from "../src/play.js";
import { openGame, resolveGameDir, sessionEnv } from "../src/session.js";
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
  const claimed = gate.claim("甲", "mcp");
  assert.equal(claimed.ok, true);
  const lease = String(claimed.lease);
  let spawned = 0;
  let release = () => {};
  const hold = new Promise<void>(resolve => { release = resolve; });
  const running = runMutation(gate, "start_game", lease, "mcp", async () => {
    spawned += 1;
    await hold;
    return { ok: true };
  });
  await Promise.resolve();
  const skipped = await whenIdle(gate, async () => { spawned += 10; return "ran"; }, reason => reason);
  assert.equal(spawned, 1);
  assert.match(skipped, /开局/);
  const second = await runMutation(gate, "close_game", lease, "mcp", async () => { spawned += 100; return { ok: true }; });
  assert.equal(second.ok, false);
  assert.equal(second.error, "busy");
  assert.equal(spawned, 1);
  assert.equal(gate.takeover(gate.view().revision).error, "busy");
  assert.equal(gate.release(lease, "mcp").error, "busy");
  assert.equal(gate.leaseId(), lease);
  release();
  assert.equal((await running).ok, true);
});

test("request IDs reserve concurrent writes and retain only bounded, sanitized receipts", async () => {
  const gate = new Gate(60_000);
  const lease = String(gate.claim("A", "mcp").lease);
  for (const id of ["", "bad id", "a".repeat(97)])
    assert.equal(gate.begin("move", lease, "mcp", id).error, "usage");
  assert.equal(gate.begin("move", lease, "mcp", "m.0").ok, true);
  assert.equal(gate.begin("move", lease, "mcp", "m.0").error, "duplicate_request");
  assert.equal(gate.writeStatus("m.0").requested_write?.status, "running");
  gate.end("move", { ok: false, error: "modal_open", reason: lease, text: "private", turn_before: 7, turn_after: 7,
    turn_advanced: false, action_applied: true, requires_response: true });
  assert.deepEqual(gate.writeStatus("m.0").requested_write, {
    id: null, instance_id: null, turn: null, resolved: false, phase: "returned", raw_ok: null, raw_error: null, dialog_id: null, effect: null, dispatched: null, acknowledgement: null,
    digest: gate.writeStatus("m.0").requested_write!.digest,
    request_id: "m.0", command: "move", source: "mcp", status: "completed", ok: false, error: "modal_open",
    turn_before: 7, turn_after: 7, turn_advanced: false, action_applied: true, requires_response: true,
  });
  for (let i = 1; i <= 512; ++i) {
    assert.equal(gate.begin("move", lease, "mcp", "m." + i).ok, true);
    gate.end("move", { ok: true });
  }
  assert.equal(gate.writeStatus("m.0").requested_write, null);
  assert.equal(gate.writeStatus("m.1").requested_write?.ok, true);
  assert.equal(gate.writeStatus("m.1").last_write?.request_id, "m.512");
  assert.equal(gate.begin("move", lease, "mcp", "m.1").error, "duplicate_request");
  const fault = await runMutation(gate, "move", lease, "mcp", async () => { throw Error(lease); });
  assert.equal(fault.error, "cli_fault");
  assert.equal(gate.writeStatus().recovery_required, true);
  assert.equal(JSON.stringify(gate.writeStatus()).includes(lease), false);
  assert.equal(gate.begin("recover_game", lease, "mcp").ok, true);
  assert.equal(gate.takeover(gate.view().revision).error, "busy");
  assert.equal(gate.begin("move", lease, "mcp").error, "busy");
  gate.end("recover_game", { ok: false, error: "not_connected" });
  assert.equal(gate.begin("move", lease, "mcp").error, "recovery_required");
});

test("ongoing writes prevent expiry, and an expired lease cannot be taken over", () => {
  let now = 1_000;
  const gate = new Gate(500, () => now);
  assert.equal(gate.begin("start_game", "", "mcp").error, "illegal");
  const first = gate.claim("甲", "mcp");
  const revision = gate.view().revision;
  assert.equal(gate.remainingLeaseMs(String(first.lease), "page"), undefined);
  assert.equal(gate.begin("start_game", String(first.lease), "mcp").ok, true);
  assert.equal(gate.remainingLeaseMs(String(first.lease), "mcp"), undefined);
  now = 10_000;
  assert.equal(gate.remainingLeaseMs(String(first.lease), "mcp"), undefined);
  assert.equal(gate.claim("乙", "mcp").error, "busy");
  assert.equal(gate.takeover(revision).error, "busy");
  gate.end("start_game", { ok: true });
  assert.equal(gate.remainingLeaseMs(String(first.lease), "mcp"), 500);
  now += 499;
  assert.equal(gate.remainingLeaseMs(String(first.lease), "mcp"), 1);
  assert.equal(gate.view().revision, revision);
  now++;
  assert.equal(gate.takeover(revision).error, "changed");
  assert.equal(gate.leaseId(), null);
  assert.equal(gate.view().source, null);
  assert.ok(gate.view().revision > revision);
  assert.equal(gate.takeover(gate.view().revision).error, "changed");
  const second = gate.claim("乙", "page");
  assert.equal(second.ok, true);
  assert.notEqual(second.lease, first.lease);
});

test("MCP requires proof of the original lease, even for a client with the same name", () => {
  const gate = new Gate(60_000, () => 0);
  const held = gate.claim("甲", "mcp");
  const revision = gate.view().revision;
  assert.equal(gate.claim("甲", "mcp").error, "busy");
  assert.equal(gate.claim("甲", "mcp", String(held.lease)).lease, held.lease);
  assert.equal(gate.view().revision, revision);
  const other = gate.claim("乙", "mcp");
  assert.equal(other.error, "busy");
  assert.equal(other.holder, "甲");
  assert.equal(other.source, "mcp");
  assert.equal("lease" in other, false);
  assert.equal(gate.release("甲", "mcp").ok, false);
  assert.equal(gate.release(String(held.lease), "mcp").ok, true);
  assert.equal(gate.leaseId(), null);
});

test("a longer MCP name cannot recover a lease by sharing its first 80 characters", () => {
  const gate = new Gate(60_000, () => 0);
  const prefix = "a".repeat(80);
  const held = gate.claim(prefix, "mcp");
  assert.equal(held.ok, true);
  const denied = gate.claim(prefix + "1", "mcp");
  assert.equal(denied.error, "usage");
  assert.equal("lease" in denied, false);
  assert.equal(gate.leaseId(), held.lease);
});

test("page and MCP leases stay separate even with the same name or a known id", async () => {
  for (const source of ["mcp", "page"] as const) {
    const gate = new Gate(60_000, () => 0);
    const other = source === "mcp" ? "page" : "mcp";
    const lease = String(gate.claim("观察页", source).lease);
    assert.equal(gate.owns(lease, source), true);
    assert.equal(gate.owns(lease, other), false);
    assert.equal(gate.view().source, source);
    assert.equal("lease" in gate.view(), false);
    const denied = gate.claim("观察页", other, lease);
    assert.equal(denied.error, "busy");
    assert.equal("lease" in denied, false);
    const result = await runMutation(gate, "checkpoint", lease, other, async () => assert.fail("unexpected write"));
    assert.equal(result.error, "illegal");
    assert.equal(gate.release(lease, other).error, "illegal");
    if (source === "page") {
      assert.equal(gate.claim("观察页", "page").error, "busy");
      assert.equal(gate.claim("观察页", "page", "stale").error, "busy");
      assert.equal(gate.claim("观察页", "page", lease).lease, lease);
    }
    assert.equal(gate.release(lease, source).ok, true);
  }
});

test("takeover atomically replaces an idle holder and invalidates stale requests", () => {
  const transitions: [string | null, string | null][] = [];
  const gate = new Gate(60_000, () => 0, (next, prev) => transitions.push([prev, next?.lease ?? null]));
  const old = String(gate.claim("观察页", "mcp").lease);
  const seen = gate.view().revision;
  const taken = gate.takeover(seen);
  assert.equal(taken.ok, true);
  const lease = String(taken.lease);
  assert.notEqual(lease, old);
  assert.equal(gate.view().holder, "观察页");
  assert.equal(gate.view().source, "page");
  assert.ok(gate.view().revision > seen);
  assert.equal(gate.takeover(seen).error, "changed");
  assert.equal(gate.begin("checkpoint", old, "mcp").error, "illegal");
  assert.equal(gate.release(old, "mcp").error, "illegal");
  assert.equal(gate.begin("checkpoint", lease, "page").ok, true);
  gate.end("checkpoint", { ok: true });
  assert.equal(gate.release(lease, "page").ok, true);
  assert.deepEqual(transitions, [[null, old], [old, lease], [lease, null]]);
});

test("a stale takeover cannot replace a new lease with the same name and source", () => {
  const gate = new Gate(60_000, () => 0);
  assert.ok(Number.isSafeInteger(gate.view().revision) && gate.view().revision > 0);
  const first = gate.claim("甲", "mcp");
  const seen = gate.view().revision;
  assert.equal(gate.release(String(first.lease), "mcp").ok, true);
  const next = gate.claim("甲", "mcp");
  assert.equal(gate.takeover(seen).error, "changed");
  assert.equal(gate.leaseId(), next.lease);
});

test("a read does not block a mutation and drops its stale result", async () => {
  const gate = new Gate(60_000, () => 0);
  const held = gate.claim("甲", "mcp");
  const read = whenIdle(gate, async () => "ran", reason => reason);
  const result = await runMutation(gate, "resume_game", String(held.lease), "mcp", async () => ({ ok: true }));
  assert.equal(result.ok, true);
  assert.match(await read, /已变化/);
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
  assert.match(toolDescription(respond), /后台应答，不接管系统鼠标/);
});

test("actions publish no plan fields, and only scoped operation metadata reaches the host", async () => {
  const tools = mcpTools(fixture);
  for (const tool of tools) {
    for (const key of ["plan_id", "step", "decision", "guide", "rule"])
      assert.equal(key in tool.input_schema.properties, false);
  }
  const args = { id:"match", lease:"private", request_id:"r1", turn:1, instance_id:"i1", unit:1, x:2, y:2 };
  assert.deepEqual(JSON.parse(callArgs("move", args, 10).at(-1)!), {unit:1, x:2, y:2});
  for (const source of ["mcp","page"] as const)
    assert.equal(sessionEnv(".", args.lease, args, source).CIV2_DECISION, undefined);
  assert.equal(sessionEnv(".").CIV2_ACTION_SOURCE, undefined);
  const gate = new Gate(60_000);
  const lease = String(gate.claim("A", "mcp").lease);
  const send = async () => ({ok:true, record_seq:3, checkpoint:{turn:2, verified:true}});
  const result = await runMutation(gate,"move",lease,"mcp",send,undefined,"r1",args);
  assert.equal(result.record_seq, 3);
  assert.equal(JSON.stringify(gate.writeStatus()).includes("private"), false);
  assert.equal(gate.begin("move",lease,"mcp","r1",{...args, x:3}).error, "request_conflict");
});

test("the MCP catalog documents every registered tool and hides the session commands", () => {
  const tools = mcpTools(fixture);
  const names = tools.map(tool => tool.name);
  assert.deepEqual(names.slice(0, 19), [
    "server_info", "lifecycle_control", "list_presets", "read_preset", "list_saves", "import_save",
    "claim", "release", "recover_exited", "list_games", "game_status", "read_game", "recover_game", "read_record",
    "pack_game", "start_game", "resume_game", "checkpoint", "close_game",
  ]);
  const lifecycle = tools.find(tool => tool.name === "lifecycle_control")!;
  assert.equal(lifecycle.lease, false);
  assert.deepEqual(lifecycle.input_schema.required, ["op", "task_id"]);
  assert.deepEqual(lifecycle.input_schema.properties.op.enum, ["status", "receipt", "grant", "stop", "revoke", "register"]);
  assert.equal(lifecycle.input_schema.properties.grant_request_id.type, "string");
  assert.deepEqual(lifecycle.input_schema.properties.record_mode.enum, ["managed", "generic"]);
  assert.equal(lifecycle.input_schema.properties.action_request_id.type, "string");
  assert.equal(lifecycle.input_schema.properties.parameters.type, "object");
  assert.equal(lifecycle.input_schema.properties.token_sha256.type, "string");
  assert.equal(lifecycle.input_schema.properties.token, undefined);
  assert.equal(lifecycle.input_schema.properties.lease, undefined);
  const control = shapeFrom(lifecycle.input_schema);
  assert.throws(() => control.op.parse("adopt"));
  assert.throws(() => control.ttl_seconds.parse(1.5));
  assert.throws(() => control.rotate.parse("true"));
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
  assert.match(respond?.description ?? "", /后台应答，不接管系统鼠标/);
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

const context = { id: "match", instance_id: "a".repeat(32), turn: 7 };

test("MCP drives the match through leased session and play commands, while reads stay unleased", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "civ2-mcp-play-"));
  const script = path.join(dir, "fake.mjs");
  await mkdir(path.join(dir, "match"));
  await writeFile(path.join(dir, "match", "session.json"),
    JSON.stringify({id:"match",status:"paused",lifecycle:1,turn_records:2,record_mode:"generic"}));
  await mkdir(path.join(dir,"match","executions"));
  await writeFile(path.join(dir,"match","executions","head.json"), JSON.stringify({seq:0,hash:""}));
  await writeFile(script, `const args = process.argv.slice(2);
console.log(JSON.stringify(args[0] === "tools" ? { ok: true, tools: ${JSON.stringify(fixture)} }
  : { ok: true, args, received: process.env.CIV2AGENT_LEASE }));
`);
  const dash = await startDashboard(options("127.0.0.1", "", script, dir));
  const client = new Client({ name: "player", version: "1" });
  async function call(name: string, args: Record<string, unknown>) {
    const result = await client.callTool({ name, arguments: args });
    const [block] = result.content as { text: string }[];
    return JSON.parse(block.text);
  }
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", dash.url)));
    const pack = await call("pack_game", { id: "match" });
    const url = new URL(pack.path, dash.url);
    const headers = { "If-Match": JSON.stringify(pack.sha256) };
    const download = await fetch(url, { headers });
    assert.equal(download.status, 200);
    assert.equal(download.headers.get("etag"), headers["If-Match"]);
    assert.equal(createHash("sha256").update(Buffer.from(await download.arrayBuffer())).digest("hex"), pack.sha256);
    await writeFile(path.join(dir, "match", "log.jsonl"), "changed");
    assert.equal((await fetch(url, { headers })).status, 412);
    assert.notEqual((await call("pack_game", { id: "match" })).sha256, pack.sha256);
    const { lease } = await call("claim", { client: "player" });
    assert.equal(typeof lease, "string");
    const spec = { tribe: "罗马" };
    for (const patch of [{record_mode:undefined},{record_mode:"managed"},{guide:"test"},{request:"old"}]) {
      const bad = await client.callTool({name:"start_game", arguments:{lease,spec,record_mode:"generic",request_id:"start",...patch}});
      assert.equal(bad.isError, true);
    }
    const start = await call("start_game", { lease, spec, record_mode:"generic", request_id: "start" });
    assert.deepEqual(start.args, ["new", "--spec", JSON.stringify(spec), "--record-mode", "generic"]);
    assert.equal(start.received, lease);
    assert.equal((await call("status", {})).received, undefined);
    const move = await call("move", { ...context, lease, unit: 2, x: 4, y: 6, request_id: "step-2" });
    assert.equal(move.received, lease);
    assert.deepEqual(move.args.slice(2, 4), ["call", "move"]);
    assert.deepEqual(JSON.parse(move.args[4]), { unit: 2, x: 4, y: 6 });
    assert.equal((await call("checkpoint", { ...context, lease, request_id: "cp" })).received, lease);
    const close = await call("close_game", { ...context, lease, status: "paused", request_id: "close" });
    assert.deepEqual(close.args, ["close", "--status", "paused", "--expected-id", "match", "--expected-instance", context.instance_id, "--expected-turn", "7"]);
    assert.equal(close.received, lease);
    const resume = await call("resume_game", { lease, id: "match", request_id: "resume" });
    assert.deepEqual(resume.args, ["resume", path.join(dir, "match")]);
    assert.equal(resume.received, lease);
    assert.equal((await call("release", { lease })).ok, true);
  } finally {
    await client.close();
    await dash.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a lost reply can be checked from a new MCP transport, and timeouts require fresh inspection after takeover", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "civ2-mcp-recovery-"));
  const script = path.join(dir, "fake.mjs");
  const mode = path.join(dir, "mode");
  await writeFile(mode, "live");
  await writeFile(script, `import { readFileSync } from "node:fs";
const args = process.argv.slice(2);
const mode = readFileSync(${JSON.stringify(mode)}, "utf8");
function run() {
  if (args[0] === "tools") return { ok: true, tools: ${JSON.stringify(fixture)} };
  if (args[0] === "status") {
    if (args[1] !== "--recovery") return { ok: false, error: "usage" };
    if (mode === "changed") return { ok: false, error: "wrong_game" };
    if (mode === "none" || mode === "unlocked") return { ok: true, active: false, session: null,
      game: { running: mode === "unlocked", in_game: false, process_exited: mode === "none" } };
    const offline = mode === "down" || mode === "exited";
    return { ok: true, active: true, session: { id: "match", instance_id: "a".repeat(32), game_pid: 100, turn: 7, identity: { leader: "JS" } },
      game: { running: !offline, in_game: !offline && mode !== "menu", process_exited: mode === "exited" },
      recent_turns: ["secret"] };
  }
  if (args[3] === "state") return { ok: true, game_pid: 100, dialog_id: "dlg1", in_game: true, turn: mode === "older" ? 6 : 8, year: -3600,
    civ: { leader: mode === "other" ? "Other" : "JS" }, cities: [], units: [], tiles: ["secret"],
    lease: "secret", dialog: { title: "choose" } };
  if (args[3] === "dialog") return { ok: true, in_game: false, game_pid: 100, dialog_id: "dlg2", lease: "secret", dialog: { title: "setup" } };
  if (args[0] === "recover-exited") return { ok: true, id: "match", instance_id: "a".repeat(32), unlocked: true };
  if (args[3] === "move" || args[0] === "new" || args[0] === "close" || (args[0] === "checkpoint" && mode === "down"))
    return { ok: false, error: "timeout", reason: "secret" };
  return { ok: true };
}
console.log(JSON.stringify(run()));
`);
  const dash = await startDashboard(options("127.0.0.1", "", script, dir));
  const first = new Client({ name: "sender", version: "1" });
  const second = new Client({ name: "reader", version: "1" });
  async function call(name: string, args: Record<string, unknown> = {}, client = second) {
    const result = await client.callTool({ name, arguments: args });
    return JSON.parse((result.content as { text: string }[])[0].text);
  }
  try {
    await first.connect(new StreamableHTTPClientTransport(new URL("/mcp", dash.url)));
    const { lease } = await call("claim", { client: "player" }, first);
    const write = {...context, lease, request_id:"cp-1"};
    assert.equal((await call("checkpoint", write, first)).ok,true);
    await first.close();
    await second.connect(new StreamableHTTPClientTransport(new URL("/mcp", dash.url)));
    assert.equal((await call("read_game", { request_id: "?" })).error, "usage");
    const move = { ...context, lease, unit: 2, x: 4, y: 6, request_id: "move-2" };
    assert.equal((await call("move", move)).error, "timeout");
    const view = await call("read_game", { request_id: "cp-1" });
    assert.equal(view.requested_write.status, "completed");
    assert.equal(view.requested_write.ok, true);
    assert.equal(view.last_write.status, "unknown");
    assert.equal(view.last_write.ok, null);
    assert.equal(view.recovery_required, true);
    assert.equal(JSON.stringify(view).includes(lease), false);
    assert.equal(JSON.stringify(view).includes("secret"), false);
    assert.equal((await call("move", move)).error, "duplicate_request");
    assert.equal((await call("checkpoint", { ...context, lease, request_id: "cp" })).error, "recovery_required");
    const page = await play(dash.url, "", { op: "takeover", revision: view.revision });
    assert.equal(page.ok, true);
    assert.equal((await call("checkpoint", write)).error, "illegal");
    assert.equal((await call("recover_game", { lease, id: "match" })).error, "illegal");
    const cookie = "civ2agent_lease=" + page.lease;
    assert.equal((await play(dash.url, cookie, { op: "act", tool: "checkpoint" })).ok, false);
    assert.equal((await play(dash.url, cookie, { op: "release" })).ok, true);
    const { lease: next } = await call("claim", { client: "player" });
    assert.notEqual(lease, next);
    assert.equal((await call("recover_game", { lease, id: "match" })).error, "illegal");
    const recover = { lease: next, id: "match", instance_id: context.instance_id };
    assert.equal((await call("recover_game", { ...recover, id: "other" })).error, "wrong_game");
    assert.equal((await call("recover_game", { ...recover, turn: 7 })).error, "wrong_game");
    for (const scenario of ["other", "older", "down", "changed"]) {
      await writeFile(mode, scenario);
      assert.equal((await call("recover_game", recover)).ok, false);
      assert.equal((await call("read_game")).recovery_required, true);
    }
    await writeFile(mode, "live");
    const result = await call("recover_game", { ...recover, turn: 8 });
    assert.equal(result.ok, true);
    assert.equal(result.recovery_required, false);
    assert.equal(result.state.civ.leader, "JS");
    assert.equal(result.dialog.title, "choose");
    assert.equal(result.last_write.status, "unknown");
    assert.equal(JSON.stringify(result).includes("secret"), false);
    assert.equal((await call("move", { ...move, lease: next })).error, "duplicate_request");
    assert.equal((await call("checkpoint", { ...context, turn: 8, lease: next, request_id: "cp2" })).ok, true);
    assert.equal((await call("checkpoint", { ...write, lease: next })).error, "duplicate_request");
    for (const command of ["checkpoint"]) {
      await writeFile(mode, "down");
      assert.equal((await call(command, { ...context, turn: 8, lease: next, request_id: command })).error, "timeout");
      assert.equal((await call("recover_game", recover)).error, "not_connected");
      assert.equal((await call("read_game")).recovery_required, true);
      await writeFile(mode, "exited");
      assert.equal((await call("recover_game", { ...recover, turn: 8 })).ok, false);
      const exited = await call("recover_game", recover);
      assert.equal(exited.active, true);
      assert.equal(exited.running, false);
      assert.equal(exited.last_write.command, command);
      assert.equal(exited.last_write.status, "unknown");
      assert.equal(exited.recovery_required, true);
      assert.equal((await call("recover_exited", { ...recover, request_id: "cleanup" })).ok, true);
    }
    await writeFile(mode, "menu");
    const menu = await call("recover_game", recover);
    assert.equal(menu.dialog.title, "setup");
    assert.equal(menu.state, null);
    assert.equal(JSON.stringify(menu).includes("secret"), false);
    assert.equal((await call("close_game", { ...context, turn: 8, lease: next, request_id: "close" })).error, "timeout");
    await writeFile(mode, "unlocked");
    assert.equal((await call("recover_game", { lease: next, id: "" })).error, "not_connected");
    assert.equal((await call("read_game")).recovery_required, true);
    await writeFile(mode, "none");
    assert.equal((await call("recover_game", recover)).error, "wrong_game");
    assert.equal((await call("recover_game", { lease: next, id: "" })).active, false);
    assert.equal((await call("read_game")).recovery_required, true);
  } finally {
    await first.close();
    await second.close();
    await dash.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a page needs its original lease to release or renew without takeover", async () => {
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
    assert.equal(released.ok, false);
    const denied = await play(dash.url, "", { op: "claim", client: "local-gateway" });
    assert.equal(denied.ok, false);
    assert.equal(denied.lease, undefined);
    const cookie = `civ2agent_lease=${first.lease}`;
    const again = await play(dash.url, cookie, { op: "claim", client: "local-gateway" });
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.equal(again.lease, first.lease);
    assert.equal((await play(dash.url, cookie, { op: "release" })).ok, true);
  } finally {
    await dash.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("an idle lease cannot be claimed by another page even while disconnected", async () => {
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
    assert.equal(second.ok, false);
    assert.equal(second.lease, undefined);
    assert.equal((await play(dash.url, "", { op: "takeover" })).ok, false);
    assert.equal((await play(dash.url, "", { op: "release", lease: first.lease })).ok, true);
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
    const acted = await play(locked.url, pageCookie, { ...context, request_id: "page-1", op: "act", lease: claimed.lease, tool: "end-turn", args: {} });
    assert.equal(acted.ok, true, JSON.stringify(acted));
  } finally {
    await locked.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("the page cannot run or stop an agent even when it holds a lease", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "civ2-manual-"));
  const script = path.join(dir, "fake.mjs");
  await writeFile(script, 'console.log(JSON.stringify({ ok: true, tools: [] }));');
  const dash = await startDashboard(options("127.0.0.1", "", script, dir));
  try {
    const { lease } = await play(dash.url, "", { op: "claim" });
    assert.equal(typeof lease, "string");
    for (const body of [
      { op: "run", request: "开局" }, { op: "run", resume: "game" }, { op: "stop" },
      { op: "act", tool: "start_game" }, { op: "act", tool: "resume_game" }, { op: "act", tool: "close_game" },
    ]) {
      const response = await fetch(`${dash.url}/play`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...body, lease }),
      });
      assert.equal(response.status, 400);
      assert.equal((await response.json()).ok, false);
    }
    assert.equal((await play(dash.url, "", { op: "release", lease })).ok, true);
  } finally {
    await dash.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("GET /record only exposes game data, and removed library endpoints stay closed", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "civ2-record-http-"));
  const script = path.join(dir, "fake.mjs");
  await writeFile(script, `const args = process.argv.slice(2);
if (args[0] === "tools") console.log(JSON.stringify({ ok: true, tools: [] }));
else console.log(JSON.stringify({ ok: true }));
`);
  const id = "kept";
  await mkdir(path.join(dir,id,"executions"),{recursive:true});
  await writeFile(path.join(dir,id,"executions","head.json"),JSON.stringify({seq:0,hash:""}));
  await writeFile(path.join(dir, id, "session.json"), JSON.stringify({ id, title: "样例", turn_records:2,lifecycle:1,record_mode:"managed" }));
  const dash = await startDashboard(options("127.0.0.1", "", script, dir));
  try {
    const allowed = await fetch(`${dash.url}/record?id=${id}&part=index`);
    assert.equal(allowed.status, 200);
    assert.equal((await allowed.json()).title, "样例");
    for(const part of ["rule","strategy","notes","brief","runs"]) {
      assert.equal((await fetch(dash.url+"/record?id="+id+"&part="+part)).status,400);
    }
    for(const kind of ["rules","guides"]) {
      const post = await fetch(dash.url+"/library",{method:"POST",headers:{"content-type":"application/json"},
        body:JSON.stringify({op:"list",kind})});
      assert.equal(post.status,400);
    }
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
    assert.equal(rule.status, 404);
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
    playTools: fixture, readSnapshot: () => ({}) as never, onActivity: () => {},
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
    skipLeaseSync: true, host, port: 0, token, python: process.execPath, ctl: script, session: script,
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

test("restart needs a fresh read of the independently running process under the same lock", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "civ2-restart-"));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const script = path.join(dir,"live.mjs"), file = path.join(dir,".active");
  const id="sample", instance_id="a".repeat(32);
  const lock={id,instance_id,dir:path.join(dir,id)};
  const run = await startDashboard(options("127.0.0.1","",script,dir));
  let stopped=false;
  t.after(async()=>{ if(!stopped) await run.close(); });
  await writeFile(file,"bad");
  assert.equal(await run.requestShutdown(),false);
  await writeFile(file,JSON.stringify(lock));
  const session={id,instance_id,status:"active",game_pid:123};
  const game={running:true,in_game:true,game_pid:123,process_independent:true};
  const live={ok:true,active:true,session,game};
  for (const row of [{...live,active:false},{...live,session:{...session,instance_id:"other"}},
      ...[{running:false},{in_game:false},{game_pid:124},{process_independent:undefined},
        {process_independent:false},{process_independent:1}].map(change=>({...live,game:{...game,...change}}))]) {
    await writeFile(script,"console.log(JSON.stringify("+JSON.stringify(row)+"))");
    assert.equal(await run.requestShutdown(),false);
  }
  await writeFile(script,"console.log(JSON.stringify("+JSON.stringify(live)+"))");
  stopped=await run.requestShutdown();
  assert.equal(stopped,true);
});

test("only a verified labor refusal can clear a failed city visit", async () => {
  const args={city:2,x:130,y:90,assignment:"entertain",turn:89};
  const attempt={...args,v:2,game_pid:123,input:"none",stage:"ready",closed:true};
  const safe={ok:false,raw_ok:false,raw_error:"game_fault",error:"labor_blocked",effect:"blocked",game_pid:123,
    action_path:"game_resources",labor_attempt:attempt,labor_verified:true,turn_before:89,turn_after:89,dispatched:false,action_applied:false,
    turn_advanced:false,acknowledgement:false,requires_response:false,dialog_id:null,dialog:null,city_window:null,
    tax_window:null,pending_action:null};
  for(const patch of [{},{labor_verified:false},{dialog_id:"123-1"},{turn_after:90},{error:"game_fault"},
    {labor_attempt:{...attempt,input:"down"}},{labor_attempt:{...attempt,city:1}}]) {
    const gate=new Gate(60_000,()=>0);
    const lease=String(gate.claim("labor","mcp").lease);
    const result=await runMutation(gate,"labor",lease,"mcp",async()=>({...safe,...patch}),undefined,"test-labor",args);
    const blocked=Object.keys(patch).length===0;
    assert.equal(result.effect,blocked?"blocked":"unknown");
    assert.equal(gate.writeStatus().recovery_required,!blocked);
  }
});
