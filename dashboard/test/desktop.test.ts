import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Desktop } from "../src/desktop.js";
import type { DesktopHost, Companion } from "../src/desktop-host.js";
import { Gate, runMutation } from "../src/gate.js";
import type { CliResult } from "../src/cli.js";

const match = { id: "lab", instance_id: "a".repeat(32), game_pid: 42 };
const target = { ...match, session: 3, created: "123456789", desktop: "Civ2Agent-5-6" };
const turn = { id: match.id, instance_id: match.instance_id, turn: 4 };

async function settle() { await new Promise<void>(resolve => setImmediate(resolve)); }

class Window implements Companion {
  private resolve?: (line: string) => void;
  readonly received: string[] = [];
  constructor(public origin: string) {}
  async next() {
    if (this.origin) {
      const name = this.origin;
      this.origin = "";
      return "home " + name;
    }
    return new Promise<string>(resolve => { this.resolve = resolve; });
  }
  send(line: string) { this.received.push(line); }
  stop() { this.resolve?.("stop"); }
  async reply(line: string) {
    assert.ok(this.resolve, "no local question");
    const resolve = this.resolve;
    this.resolve = undefined;
    resolve(line);
    await settle();
  }
}

class Lab implements DesktopHost {
  match = { ...match };
  tick = 100;
  origin = "0-321-0041";
  info = { ...target, ok: true, paused: false, busy: false, unsafe: false, background: true, matches: false };
  state: CliResult = { ok: true, game_pid: 42, in_game: true, desktop_paused: true, background: true,
    turn: 4, year: -3800, civ: {gold: 100}, human: 2,
    difficulty: 5, cities: [], units: [{x: 1}], active_unit: 0, move_unit: 1, tiles: [], diplomacy: [],
    foreign_units: [], foreign_cities: [], dialog: null, dialog_id: null, city_window: null, tax_window: null };
  switchId?: string;
  resumed: string[] = [];
  windows: Window[] = [];
  get win() { return this.windows.at(-1)!; }
  get entered() { return this.windows.filter(win => win.received.includes("enter")).length; }
  stopped = false;
  async active() { return this.match; }
  async inspect() {
    if (this.stopped) throw Error("no process");
    return this.info;
  }
  async board() { return this.state; }
  async exited() { return this.stopped; }
  async control(t: typeof target, action: string, switchId: string, lease?: string) {
    assert.deepEqual(t, target);
    if (action === "freeze") {
      assert.equal(this.info.paused, false);
      this.switchId = switchId;
      this.info.paused = this.info.matches = true;
    } else {
      assert.equal(this.info.paused, true);
      assert.equal(switchId, this.switchId);
      assert.ok(lease);
      this.resumed.push(lease);
      this.info.paused = this.info.matches = false;
    }
    return this.info;
  }
  open() {
    this.windows.push(new Window(this.origin));
    return this.win;
  }
}

function fixture(t: TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), "desktop-"));
  const marker = path.join(root, ".desktop.json");
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const lab = new Lab();
  function start() {
    const gate = new Gate(60_000, () => lab.tick);
    const controller = new Desktop(gate, root, lab, () => {}, async () => {}, () => lab.tick);
    t.after(() => controller.close());
    const request = async (override: CliResult = {}) => {
      const response = await controller.request({ op: "request_desktop", id: match.id,
        instance_id: match.instance_id, revision: gate.view().revision, ...override });
      await settle();
      return response;
    };
    const enter = async (answer = "auto") => {
      assert.equal((await request()).ok, true);
      assert.deepEqual(lab.win.received, ["prompt"]);
      await lab.win.reply(answer);
      assert.deepEqual(lab.win.received, ["prompt","arm"]);
      await lab.win.reply("ready");
      assert.deepEqual(lab.win.received, ["prompt","arm","enter"]);
      await lab.win.reply("entered");
      assert.equal(gate.view().desktop?.phase, "foreground");
    };
    const readback = (lease: string, changes: CliResult = {}) => runMutation(gate, "recover_game", lease, "mcp",
      async () => ({ ...match, ok: true, turn: 4, active: true, running: true, in_game: true, ...changes }));
    return { gate, controller, request, enter, readback };
  }
  return { root, marker, lab, start, ...start() };
}

test("no local consent, stale identity, expired authority, conflict or uncertainty can switch", async t => {
  const {lab, gate, request, marker} = fixture(t);
  const lease = String(gate.claim("player","mcp").lease);
  for (const bad of [{id:"other"}, {instance_id:""}, {revision:0}, {desktop:"Default"}, {approve:true}, {game_pid:42}])
    assert.equal((await request(bad)).ok, false);
  assert.equal(lab.windows.length, 0);
  assert.ok((await request()).ok);
  assert.equal((await request()).error,"busy");
  assert.ok(gate.owns(lease,"mcp"));
  await lab.win.reply("cancel");
  assert.ok(gate.owns(lease,"mcp"));
  assert.ok((await request()).ok);
  lab.tick += 30_000;
  await lab.win.reply("accept");
  assert.ok(gate.owns(lease,"mcp"));
  assert.ok((await request()).ok);
  assert.ok(gate.begin("checkpoint",lease,"mcp").ok);
  gate.end("checkpoint",{ok:true});
  await lab.win.reply("accept");
  assert.ok(gate.owns(lease,"mcp"));
  assert.ok(gate.beginSideWrite());
  assert.equal((await request()).ok,false);
  gate.endSideWrite();
  assert.ok(gate.begin("close_game",lease,"mcp").ok);
  assert.equal((await request()).ok,false);
  gate.end("close_game",{ok:false,error:"timeout"});
  assert.equal((await request()).ok,false);
  assert.equal(existsSync(marker),false);
  assert.equal(lab.entered,0);
});

test("no hotkey/watchdog readiness or changed instance between confirmation and arm", async t => {
  const {lab, gate, request, marker} = fixture(t);
  for (const mode of ["no_hotkey","no_watchdog","changed"]) {
    assert.ok((await request()).ok);
    await lab.win.reply("accept");
    assert.equal(gate.view().desktop?.phase,"freezing");
    if (mode === "changed") lab.match.game_pid++;
    await lab.win.reply(mode === "changed" ? "ready" : mode);
    assert.equal(gate.view().desktop?.phase,"background");
    assert.equal(existsSync(marker),false);
    assert.equal(lab.entered,0);
  }
});

test("writes, events, strategy, saves and old leases stay fenced through fresh recovery", async t => {
  const {lab,gate,request,marker,readback} = fixture(t);
  let workers = 0;
  const prior = String(gate.claim("AI","mcp").lease);
  const blocked = async (lease: string) => {
    for (const source of ["page","mcp"] as const)
      for (const cmd of ["checkpoint","move","write_notes","write_strategy","events","import_save","close_game","respond"]) {
        const response = await runMutation(gate,cmd,lease,source, async () => { workers++; return {ok:true}; });
        assert.equal(response.dispatched,false);
        assert.equal(response.error,"desktop_paused");
      }
    assert.equal(gate.beginSideWrite(),false);
    assert.equal(gate.takeover(gate.view().revision).ok,false);
    assert.ok(existsSync(marker));
    assert.equal(workers,0);
  };
  await request();
  await lab.win.reply("auto");
  await blocked(prior);
  await lab.win.reply("ready");
  assert.equal(readFileSync(marker,"utf8").includes(prior),false);
  await lab.win.reply("entered");
  await blocked(prior);
  assert.equal(gate.claim("new","page").ok,false);
  await lab.win.reply("returned");
  assert.equal(gate.view().desktop?.phase,"recheck");
  assert.ok(gate.view().recovery_required);
  assert.equal(gate.claim("AI","mcp",prior).ok,false);
  const next = String(gate.claim("AI","mcp").lease);
  assert.notEqual(next,prior);
  await blocked(next);
  assert.equal((await readback(prior)).ok,false);
  assert.equal((await readback(next)).recovery_required,false);
  assert.deepEqual(lab.resumed,[next]);
  assert.equal(existsSync(marker),false);
  assert.equal(gate.begin("move",prior,"mcp").ok,false);
  assert.ok(gate.begin("move",next,"mcp").ok);
});

test("each visit binds a new confirmation and a new lease; changed board always needs review", async t => {
  const {lab,gate,enter,readback} = fixture(t);
  let lease = String(gate.claim("AI","mcp").lease);
  for (let i = 0; i < 10; i++) {
    await enter(i === 2 ? "accept" : "auto");
    if (i === 4) lab.state.dialog_id = "42-3";
    if (i === 8) lab.state.units = [{x:2}];
    await lab.win.reply("returned");
    if ([2,4,8].includes(i)) {
      assert.equal(gate.view().desktop?.phase,"review");
      assert.deepEqual(gate.view().desktop?.changes, i === 2 ? [] : [i === 4 ? "弹窗" : "单位"]);
      assert.equal(gate.claim("AI","mcp").ok,false);
      await lab.win.reply("approve");
    }
    assert.equal(gate.view().desktop?.phase,"recheck");
    assert.equal(gate.owns(lease,"mcp"),false);
    lease = String(gate.claim("AI","mcp").lease);
    assert.ok((await readback(lease)).ok);
  }
  assert.equal(new Set(lab.resumed).size,10);
  assert.equal(lab.entered,10);
});

test("wrong desktop, stale PID and changed position during readback cannot thaw a lease", async t => {
  for (const fault of ["origin", "birth", "session", "background", "board", "pid"]) {
    const {lab, gate, enter, readback, marker} = fixture(t);
    await enter();
    if (fault === "origin") lab.origin = "0-702-0042";
    if (fault === "birth") lab.info.created = "8888";
    if (fault === "session") lab.info.session++;
    if (fault === "background") lab.info.background = false;
    await lab.win.reply("returned");
    if (fault === "board" || fault === "pid") {
      const next = String(gate.claim("player","mcp").lease);
      if (fault === "board") lab.state.civ = {gold: 50};
      assert.equal((await readback(next,fault === "pid" ? {game_pid:99} : {})).ok,false);
    }
    assert.equal(gate.view().desktop?.phase,"blocked",fault);
    assert.equal(lab.resumed.length,0);
    assert.ok(existsSync(marker));
  }
});

test("gateway restart keeps file and game fenced until new local review and full readback", async t => {
  const {lab,controller,enter,marker,start} = fixture(t);
  await enter();
  controller.close();
  const {gate,request,readback} = start();
  assert.ok(existsSync(marker));
  assert.equal(gate.view().desktop?.phase,"blocked");
  assert.equal(gate.claim("AI","mcp").ok,false);
  lab.info.background = false;
  await request();
  assert.equal(gate.view().desktop?.phase,"blocked");
  lab.info.background = true;
  await request();
  assert.deepEqual(lab.win.received,["review 128"]);
  await lab.win.reply("approve");
  const lease = String(gate.claim("AI","mcp").lease);
  assert.ok((await readback(lease)).ok);
  assert.equal(lab.entered,1);
  assert.deepEqual(lab.resumed,[lease]);
  assert.equal(existsSync(marker),false);
});

test("watchdog return requires a local decision even with opt-in and an unchanged board", async t => {
  const {lab,gate,enter,marker} = fixture(t);
  await enter();
  await lab.win.reply("forced_return");
  assert.deepEqual(lab.win.received,["review 0"]);
  assert.equal(gate.claim("agent","mcp").error,"desktop_paused");
  await lab.win.reply("cancel");
  assert.equal(gate.view().desktop?.phase,"blocked");
  assert.ok(existsSync(marker));
  assert.equal(lab.resumed.length,0);
});

test("only verified native feedback supplies the two gesture timings and return method", async t => {
  for (const via of ["button", "hotkey", "forced", "invalid"]) {
    const {lab, gate, request, readback, marker} = fixture(t);
    await request();
    await lab.win.reply("auto");
    await lab.win.reply("ready");
    await lab.win.reply("entered 312");
    assert.deepEqual(gate.view().desktop?.visit, { ...match, enter_ms:312 });
    await lab.win.reply(via === "forced" ? "forced_return" : `returned ${via} 97`);
    if (via === "invalid") {
      assert.equal(gate.view().desktop?.phase,"blocked");
      assert.ok(existsSync(marker));
      continue;
    }
    if (via === "forced") {
      assert.equal(gate.view().desktop?.phase,"review");
      assert.deepEqual(gate.view().desktop?.visit,{ ...match, enter_ms:312, via });
      continue;
    }
    assert.equal(gate.view().desktop?.phase,"recheck");
    const lease = String(gate.claim("AI","mcp").lease);
    assert.ok((await readback(lease)).ok);
    assert.deepEqual(gate.view().desktop?.visit,{ ...match, enter_ms:312, via, return_ms:97 });
  }
});

test("an unverified full snapshot cannot authorize a switch or a resume", async t => {
  for (const key of ["desktop_paused","background"]) {
    const {lab,gate,request,marker} = fixture(t);
    await request();
    await lab.win.reply("accept");
    lab.state[key] = false;
    await lab.win.reply("ready");
    assert.ok(existsSync(marker));
    assert.equal(gate.view().desktop?.phase,"blocked");
    assert.equal(lab.entered,0);
    assert.equal(lab.resumed.length,0);
  }
});

test("a rejected readback requires a new local review and an entirely new lease", async t => {
  const {lab,gate,enter,request,readback} = fixture(t);
  await enter();
  await lab.win.reply("returned");
  const stale = String(gate.claim("AI","mcp").lease);
  lab.state.units = [{ x:7 }];
  const refused = await readback(stale);
  assert.equal(refused.error,"desktop_paused");
  assert.equal(refused.dispatched,false);
  assert.equal(refused.recovery_required,true);
  assert.ok((await request()).ok);
  assert.equal(gate.leaseId(),null);
  assert.deepEqual(lab.win.received,["review 8"]);
  await lab.win.reply("approve");
  assert.equal((await readback(stale)).ok,false);
  assert.equal(gate.claim("AI","mcp",stale).ok,false);
  const current = String(gate.claim("AI","mcp").lease);
  assert.ok((await readback(current)).ok);
  assert.deepEqual(lab.resumed,[current]);
});

test("a menu instead of a board may be revisited, never automatically adopted", async t => {
  const {lab,gate,enter,marker} = fixture(t);
  await enter();
  lab.state = {ok:true, in_game:false, game_pid:match.game_pid};
  await lab.win.reply("returned");
  assert.deepEqual(lab.win.received,["manual"]);
  await lab.win.reply("accept");
  await lab.win.reply("ready");
  await lab.win.reply("entered");
  assert.equal(gate.view().desktop?.phase,"foreground");
  assert.equal(lab.entered,2);
  assert.equal(lab.resumed.length,0);
  assert.ok(existsSync(marker));
});

test("manual file use has no resume action, game exit never implies unlocking the match", async t => {
  const {lab,gate,request,marker,enter,readback} = fixture(t);
  await enter();
  lab.info.unsafe = true;
  await lab.win.reply("returned");
  assert.deepEqual(lab.win.received,["manual"]);
  await lab.win.reply("approve");
  assert.equal(gate.view().desktop?.phase,"blocked");
  assert.equal(gate.claim("player","mcp").ok,false);
  await request();
  await lab.win.reply("accept");
  await lab.win.reply("ready");
  await lab.win.reply("entered");
  lab.stopped = true;
  await lab.win.reply("returned");
  assert.deepEqual(lab.win.received,["exited"]);
  await lab.win.reply("approve");
  const lease = String(gate.claim("AI","mcp").lease);
  assert.ok(existsSync(marker));
  const checked = await readback(lease, { running:false, in_game:false, game_pid:null });
  assert.ok(checked.ok);
  assert.equal(checked.active,true);
  assert.equal(lab.resumed.length,0);
  assert.equal(existsSync(marker),false);
});

test("partial freeze and corrupt marker are never treated as an idle desktop", async t => {
  const {lab,gate,request,marker,start} = fixture(t);
  await request();
  await lab.win.reply("accept");
  lab.control = async () => { throw Error("reply lost"); };
  await lab.win.reply("ready");
  assert.equal(gate.view().desktop?.phase,"blocked");
  assert.ok(existsSync(marker));
  writeFileSync(marker,"{");
  const next = start();
  assert.equal(next.gate.claim("AI","mcp").ok,false);
  assert.equal((await next.request()).ok,false);
  assert.equal(lab.entered,0);
});
