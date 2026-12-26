import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { type DashboardOptions, startDashboard } from "../src/server.js";
import { PlayerLifecycle } from "../src/player-lifecycle.js";
import { Gate, runMutation } from "../src/gate.js";
import { EMPTY } from "../src/game.js";
import type { CliResult } from "../src/cli.js";
import { fakePipe } from "./fake-pipe.js";

const access = "test-player";
const admin = "test-admin";
const privateValue = "PRIVATE_SAMPLE";
const instance_id = "a".repeat(32);
const id = "match";
const base = { id, instance_id, game_pid: 555, status: "active", turn: 3, year: -3900, player_view: 1, turn_records: 2, record_mode: "generic", lifecycle: 1, title: "test", created: "today" };
const opts = (dir: string): DashboardOptions => ({
  host: "127.0.0.1", port: 0, token: admin,
  gamesDir: dir, webDir: dir, idleMs: 60000, skipLeaseSync: true,
  python: process.execPath, ctl: path.join(dir, "fake.cjs"), session: path.join(dir, "fake.cjs"),
  pipe: "\\\\.\\pipe\\absent-civ2-player-test",
});

async function connect(url: string, token: string) {
  const client = new Client({ name: "probe", version: "1" });
  const transport = new StreamableHTTPClientTransport(new URL("/mcp", url),
    { requestInit: { headers: { authorization: "Bearer " + token } } });
  await client.connect(transport);
  const call = async (name: string, args: CliResult = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as { text: string }[])[0].text;
    if (token === access) assert.doesNotMatch(text, /PRIVATE_SAMPLE/);
    return JSON.parse(text);
  };
  return { client, transport, call };
}

test("player sessions are role-bound, cannot download saves, cannot inherit an admin cookie", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "civ-role-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const options = opts(dir);
  await writeFile(options.ctl, 'console.log(JSON.stringify({ok:true,tools:[{ name:"events", kind:"observe", description:"events", input_schema:{} }]}))');
  const server = await startDashboard(options);
  t.after(() => server.close());
  const owner = await connect(server.url, admin);
  assert.equal((await fetch(server.url + "/mcp", {
    method: "HEAD", headers: { authorization: "Bearer " + access },
  })).status, 401);
  const token_sha256 = createHash("sha256").update(access).digest("hex");
  const grant = {op: "grant", task_id: id, token_sha256};
  assert.equal((await owner.call("lifecycle_control", {...grant, request_id: randomUUID()})).ok, false);
  assert.equal((await owner.call("lifecycle_control", {...grant, request_id: randomUUID(), record_mode:"generic"})).granted, true);
  const player = await connect(server.url, access);
  try {
    for (const [token, role] of [[access, "player"], [admin, "admin"], ["invalid", null]] as const) {
      const check = await fetch(server.url + "/mcp", {
        method: "HEAD", headers: { authorization: "Bearer " + token },
      });
      assert.equal(check.status, role ? 204 : 401);
      assert.equal(check.headers.get("x-civ2-access"), role);
    }
    const info = await player.call("server_info");
    assert.equal(info.access, "player");
    assert.equal(info.player_view, 1);
    assert.deepEqual((await player.client.listTools()).tools.map(item => item.name).sort(), info.tools.sort());
    const all = (await owner.call("server_info")).tools;
    assert.ok(info.tools.includes("settle_checkpoint"));
    assert.ok(!all.includes("settle_checkpoint"));
    for (const name of ["lifecycle_control", "import_save", "pack_game", "events", "recover_exited", "checkpoint"]) {
      assert.ok(all.includes(name));
      assert.ok(!info.tools.includes(name));
      assert.equal((await player.client.callTool({ name, arguments: {} })).isError, true);
    }
    for (const [token, sid] of [[access, owner.transport.sessionId], [admin, player.transport.sessionId]]) {
      assert.ok(sid);
      const req = await fetch(server.url + "/mcp", {
        method: "DELETE", headers: { "mcp-session-id": sid, authorization: "Bearer " + token },
      });
      assert.equal(req.status, 404);
    }
    for (const endpoint of ["/pack/match", "/pack/match?mode=review", "/record?id=g", "/events", "/games", "/library", "/play"]) {
      const req = await fetch(server.url + endpoint, {
        method: endpoint === "/library" ? "POST" : "GET",
        headers: { authorization: "Bearer " + access, cookie: "civ2agent=" + admin },
      });
      assert.equal(req.status, 403, endpoint);
    }
    assert.equal((await fetch(server.url + "/login?token=" + access)).status, 401);
    assert.equal((await fetch(server.url + "/tools", { headers: { authorization: "Bearer " + admin } })).status, 200);
    assert.equal((await player.call("list_games")).games.length, 0);
    assert.equal((await player.call("game_status")).error, "illegal");
    assert.equal(info.lease_timing, 1);
    assert.equal(info.turn_progress, 1);
    assert.equal(info.turn_controls, 1);
    assert.ok((info.tools as string[]).includes("confirm_turn"));
    assert.equal((await player.call("read_game")).lease_remaining_ms, undefined);
    const lease = (await player.call("claim", { client: "first" })).lease;
    const timing = await player.call("read_game");
    assert.ok(timing.lease_remaining_ms > 0 && timing.lease_remaining_ms <= options.idleMs);
    assert.ok(Number.isSafeInteger(timing.grant_remaining_ms) && timing.grant_remaining_ms > 0);
    assert.equal(timing.lease, undefined);
    assert.equal((await player.call("resume_game", { id, lease, request_id: "r1" })).error, "forbidden");
    assert.equal((await player.call("list_saves", { id })).error, "forbidden");
    await player.call("release", { lease });
    const adminLease = (await owner.call("claim", { client: "owner" })).lease;
    assert.equal((await player.call("read_game")).lease_remaining_ms, undefined);
    assert.equal((await player.call("release", { lease: adminLease })).error, "forbidden");
    assert.equal((await owner.call("release", { lease: adminLease })).ok, true);
  } finally {
    await owner.client.close();
    await player.client.close();
  }
});

test("admin grants need no static player token and cannot share transports across generations", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "civ-segment-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const options = opts(dir);
  await writeFile(options.ctl, 'console.log(JSON.stringify({ok:true,tools:[{ name:"events", kind:"observe", description:"events", input_schema:{} }]}))');
  const server = await startDashboard(options);
  t.after(() => server.close());
  const owner = await connect(server.url, admin);
  const control = (op: string, token?: string) => owner.call("lifecycle_control", {
    op, task_id: "match", request_id: randomUUID(),
    ...(token && { record_mode:"generic", token_sha256: createHash("sha256").update(token).digest("hex") }),
  });
  const head = async (token: string) => fetch(server.url + "/mcp", {
    method: "HEAD", headers: { authorization: "Bearer " + token },
  });
  assert.equal((await control("status")).status, "absent");
  assert.equal((await control("grant", admin)).ok, false);
  const [one, two] = [randomUUID(), randomUUID()];
  assert.equal((await control("grant", one)).granted, true);
  assert.equal((await head(one)).headers.get("x-civ2-access"), "player");
  const first = await connect(server.url, one);
  const sid = first.transport.sessionId!;
  try {
    assert.equal((await first.call("server_info")).tools.includes("lifecycle_control"), false);
    assert.equal((await control("revoke")).granted, false);
    assert.equal((await head(one)).status, 401);
    assert.equal((await control("grant", one)).ok, false);
    assert.equal((await control("grant", two)).granted, true);
    assert.equal((await head(two)).status, 204);
    const oldConnection = await fetch(server.url + "/mcp", {
      method: "DELETE", headers: { authorization: "Bearer " + two, "mcp-session-id": sid },
    });
    assert.equal(oldConnection.status, 404);
    for (const token of [one, two, randomUUID()]) {
      const page = await fetch(server.url + "/tools", {
        headers: { authorization: "Bearer " + token, cookie: "civ2agent=" + admin },
      });
      assert.equal(page.status, 403);
    }
    assert.doesNotMatch(await readFile(path.join(dir, ".player-lifecycle.json"), "utf8"), new RegExp(one + "|" + two));
  } finally {
    await owner.client.close();
    await first.client.close();
  }
});

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), "civ-player-"));
  const dir = path.join(root, id);
  await mkdir(path.join(dir,"executions"),{recursive:true});
  await writeFile(path.join(dir,"executions","head.json"),JSON.stringify({seq:0,hash:""}));
  const active = path.join(root, ".active");
  const session = path.join(dir, "session.json");
  async function setActive(overrides: CliResult = {}) {
    const props = { ...base, ...overrides };
    await writeFile(active, JSON.stringify({ dir, ...props }));
    await writeFile(session, JSON.stringify(props));
  }
  const gate = new Gate(60000);
  const lifecycle = new PlayerLifecycle({ ...opts(root), gate, playTools: [], readSnapshot: () => EMPTY, onActivity() {} }, admin);
  lifecycle.control({op:"grant", task_id:id, request_id:randomUUID(), record_mode:"generic",
    token_sha256:createHash("sha256").update(access).digest("hex")});
  const player = lifecycle.authenticate(access)!;
  const start = async (overrides: CliResult = {}): Promise<CliResult> => {
    const claim = await player.call("claim", {client:"player"}, async () => gate.claim("player", "mcp"));
    const result = await player.call("start_game", { spec: {}, lease: claim.lease, request_id: "start" }, async () => {
      await setActive();
      return { ok: true, ...base, dir: privateValue, backup: privateValue, ...overrides };
    });
    if (result.ok) await player.call("state", {}, async () =>
      ({...base, ok:true, in_game:true, civ:{}, cities:[], units:[], tiles:[]}));
    return {...result, lease:claim.lease};
  };
  return { root, player, setActive, start, session, active, gate };
}

const ok = async () => ({ ok: true });
const no = async () => { assert.fail("unauthorized invocation"); };

test("only a verified live instance enables reads, including across clients and handoff", async t => {
  const f = await fixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));
  const invoke = f.player.call.bind(f.player);
  const started = await f.start();
  assert.equal(started.ok, true);
  assert.doesNotMatch(JSON.stringify(started), /PRIVATE_SAMPLE/);
  assert.equal((await invoke("start_game", {}, no)).ok, false);
  assert.equal((await invoke("list_games", {}, no)).games instanceof Array, true);
  for (const name of ["list_saves", "game_status", "read_record", "write_notes", "resume_game", "recover_game"])
    assert.equal((await invoke(name, { id: "another" }, no)).ok, false);
  assert.equal((await invoke("respond", { id, file: "save" }, no)).ok, false);
  assert.equal((await invoke("write_strategy", { id, turn: 4 }, no)).ok, false);
  assert.equal((await invoke("read_record", { id, part: "snapshot", turn: 3 }, no)).ok, false);
  const summary = await invoke("game_status", {}, async () => ({
    ok: true, active: true, dir: privateValue,
    session: { ...base, save_layout: { map: privateValue }, save_receipts: [{ bytes: privateValue }] },
    game: { running: true, in_game: true, dialog_open: false, hash: privateValue },
    recent_turns: [{ turn: 55, text: privateValue }],
  }));
  assert.equal((summary.session as CliResult).turn, 3);
  assert.doesNotMatch(JSON.stringify(summary), /PRIVATE_SAMPLE/);
  assert.deepEqual((await invoke("list_saves", { id }, async () => ({ ok: true,
    saves: ["T0003.SAV", "T0004.SAV", "start.SAV", "import.SAV", privateValue] }))).saves, ["T0003.SAV"]);
  for (const name of ["get_context","read_record","write_notes","write_strategy"]) {
    assert.equal((await invoke(name, {id}, no)).ok, false);
  }
  assert.equal((await invoke("game_status", {}, async () => ({ ok: true, active: true,
    session: { ...base, turn: 4 } }))).ok, false);
  await f.setActive({ instance_id: "b".repeat(32) });
  assert.equal((await invoke("state", {}, no)).ok, false);
});

test("legacy, stale, swapped and nested data fail closed at player boundary", async t => {
  const f = await fixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));
  const invoke = f.player.call.bind(f.player);
  await f.start();
  const state = { ...base, ok: true, in_game: true, active_unit: 776, unknown: privateValue, lease: privateValue,
    units: [{ index: 776, id: 957, name: "unit", hp_lost: 1, other: privateValue }],
    cities: [{ index: 194, id: 615, name: "capital", x: 1, y: 3, food: -6, other: privateValue }],
    foreign_units: [{ name: "visible", home: privateValue, orders: privateValue }],
    civ: { gold: 7, research_cost: privateValue, terrain: privateValue },
    dialog: { title: "title", options: [{ text: "visible", private: privateValue }], internal: privateValue } };
  for (const override of [{ player_view: undefined }, { game_pid: 999 }, { turn: 2 }])
    assert.equal((await invoke("state", {}, async () => ({ ...state, ...override }))).ok, false);
  const board = await invoke("state", {}, async () => state);
  const unit = (board.units as CliResult[])[0].index;
  assert.equal(board.active_unit, unit);
  assert.notEqual(unit, 776);
  assert.doesNotMatch(JSON.stringify(board), /PRIVATE_SAMPLE/);
  const recovered = await invoke("recover_game", { id, instance_id }, async () => ({ ok: true, ...base, state }));
  assert.equal((recovered.state as CliResult).active_unit, unit);
  assert.doesNotMatch(JSON.stringify(recovered), /PRIVATE_SAMPLE/);
  const input = { unit, instance_id, id, turn: 3, request_id:"order" };
  assert.equal((await invoke("order", { ...input, unit: 776 }, no)).dispatched, false);
  let dispatched;
  const receipt = await invoke("order", input, async args => {
    dispatched = args.unit;
    return { ok: false, error: "illegal", reason: privateValue, effect: "blocked", dispatched: false,
      checkpoint: { latest_save: privateValue, raw: privateValue }, files: { hash: privateValue } };
  });
  assert.equal(dispatched, 776);
  assert.doesNotMatch(JSON.stringify(receipt), /PRIVATE_SAMPLE/);
  assert.equal((await invoke("state", {}, async () => {
    await f.setActive({ game_pid: 222 });
    return state;
  })).ok, false);
});

test("a missing capability at start or a changed paused game cannot unlock reads", async t => {
  const older = await fixture(), f = await fixture();
  for (const item of [older, f]) t.after(() => rm(item.root, { recursive: true, force: true }));
  assert.equal((await older.start({ player_view: undefined })).ok, false);
  assert.equal((await older.player.call("state", {}, no)).ok, false);
  const invoke = f.player.call.bind(f.player);
  await f.start();
  const latest_save = "T0003.SAV";
  const paused = { ...base, latest_save, status: "paused" };
  const close = await invoke("close_game", { id, instance_id, turn: 3, request_id:"close" }, async () => {
    await rm(f.active);
    await writeFile(f.session, JSON.stringify(paused));
    return { ...paused, ok: true, exited: true, restored: true, unlocked: true, files: { total: 1, checked: 1,
      verified: true, path: privateValue }, extra: privateValue };
  });
  assert.equal(close.latest_save, latest_save);
  assert.doesNotMatch(JSON.stringify(close), /PRIVATE_SAMPLE/);
  assert.equal((await invoke("game_status", {}, no)).error, "illegal");
  await writeFile(f.session, JSON.stringify({ ...paused, turn: 1 }));
  assert.equal((await invoke("resume_game", { id, request_id:"resume" }, no)).ok, false);
  await writeFile(f.session, JSON.stringify(paused));
  const resumed = await invoke("resume_game", { id, request_id:"resume" }, async () => {
    const instance_id = "b".repeat(32);
    await f.setActive({ instance_id });
    return { ok: true, ...base, instance_id, attached: false, pause_verified:true, loaded: "D:\\PRIVATE_SAMPLE\\T0003.SAV" };
  });
  assert.equal(resumed.loaded, latest_save);
  assert.doesNotMatch(JSON.stringify(resumed), /PRIVATE_SAMPLE/);
  assert.equal(JSON.parse(await readFile(f.session, "utf8")).instance_id, resumed.instance_id);
});

test("manual desktop hides same-process boards until the trusted recheck completes", async t => {
  const f = await fixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));
  const invoke = f.player.call.bind(f.player), gate = f.gate;
  const {lease} = await f.start();
  await invoke("release", {lease}, async () => gate.release(String(lease), "mcp"));
  const state = { ...base, ok: true, in_game: true, civ: { leader: privateValue } };
  let calls = 0;
  const run = async () => { calls++; return state; };
  for (const phase of ["freezing", "foreground", "checking", "review", "blocked", "recheck"] as const) {
    gate.desktopState({ phase, reason: privateValue });
    for (const name of ["state", "status", "dialog", "game_status",
      "list_games", "list_saves", "end-turn", "close_game"]) {
      const result = await invoke(name, { id, instance_id }, run);
      assert.equal(result.error, "desktop_paused");
      assert.doesNotMatch(JSON.stringify(result), /PRIVATE_SAMPLE/);
    }
    const {grant_remaining_ms, expires_at, stopping, protect, rotating, turn_limit, action_turn_limit, turn_limit_reached, ...info} =
      await invoke("read_game", { request_id: "other" }, run);
    assert.ok(typeof grant_remaining_ms === "number" && Number.isSafeInteger(grant_remaining_ms) && grant_remaining_ms > 0);
    assert.deepEqual(info,
      { ok: true, busy: true, desktop_paused: true, desktop: { phase }, recovery_required: true });
  }
  assert.equal(calls, 0);
  const inspection = async () => ({ ...base, ok: true, state });
  // A live board alone cannot prove the host has cleared a desktop pause.
  assert.equal((await invoke("recover_game", { id, instance_id }, inspection)).ok, false);
  gate.desktopState({ phase: "recheck", reason: privateValue }, async () => {
    gate.desktopState({ phase: "background", reason: "" });
  });
  const claim = await invoke("claim", { client: "next" }, async () => gate.claim("next", "mcp"));
  const input = { id, instance_id, turn: 3, lease: claim.lease };
  const live = await invoke("recover_game", input, async args =>
    runMutation(gate, "recover_game", String(claim.lease), "mcp", inspection, undefined, undefined, args));
  assert.equal(live.ok, true);
  assert.equal((await invoke("state", {}, run)).ok, true);
});

test("a read which overlaps a desktop transition or fails identity checks releases no game data", async t => {
  const f = await fixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));
  await f.start();
  const invoke = f.player.call.bind(f.player), gate = f.gate;
  const state = { ...base, ok: true, in_game: true, dialog: { title: privateValue } };
  const values = [
    await invoke("state", {}, async () => ({ ...state, desktop_paused: true })),
    await invoke("dialog", {}, async () => ({ ok: false, error: "modal_open", dialog: state.dialog })),
    await invoke("state", {}, async () => {
      gate.freeze(gate.epoch());
      gate.desktopState({ phase: "background", reason: "" });
      return state;
    }),
    await invoke("dialog", {}, async () => {
      gate.desktopState({ phase: "foreground", reason: "" });
      return state;
    }),
  ];
  for (const value of values) {
    assert.equal(value.ok, false);
    assert.doesNotMatch(JSON.stringify(value), /PRIVATE_SAMPLE/);
  }
});

test("a pre-admission refusal cannot advance the player or authorize a request lookup", async t => {
  const f = await fixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));
  const lease = String((await f.start()).lease);
  const invoke = f.player.call.bind(f.player), gate = f.gate;
  const mutation = (request: string, turn: number, op: () => Promise<CliResult>) =>
    invoke("end-turn", { id, instance_id, lease, request_id: request, turn }, async args =>
      runMutation(gate, "end-turn", lease, "mcp", op, undefined, request, args));
  await mutation("pending", 3, async () => ({ ok: false, error: "timeout" }));
  const denied = await mutation("unreserved", 90, no);
  assert.equal(denied.admitted, false);
  assert.equal(denied.error, "recovery_required");
  assert.equal(denied.turn, undefined);
  assert.equal((await invoke("recover_game", { id, instance_id, lease, resolve_request_id: "unreserved" }, ok)).error,
    "forbidden");
  await invoke("recover_game", { id, instance_id }, async () => ({ ok: true, ...base, turn: 99,
    state: { ...base, turn: 99, player_view: undefined } }));
  await invoke("order", { id, instance_id }, async () => ({ ok: false, ...base, turn_after: 99, error: "illegal" }));
  assert.deepEqual((await invoke("list_saves", { id }, async () => ({ ok: true,
    saves: ["T0003.SAV", "T0004.SAV", "T0090.SAV"] }))).saves, ["T0003.SAV"]);
  assert.equal((await invoke("state", {}, async () => ({ ...base, ok: true }))).ok, true);
});

test("foreign journal collisions are opaque while own receipts and idempotency survive live handoff", async t => {
  const f = await fixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));
  const invoke = f.player.call.bind(f.player), gate = f.gate;
  const adminLease = String(gate.claim("owner", "mcp").lease);
  const input = { id, instance_id, turn: 3, tax: 20, request_id: "owner-rates" };
  await runMutation(gate, "rates", adminLease, "mcp", ok, undefined, input.request_id, input);
  gate.release(adminLease, "mcp");
  let lease = String((await f.start()).lease);
  const claim = async (client: string) => String((await invoke("claim", { client },
    async () => gate.claim(client, "mcp"))).lease);
  const write = (request_id: string, tax: number) =>
    invoke("rates", { id, instance_id, lease, request_id, turn: 3, tax }, async args =>
      runMutation(gate, "rates", lease, "mcp", ok, undefined, request_id, args));
  const first = await write(input.request_id, 20);
  assert.equal(first.error, "forbidden");
  assert.deepEqual(await write(input.request_id, 30), first);
  assert.equal((await invoke("read_game", { request_id: input.request_id }, no)).requested_write, null);
  assert.equal((await write("player-rates", 20)).ok, true);
  assert.equal((await invoke("release", { lease }, async () => gate.release(lease, "mcp"))).ok, true);
  lease = await claim("two");
  const receipt = (await invoke("read_game", { request_id: "player-rates" }, no)).requested_write as CliResult;
  assert.equal(receipt.command, "rates");
  const board = {...base, ok:true, in_game:true, civ:{}, cities:[], units:[], tiles:[]};
  await invoke("recover_game",{id, instance_id, lease},async()=>({...base,ok:true,state:board}));
  await invoke("state",{},async()=>board);
  assert.equal((await write("player-rates", 20)).error, "duplicate_request");
  assert.equal((await write("player-rates", 30)).error, "request_conflict");
});

for (const mode of ["managed", "generic"]) test("v2 " + mode + " executes through the scoped MCP without private text", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "civ-v2-"));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const options = opts(dir);
  const fake = `
    const fs = require("node:fs"), path = require("node:path");
    const args = process.argv.slice(2), root = process.env.CIV2AGENT_GAMES_DIR;
    const out = v => console.log(JSON.stringify(v));
    const session = ${JSON.stringify({...base,turn_records:2, created:"today", title:"test", record_mode:mode})};
    const {id,instance_id}=session;
    if(args[0]==="tools")out({ok:true,tools:[
      {name:"state",kind:"observe",description:"state",input_schema:{}},
      {name:"move",kind:"act",description:"move",input_schema:{properties:{unit:{type:"integer"},direction:{type:"string"}},required:["unit","direction"]}},
      {name:"end-turn",kind:"act",description:"end",input_schema:{}}
    ]});
    else if(args[0]==="new"){
      if(args[args.indexOf("--record-mode")+1]!==session.record_mode) throw Error("wrong mode");
      const dir=path.join(root,id);
      fs.mkdirSync(path.join(dir,"executions"),{recursive:true});
      fs.writeFileSync(path.join(dir,"executions","head.json"),JSON.stringify({seq:0,hash:""}));
      fs.writeFileSync(path.join(dir,"session.json"),JSON.stringify(session));
      fs.writeFileSync(path.join(root,".active"),JSON.stringify({id,instance_id,dir}));
      out({...session,ok:true});
    }else if(args.includes("state"))
      out({...session,ok:true,in_game:true,civ:{name:"test"},cities:[],units:[{index:7,id:345}],tiles:[],active_unit:7});
    else if(args.includes("move")){
      const inp=JSON.parse(args.at(-1));
      fs.appendFileSync(path.join(root,"sent"),JSON.stringify({unit:inp.unit, digest:process.env.CIV2_ACTION_DIGEST})+"\\n");
      const outcome=session.record_mode==="managed"
        ? {effect:"partial",lost:true,arrived:false}
        : {effect:"applied",x:56,y:42,moves_left:0,arrived:true};
      out({...session,ok:true,raw_ok:true,raw_error:null,turn_before:3,turn_after:3,turn_advanced:false,
        dispatched:true,acknowledgement:false,action_applied:true,requires_response:false,record_seq:2,
        ...outcome,index:7,stack:"PRIVATE_SAMPLE",combat_detail:"PRIVATE_SAMPLE"});
    }else out({ok:true});
  `;
  await writeFile(options.ctl, fake);
  const host = await startDashboard(options);
  t.after(()=>host.close());
  const owner = await connect(host.url, admin);
  const token = randomUUID();
  const control=(op:string,args:CliResult={})=>owner.call("lifecycle_control",
    {op,task_id:"task",request_id:randomUUID(),...args});
  const grant=await control("grant",{token_sha256:createHash("sha256").update(token).digest("hex"),record_mode:mode});
  assert.equal(grant.record_mode,mode);
  const player=await connect(host.url,token);
  try {
    const info=await player.call("server_info");
    assert.equal(info.execution_records,2);
    assert.equal(info.record_mode,mode);
    const adminInfo = await owner.call("server_info");
    for (const view of [info,adminInfo]) {
      assert.equal(view.execution_records,2);
      assert.equal("turn_records" in view,false);
      for (const name of ["get_context","write_strategy","write_notes","list_rules","list_guides"])
        assert.equal(view.tools.includes(name),false);
    }
    const docs=await player.client.listTools();
    for(const name of ["list_guides","read_guide","list_rules","read_rule","write_strategy","rates","read_record","lifecycle_control"])
      assert.ok(!info.tools.includes(name));
    const move=docs.tools.find(t=>t.name==="move")!;
    assert.doesNotMatch(JSON.stringify(move.inputSchema),/plan_id|decision|step/);
    const {lease}=await player.call("claim",{client:"segment"});
    const start={request_id:"start",lease,title:"test",spec:{}};
    assert.equal((await player.client.callTool({name:"start_game",arguments:{...start,guide:"test"}})).isError,true);
    assert.equal((await player.call("start_game",start)).ok,true);
    const {active_unit:unit}=await player.call("state");
    assert.ok(typeof unit==="number" && unit !== 7);
    const request_id="req";
    const {generation}=grant;
    const parameters={unit,direction:"N"};
    const bind={id,instance_id,turn:base.turn};
    const action={...bind,...parameters,lease,request_id};
    const reg={...bind,generation,action:"move",action_request_id:request_id,parameters};
    const sent=path.join(dir,"sent");
    let digest;
    if(mode==="managed"){
      assert.equal((await player.call("move",action)).error,"registration_required");
      for(const changed of [{generation:0},{instance_id:"wrong"},{turn:1},{id:"foreign"},{task_id:"wrong"},
        {parameters:{...parameters,plan_id:"forbidden"}}])
        assert.equal((await control("register",{...reg,...changed})).ok,false);
      const ack=await control("register",reg);
      assert.equal(ack.registered,true,JSON.stringify(ack));
      assert.equal(ack.action_request_id,request_id);
      digest=ack.action_digest;
      assert.equal(digest,createHash("sha256").update(JSON.stringify(["mcp","move",
        {direction:"N",id,instance_id,turn:3,unit}])).digest("hex"));
      assert.equal((await control("register",reg)).error,"duplicate_request");
      assert.equal((await control("register",{...reg,action_request_id:"other"})).error,"registration_pending");
      assert.equal((await player.call("move",{...action,direction:"E"})).error,"registration_mismatch");
      assert.equal((await player.call("end-turn",{...bind,lease,request_id})).error,"registration_mismatch");
      await assert.rejects(readFile(sent));
    } else assert.equal((await control("register",reg)).error,"forbidden");
    const result=await player.call("move",action);
    assert.equal(result.dispatched,true,JSON.stringify(result));
    // Only a confirmed casualty has lost=true. Retain zero moves on arrival.
    const movement=mode==="managed" ? {effect:"partial",lost:true,arrived:false}
      : {effect:"applied",x:56,y:42,moves_left:0,arrived:true};
    for(const [key,value] of Object.entries({...movement,ok:true,raw_ok:true,raw_error:null,
        turn_before:3,turn_after:3,turn_advanced:false,acknowledgement:false,
        action_applied:true,requires_response:false}))assert.equal(result[key],value,key);
    for(const key of ["index","stack","combat_detail",...(mode==="managed"?["x","y","moves_left"]:["lost"])])
      assert.ok(!(key in result),key);
    assert.equal((await player.call("move",action)).error,"duplicate_request");
    assert.equal((await readFile(sent,"utf8")).trim(),JSON.stringify({unit:7,digest}));
    if(mode==="managed"){
      const status=await control("status",{action_request_id:request_id});
      assert.equal(status.action_digest,digest);
      assert.equal(status.consumed,true);
    }
    assert.equal((await control("revoke",{generation,id})).granted,false);
    assert.equal((await control("grant",{id,token_sha256:"a".repeat(64)})).error,"usage");
    assert.equal((await control("grant",{id,record_mode:mode==="managed"?"generic":"managed",token_sha256:"c".repeat(64)})).error,"wrong_record_mode");
  } finally {
    await owner.client.close();
    await player.client.close();
  }
});

for (const cleared of [false, true])
test("MCP registration rechecks the pipe and keeps the original receipt: " + (cleared ? "cleared" : "new page"), async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "civ-window-"));
  const session = { ...base, record_mode: "managed", saved_turn: 3, latest_save: "T0003.SAV" };
  const current = { ok: true, in_game: true, game_pid: base.game_pid, turn: 4, dialog_id: "555-3",
    dialog: { title: "technology", text: "", kind: "controls", via: "game", window: 72, options: [{index:0,text:"确定"}] }, city_window: null, tax_window: null,
    lease: { client: "segment" } };
  const latest = cleared ? { ...current, dialog: null, dialog_id: null } : current;
  const dll = await fakePipe(req => req.op === "menu" ? latest : { ok: req.op === "lease" });
  const options = { ...opts(dir), pipe: dll.name, skipLeaseSync: false };
  const observed = path.join(dir, "observed.json");
  await writeFile(options.ctl, `
    const fs = require("node:fs"), path = require("node:path");
    const args = process.argv.slice(2), root = process.env.CIV2AGENT_GAMES_DIR;
    const session = ${JSON.stringify(session)}, {id, instance_id, game_pid} = session;
    const dir = path.join(root, id), head = path.join(dir, "executions", "head.json");
    const write = (file, data) => fs.writeFileSync(file, JSON.stringify(data));
    const out = v => console.log(JSON.stringify({ok:true,...v}));
    if(args[0] === "tools") out({tools:[
      {name:"state",kind:"observe",description:"state",input_schema:{}},
      {name:"dialog",kind:"observe",description:"dialog",input_schema:{}},
      {name:"end-turn",kind:"act",description:"end",input_schema:{}},
      {name:"respond",kind:"act",description:"answer",input_schema:{properties:{text:{type:"string"}}}}
    ]});
    else if(args[0] === "new") {
      fs.mkdirSync(path.dirname(head),{recursive:true});
      write(head,{seq:0,hash:""});
      write(path.join(dir,"session.json"),session);
      write(path.join(root,".active"),{id,instance_id,dir});
      out(session);
    } else if(args.includes("state")) out({...session,in_game:true,civ:{name:"test"},cities:[],units:[],tiles:[]});
    else if(args.includes("dialog")) out(JSON.parse(fs.readFileSync(path.join(root,"observed.json"))));
    else if(args.includes("end-turn")) {
      write(head,{seq:142,hash:"1".repeat(64)});
      out({game_pid,turn_before:3,turn_after:4,turn_advanced:true,action_applied:true,effect:"applied",
        dispatched:true,acknowledgement:false,requires_response:true,dialog_id:"555-1",record_seq:142,
        checkpoint:{ok:false,pending:true,verified:false,turn:4,error:"modal_open"}});
    } else if(args[0] === "checkpoint") {
      if (args.slice(-4).join(" ") !== ["--settle-pending","555","142","1".repeat(64)].join(" "))
        throw Error("wrong checkpoint proof");
      write(path.join(dir,"session.json"),{...session,turn:4,saved_turn:4,saved_seq:142,
        saved_hash:"1".repeat(64),latest_save:"T0004.SAV"});
      out({game_pid,turn:4,verified:true,id,instance_id,latest_save:"T0004.SAV"});
    } else if(args.includes("respond")) {
      if(JSON.parse(args.at(-1)).dialog_id !== "555-3") throw Error("wrong window sent");
      write(head,{seq:144,hash:"2".repeat(64)});
      write(path.join(dir,"session.json"),{...session,turn:4,saved_turn:4,latest_save:"T0004.SAV"});
      out({game_pid,turn_before:4,turn_after:4,dispatched:true,action_applied:true,requires_response:false,
        checkpoint:{ok:true,verified:true,turn:4},record_seq:144});
    }
  `);
  const host = await startDashboard(options);
  t.after(async () => { await host.close(); await dll.close(); await rm(dir, { recursive: true, force: true }); });
  const owner = await connect(host.url, admin);
  const control = (op: string, args: CliResult = {}) => owner.call("lifecycle_control",
    { op, task_id: "task", request_id: randomUUID(), ...args });
  const grant = await control("grant", { token_sha256: createHash("sha256").update(access).digest("hex"),
    record_mode: "managed" });
  const player = await connect(host.url, access);
  try {
    const { lease } = await player.call("claim", { client: "segment" });
    await player.call("start_game", { request_id: "start", lease, title: "test", spec: {} });
    assert.equal((await player.call("state")).ok, true);
    const binding = { id, instance_id, generation: grant.generation };
    assert.equal((await control("register", { ...binding, turn: 3, action: "end-turn",
      action_request_id: "advance", parameters: {} })).registered, true);
    const first = await player.call("end-turn", { id, instance_id, turn: 3, request_id: "advance", lease });
    assert.equal(first.dialog_id, "555-1");
    const register = (action_request_id: string, dialog_id: string) =>
      control("register", { ...binding, turn: 4, action: "respond", action_request_id,
        parameters: { dialog_id, text: "确定" } });
    await writeFile(observed, JSON.stringify({ ...current, dialog_id: "555-2" }));
    const firstRead = await player.call("dialog");
    assert.deepEqual(firstRead.window_actions, ["respond"]);
    assert.equal(firstRead.checkpoint_pending, true);
    const stale = await register("old", firstRead.dialog_id);
    assert.equal(stale.error, "stale_dialog", JSON.stringify(stale));
    assert.equal(stale.registered, false);
    assert.equal(stale.dispatched, false);
    assert.equal(stale.action_request_id, "old");
    assert.equal(stale.grant_request_id, grant.grant_request_id);
    assert.equal(stale.game_pid, base.game_pid);
    assert.equal(stale.held_by_task, true);
    await writeFile(observed, JSON.stringify(latest));
    const dialog = await player.call("dialog");
    assert.equal(dialog.checkpoint_pending, true);
    if (cleared) {
      assert.deepEqual(dialog.window_actions, []);
      const args = { id, instance_id, turn: 4, request_id: "save-once", lease };
      const result = await player.call("settle_checkpoint", args);
      assert.equal(result.verified, true, JSON.stringify(result));
      assert.equal(result.latest_save, "T0004.SAV");
      assert.equal(result.game_pid, session.game_pid);
      assert.equal(result.request_id, args.request_id);
      assert.equal((await player.call("dialog")).checkpoint_pending, false);
      assert.equal((await player.call("settle_checkpoint", {...args, request_id:"replay"})).ok, false);
    } else {
      assert.equal((await register("new", dialog.dialog_id)).registered, true);
      assert.equal(dll.seen.filter(req => req.op === "menu").length, 2);
      const result = await player.call("respond", { id, instance_id, turn: 4, request_id: "new",
        dialog_id: dialog.dialog_id, lease, text: "确定" });
      assert.equal(result.checkpoint.verified, true);
    }
    assert.equal((await control("status")).status, "active");
    assert.equal((await player.call("read_game", { request_id: "advance" })).requested_write.dialog_id, "555-1");
  } finally {
    await player.client.close();
    await owner.client.close();
  }
});

test("the packaged player connects to the real gateway with a distinct granted MCP session", async t => {
  const clientUrl = new URL("../../cli/client.mjs", import.meta.url);
  const {openPlayer} = await import(clientUrl.href);
  const dir = await mkdtemp(path.join(tmpdir(), "civ-transport-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const options = opts(dir);
  await writeFile(options.ctl, 'console.log(JSON.stringify({ok:true,tools:[]}))');
  const server = await startDashboard(options);
  t.after(() => server.close());
  const owner = await connect(server.url, admin);
  const sessions: string[] = [], receipts: string[] = [];
  const args = {
    url:server.url,
    onSession: (sid:string) => sessions.push(sid),
    onTool: (name:string, phase:string) => receipts.push(name + "/" + phase),
  };
  try {
    await assert.rejects(openPlayer({...args, token:admin}), /wrong_player_role/);
    assert.equal(sessions.length,0);
    const token_sha256 = createHash("sha256").update(access).digest("hex");
    const grant = await owner.call("lifecycle_control", {
      op:"grant", task_id:id, token_sha256, request_id:randomUUID(), record_mode:"managed"
    });
    assert.equal(grant.granted,true);
    const player = await openPlayer({...args, token:access});
    try {
      assert.equal(sessions.length,1);
      assert.notEqual(sessions[0],owner.transport.sessionId);
      assert.equal((await player.call("server_info")).record_mode,"managed");
      assert.equal((await player.call("game_status")).error,"illegal");
      const {lease} = await player.call("claim",{client:"transport"});
      assert.ok(lease);
      assert.equal((await player.call("release",{lease})).ok,true);
      assert.deepEqual(receipts, ["server_info","game_status","claim","release"]
        .flatMap(k => [k+"/started", k+"/completed"]));
    } finally { await player.close(); }
    const result = await fetch(server.url+"/mcp", {
      method:"DELETE", headers:{authorization:"Bearer "+access,"mcp-session-id":sessions[0]},
    });
    assert.equal(result.status,404);
  } finally { await owner.client.close(); }
});

test("admin can corroborate scoped start, close and resume over MCP, only on the issuing transport", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "civ-switch-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const options = opts(root);
  await writeFile(options.ctl, `
    const fs=require('node:fs'), path=require('node:path'), {createHash}=require('node:crypto');
    const args=process.argv.slice(2), root=process.env.CIV2AGENT_GAMES_DIR;
    const request_id=process.env.CIV2_REQUEST_ID;
    const print=x=>console.log(JSON.stringify(x));
    const sha=x=>createHash("sha256").update(x).digest("hex");
    if(args[0]==="tools") {
      print({ok:true, tools:[{name:"state",kind:"observe",description:"state",input_schema:{}}]});
      process.exit(0);
    }
    const spec=${JSON.stringify({...base,turn:1,year:-4000})}, dir=path.join(root,spec.id);
    const active=path.join(root,".active"), session=path.join(dir,"session.json");
    const save="T0001.SAV", snapshot="pauses/"+"f".repeat(32)+".json.gz";
    const write=(f,x)=>fs.writeFileSync(f,JSON.stringify(x));
    if(args[0]==="new"){
      for(const n of ["saves","pauses","executions"]) fs.mkdirSync(path.join(dir,n),{recursive:true});
      fs.writeFileSync(path.join(dir,"saves",save),"data");
      write(path.join(dir,"executions/head.json"),{seq:0,hash:""});
      write(session,{...spec,latest_save:save,saved_seq:0,saved_hash:"",
        save_receipts:{[save]:{bytes:4,sha256:sha("data")}}});
    }
    const row=JSON.parse(fs.readFileSync(session));
    if(args.includes("state")){
      print({...row,ok:true,in_game:true,civ:{name:"test"},cities:[],units:[],tiles:[],active_unit:-1});
      process.exit(0);
    }
    if(!["new","close","resume"].includes(args[0])){print({ok:true});process.exit(0)}
    let result;
    if(args[0]==="close"){
      fs.rmSync(active);
      fs.writeFileSync(path.join(dir,snapshot),"snapshot");
      row.status="paused";row.restored_instance=row.instance_id;
      row.pause={turn:1,save,instance_id:row.instance_id,seq:0,hash:"",snapshot,sha256:sha("snapshot")};
      result={...row,ok:true,saved:true,exited:true,active:false,restored:true,unlocked:true,pause_verified:true,
        quit:{ok:true,exited:true},record_seq:0,files:{verified:true}};
    }else{
      if(args[0]==="resume"){
        row.instance_id="b".repeat(32);row.game_pid++;row.status="active";
        result={...row,ok:true,record_seq:0,loaded:path.join(dir,"saves",save),attached:false,pause_verified:true};
      }else result={...row,ok:true,checkpoint:{...row,ok:true,verified:true}};
      write(active,{dir,id:row.id,instance_id:row.instance_id});
    }
    write(session,row);
    result.private="PRIVATE_SAMPLE";
    fs.appendFileSync(path.join(dir,"log.jsonl"),JSON.stringify({command:"session "+args[0],request_id,
      session_id:row.id,instance_id:row.instance_id,response:result})+"\\n");
    print(result);
  `);
  const host = await startDashboard(options);
  t.after(() => host.close());
  const owner = await connect(host.url, admin);
  t.after(() => owner.client.close());
  const task_id = "receipt-example";
  const control = (args:CliResult) => owner.call("lifecycle_control", {task_id, ...args});
  const grant = async (next?:boolean) => {
    const token = randomUUID();
    const {generation,grant_request_id} = await control({op:"grant", request_id:randomUUID(),
      record_mode:"generic", token_sha256:createHash("sha256").update(token).digest("hex"), ...(next && {id})});
    const player = await connect(host.url, token);
    t.after(() => player.client.close());
    const {lease} = await player.call("claim",{client:"test"});
    const query = (action_request_id:string, extra:CliResult={}) =>
      control({op:"receipt", generation, grant_request_id, action_request_id, ...extra});
    return {player, lease, query, generation, token};
  };
  const a = await grant();
  for (const peer of [owner, a.player]) assert.equal((await peer.call("server_info")).lifecycle_receipts,1);
  const start = {lease:a.lease, title:"test", request_id:"new-1", spec:{}};
  assert.equal((await a.player.call("start_game",start)).ok,true);
  const first = await a.query("new-1");
  assert.equal(first.outcome,"confirmed",JSON.stringify(first));
  assert.equal(first.game_status,"active");
  assert.equal(first.live,true);
  assert.equal(first.result.checkpoint.verified,true);
  assert.equal(first.digest,createHash("sha256").update(JSON.stringify(["mcp","start_game",{spec:{},title:"test"}])).digest("hex"));
  assert.doesNotMatch(JSON.stringify(first),/PRIVATE_SAMPLE|credential|lease|__dirname/);
  assert.equal((await a.query("missing")).error,"receipt_unknown");
  for (const extra of [{grant_request_id:"wrong"}, {generation:2}, {task_id:"another"}])
    assert.equal((await a.query("new-1",extra)).error,"wrong_generation");
  const original = await readFile(path.join(root,".player-lifecycle.json"),"utf8");
  assert.deepEqual(await a.query("new-1"),first);
  assert.equal(await readFile(path.join(root,".player-lifecycle.json"),"utf8"),original);
  assert.equal((await a.player.call("state")).ok,true);
  const closed = await a.player.call("close_game",{id,instance_id,turn:1,lease:a.lease,status:"paused",request_id:"close-1"});
  assert.equal(closed.ok,true);
  const close = await a.query("close-1");
  assert.equal(close.outcome,"confirmed",JSON.stringify(close));
  assert.equal(close.live,true);
  assert.equal(close.game_status,"paused");
  assert.equal(close.result.session_id,id);
  assert.deepEqual(close.result.files,{verified:true});
  assert.equal((await a.query("new-1")).live,false);
  assert.equal((await a.player.call("release",{lease:a.lease})).ok,true);
  assert.equal((await a.query("close-1")).live,false);
  assert.equal((await control({op:"revoke",request_id:"revoke",generation:a.generation})).granted,false);
  const b = await grant(true);
  assert.equal((await a.query("close-1")).ok,false);
  assert.equal((await b.player.call("resume_game",{id,lease:b.lease,request_id:"reload-1"})).ok,true);
  const verified = await b.query("reload-1");
  assert.equal(verified.outcome,"confirmed",JSON.stringify(verified));
  assert.equal(verified.live,true);
  assert.equal(verified.result.loaded,"T0001.SAV");
  assert.equal(verified.result.attached,false);
  assert.notEqual(verified.result.instance_id,instance_id);
  const dir=path.join(root,id);
  for (const [file,mutate] of [
    ["log.jsonl", (s:string) => s+s],
    ["log.jsonl", (s:string) => s.replace("session resume","session new")],
    ["log.jsonl", (s:string) => s.replace('"attached":false','"attached":true')],
    ["executions/head.json", () => '{"seq":1,"hash":""}'],
    ["saves/T0001.SAV", () => "mask"],
    ["pauses/"+"f".repeat(32)+".json.gz", () => "mask"],
    ["../.operations/"+createHash("sha256").update("reload-1").digest("hex")+".json", () => "{}"]
  ] as const) {
    const f=path.join(dir,file);
    const text=await readFile(f,"utf8");
    await writeFile(f,mutate(text));
    const changed=await b.query("reload-1");
    assert.equal(changed.outcome,"conflict",file);
    assert.equal(changed.live,false);
    assert.equal(changed.result,undefined);
    await writeFile(f,text);
  }
  assert.deepEqual(await b.query("reload-1"),verified);
  await b.player.transport.terminateSession();
  assert.deepEqual(await b.query("reload-1"),{...verified,live:false});
  const other = await connect(host.url,b.token);
  t.after(() => other.client.close());
  const renewed = await other.call("claim", { client:"test", lease:b.lease });
  assert.equal(renewed.lease,b.lease);
  assert.deepEqual(await b.query("reload-1"),{...verified,live:false});
});

test("remaining lease is owner-only, read-only and never refreshes the idle timer", () => {
  let now = 1000;
  const gate = new Gate(5000, () => now);
  const { lease } = gate.claim("holder", "mcp");
  assert.equal(typeof lease, "string");
  assert.equal(gate.remainingLeaseMs(lease as string, "mcp"), 5000);
  now += 2000;
  assert.equal(gate.remainingLeaseMs("another", "mcp"), undefined);
  assert.equal(gate.remainingLeaseMs(lease as string, "mcp"), 3000);
  now += 2999;
  assert.equal(gate.remainingLeaseMs(lease as string, "mcp"), 1);
  now++;
  assert.equal(gate.remainingLeaseMs(lease as string, "mcp"), undefined);
  assert.equal(gate.owns(lease as string, "mcp"), false);
  assert.equal(gate.claim("holder", "mcp", lease as string).ok, false);
});
