import assert from "node:assert/strict";
import { once } from "node:events";
import net from "node:net";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Gate } from "../src/gate.js";
import { inspectGame } from "../src/recovery.js";
import { sessionEnv, expectedArgs } from "../src/session.js";
import { createLeaseSync } from "../src/lease-sync.js";
import { createGameFollower } from "../src/follow-game.js";
import { createSessionFollower } from "../src/follow-session.js";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { EMPTY, readGame, type ReadCursor } from "../src/game.js";
import { pipeRequest } from "../src/pipe.js";
import type { Snapshot, TileBrief } from "../src/types.js";

type Req = Record<string, unknown>;

function pipeName(): string {
  return `\\\\.\\pipe\\civ2agent-test-${randomUUID()}`;
}

async function fakePipe(handler: (req: Req, index: number) => Record<string, unknown> | "drop") {
  const name = pipeName();
  const seen: Req[] = [];
  const server = net.createServer(socket => {
    let buf = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      const req = JSON.parse(buf.slice(0, nl)) as Req;
      seen.push(req);
      const body = handler(req, seen.length);
      if (body === "drop") {
        socket.destroy();
        return;
      }
      socket.end(`${JSON.stringify({ id: 7, ...body })}\n`);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(name, () => resolve());
  });
  return {
    name,
    seen,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

function hello(protocol = 6): Record<string, unknown> {
  return { ok: true, protocol, background: true, in_game: true, dialog_open: false, city_window: null, tax_window: null };
}

function snap(turn: number, tiles: TileBrief[]): Record<string, unknown> {
  return {
    ok: true, player_view: 1, in_game: true, turn, year: -2000, civ: { name: "罗马" },
    cities: [], units: [], foreign_units: [], foreign_cities: [], tiles,
    diplomacy: [], dialog: null, city_window: null, tax_window: null, notice: null, lease: null,
    active_unit: 0, move_unit: 1,
  };
}

const fresh: ReadCursor = { tilesAt: 0, protocol: null };
const tile = (x: number): TileBrief => ({ x, y: 0, t: 1, f: 0 });

test("a pipe reply drops the id and a missing pipe is not connected", async () => {
  const dll = await fakePipe(() => ({ ok: true, protocol: 3 }));
  try {
    const reply = await pipeRequest({ op: "hello" }, { path: dll.name, timeoutMs: 2000 });
    assert.equal(reply.ok, true);
    if (reply.ok) {
      assert.equal(reply.response.protocol, 3);
      assert.equal("id" in reply.response, false);
    }
    const missing = await pipeRequest({ op: "hello" }, { path: pipeName(), timeoutMs: 2000, connectMs: 500 });
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.equal(missing.error, "not_connected");
  } finally {
    await dll.close();
  }
});

test("a delayed retry cannot turn an absent pipe into a busy connection at the deadline", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const connect = t.mock.method(net.Socket.prototype, "connect");
  const pending = pipeRequest({ op: "hello" }, { path: pipeName(), connectMs: 500, timeoutMs: 2000 });
  const first = connect.mock.calls[0].this as net.Socket;
  const [error] = await once(first, "error");
  assert.equal(error.code, "ENOENT");
  // The event loop wakes up with both the retry and the connect deadline due.
  t.mock.timers.tick(500);
  const result = await pending;
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.absent, true);
  assert.equal(connect.mock.callCount(), 1);
});

test("the same turn reuses the map", async () => {
  const dll = await fakePipe(req => (req.op === "hello" ? hello() : snap(4, req.tiles === false ? [] : [tile(1)])));
  try {
    const now = 10_000;
    const first = await readGame(dll.name, null, fresh, false, now);
    assert.equal(first.view.turn, 4);
    assert.deepEqual(first.view.tiles, [tile(1)]);
    assert.equal(first.cursor.protocol, 6);
    assert.equal(first.dllLease, false);
    const again = await readGame(dll.name, first.view, first.cursor, false, now + 1000);
    assert.deepEqual(again.view.tiles, [tile(1)]);
    assert.equal(again.view.busy, false);
    const snapshots = dll.seen.filter(req => req.op === "snapshot");
    assert.equal(snapshots.filter(req => req.tiles === true).length, 1);
    assert.equal(snapshots.at(-1)?.tiles, false);
  } finally {
    await dll.close();
  }
});

test("a new turn fetches the map again", async () => {
  let turn = 4;
  const dll = await fakePipe(req => (req.op === "hello" ? hello() : snap(turn, req.tiles === false ? [] : [tile(turn)])));
  try {
    const now = 20_000;
    const first = await readGame(dll.name, null, fresh, false, now);
    turn = 5;
    const next = await readGame(dll.name, first.view, first.cursor, false, now + 1000);
    assert.equal(next.view.turn, 5);
    assert.deepEqual(next.view.tiles, [tile(5)]);
  } finally {
    await dll.close();
  }
});

test("a dropped pipe keeps the previous picture and marks it busy", async () => {
  let drop = false;
  const dll = await fakePipe(req => {
    if (drop) return "drop";
    return req.op === "hello" ? hello() : snap(4, req.tiles === false ? [] : [tile(2)]);
  });
  try {
    const now = 30_000;
    const first = await readGame(dll.name, null, fresh, false, now);
    assert.equal(first.view.connected, true);
    drop = true;
    const next = await readGame(dll.name, first.view, first.cursor, false, now + 1000);
    assert.equal(next.view.busy, true);
    assert.equal(next.view.connected, false);
    assert.equal(next.view.fresh, false);
    assert.equal(next.view.running, null);
    assert.deepEqual(next.view.tiles, [tile(2)]);
    assert.match(next.view.reason, /占用|断开/);
  } finally {
    await dll.close();
  }
});

test("a pipe that appears between two clients is reached, not reported as closed", async () => {
  const name = pipeName();
  const server = net.createServer(socket => {
    socket.setEncoding("utf8");
    socket.on("data", () => socket.end(`${JSON.stringify(hello())}\n`));
  });
  const opening = setTimeout(() => server.listen(name), 300);
  try {
    const reply = await pipeRequest({ op: "hello" }, { path: name, timeoutMs: 3000, connectMs: 2000 });
    assert.equal(reply.ok, true);
  } finally {
    clearTimeout(opening);
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("a game that closes after being seen drops the old picture", async () => {
  const dll = await fakePipe(req => (req.op === "hello" ? hello() : snap(4, req.tiles === false ? [] : [tile(2)])));
  const first = await readGame(dll.name, null, fresh, false, 50_000);
  await dll.close();
  assert.equal(first.view.connected, true);
  const next = await readGame(dll.name, first.view, first.cursor, false, 51_000);
  assert.equal(next.view.connected, false);
  assert.equal(next.view.turn, null);
  assert.match(next.view.reason, /进程状态待确认/);
});

test("a game that is not open is an empty picture", async () => {
  const read = await readGame(pipeName(), null, fresh, false);
  assert.equal(read.view.connected, false);
  assert.equal(read.view.tiles.length, 0);
  assert.match(read.view.reason, /进程状态待确认/);
});

test("a protocol mismatch is shown on the page", async () => {
  const dll = await fakePipe(req => (req.op === "hello" ? hello(2) : snap(1, [tile(0)])));
  try {
    const read = await readGame(dll.name, null, fresh, false, 40_000);
    assert.equal(read.view.busy, true);
    assert.match(read.view.reason, /协议是 2/);
    assert.equal(read.view.turn, 1);
  } finally {
    await dll.close();
  }
});

test("a late full snapshot cannot combine different turns or processes", async () => {
  let pid = 1;
  const dll = await fakePipe(req => req.op === "hello" ? hello()
    : req.tiles ? { ...snap(5, [tile(5)]), game_pid: pid, dialog_id: "new" }
      : { ...snap(4, []), game_pid: 1, dialog_id: "old" });
  try {
    const first = await readGame(dll.name, null, fresh, false);
    assert.equal(first.view.turn, 5);
    assert.deepEqual(first.view.tiles, [tile(5)]);
    assert.equal(first.view.dialog_id, "new");
    pid++;
    const mixed = await readGame(dll.name, first.view, first.cursor, true);
    assert.equal(mixed.view.fresh, false);
    assert.equal(mixed.view.busy, true);
    assert.deepEqual(mixed.view.tiles, []);
  } finally {
    await dll.close();
  }
});

test("an unverified game desktop keeps controls busy until a new hello verifies isolation", async () => {
  let isolated = false;
  const dll = await fakePipe(req => req.op === "hello" ? { ...hello(), background: isolated } : snap(5, [tile(1)]));
  try {
    const read = await readGame(dll.name, null, fresh, true);
    assert.equal(read.view.busy, true);
    assert.match(read.view.reason, /隔离/);
    assert.equal(read.cursor.protocol, null);
    isolated = true;
    const verified = await readGame(dll.name, read.view, read.cursor, false);
    assert.equal(verified.view.busy, false);
  } finally {
    await dll.close();
  }
});

test("a late full snapshot can pause the view, and a manual visit keeps the normal map interval", async () => {
  let active = false;
  const dll = await fakePipe(req => {
    if (req.op === "hello") return { ...hello(), background:!active, desktop_paused:active };
    if (req.tiles) active = true;
    return { ...snap(5, [tile(1)]), background:!active, desktop_paused:active };
  });
  try {
    const first = await readGame(dll.name, null, fresh, true, 1000);
    assert.equal(first.view.busy,true);
    assert.match(first.view.reason,/待核验/);
    assert.equal(first.cursor.protocol,null);
    const second = await readGame(dll.name, first.view, first.cursor, false, 2000, true);
    assert.match(second.view.reason,/人工操作/);
    assert.equal(second.view.fresh,false);
    assert.equal(dll.seen.filter(r => r.tiles === true).length,1);
  } finally { await dll.close(); }
});

test("a rejected launch after exit cannot leave an absent game busy forever", async () => {
  const name = pipeName();
  const gate = new Gate(60000);
  const snapshot = { game: { ...EMPTY }, session: null } as Snapshot;
  const follower = createGameFollower(name, snapshot, gate, view => { snapshot.game = view; },
    createLeaseSync(name, 60000, () => gate, () => false), async () => {
      // Leave time to reread the active session from disk after the pipe probe.
      await new Promise(resolve => setTimeout(resolve, 150));
      return true;
    });
  follower.markWrite("close_game", { ok: true, exited: true, unlocked: true });
  await follower.followGame();
  assert.equal(snapshot.game.running, false);
  follower.markWrite("start_game", { ok: false, error: "usage" });
  assert.equal(snapshot.game.busy, true);
  await follower.followGame();
  assert.equal(snapshot.game.busy, false);
  assert.equal(snapshot.game.running, null);
  assert.equal(snapshot.game.connected, false);
});

test("a read that was in flight when close confirmed exit cannot restore the old board", async () => {
  const dll = await fakePipe(req => req.op === "hello" ? hello() : { ...snap(5, [tile(5)]), game_pid: 1 });
  const gate = new Gate(60000);
  const snapshot = { game: { ...EMPTY }, session: { id: "match", instance_id: "a", game_pid: 1 } } as Snapshot;
  let release!: () => void, started!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const begin = new Promise<void>(resolve => { started = resolve; });
  const follower = createGameFollower(dll.name, snapshot, gate, frame => { snapshot.game = frame; },
    createLeaseSync(dll.name, 60000, () => gate, () => false), async () => {
      started();
      await pending;
      return true;
    });
  try {
    const request = follower.followGame();
    await begin;
    follower.markWrite("close_game");
    follower.markWrite("close_game", { ok: true, unlocked: true, exited: true });
    assert.equal(snapshot.game.running, false);
    release();
    await request;
    assert.equal(snapshot.game.inGame, false);
    assert.equal(snapshot.game.running, false);
    assert.equal(snapshot.game.turn, null);
    assert.equal(snapshot.game.fresh, true);
    follower.markWrite("close_game", { ok: true, unlocked: false, exited: false });
    assert.equal(snapshot.game.fresh, false);
    await follower.followGame();
    assert.equal(snapshot.game.running, true);
    assert.equal(snapshot.game.instance_id, "a");
    follower.markWrite("close_game", { ok: false, id: "match", instance_id: "a", saved: true,
      unlocked: false, exited: true, restored: false });
    assert.equal(snapshot.game.running, false);
    assert.equal(snapshot.game.id, "match");
    assert.equal(snapshot.game.turn, null);
    assert.equal(snapshot.session?.id, "match");
    snapshot.session!.game_pid = 3;
    await follower.followGame();
    assert.equal(snapshot.game.fresh, false);
    assert.equal(snapshot.game.turn, null);
  } finally {
    await dll.close();
  }
});

test("changing instance ID in the same folder invalidates the session even on the same turn", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "follow-game-"));
  const dir = path.join(root, "example");
  await mkdir(path.join(dir,"executions"),{recursive:true});
  await writeFile(path.join(dir,"executions","head.json"),JSON.stringify({seq:0,hash:""}));
  const snapshot = { game: { ...EMPTY }, session: null } as Snapshot;
  let switches = 0;
  const follow = createSessionFollower(root, snapshot, () => {}, () => switches++);
  try {
    for (const instance_id of ["a".repeat(32), "b".repeat(32)]) {
      const lock = { id: "example", instance_id, dir, since: "today" };
      await writeFile(path.join(root, ".active"), JSON.stringify(lock));
      await writeFile(path.join(dir, "session.json"), JSON.stringify({ ...lock, turn:3, game_pid:42, turn_records:2,lifecycle:1,record_mode:"generic" }));
      await follow();
      assert.equal(snapshot.session?.instance_id, instance_id);
      assert.equal(snapshot.session?.game_pid, 42);
    }
    assert.equal(switches, 2);
    follow.reset();
    assert.equal(snapshot.session, null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("each dispatch must confirm the lease even after a previous successful hold", async () => {
  let live = false;
  const dll = await fakePipe(req => req.op === "lease" && live ? { ok: true } : { ok: false, error: "busy" });
  const gate = new Gate(60000);
  const sync = createLeaseSync(dll.name, 60000, () => gate, () => false);
  try {
    const id = String(gate.claim("new", "mcp").lease);
    assert.equal(await sync.confirm(id), false);
    live = true;
    assert.equal(await sync.confirm(id), true);
    live = false;
    assert.equal(await sync.confirm(id), false);
    gate.release(id, "mcp");
    live = true;
    assert.equal(await sync.confirm(id), false);
    assert.equal(dll.seen.length, 3);
  } finally {
    await dll.close();
  }
});

test("a missing protocol or full map must not enable writes from a partial snapshot", async () => {
  let badProtocol = true;
  const dll = await fakePipe(req => req.op === "hello" ? badProtocol ? { ok: true } : hello()
    : req.tiles && !badProtocol ? { ...snap(4, []), tiles: undefined } : snap(4, [tile(1)]));
  try {
    const unknown = await readGame(dll.name, null, fresh, false);
    assert.equal(unknown.view.fresh, false);
    assert.match(unknown.view.reason, /协议/);
    badProtocol = false;
    const partial = await readGame(dll.name, unknown.view, unknown.cursor, true);
    assert.equal(partial.view.fresh, false);
    assert.equal(partial.settled, false);
    assert.match(partial.view.reason, /地图/);
  } finally {
    await dll.close();
  }
});

test("recovery cannot clear a pending action if its lock changes during the state read", async () => {
  const gamesDir = await mkdtemp(path.join(tmpdir(), "recover-instance-"));
  const api = path.join(gamesDir, "session.mjs");
  try {
    await writeFile(api, `import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const flag = join(process.env.CIV2AGENT_GAMES_DIR, "changed");
if (process.argv[2] === "status") {
  console.log(JSON.stringify({ ok: true, active: true,
    session: { id: "same", instance_id: (existsSync(flag) ? "b" : "a").repeat(32),
      turn: 48, game_pid: 45, identity: {leader: "JS"} }, game: {running: true, in_game: true} }));
} else {
  writeFileSync(flag, "changed");
  console.log(JSON.stringify({ ok: true, in_game: true, turn: 49, game_pid: 45,
    civ: { leader: "JS" }, cities: [], units: [] }));
}`);
    const result = await inspectGame({ gamesDir, python: process.execPath, ctl: api, session: api },
      "same", 49, null, "a".repeat(32));
    assert.equal(result.ok, false);
    assert.equal(result.error, "wrong_game");
  } finally {
    await rm(gamesDir, { recursive: true, force: true });
  }
});

test("the CLI receives expected IDs and turn zero without leaking identifiers to later reads", () => {
  const expected = { id: "same", instance_id: "a".repeat(32), turn: 0, request_id: "req0" };
  const env = sessionEnv(".", "test-only", expected);
  assert.equal(env.CIV2_EXPECTED_ID, expected.id);
  assert.equal(env.CIV2_EXPECTED_INSTANCE, expected.instance_id);
  assert.equal(env.CIV2_EXPECTED_TURN, "0");
  assert.equal(env.CIV2_REQUEST_ID, expected.request_id);
  assert.deepEqual(expectedArgs(expected), ["--expected-id", expected.id,
    "--expected-instance", expected.instance_id, "--expected-turn", "0"]);
  const clean = sessionEnv(".");
  for (const key of ["CIV2_EXPECTED_ID", "CIV2_EXPECTED_INSTANCE", "CIV2_EXPECTED_TURN",
    "CIV2_EXPECTED_PID", "CIV2_REQUEST_ID", "CIV2AGENT_LEASE"]) assert.equal(clean[key], undefined);
});

test("a late response after the freshness deadline cannot re-enable controls", async () => {
  const dll = await fakePipe(req => req.op === "hello" ? hello() : { ...snap(5, [tile(5)]), game_pid: 1 });
  const gate = new Gate(60000);
  const snapshot = { game: { ...EMPTY }, session: { id: "match", instance_id: "a", game_pid: 1 } } as Snapshot;
  let slow = true;
  const follower = createGameFollower(dll.name, snapshot, gate, frame => { snapshot.game = frame; },
    createLeaseSync(dll.name, 60000, () => gate, () => false),
    async () => {
      if (slow) await new Promise(resolve => setTimeout(resolve, 2050));
      return true;
    });
  try {
    await follower.followGame();
    assert.equal(snapshot.game.fresh, false);
    assert.equal(snapshot.game.busy, true);
    assert.match(snapshot.game.reason, /超时/);
    slow = false;
    await follower.followGame();
    assert.equal(snapshot.game.fresh, true);
    assert.equal(snapshot.game.turn, 5);
  } finally {
    await dll.close();
  }
});

test("losing sight invalidates terrain immediately, even in the same turn", async () => {
  let x = 8;
  let ours = true;
  const dll = await fakePipe(req => req.op === "hello" ? hello() : {
    ...snap(4, req.tiles ? [tile(ours ? x : 0)] : []), human_turn: ours, units: [{x, y:2}]
  });
  try {
    const first = await readGame(dll.name, null, fresh, false, 30_000);
    x = 12;
    const moved = await readGame(dll.name, first.view, first.cursor, false, 30_010);
    assert.deepEqual(moved.view.tiles, [tile(12)]);
    ours = false;
    const between = await readGame(dll.name, moved.view, moved.cursor, false, 30_020);
    assert.deepEqual(between.view.tiles, [tile(0)]);
  } finally { await dll.close(); }
});
