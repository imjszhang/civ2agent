import assert from "node:assert/strict";
import net from "node:net";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { readGame, type ReadCursor } from "../src/game.js";
import { pipeRequest } from "../src/pipe.js";
import type { TileBrief } from "../src/types.js";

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

function hello(protocol = 4): Record<string, unknown> {
  return { ok: true, protocol, in_game: true, dialog_open: false, city_window: null, tax_window: null };
}

function snap(turn: number, tiles: TileBrief[]): Record<string, unknown> {
  return {
    ok: true, in_game: true, turn, year: -2000, civ: { name: "罗马" },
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

test("the same turn reuses the map", async () => {
  const dll = await fakePipe(req => (req.op === "hello" ? hello() : snap(4, req.tiles === false ? [] : [tile(1)])));
  try {
    const now = 10_000;
    const first = await readGame(dll.name, null, fresh, false, now);
    assert.equal(first.view.turn, 4);
    assert.deepEqual(first.view.tiles, [tile(1)]);
    assert.equal(first.cursor.protocol, 4);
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
    assert.equal(next.view.connected, true);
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
  assert.match(next.view.reason, /没有开/);
});

test("a game that is not open is an empty picture", async () => {
  const read = await readGame(pipeName(), null, fresh, false);
  assert.equal(read.view.connected, false);
  assert.equal(read.view.tiles.length, 0);
  assert.match(read.view.reason, /没有开/);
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
