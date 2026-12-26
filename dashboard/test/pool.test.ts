import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { Gate } from "../src/gate.js";
import { EMPTY } from "../src/game.js";
import { PlayerLifecycle } from "../src/player-lifecycle.js";
import { createLeaseSync } from "../src/lease-sync.js";
import { packGame, unpackGame, unzipFiles } from "../src/pack.js";
import { Admission } from "../src/pool-worker.js";
import { startDashboard } from "../src/server.js";
import { ownSlot } from "../src/slot.js";
import { SlotBridge } from "../src/slot-bridge.js";

async function fixture(t: TestContext) {
  const base = await mkdtemp(path.join(tmpdir(), "civ2-pool-"));
  const id = randomBytes(6).toString("hex"), root = path.join(base, id);
  const gamesDir = path.join(root, "home", "games");
  await mkdir(gamesDir, { recursive: true });
  const original = process.env;
  process.env = { ...original, CIV2AGENT_SLOT_DIR: root };
  for (const key of ["CIV2AGENT_GAME", "CIV2AGENT_HOME", "CIV2AGENT_GAMES_DIR"]) delete process.env[key];
  t.after(async () => {
    process.env = original;
    await rm(base, { recursive: true, force: true });
  });
  return { id, base, gamesDir };
}

test("admission charges pipe delay against the local deadline, independent of wall time", t => {
  let now = 0;
  let wall = 100000;
  t.mock.method(Date, "now", () => wall);
  const a = new Admission(() => now);
  assert.equal(a.blocked(), "starting");
  const first = a.poll();
  assert.throws(() => a.poll());
  now += 7999;
  a.update({ ...first, reason: null });
  assert.equal(a.blocked(), null);
  const second = a.poll();
  now++;
  assert.equal(a.blocked(), "offline");
  wall -= 3600000;
  a.update({ ...second, reason: null });
  assert.equal(a.blocked(), null);
  const stale = a.poll();
  now += 8000;
  a.update({ ...stale, reason: null });
  assert.equal(a.blocked(), "offline");
  for (let i = 0; i < 100; i++) {
    const poll = a.poll();
    now += 2000;
    wall += i % 2 ? -3600000 : 3600001;
    a.update({ ...poll, reason: null });
    assert.equal(a.blocked(), null);
  }
  // Local monotonic time before the challenge also fails closed.
  now -= 2001;
  assert.equal(a.blocked(), "offline");
});

test("only a fresh matching poll can reopen admission", () => {
  let now = 10000;
  const a = new Admission(() => now);
  a.poll();
  now += 8001;
  assert.equal(a.blocked(), "offline");
  a.update({ poll:1, reason:null });
  assert.equal(a.blocked(), "offline");
  for (const bad of [null, {}, { at: now, reason:null }, { poll:1, reason:null },
    { poll: 99, reason:null }, { reason:null }, { reason:"unknown" }, { reason:0 }]) {
    a.poll();
    a.update(bad);
    assert.equal(a.blocked(), "offline");
  }
  for (const reason of ["starting", "offline", "resource_pressure", null]) {
    const poll = a.poll();
    a.update({ ...poll, reason });
    assert.equal(a.blocked(), reason);
    a.update({ ...poll, reason:null });
    assert.equal(a.blocked(), "offline");
  }
  for (const bad of [{reason:"unknown"}, {}, {reason:null, at:0}]) {
    a.update({ ...a.poll(), ...bad });
    assert.equal(a.blocked(), "offline");
  }
  const last = a.poll();
  a.drain();
  a.update({ ...last, reason: null });
  assert.equal(a.blocked(), "draining");
  assert.throws(() => a.poll());
});

test("a granted token cannot initiate a game after admission closes", async t => {
  const {gamesDir} = await fixture(t);
  let now = 1000;
  const admission = new Admission(() => now);
  const gate = new Gate(60000, () => now);
  const lifecycle = new PlayerLifecycle({gamesDir, gate, playTools:[], python:"", ctl:"", session:"",
    readSnapshot:() => EMPTY, onActivity() {}, poolBlock:admission.blocked}, "admin", () => now);
  const grant = {op:"grant", task_id:"job", request_id:"first", record_mode:"managed", ttl_seconds:10,
    token_sha256:createHash("sha256").update("player").digest("hex")};
  assert.equal(lifecycle.control(grant).error, "busy");
  admission.update({...admission.poll(), reason:null});
  assert.equal(lifecycle.control({...grant, record_mode:"generic"}).error, "usage");
  assert.equal(lifecycle.control(grant).ok, true);
  const scope = lifecycle.authenticate("player")!;
  admission.drain();
  for (const command of ["start_game", "resume_game"]) {
    const result = await scope.call(command, {request_id:"start"}, async () => assert.fail("dispatched"));
    assert.equal(result.error, "busy");
  }
  assert.equal(lifecycle.idleForRestart(), false);
  now += 10001;
  assert.equal(lifecycle.idleForRestart(), true);
});

test("a new port cannot take a live or uncertain slot", async t => {
  const { gamesDir } = await fixture(t);
  const release = await ownSlot(gamesDir);
  await assert.rejects(ownSlot(gamesDir), { code: "EEXIST" });
  await release();
  const second = await ownSlot(gamesDir);
  const marker = path.join(gamesDir, ".gateway-owner");
  await writeFile(marker, "preserve");
  await assert.rejects(second(), /归属/);
  assert.equal(await readFile(marker, "utf8"), "preserve");
});

test("lease release belongs to the exited process only", () => {
  const gate = new Gate(60000);
  const sync = createLeaseSync("unused", 60000, () => gate, () => false);
  const lease = String(gate.claim("page", "page").lease);
  sync.queueRelease(lease);
  assert.equal(sync.hasPending(), true);
  sync.confirmedExit();
  gate.release(lease, "page");
  sync.queueRelease(lease);
  assert.equal(sync.needsSync(), false);
  gate.claim("page", "page");
  assert.equal(sync.needsSync(), true);
});

test("bridge reuses its interpreter, rejects overlaps, never replays on lost or late replies", async t => {
  const { base } = await fixture(t);
  const script = path.join(base, "echo.py");
  await writeFile(script, `import json, sys, time
count = 0
for line in sys.stdin:
    x = json.loads(line)
    count += 1
    if x.get("hang"):
        time.sleep(5)
    print(json.dumps({"id": x["id"] + x.get("wrong", 0), "value": {"count": count}}), flush=True)
`);
  const bridge = new SlotBridge(process.platform === "win32" ? "python" : "python3", script, process.env);
  try {
    const first = bridge.request({}, 5000);
    assert.equal((await bridge.request({}, 5000)).error, "busy");
    assert.deepEqual(await first, {count: 1});
    assert.deepEqual(await bridge.request({}, 5000), {count: 2});
    assert.equal((await bridge.request({wrong: 1}, 5000)).error, "cli_fault");
    assert.deepEqual(await bridge.request({}, 5000), {count: 1});
    assert.equal((await bridge.request({hang: true}, 50)).error, "timeout");
    assert.deepEqual(await bridge.request({}, 5000), {count: 1});
  } finally { bridge.close(); }
  assert.equal((await bridge.request({}, 5000)).error, "cli_fault");
});

test("managed exports retain PID evidence and discard all authority on import", async t => {
  const { base, gamesDir, id } = await fixture(t);
  const dir = path.join(gamesDir, "saved");
  const session = { id: "saved", status: "paused", lifecycle: 1, record_mode: "managed", turn_records: 2 };
  await mkdir(path.join(dir, "executions"), { recursive: true });
  await writeFile(path.join(dir, "executions/head.json"), "{}");
  await writeFile(path.join(dir, "session.json"), JSON.stringify({ ...session,
    slot_id: id, game_pid: 286, game_created: "54213" }));
  const {zip} = await packGame(dir);
  const header = unzipFiles(zip).find(entry => entry.name === "session.json")!;
  assert.deepEqual(JSON.parse(header.data.toString()), { ...session, game_pid: 286 });
  const dest = path.join(base, "dest");
  assert.equal((await unpackGame(dest, zip, null)).ok, true);
  assert.deepEqual(JSON.parse(await readFile(path.join(dest, "saved/session.json"), "utf8")), session);
});

test("private mock gateway only advertises the exact authenticated idle slot", async t => {
  const {base, id, gamesDir} = await fixture(t);
  const ctl = path.join(base, "fake.mjs");
  await writeFile(ctl, `console.log(JSON.stringify({ ok:true,slot_id:"${id}",profile:"slot-ini-v1",
    tools:[{name:"state",kind:"observe",description:"",input_schema:{}}] }));`);
  const listener = createServer();
  await new Promise<void>(resolve => listener.listen(0, "127.0.0.1", resolve));
  const { port } = listener.address() as AddressInfo;
  await new Promise<void>(resolve => listener.close(() => resolve()));
  const token = randomBytes(32).toString("hex");
  const poolId = randomBytes(6).toString("hex");
  const admission = new Admission();
  const opt = {token, host: "127.0.0.1", port, python: process.execPath, ctl, session: ctl,
    gamesDir, webDir: base, idleMs: 60000, pool: {poolId, slotId:id, blocked:admission.blocked}};
  await assert.rejects(startDashboard({...opt, port:4733}), /受管/);
  const dash = await startDashboard(opt);
  let closed = false;
  try {
    const headers = { authorization:"Bearer " + token };
    const status = async () => (await fetch(dash.url + "/pool/status", { headers })).json();
    assert.equal((await fetch(dash.url + "/pool/status")).status, 403);
    assert.equal((await fetch(dash.url + "/play", { headers })).status, 403);
    assert.equal((await fetch(dash.url + "/games", { headers })).headers.get("x-civ2-slot"), id);
    assert.equal((await status()).reason, "starting");
    admission.update({ ...admission.poll(), reason:null });
    assert.equal((await status()).reason, "profile_unavailable");
    const profile = path.join(path.dirname(gamesDir), id + ".ini");
    await writeFile(profile, "");
    assert.deepEqual(await status(), {ok:true, slotId:id, poolId, profile:"slot-ini-v1", available:true});
    await writeFile(profile, "changed by the game");
    assert.equal((await status()).available, true);
    for (const name of [".checkpoint-prior.pending", ".turn-prior.pending"]) {
      const stale = path.join(gamesDir, name);
      await writeFile(stale, "incomplete");
      const blocked = await status();
      assert.equal(blocked.available, false);
      assert.equal(blocked.reason, "recovery_required");
      await rm(stale);
      assert.equal((await status()).available, true);
    }
    const lock = path.join(gamesDir, ".active");
    await writeFile(lock, "unknown");
    assert.equal((await status()).available, false);
    const duringSave = path.join(gamesDir, ".checkpoint-active.pending");
    await writeFile(duringSave, "writing");
    assert.equal((await status()).reason, "busy");
    await rm(duringSave);
    assert.equal(await dash.requestShutdown(), false);
    await rm(lock);
    admission.drain();
    assert.equal((await status()).reason, "draining");
    assert.equal(closed = await dash.requestShutdown(), true);
  } finally { if (!closed) await dash.close(); }
});
