import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { Gate } from "../src/gate.js";
import { createLeaseSync } from "../src/lease-sync.js";
import { packGame, unpackGame, unzipFiles, zipFiles } from "../src/pack.js";
import { DEFAULT_PIPE, managedPipe, pipeRequest, slotPipe } from "../src/pipe.js";
import { startDashboard, type DashboardOptions } from "../src/server.js";
import { sessionEnv } from "../src/session.js";
import { selectedSlot } from "../src/slot.js";

async function fixture(t: TestContext) {
  const base = await mkdtemp(path.join(tmpdir(), "civ2-slot-"));
  const id = randomBytes(6).toString("hex"), root = path.join(base, id);
  const gamesDir = path.join(root, "home", "games");
  await mkdir(gamesDir, { recursive: true });
  const original = process.env;
  process.env = { ...original, CIV2AGENT_SLOT_DIR: root, DASHBOARD_TOKEN: "secret" };
  for (const key of ["CIV2AGENT_GAME", "CIV2AGENT_HOME", "CIV2AGENT_GAMES_DIR"]) delete process.env[key];
  t.after(async () => {
    process.env = original;
    await rm(base, { recursive: true, force: true });
  });
  return { id, base, root, gamesDir };
}

test("slot configuration never falls back to the default installation or an unverified CLI", async t => {
  const { base, root, id, gamesDir } = await fixture(t);
  assert.equal(selectedSlot({}), undefined);
  for (const value of ["", "relative/" + id, path.join(base, "0123456789AF")])
    assert.throws(() => selectedSlot({ CIV2AGENT_SLOT_DIR: value }), /SLOT_DIR/);
  for (const key of ["CIV2AGENT_GAME", "CIV2AGENT_HOME", "CIV2AGENT_GAMES_DIR"])
    assert.throws(() => selectedSlot({ CIV2AGENT_SLOT_DIR: root, [key]: base }), new RegExp(key));
  const env = sessionEnv(gamesDir);
  assert.equal(env.CIV2AGENT_SLOT_DIR, root);
  assert.equal(env.CIV2AGENT_GAMES_DIR, gamesDir);
  assert.equal(env.DASHBOARD_TOKEN, undefined);
  assert.throws(() => sessionEnv(base), /目录/);

  const ctl = path.join(base, "tools.mjs");
  const options: DashboardOptions = { token: "secret", port: 4732, host: "127.0.0.1", python: process.execPath,
    ctl, session: ctl, gamesDir: base, webDir: base, idleMs: 60_000 };
  await assert.rejects(startDashboard(options), /DASHBOARD_PORT/);
  await assert.rejects(startDashboard({ ...options, port: 0 }), /DASHBOARD_PORT/);
  await assert.rejects(startDashboard({ ...options, port: 4821, token: "" }), /DASHBOARD_TOKEN/);
  const marker = path.join(gamesDir, ".lease");
  await writeFile(marker, "keep");
  await writeFile(ctl, 'console.log(JSON.stringify({ok:true,tools:[]}));');
  await assert.rejects(startDashboard({ ...options, port: 4821 }), /civ2ctl/);
  delete process.env.CIV2AGENT_SLOT_DIR;
  await writeFile(ctl, 'console.log(JSON.stringify({ok:false,error:"usage",reason:"wrong directory"}));');
  await assert.rejects(startDashboard({ ...options, gamesDir, port: 0 }), /wrong directory/);
  assert.equal(await readFile(marker, "utf8"), "keep");
});

test("all requests carry a fixed slot, and another game's reply cannot acknowledge a lease", async t => {
  const { base, id, gamesDir } = await fixture(t);
  const target = { ...slotPipe({ id, gamesDir }, process.execPath), script: path.join(base, "fake.mjs") };
  const send = (op: string) => pipeRequest({ op }, { path: target });
  const seen = path.join(base, "requests.log");
  await writeFile(target.script, `import { readFileSync, appendFileSync } from "node:fs";
    const {payload} = JSON.parse(readFileSync(0, "utf8"));
    appendFileSync(${JSON.stringify(seen)}, JSON.stringify(payload)+"\\n");
    console.log(JSON.stringify({slot_id:process.env.REPLY_ID, response:{ok:true}}));`);
  for (const address of [DEFAULT_PIPE, DEFAULT_PIPE + "-" + id, { ...target, gamesDir: base }]) {
    const reply = await pipeRequest({ op: "hello" }, { path: address });
    assert.ok(!reply.ok && reply.error === "cli_fault");
  }
  assert.equal((await pipeRequest({ op: "lease", slot_id: id }, { path: target })).ok, false);
  process.env.REPLY_ID = "other";
  assert.equal((await send("snapshot")).ok, false);
  delete process.env.REPLY_ID;
  assert.equal((await send("hello")).ok, false);
  const gate = new Gate(60_000);
  const sync = createLeaseSync(target, 60_000, () => gate, () => false);
  const lease = String(gate.claim("page", "page").lease);
  assert.equal(await sync.confirm(lease), false);
  process.env.REPLY_ID = id;
  assert.equal(await sync.confirm(lease), true);
  gate.release(lease, "page");
  sync.queueRelease(lease);
  await sync.syncLease();
  assert.equal(sync.hasPending(), false);
  const rows = (await readFile(seen, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(rows.map(r => r.action ?? r.op), ["snapshot", "hello", "hold", "hold", "release"]);
  assert.ok(rows.every(r => r.slot_id === id));
});

test("a stalled spectator cannot occupy the slot's player, menu or lease bridge", async t => {
  const { id, gamesDir } = await fixture(t);
  const target = managedPipe({ id, gamesDir }, process.execPath);
  t.after(() => target.close());
  assert.equal(new Set(Object.values(target.lanes)).size, 4);
  const seen: string[] = [];
  for (const [name, bridge] of Object.entries(target.lanes)) {
    t.mock.method(bridge, "request", async (data: { payload: Record<string, unknown> }) => {
      seen.push(name);
      assert.equal(data.payload.slot_id, id);
      if (name === "observe") return { error: "busy" };
      if (name === "status") assert.deepEqual(data.payload, { op: "player_status", lease: "owner", expected_pid: 42, slot_id: id });
      return { slot_id: id, response: { ok: true } };
    });
  }
  const result = await Promise.all([{ op: "snapshot" }, { op: "player_status", expected_pid: 42, lease: "owner" },
    { op: "lease", action: "hold" }, { op: "menu" }].map(payload => pipeRequest(payload, { path: target })));
  assert.deepEqual(seen, ["observe", "status", "lease", "menu"]);
  assert.deepEqual(result.map(r => r.ok), [false, true, true, true]);
});

test("page login and control cookies belong to one slot on the same host", async t => {
  const { base, id } = await fixture(t);
  const ctl = path.join(base, "tools.mjs");
  await writeFile(ctl, `import path from "node:path";
    const root = process.env.CIV2AGENT_SLOT_DIR;
    console.log(JSON.stringify({ok:process.env.CIV2AGENT_GAMES_DIR===path.join(root,"home","games"),
      slot_id:path.basename(root), profile:"slot-ini-v1", tools:[{name:"state",kind:"observe",description:"",input_schema:{}}]}));`);
  const listener = createServer();
  await new Promise<void>(resolve => listener.listen(0, "127.0.0.1", resolve));
  const { port } = listener.address() as AddressInfo;
  await new Promise<void>(resolve => listener.close(() => resolve()));
  const dash = await startDashboard({ token: "secret", host: "127.0.0.1", port, python: process.execPath,
    ctl, session: ctl, gamesDir: base, webDir: base, idleMs: 60_000 });
  try {
    const url = dash.url + "/play";
    const login = await fetch(dash.url + "/?token=secret", { redirect: "manual" });
    const cookie = login.headers.get("set-cookie")!.split(";")[0];
    assert.equal(cookie, "civ2agent_" + id + "=secret");
    assert.equal((await fetch(url, { headers: { cookie: "civ2agent=secret; civ2agent_111111111111=secret" } })).status, 401);
    const post = await fetch(url, { method: "POST", headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ op: "claim" }) });
    const lease = post.headers.get("set-cookie")!.split(";")[0];
    assert.ok(lease.startsWith("civ2agent_lease_" + id + "="));
    const holding = async (key: string) => (await (await fetch(url, { headers: { cookie: cookie + "; " + key } })).json()).holding;
    assert.equal(await holding(lease.replace("_" + id, "")), false);
    assert.equal(await holding(lease), true);
  } finally { await dash.close(); }
});

test("a saved game can move across slots without importing a process binding", async t => {
  const { id, base, gamesDir } = await fixture(t);
  const dir = path.join(gamesDir, "match");
  const session = { id: "match", status: "paused", lifecycle: 1, record_mode: "generic", turn_records: 2 };
  const bound = { ...session, slot_id: id, game_pid: 123, game_created: "456" };
  await mkdir(path.join(dir, "executions"), { recursive: true });
  await writeFile(path.join(dir, "executions/head.json"), "{}");
  const file = path.join(dir, "session.json");
  await writeFile(file, JSON.stringify(bound));
  const entries = unzipFiles((await packGame(dir)).zip);
  const header = entries.find(entry => entry.name === "session.json")!;
  assert.deepEqual(JSON.parse(header.data.toString()), session);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), bound);
  const destination = path.join(base, "import");
  header.data = Buffer.from(JSON.stringify({ ...bound, slot_id: "000000000000" }));
  assert.equal((await unpackGame(destination, zipFiles(entries), null)).ok, true);
  assert.deepEqual(JSON.parse(await readFile(path.join(destination, "match/session.json"), "utf8")), session);
  await writeFile(file, header.data);
  await assert.rejects(packGame(dir), /对局记录/);
});
