import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRelay } from "./relay.mjs";
import { spectatorServer } from "./server.mjs";

function board(pid, since = "2026-12-01T10:00:00") {
  const ids = { id: "same-id", instance_id: String(pid).padStart(32, "0") };
  return {
    session: { ...ids, since, game_pid: pid, status: "active" },
    game: { ...ids, process_id: pid, connected: true, running: true, inGame: true, turn: 1 },
    commands: [], gateway: {},
  };
}

function fixture() {
  const sources = [{ port: 4732 }, { port: 4733 }];
  const calls = [];
  const relay = createRelay(sources, (source, signal, send) => {
    calls.push(signal);
    source.send = send;
  });
  function connect() {
    const viewer = new EventEmitter();
    viewer.rows = [];
    viewer.write = text => {
      const [name, data] = text.split("\n");
      if (name.startsWith("event: ")) viewer.rows.push([name.slice(7), JSON.parse(data.slice(6))]);
    };
    relay.add(viewer);
    return viewer;
  }
  return { a: sources[0], b: sources[1], connect, calls };
}

test("rejects shared map, mismatched IDs, stale locks and exited processes", t => {
  const { a, b, connect } = fixture();
  const viewer = connect();
  t.after(() => viewer.emit("close"));
  const s = board(1);
  for (const session of [null, { ...s.session, status: "paused" }, { ...s.session, game_pid: 5 },
      { ...s.session, instance_id: "wrong" }, { ...s.session, id: "other" }])
    a.send("snapshot", { ...s, session });
  a.send("snapshot", { ...s, game: { ...s.game, running: false } });
  assert.ok(viewer.rows.every(([name]) => name === "standby"));
  b.send("snapshot", board(2));
  a.send("command", { command: "not-for-viewer" });
  assert.equal(viewer.rows.at(-1)[1].port, 4733);
  b.send("game", { ...board(2).game, connected: false, running: null, busy: true });
  assert.equal(viewer.rows.at(-1)[0], "game");
  b.send("reset", { scope: "session" });
  assert.equal(viewer.rows.at(-1)[0], "standby");
});

test("shared subscriptions, newer live game wins, full state on switch, loss and rejoin", t => {
  const { a, b, calls, connect } = fixture();
  const first = connect();
  t.after(() => first.emit("close"));
  a.send("snapshot", board(1));
  a.send("command", { command: "A" });
  a.send("game", { ...board(1).game, turn: 2 });
  const second = connect();
  t.after(() => second.emit("close"));
  assert.equal(calls.length, 2);
  assert.equal(second.rows[0][1].game.turn, 2);
  assert.equal(second.rows[0][1].commands.length, 1);
  b.send("snapshot", board(2, "2026-12-01T11:00:00"));
  a.send("revision", { id: "same-id" });
  assert.equal(second.rows.at(-1)[1].port, 4733);
  assert.deepEqual(second.rows.at(-1)[1].commands, []);
  b.send();
  assert.equal(second.rows.at(-1)[1].port, 4732);
  a.send();
  assert.deepEqual(second.rows.at(-1), ["standby", [
    { port: 4732, state: "offline" }, { port: 4733, state: "offline" },
  ]]);
  b.send(null, "denied");
  assert.equal(second.rows.at(-1)[1][1].state, "denied");
  a.send("snapshot", board(3));
  assert.equal(first.rows.at(-1)[1].game.process_id, 3);
  first.emit("close");
  assert.ok(calls.every(s => !s.aborted));
  second.emit("close");
  assert.ok(calls.every(s => s.aborted));
});

async function start(t, server) {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.close(); server.closeAllConnections(); });
  return "http://127.0.0.1:" + server.address().port;
}

test("only dashboard GETs leave the relay, no client credentials, operations or redirects", async t => {
  const webDir = await mkdtemp(join(tmpdir(), "spectator-"));
  t.after(() => rm(webDir, { recursive: true, force: true }));
  const tokenFile = join(webDir, "test.token");
  await writeFile(tokenFile, "mock-source");
  const calls = [];
  const origin = await start(t, createServer((req, res) => {
    calls.push([req.method, req.url, req.headers.authorization, req.headers.cookie]);
    if (req.url === "/games") res.writeHead(302, { Location: "/unwanted" });
    else res.writeHead(200, { "content-type": "application/json", "set-cookie": "ignored=1" });
    res.end('{"ok":true}');
  }));
  const base = await start(t, spectatorServer({ sources: [{ port: 4732, origin, tokenFile }], webDir, key: "test" }));
  const headers = { authorization: "Bearer test", cookie: "client=1" };
  assert.equal((await fetch(base + "/events")).status, 401);
  for (const path of ["/play", "/mcp", "/4732/play", "/4732/mcp", "/4732/pack/id", "/4732/record?part=log",
    "/4732/record?part=index&token=bad", "/4732/games?token=bad", "/4733/games"]) {
    assert.ok((await fetch(base + path, { headers })).status >= 400);
  }
  assert.equal((await fetch(base + "/4732/record", { headers, method: "POST" })).status, 405);
  const result = await fetch(base + "/4732/record?part=index&id=test", { headers });
  assert.equal(result.status, 200);
  assert.equal(result.headers.get("set-cookie"), null);
  assert.equal((await fetch(base + "/4732/games", { headers })).status, 502);
  assert.deepEqual(calls, [["GET", "/record?part=index&id=test", "Bearer mock-source", undefined],
    ["GET", "/games", "Bearer mock-source", undefined]]);
});

function viewer(t, relay, options) {
  const client = new EventEmitter();
  const frames = [];
  client.write = text => {
    const [event, payload] = text.split("\n");
    if (event.startsWith("event: ")) frames.push([event.slice(7), JSON.parse(payload.slice(6))]);
  };
  relay.add(client, options);
  t.after(() => client.emit("close"));
  return {
    frames,
    close: () => client.emit("close"),
    latest: () => frames.filter(([kind]) => !["sources", "source"].includes(kind)).at(-1),
  };
}

test("pool spectator shares subscriptions but independently pins N ports and validates ownership", t => {
  const sources = Array.from({ length: 12 }, (_, i) =>
    ({ port: 12000 + i, slotId: String(i).padStart(12, "0"), tokenFile: "private-path" }));
  const calls = [];
  const relay = createRelay(sources, (source, signal, send) => {
    calls.push(signal);
    source.send = send;
  });
  const a = sources[0], b = sources.at(-1);
  const auto = viewer(t, relay, { catalog: true });
  const first = viewer(t, relay, { port: a.port, catalog: true });
  const last = viewer(t, relay, { port: b.port, catalog: true });
  assert.equal(calls.length, sources.length);
  assert.equal(auto.frames[0][0], "sources");
  assert.equal(auto.frames[0][1].length, sources.length);
  assert.throws(() => relay.add({}, { port: 4732 }), /Unknown/);
  a.send("snapshot", { ...board(1), slot_id: b.slotId });
  assert.equal(first.latest()[0], "standby");
  assert.equal(first.frames.at(-1)[1].state, "denied");
  b.send("snapshot", board(2));
  assert.equal(last.latest()[0], "standby");
  a.send("snapshot", { ...board(1), slot_id: a.slotId });
  a.send("command", { command: "only A" });
  b.send("snapshot", { ...board(2, "2026-12-01T11:00:00"), slot_id: b.slotId });
  assert.equal(auto.latest()[1].port, b.port);
  assert.equal(last.latest()[1].port, b.port);
  assert.deepEqual(first.latest(), ["command", { command: "only A" }]);
  assert.doesNotMatch(JSON.stringify(last.frames), /only A|private-path/);
  b.send("game", { ...board(2).game, turn: 4 });
  assert.equal(first.frames.at(-1)[0], "source");
  assert.equal(first.frames.at(-1)[1].turn, 4);
  assert.equal(first.frames.at(-1)[1].game, undefined);
  b.send("game", { ...board(2).game, turn: 4, connected: false, busy: true });
  assert.equal(auto.latest()[1].port, a.port);
  assert.equal(last.latest()[0], "game");
  b.send();
  assert.equal(last.latest()[0], "standby");
  a.send("command", { command: "while B offline" });
  assert.equal(last.latest()[0], "standby");
  b.send("snapshot", { ...board(3), slot_id: b.slotId });
  assert.equal(last.latest()[1].game.process_id, 3);
  const oldSend = a.send;
  first.close();
  last.close();
  auto.close();
  assert.ok(calls.every(signal => signal.aborted));
  const fresh = viewer(t, relay, { port: a.port, catalog: true });
  oldSend("snapshot", { ...board(1), slot_id: a.slotId });
  assert.equal(fresh.latest()[0], "standby");
});

test("pool spectator never reuses commands or a board across a same-id reload", t => {
  const source = { port: 6000 };
  const relay = createRelay([source], (s, _, send) => { s.send = send; });
  const v = viewer(t, relay, { port: 6000, catalog: true });
  source.send("snapshot", board(11));
  source.send("command", { command: "old" });
  source.send("session", board(12).session);
  assert.equal(v.latest()[0], "standby");
  source.send("game", board(11).game);
  assert.equal(v.latest()[0], "standby");
  source.send("game", board(12).game);
  assert.equal(v.latest()[0], "snapshot");
  assert.equal(v.latest()[1].game.process_id, 12);
  assert.deepEqual(v.latest()[1].commands, []);
});

test("pool spectator rejects duplicate identifiers, unregistered ports and misrouted history", async t => {
  const dir = await mkdtemp(join(tmpdir(), "civ2-pool-relay-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const tokenFile = join(dir, "private");
  await writeFile(tokenFile, "test-credential");
  const source = { port: 4932, slotId: "012345abcdef", origin: "http://example.invalid:4932", tokenFile };
  const make = sources => spectatorServer({ sources, key: "viewer", webDir: dir });
  assert.throws(() => make([source, { ...source, port: 4933 }]), /slot/);
  assert.throws(() => make([source, { ...source, slotId: undefined }]), /port/);
  assert.throws(() => make([{ ...source, origin: source.origin + "/play" }]), /source/);
  const route = make([source]).listeners("request")[0];
  const calls = [];
  let slot = source.slotId;
  let body;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push([url, init.headers, init.redirect]);
    const catalog = { ok: true, root: "private", games: [{ id: "test", title: "A", turn: 2, dir: "private", internal: true }] };
    return new Response(JSON.stringify(catalog), { headers: { "content-type": "application/json", "x-civ2-slot": slot } });
  });
  const get = async (url, method = "GET") => {
    const result = { setHeader() {}, writeHead(status) { this.status = status; }, end(data) { body = data; } };
    await route({ method, url, headers: { authorization: "Bearer viewer" } }, result);
    return result.status;
  };
  for (const path of ["/4933/games", "/04932/games", "/4932/mcp", "/4932/record?part=index&part=log",
      "/events?port=4933", "/events?port=4932&port=4933", "/events?origin=http://example.invalid",
      "/events?overview=0", "/events?overview=1&catalog=1", "/events?overview=1&port=4932",
      "/events?overview=1&overview=1", "/events?overview=1&token=bad", "/events?overview=1&standby=1"])
    assert.ok(await get(path) >= 400);
  assert.equal(await get("/4932/games", "POST"), 405);
  assert.deepEqual(calls, []);
  assert.equal(await get("/4932/games"), 200);
  assert.deepEqual(JSON.parse(body), { ok: true, games: [{ id: "test", title: "A", turn: 2 }] });
  assert.deepEqual(calls, [[source.origin + "/games", { Authorization: "Bearer test-credential" }, "error"]]);
  slot = "different";
  assert.equal(await get("/4932/record?part=index&id=test"), 502);
});

test("three overview cards share subscriptions and receive only public changes in their own scope", t => {
  const sources = [1, 2, 3].map(i => ({
    port: 4900 + i, slotId: String(i).repeat(12), tokenFile: "private-path", origin: "private-origin",
  }));
  const calls = [];
  const relay = createRelay(sources, (source, signal, send) => {
    calls.push(signal);
    source.send = send;
  });
  const all = viewer(t, relay, { overview: true });
  const pin = viewer(t, relay, { port: 4901, catalog: true });
  const [first, second, third] = sources;
  const player = "civ2-f3e8c31e-2645-4188-b0f1-55dcc87c88cf";
  const gateway = { source: "mcp", holder: player, last: { client: "private-last" },
    token: "private-token", lease: "private-key", desktop: { phase: "background", reason: "private-path" } };
  function open(source, pid = source.port) {
    const value = board(pid);
    value.game = { ...value.game, year: -3500, turn: 11, civ: { name: "文明" + pid, gold: pid },
      tiles: [{ x: 63, y: 5, t: null, f: 0 }, { x: 319, y: 5, t: 130, f: 8 }],
      cities: [{ name: "hidden-city", x: 319, y: 5 }], units: [{ name: "hidden-unit" }] };
    value.session.dir = "private-folder";
    value.commands = [{ command: "hidden-log" }];
    source.send("snapshot", { ...value, slot_id: source.slotId, gateway });
    return value;
  }
  const a = open(first);
  open(second);
  open(third);
  const late = viewer(t, relay, { overview: true });
  assert.equal(calls.length, 3);
  assert.equal(late.frames.length, 1);
  assert.deepEqual(late.frames[0][1], all.frames.slice(1).map(([, row]) => row));
  assert.deepEqual(late.frames[0][1].map(s => s.civ), ["文明4901", "文明4902", "文明4903"]);
  const initial = all.frames[1][1];
  assert.equal(initial.owner, "player");
  assert.equal(initial.started, Date.parse(a.session.since));
  assert.equal(initial.gold, 4901);
  assert.equal(initial.units, 1);
  assert.deepEqual(initial.markers, [[319, 5]]);
  assert.deepEqual([...Buffer.from(initial.map, "base64")], [63,0,5,0,255,0,63,1,5,0,130,8]);
  first.send("gateway", { ...gateway, holder: "private-mcp-user", recovery_required: true });
  assert.equal(all.frames.at(-1)[1].activity, "recovery");
  assert.equal(all.frames.at(-1)[1].owner, "mcp");
  assert.equal(all.frames.at(-1)[1].map, undefined);
  assert.doesNotMatch(JSON.stringify(pin.frames), /private-|civ2-f3e8c31e/);
  const count = all.frames.length;
  first.send("command", { command: "hidden-log" });
  first.send("revision", { id: "hidden-id" });
  first.send("game", { ...a.game, state_version: 177 });
  assert.equal(all.frames.length, count);
  first.send("game", { ...a.game, turn: 12 });
  assert.equal(all.frames.at(-1)[1].turn, 12);
  assert.equal(all.frames.at(-1)[1].map, undefined);
  first.send("game", { ...a.game, tiles: [] });
  assert.equal(all.frames.at(-1)[1].map, "");
  first.send("game", { ...a.game, process_id: 4902 });
  const checking = all.frames.at(-1)[1];
  assert.equal(checking.state, "checking");
  assert.equal(checking.serial, undefined);
  assert.equal(checking.civ, undefined);
  assert.equal(checking.map, undefined);
  first.send("snapshot", { ...a, slot_id: second.slotId });
  assert.deepEqual(all.frames.at(-1)[1], { port: 4901, slotId: first.slotId, state: "denied" });
  open(first, 999);
  assert.notEqual(all.frames.at(-1)[1].serial, initial.serial);
  assert.equal(all.frames.at(-1)[1].map, initial.map);
  second.send(null);
  assert.deepEqual(all.frames.at(-1)[1], { port: 4902, slotId: second.slotId, state: "offline" });
  assert.ok(all.frames.every(([name]) => ["sources", "source"].includes(name)));
  assert.doesNotMatch(JSON.stringify(all.frames), /hidden-|private-|civ2-f3e8c31e|instance_id|process_id|game_pid/);
  assert.equal(pin.latest()[1].game.process_id, 999);
  all.close();
  late.close();
  first.send("game", { ...board(999).game, turn: 18 });
  const rejoined = viewer(t, relay, { overview: true });
  assert.equal(rejoined.frames[0][1][0].turn, 18);
  assert.equal(rejoined.frames[0][1][0].map, "");
  assert.equal(calls.length, 3);
});

test("unregistered pool streams are denied even on a legacy port", t => {
  const source = { port: 4732 };
  const relay = createRelay([source], (s, _, send) => { s.send = send; });
  const all = viewer(t, relay, { overview: true });
  source.send("snapshot", { ...board(5), slot_id: "111111111111" });
  assert.deepEqual(all.frames.at(-1), ["source", { port: 4732, state: "denied" }]);
  source.send("snapshot", board(5));
  assert.equal(all.frames.at(-1)[1].state, "live");
});

test("standby is opt-in and masks only ordinary offline status in the overview", t => {
  const reserved = { port: 4733, standby: true }, normal = { port: 4801 };
  const relay = createRelay([reserved, normal], (s, _, send) => { s.send = send; });
  assert.throws(() => createRelay([{ ...reserved, standby: "false" }], () => {}), /standby/);
  const all = viewer(t, relay, { overview: true });
  const single = viewer(t, relay, { port: 4733, catalog: true });
  reserved.send(null);
  assert.deepEqual(all.frames.at(-1)[1], { port: 4733, state: "offline", standby: true });
  assert.deepEqual(single.frames.at(-1)[1], { port: 4733, state: "offline" });
  normal.send(null);
  assert.deepEqual(all.frames.at(-1)[1], { port: 4801, state: "offline" });
  reserved.send("snapshot", { ...board(7), slot_id: "111111111111" });
  reserved.send(null);
  assert.deepEqual(all.frames.at(-1)[1], { port: 4733, state: "denied" });
  reserved.send("snapshot", board(7));
  assert.equal(all.frames.at(-1)[1].state, "live");
  assert.equal(all.frames.at(-1)[1].standby, undefined);
  assert.equal(single.latest()[1].game.process_id, 7);
  reserved.send("reset", {});
  reserved.send(null);
  assert.deepEqual(all.frames.at(-1)[1], { port: 4733, state: "offline", standby: true });
});

test("an unavailable credential or a rejected login never counts as standby", async t => {
  const dir = await mkdtemp(join(tmpdir(), "civ2-standby-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const origin = await start(t, createServer((_, res) => res.writeHead(401).end()));
  const sources = [1, 2, 3].map(i => ({ port: 4700 + i, origin, standby: true, tokenFile: join(dir, String(i)) }));
  await writeFile(sources[1].tokenFile, "   ");
  await writeFile(sources[2].tokenFile, "invalid");
  const base = await start(t, spectatorServer({ sources, key: "viewer", webDir: dir }));
  const response = await fetch(base + "/events?overview=1", {
    headers: { authorization: "Bearer viewer" }, signal: AbortSignal.timeout(5000),
  });
  const denied = new Set();
  let buffer = "";
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    const events = (buffer + chunk).split("\n\n");
    buffer = events.pop();
    for (const event of events) {
      if (!event.startsWith("event: source\n")) continue;
      const row = JSON.parse(event.split("data: ")[1]);
      assert.deepEqual(row, { port: row.port, state: "denied" });
      denied.add(row.port);
    }
    if (denied.size === sources.length) break;
  }
  assert.deepEqual(denied, new Set(sources.map(s => s.port)));
});
