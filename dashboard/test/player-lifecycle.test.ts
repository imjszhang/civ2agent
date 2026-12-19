import { strict as assert } from "node:assert";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { CliResult } from "../src/cli.js";
import { EMPTY } from "../src/game.js";
import { Gate, runMutation } from "../src/gate.js";
import { fingerprint } from "../src/journal.js";
import { PlayerLifecycle } from "../src/player-lifecycle.js";
import type { PlayerScope } from "../src/player.js";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const write = (file: string, data: unknown) => writeFileSync(file, JSON.stringify(data));
const base = { id: "match", instance_id: "1".repeat(32), turn: 3, game_pid: 42, player_view: 1,
  created: "original", title: "original-title", status: "active", latest_save: "T0003.SAV", turn_records: 2, record_mode: "generic", lifecycle: 1 };
const { id, instance_id, turn } = base;
const board = { ...base, ok: true, in_game: true, civ: { name: "A" }, cities: [], tiles: [],
  units: [{ id: 3456, index: 123 }], active_unit: 123 };
const raw = (value: CliResult) => async () => value;

function createGame(dir:string) {
  mkdirSync(path.join(dir,"executions"), {recursive:true});
  write(path.join(dir,"executions","head.json"),{seq:0,hash:""});
}

function fixture(t: TestContext) {
  const gamesDir = mkdtempSync(path.join(tmpdir(), "civ2-life-"));
  t.after(() => rmSync(gamesDir, { recursive: true, force: true }));
  const dir = path.join(gamesDir, id);
  const lock = path.join(gamesDir, ".active");
  const session = path.join(dir, "session.json");
  const file = path.join(gamesDir, ".player-lifecycle.json");
  let now = 0;
  const clock = () => now;
  function gateway(confirm?: (lease: string) => Promise<boolean>, onHolder?: () => void) {
    const gate = new Gate(60000, clock, onHolder, confirm, gamesDir);
    let menu = raw({ ok: false });
    const lifecycle = new PlayerLifecycle({ gamesDir, gate, playTools: [], session: "", python: "",
      ctl: "", readSnapshot: () => EMPTY, readMenu: () => menu(), onActivity() {} }, "admin", clock);
    const control = (op: string, args: CliResult = {}) =>
      lifecycle.control({ op, task_id: "a", request_id: randomUUID(), ...args });
    const grant = (token: string, args?: CliResult) => control("grant", { token_sha256: sha(token), record_mode: "generic", ...args });
    const player = (token: string) => {
      const scope = lifecycle.authenticate(token);
      assert.ok(scope);
      return scope;
    };
    async function claim(scope: PlayerScope) {
      const r = await scope.call("claim", { client: "client" }, async () => gate.claim("client", "mcp"));
      assert.ok(r.ok);
      return r.lease as string;
    }
    async function mutate(scope: PlayerScope, command: string, lease: string, args: CliResult, run: () => Promise<CliResult>) {
      const input = { lease, ...(command === "start_game" ? {} : { id, instance_id, turn }), ...args };
      return scope.call(command, input, a => runMutation(gate, command, lease, "mcp", run, undefined,
        args.request_id as string, a));
    }
    async function start(beforeReturn?: () => void) {
      assert.ok(grant("first", { ttl_seconds: 10 }).ok);
      const p = player("first"), lease = await claim(p);
      await mutate(p, "start_game", lease, { request_id: "start", title: base.title }, async () => {
        createGame(dir);
        write(session, base);
        write(lock, { id, instance_id, dir });
        beforeReturn?.();
        return { ok: true, ...base };
      });
      return { p, lease };
    }
    return { lifecycle, control, grant, player, claim, mutate, start, gate,
      setMenu(read: typeof menu) { menu = read; } };
  }
  return { gateway, file, session, lock, dir, advance(ms: number) { now += ms; } };
}

test("a lost start reply and a crash after journal commit restore one owner, never the old bearer", async t => {
  const f = fixture(t), first = f.gateway();
  let snapshot!: Buffer;
  await first.start(() => { snapshot = readFileSync(f.file); });
  assert.equal(first.control("status").id, id);
  writeFileSync(f.file, snapshot);
  const second = f.gateway();
  assert.equal(second.control("status").status, "active");
  assert.equal(second.control("status").granted, false);
  assert.equal(second.lifecycle.authenticate("first"), undefined);
  assert.equal(second.lifecycle.authenticate("legacy"), undefined);
  for (const attempt of [{ task_id: "foreign", id }, { id: "imported" }, {}, { task_id: "another" }])
    assert.equal(second.grant("unused", attempt).ok, false);
  assert.equal(second.grant("first", { id }).error, "forbidden");
  assert.equal(second.grant("second", { id }).ok, true);
  const p = second.player("second");
  assert.equal((await p.call("start_game", {}, raw({ ok: true }))).ok, false);
  const receipt = (await p.call("read_game", { request_id: "start" }, raw({}))).requested_write as CliResult;
  assert.equal(receipt.ok, true);
  assert.equal(receipt.id, id);
});

test("an expired player's client cannot retake or modify a successor's game even after release", async t => {
  const f = fixture(t), gateway = f.gateway();
  const { p, lease } = await gateway.start();
  const { generation } = gateway.control("status");
  f.advance(11000);
  const second = gateway.grant("fresh", { id, generation });
  assert.ok(second.ok && second.granted);
  const fresh = gateway.player("fresh");
  await gateway.claim(fresh);
  const stale = { id, generation };
  assert.equal(gateway.grant("late", stale).error, "wrong_generation");
  for (const op of ["stop", "revoke", "register"])
    assert.equal(gateway.control(op, stale).error, "wrong_generation");
  let invoked = 0;
  const write = await p.call("end-turn", { ...stale, instance_id, turn, lease, request_id: "late-write" },
    async () => { invoked++; return { ok: true }; });
  assert.equal(write.ok, false);
  assert.equal(invoked, 0);
  assert.equal(gateway.control("status").held_by_task, true);
  assert.equal(gateway.control("revoke", { generation: second.generation }).granted, false);
  assert.equal(gateway.control("status").busy, false);
  assert.equal(gateway.grant("late", stale).error, "wrong_generation");
  assert.equal(gateway.lifecycle.authenticate("late"), undefined);
  assert.ok(gateway.grant("third", { id, generation: second.generation }).ok);
});

test("handoff requires a fresh lease, recovery, complete state, new references and a matching record mode", async t => {
  const f = fixture(t), a = f.gateway();
  const { p, lease } = await a.start();
  const old = (await p.call("state", {}, raw(board))).active_unit;
  assert.equal(a.control("revoke").granted, false);
  assert.equal((await p.call("list_games", {}, raw({}))).ok, false);
  const b = f.gateway();
  assert.ok(b.grant("next", { id, action_turn_limit: turn }).ok);
  const q = b.player("next"), current = await b.claim(q);
  assert.notEqual(lease, current);
  const action = { id, instance_id, turn, lease: current, request_id: "move", unit: old };
  const unverified = () => q.call("move", action, raw({ ok: true }));
  assert.equal((await unverified()).next, "recover_game");
  assert.equal(b.control("status").held_by_task, true);
  assert.equal(b.control("status").verification_required, "recover_game");
  assert.equal((await q.call("recover_game", { ...action, lease }, raw(board))).error, "forbidden");
  const recovered = { ...base, ok: true, state: board, in_game: true };
  assert.equal((await q.call("recover_game", { id, instance_id, lease: current }, raw(recovered))).ok, true);
  await q.call("state", { only: "units" }, raw(board));
  assert.equal((await unverified()).next, "state");
  assert.equal(b.control("status").verification_required, "state");
  const fresh = (await q.call("state", {}, raw(board))).active_unit;
  assert.notEqual(old, fresh);
  assert.equal((await unverified()).error, "forbidden");
  assert.equal((await q.call("move", { ...action, unit: fresh, plan_id: "new" }, raw({ ok: true }))).ok, false);
  assert.equal((await q.call("end-turn", action, raw({ ok: true }))).error, "turn_limit_reached");
  const move = await b.mutate(q, "move", current, { ...action, unit: fresh },
    raw({ ok: true, dispatched: true, game_pid: base.game_pid, turn_after: turn }));
  assert.equal(move.ok, true);
  assert.doesNotMatch(readFileSync(f.file, "utf8"), new RegExp(current + "|" + lease));
});

test("in-flight operations drain before rotation, stop has pause priority, expiry revokes writers", async t => {
  const f = fixture(t), a = f.gateway();
  const { p, lease } = await a.start();
  await p.call("state", {}, raw(board));
  const r = await a.mutate(p, "rates", lease, { request_id: "n" }, async () => {
    assert.equal(a.control("stop", { rotate: true }).rotating, true);
    assert.equal(a.control("revoke").error, "busy");
    assert.equal(a.grant("next", { id }).error, "busy");
    return { ok: true };
  });
  assert.ok(r.ok);
  assert.equal((await p.call("read_game", {}, raw({}))).rotating, true);
  assert.equal(a.control("stop").rotating, false);
  assert.equal(a.control("stop", { rotate: true }).rotating, false);
  assert.equal((await p.call("rates", { turn }, raw({ ok: true }))).error, "segment_stopped");
  f.advance(10000);
  assert.equal(a.lifecycle.authenticate("first"), undefined);
  assert.equal((await p.call("state", {}, raw(board))).ok, false);
  assert.equal(a.grant("after", { id, turn_limit: turn }).ok, true);
  assert.equal(a.gate.owns(lease, "mcp"), false);
  const after = a.player("after");
  assert.equal((await after.call("read_game", {}, raw({}))).turn_limit_reached, true);
  assert.equal((await after.call("rates", { id }, raw({}))).error, "turn_limit_reached");
});

test("pause survives restart and another task, resume only the exact owned save with a new instance", async t => {
  const f = fixture(t), a = f.gateway();
  const { p, lease } = await a.start();
  await p.call("state", {}, raw(board));
  const paused = { ...base, status: "paused", restored_instance: instance_id, latest_save: "P0003-1a123456.SAV" };
  await a.mutate(p, "close_game", lease, { request_id: "close" }, async () => {
    write(f.session, paused);
    rmSync(f.lock);
    return { ...paused, ok: true, saved: true, exited: true, restored: true, unlocked: true };
  });
  const b = f.gateway();
  assert.equal(b.control("status").status, "paused");
  assert.equal(b.grant("forged", { task_id: "b", id }).ok, false);
  assert.ok(b.grant("other", { task_id: "b" }).ok);
  const other = b.player("other");
  await b.claim(other);
  assert.equal(b.control("status").held, true);
  assert.equal(b.control("status").held_by_task, false);
  assert.equal(b.control("status", { task_id: "b" }).held_by_task, true);
  assert.deepEqual((await other.call("list_games", {}, raw({}))).games, []);
  assert.equal((await other.call("read_record", { id, part: "notes" }, raw({}))).ok, false);
  assert.ok(b.control("revoke", { task_id: "b" }).ok);
  write(f.session, { ...paused, created: "forged" });
  assert.equal(b.grant("next", { id }).ok, false);
  write(f.session, paused);
  assert.ok(b.grant("next", { id }).ok);
  const q = b.player("next"), next = await b.claim(q);
  const resumed = { ...base, instance_id: "2".repeat(32), game_pid: 123 };
  const r = await b.mutate(q, "resume_game", next, { request_id: "resume" }, async () => {
    write(f.session, resumed);
    write(f.lock, { ...resumed, dir: f.dir });
    return { ...resumed, ok: true, attached: false, loaded: paused.latest_save, pause_verified: true };
  });
  assert.equal(r.loaded, paused.latest_save);
  assert.equal(r.instance_id, resumed.instance_id);
  assert.ok(existsSync(f.lock));
  write(f.file, {});
  assert.equal(f.gateway().grant("fail", { id }).ok, false);
});

test("committed end-turn and close survive a lost gateway reply without replay", async t => {
  const f = fixture(t), a = f.gateway();
  const { p, lease } = await a.start();
  await p.call("state", {}, raw(board));
  let image!: Buffer;
  const next = { ...base, turn: 4, latest_save: "T0004.SAV" };
  await a.mutate(p, "end-turn", lease, { request_id: "advance" }, async () => {
    image = readFileSync(f.file);
    write(f.session, next);
    return { ...next, ok: true, dispatched: true, turn_before: turn, turn_after: 4, turn_advanced: true };
  });
  writeFileSync(f.file, image);
  const b = f.gateway();
  assert.equal(b.control("status").turn, 4);
  assert.ok(b.grant("after-turn", { id, turn_limit: 4 }).ok);
  const q = b.player("after-turn"), current = await b.claim(q);
  const proof = (await q.call("read_game", { request_id: "advance" }, raw({}))).requested_write as CliResult;
  assert.equal(proof.turn_after, 4);
  assert.equal(proof.turn_advanced, true);
  await q.call("recover_game", { id, instance_id, lease: current }, raw({
    ...next, ok: true, state: { ...board, turn: 4 }, in_game: true,
  }));
  await q.call("state", {}, raw({ ...board, turn: 4 }));
  const result = await b.mutate(q, "close_game", current, { request_id: "pause", turn: 4 }, async () => {
    image = readFileSync(f.file);
    const paused = { ...next, status: "paused", restored_instance: instance_id };
    write(f.session, paused);
    rmSync(f.lock);
    return { ...paused, ok: true, saved: true, exited: true, restored: true, unlocked: true };
  });
  assert.ok(result.ok);
  writeFileSync(f.file, image);
  const c = f.gateway(), status = c.control("status");
  assert.equal(status.status, "paused");
  assert.equal(status.latest_save, "T0004.SAV");
  assert.equal(status.held, false);
  assert.equal(c.grant("unauthorized").ok, false);
  assert.equal(c.grant("after-close", { id }).ok, true);
  const r = c.player("after-close");
  const close = (await r.call("read_game", { request_id: "pause" }, raw({}))).requested_write as CliResult;
  assert.equal(close.ok, true);
  assert.equal(close.command, "close_game");
});

test("only an explicit confirmed outcome and restored files permit a fresh game after an ending", async t => {
  const f = fixture(t), a = f.gateway();
  await a.start();
  assert.ok(a.control("revoke").ok);
  const another = () => a.grant("another", { task_id: "another" });
  rmSync(f.lock);
  for (const data of [
    { status: "interrupted", progress_gap: true }, { status: "ended" }, { status: "ended", outcome: "alleged" },
  ]) {
    write(f.session, { ...base, ...data });
    assert.equal(a.control("status").recovery_required, true);
    assert.equal(another().ok, false);
  }
  const ended = { ...base, status: "ended", outcome: "victory" };
  write(f.session, ended);
  assert.equal(a.control("status").status, "ended");
  assert.equal(another().ok, false);
  write(f.session, { ...ended, restored_instance: instance_id });
  assert.equal(a.control("status").outcome, "victory");
  assert.equal(a.grant("reopen", { id }).ok, false);
  assert.ok(another().ok);
});

test("a lost start may release without clearing pending and recover through the trusted journal on this gateway", async t => {
  const f = fixture(t), a = f.gateway();
  assert.equal(a.grant("one", { request_id: "grant-one" }).grant_request_id, "grant-one");
  const p = a.player("one"), lease = await a.claim(p);
  const lost = await a.mutate(p, "start_game", lease, { request_id: "uncertain" }, async () => {
    createGame(f.dir);
    write(f.lock, { id, instance_id, dir: f.dir });
    write(f.session, base);
    return { ok: false, error: "timeout" };
  });
  assert.equal(lost.recovery_required, true);
  assert.equal((await p.call("claim", {}, raw({ ok: true }))).error, "recovery_required");
  assert.equal((await p.call("release", { lease }, async () => a.gate.release(lease, "mcp"))).ok, true);
  const revoked = a.control("revoke");
  assert.equal(revoked.held, false);
  assert.equal(revoked.pending_request_id, "uncertain");
  assert.equal(a.control("status").status, "recovery_required");
  assert.equal(a.grant("two", { id }).ok, false);
  const owner = String(a.gate.claim("trusted", "mcp").lease);
  const recover = () => runMutation(a.gate, "recover_game", owner, "mcp", raw({
    ...base, active: true, in_game: true, ok: true,
  }), undefined, undefined, { id, instance_id, turn, resolve_request_id: "uncertain" });
  assert.equal((await recover()).recovery_required, true);
  assert.equal(a.control("status").id, undefined);
  write(path.join(f.dir, "log.jsonl"), { command: "session new", session_id: id,
    instance_id, request_id: "uncertain", response: { ...base, ok: true } });
  assert.equal((await recover()).recovery_required, false);
  a.gate.release(owner, "mcp");
  // A normal status query would now settle the pending entry. A receipt
  // query cannot do so, even with a corroborated gate record.
  const before = readFileSync(f.file);
  const inspect = () => a.control("receipt", {grant_request_id:"grant-one",
    generation:revoked.generation,action_request_id:"uncertain"});
  assert.equal(inspect().live, false);
  assert.deepEqual(readFileSync(f.file), before);
  const restored = a.control("status");
  assert.equal(restored.status, "active");
  assert.equal(restored.id, id);
  assert.equal(restored.pending_request_id, undefined);
  assert.ok(a.grant("two", { id }).ok);
  assert.equal((await a.player("two").call("start_game", {}, raw({ ok: true }))).ok, false);
});

test("live writes verify the DLL under the gate lock, not during creation or read-only recovery", async t => {
  const f = fixture(t);
  const checked: string[] = [];
  let synced = false, writes = 0;
  const a = f.gateway(async lease => {
    checked.push(lease);
    return synced;
  });
  const { p, lease } = await a.start();
  assert.equal(checked.length, 0);
  await p.call("state", {}, raw(board));
  const run = async () => { writes++; return { ok: true }; };
  for (const op of ["rates", "end-turn"]) {
    const reply = await a.mutate(p, op, lease, { request_id: op }, run);
    assert.equal(reply.error, "lease_unsynced");
    assert.equal(reply.dispatched, false);
  }
  assert.deepEqual(checked, [lease, lease]);
  assert.equal(writes, 0);
  assert.ok(a.control("revoke").ok);
  assert.ok(a.grant("next", { id }).ok);
  const q = a.player("next"), next = await a.claim(q);
  const recovered = await q.call("recover_game", { id, instance_id, lease: next }, async input =>
    runMutation(a.gate, "recover_game", next, "mcp", raw({ ...base, ok: true, state: board, in_game: true }),
      undefined, undefined, input));
  assert.ok(recovered.ok);
  assert.equal(checked.length, 2);
  await q.call("state", {}, raw(board));
  synced = true;
  assert.ok((await a.mutate(q, "rates", next, { request_id: "sync" }, run)).ok);
  assert.equal(writes, 1);
  assert.deepEqual(checked, [lease, lease, next]);
});

test("protect is restricted to a live owned match and stale management operations cannot affect it", async t => {
  const f = fixture(t), a = f.gateway();
  assert.equal(a.grant("invalid", { protect: true }).ok, false);
  await a.start();
  const first = a.control("revoke");
  const b = f.gateway();
  assert.equal(b.control("status").grant_request_id, first.grant_request_id);
  const second = b.grant("protect", { id, protect: true, request_id: "trusted-request" });
  assert.equal(second.protect, true);
  assert.equal(second.grant_request_id, "trusted-request");
  for (const op of ["stop", "revoke"])
    assert.equal(b.control(op, { generation: first.generation }).error, "wrong_generation");
  const q = b.player("protect"), lease = await b.claim(q);
  await q.call("recover_game", { id, instance_id, lease }, raw({ ...base, ok: true, state: board, in_game: true }));
  await q.call("state", {}, raw(board));
  for (const name of ["start_game", "resume_game", "move", "end-turn", "close-city", "respond"]) {
    const denied = await q.call(name, { id, instance_id, lease, dialog_id: "current" }, raw({ ok: true }));
    assert.equal(denied.error, "protected");
    assert.equal(denied.dispatched, false);
  }
  assert.equal(b.control("revoke", { generation: second.generation }).held, false);
});

const menu = (n: number, changes: CliResult = {}) => ({
  ok: true, game_pid: 42, turn: 4, in_game: true, dialog_id: "42-" + n,
  dialog: { title: "advisor " + n, buttons: ["确定"] },
  city_window: { modal: true, city: null, name: null }, tax_window: null, lease: { client: "client" }, ...changes,
});
const modal = (n: number, turn_after = 4) => ({
  ok: true, action_applied: true, effect: "applied", turn_after, dialog_id: "42-" + n, requires_response: true,
  checkpoint: { ok: false, pending: true, verified: false, turn: turn_after, error: "modal_open" },
});
const answered = (turn_after: number) => ({
  ok: true, turn_after, requires_response: false, action_applied: true, effect: "applied", window_resolved: true,
  checkpoint: { ok: true, verified: true, turn: turn_after },
});

async function managed(t: TestContext, arrival: CliResult = modal(1)) {
  const f = fixture(t), a = f.gateway();
  const g = a.grant("seg", { record_mode: "managed" });
  const p = a.player("seg"), lease = await a.claim(p);
  const active = { ...base, saved_turn: turn, record_mode: "managed" };
  const result = await a.mutate(p, "start_game", lease, { request_id: "start" }, async () => {
    createGame(f.dir);
    write(f.session, active);
    write(f.lock, { id, instance_id, dir: f.dir });
    return { ok: true, ...active };
  });
  assert.ok(result.ok);
  await p.call("state", {}, raw(board));
  const head = path.join(f.dir, "executions", "head.json");
  let seq = 140;
  const register = (n: number, action_request_id: string = randomUUID(), args: CliResult = {}) =>
    a.lifecycle.controlLive({ op: "register", task_id: "a", request_id: randomUUID(), generation: g.generation,
      id, instance_id, turn: 4, action_request_id, action: "respond", parameters: { dialog_id: "42-" + n, option: 1 }, ...args });
  async function act(action: string, expected: number, parameters: CliResult, outcome: CliResult,
      request_id: string = randomUUID()) {
    const reg = await register(0, request_id, { action, turn: expected, parameters });
    assert.ok(reg.registered, JSON.stringify(reg));
    const r = await a.mutate(p, action, lease, { ...parameters, request_id, turn: expected }, async () => {
      if ((outcome.checkpoint as CliResult)?.verified)
        write(f.session, { ...active, turn: outcome.turn_after, saved_turn: outcome.turn_after,
          latest_save: "T000" + outcome.turn_after + ".SAV" });
      write(head, { seq: seq += 2, hash: sha(request_id) });
      return { dispatched: true, turn_before: expected, game_pid: base.game_pid, acknowledgement: false,
        turn_advanced: expected !== outcome.turn_after, record_seq: seq, ...outcome };
    });
    assert.ok(r.dispatched, JSON.stringify(r));
  }
  const observe = (n: number, changes: CliResult = {}) => {
    const read = raw(menu(n, changes));
    a.setMenu(read);
    return p.call("dialog", {}, read);
  };
  const page = (n: number, outcome: CliResult) => act("respond", 4, { dialog_id: "42-" + n, option: 1 }, outcome);
  await act("end-turn", 3, {}, arrival, "advance");
  return { ...a, ...f, p, lease, register, head, observe, act, page, active, g };
}

test("managed v2 can answer each confirmed dialog while the new turn checkpoint is pending", async t => {
  const a = await managed(t);
  await a.observe(1);
  await a.page(1, modal(2));
  await a.observe(2);
  await a.page(2, answered(4));
  assert.equal(a.control("status").status, "active");
  await a.act("end-turn", 4, {}, { ...modal(3), ok: false, effect: "unknown", error: "modal_open", action_applied: null });
  assert.equal(a.control("status").recovery_required, true);
  await a.observe(4);
  assert.equal((await a.register(4)).error, "recovery_required");
  await a.observe(3);
  await a.page(3, modal(4));
  await a.observe(4);
  await a.page(4, modal(5));
  await a.observe(5);
  await a.page(5, answered(5));
  assert.equal(a.control("status").recovery_required, false);
  assert.equal(a.control("status").turn, 5);
});

test("only direct, bound observations can replace an arrival dialog, even after an intermediate answer", async t => {
  const a = await managed(t);
  const original = structuredClone(a.gate.writeStatus("advance").requested_write);
  a.setMenu(raw(menu(2)));
  await a.p.call("read_game", {}, raw(menu(2)));
  assert.equal((await a.register(2)).error, "recovery_required");
  await a.observe(2);
  assert.equal((await a.register(1)).error, "recovery_required");
  assert.equal((await a.register(2, "underlying", { action: "close-city" })).ok, false);
  assert.equal((await a.register(2, "skip", { action: "end-turn", parameters: {} })).ok, false);
  assert.equal((await a.register(2, "repeat", { action: "produce" })).ok, false);
  assert.equal(a.control("register", { ...a.control("status"), action: "respond", parameters: { dialog_id: "42-2" },
    action_request_id: "fake", menu: menu(2), request_id: randomUUID() }).ok, false);
  await a.page(2, { ...modal(3), effect: "partial" });
  await a.observe(4);
  await a.page(4, modal(5));
  await a.observe(6, { dialog: null });
  assert.equal((await a.register(6, "hidden", { action: "close-city" })).ok, false);
  await a.observe(7, { dialog: null, city_window: { modal: true, city: 0, name: "北京" } });
  await a.act("close-city", 4, { dialog_id: "42-7" }, answered(4));
  assert.equal(a.control("status").status, "active");
  assert.deepEqual(a.gate.writeStatus("advance").requested_write, original);
  assert.equal(a.gate.writeStatus().unresolved.length, 0);
});

test("only a newer window at registration yields a correlated, unregistered stale_dialog response", async t => {
  const a = await managed(t);
  await a.observe(2);
  a.setMenu(raw(menu(3)));
  const before = structuredClone(a.gate.writeStatus());
  const r = await a.register(2, "stale", { request_id: "reg-stale" });
  assert.equal(r.held_by_task, true);
  assert.equal(r.status, "recovery_required");
  assert.deepEqual(r, { ...a.control("status"), ok: false, error: "stale_dialog", admitted: false,
    dispatched: false, registered: false, request_id: "reg-stale", action_request_id: "stale",
    action_digest: fingerprint("mcp", "respond", { id, instance_id, turn: 4, dialog_id: "42-2", option: 1 }) });
  assert.deepEqual(a.gate.writeStatus(), before);
  assert.equal(a.control("status", { action_request_id: "stale" }).registered, undefined);
  assert.equal((await a.register(3)).error, "recovery_required");
  await a.observe(2);
  assert.equal((await a.register(2)).error, "recovery_required");
  await a.observe(3);
  assert.equal((await a.register(3, "stale")).error, "duplicate_request");
  assert.equal((await a.register(3, "new", { request_id: "reg-stale" })).error, "duplicate_request");
  await a.page(3, answered(4));
  assert.equal(a.control("status").status, "active");
});

test("malformed reads, mismatched sessions and changed ownership are not stale-dialog receipts", async t => {
  const a = await managed(t);
  await a.observe(2);
  for (const changes of [{ ok: false }, { in_game: false }, { turn: 5 }, { game_pid: 111 },
    { desktop_paused: true }, { unidentified_modal: true }, { dialog_id: "111-3" }, { lease: null },
    { lease: { client: "another" } }, { dialog_id: "42-1" }, { dialog: null }, { instance_id: "other" }]) {
    a.setMenu(raw(menu(3, changes)));
    assert.equal((await a.register(2)).error, "recovery_required", JSON.stringify(changes));
  }
  a.setMenu(async () => { throw Error("pipe timeout"); });
  assert.equal((await a.register(2)).error, "recovery_required");
  a.setMenu(raw(menu(3)));
  for (const changes of [{ saved_turn: 2 }, { progress_gap: true }, { game_pid: 101 },
    { title: "another" }, { created: "new" }, { record_mode: "generic" }, { turn: 4 }]) {
    write(a.session, { ...a.active, ...changes });
    assert.equal((await a.register(2)).ok, false);
  }
  write(a.session, a.active);
  write(a.head, { seq: 144, hash: sha("invalid") });
  assert.equal((await a.register(2)).error, "wrong_game");
  write(a.head, { seq: 142, hash: sha("advance") });
  assert.equal((await a.register(2, "foreign", { generation: 2 })).error, "wrong_generation");
  assert.equal((await a.register(2, "foreign", { grant_request_id: "other" })).error, "wrong_generation");
  a.setMenu(async () => {
    assert.equal((await a.register(2)).error, "busy");
    assert.equal(a.gate.takeover(a.gate.view().revision).ok, true);
    return menu(3);
  });
  assert.equal((await a.register(2)).error, "forbidden");
  assert.equal(a.gate.writeStatus().last_write?.request_id, "advance");
});

test("unconfirmed checkpoints and foreign journal writes never authorize replacement windows", async t => {
  for (const changes of [{ checkpoint: undefined }, { checkpoint: { ...modal(1).checkpoint, error: "wrong_game" } },
    { effect: "unknown", action_applied: null }, { turn_advanced: false }, { record_error: "result_unverified" },
    { acknowledgement: true }, { dialog_id: "33-1" }]) {
    const a = await managed(t, { ...modal(1), ...changes });
    await a.observe(2);
    assert.equal((await a.register(2)).error, "recovery_required", JSON.stringify(changes));
  }
  const a = await managed(t);
  await a.observe(2);
  const foreign = await runMutation(a.gate, "respond", a.lease, "mcp", raw(modal(3)), undefined, "other",
    { id, instance_id, turn: 4, dialog_id: "42-2" });
  assert.equal(foreign.ok, true);
  await a.observe(4);
  assert.equal((await a.register(4)).error, "recovery_required");
});

test("a damaged proof of arrival or a replaced lease cannot authorize the next prompt", async t => {
  const a = await managed(t);
  await a.observe(2);
  await a.page(2, modal(3));
  await a.observe(4);
  write(path.join(path.dirname(a.file), ".operations", sha("advance") + ".json"), {});
  assert.equal((await a.register(4)).error, "recovery_required");
  const b = await managed(t);
  await b.observe(2);
  assert.ok(b.gate.release(b.lease, "mcp").ok);
  await b.claim(b.p);
  await b.observe(3);
  assert.equal((await b.register(3)).ok, false);
});

test("a new observation after registration invalidates the answer without suggesting automatic retry", async t => {
  const a = await managed(t);
  await a.observe(2);
  assert.equal((await a.register(2, "answer")).registered, true);
  await a.observe(3);
  assert.equal((await a.register(3)).error, "registration_pending");
  const refused = await a.mutate(a.p, "respond", a.lease,
    { turn: 4, request_id: "answer", dialog_id: "42-2", option: 1 }, async () => assert.fail("wrong window"));
  assert.equal(refused.ok, false);
  assert.equal(refused.dispatched, false);
  assert.equal(refused.registered, undefined);
  assert.equal(a.gate.writeStatus("answer").requested_write, null);
  assert.equal(a.control("status", { action_request_id: "answer" }).registered, true);
});

test("registration cannot survive a restart or new grant and cannot be reassigned",async t=>{
  const f = fixture(t), a=f.gateway();
  const g=a.grant("old",{record_mode:"managed"});
  const p=a.player("old"),lease=await a.claim(p);
  const active={...base,turn_records:2,record_mode:"managed"};
  await a.mutate(p,"start_game",lease,{request_id:"start"},async()=>{
    createGame(f.dir);
    write(f.session,active);
    write(f.lock,{id,instance_id,dir:f.dir});
    return {ok:true,...active};
  });
  const reg={generation:g.generation,id,instance_id,turn,action_request_id:"planned",action:"end-turn",parameters:{}};
  assert.equal(a.control("register",reg).error,"verification_required");
  await p.call("state",{},raw(board));
  assert.equal(a.control("register",reg).registered,true);
  write(f.session,{...active,record_mode:"generic"});
  const switched = await a.mutate(p,"end-turn",lease,{request_id:"planned"},async()=>assert.fail("mode switched"));
  assert.equal(switched.ok,false);
  assert.equal(a.gate.writeStatus("planned").requested_write,null);
  write(f.session,active);
  const b=f.gateway();
  assert.equal(b.lifecycle.authenticate("old"),undefined);
  assert.equal(b.grant("new",{id,record_mode:"generic"}).error,"wrong_record_mode");
  const second=b.grant("new",{id,record_mode:"managed"});
  const q=b.player("new"),current=await b.claim(q);
  await q.call("recover_game",{id,instance_id,turn,lease:current},raw({...active,ok:true,state:board}));
  await q.call("state",{},raw(board));
  assert.equal(b.control("register",reg).error,"wrong_generation");
  assert.equal(b.control("register",{...reg,generation:second.generation}).error,"duplicate_request");
  const refused=await b.mutate(q,"end-turn",current,{request_id:"planned"},async()=>assert.fail("stale dispatch"));
  assert.equal(refused.error,"registration_required");
  assert.equal(b.gate.writeStatus("planned").requested_write,null);
});


test("no implicit mode for new grants or persisted tasks", t => {
  const f = fixture(t), gateway = f.gateway();
  for (const record_mode of [undefined, "v1", "", true]) {
    assert.equal(gateway.grant("token", {record_mode}).error, "usage");
    assert.equal(gateway.lifecycle.authenticate("token"), undefined);
  }
  assert.ok(gateway.grant("token").granted);
  const { registry } = JSON.parse(readFileSync(f.file, "utf8"));
  delete registry.tasks[0].record_mode;
  write(f.file, {registry, checksum: sha(JSON.stringify(registry))});
  const reboot = f.gateway();
  assert.equal(reboot.grant("new").ok, false);
  assert.equal(reboot.lifecycle.authenticate("token"), undefined);
});

test("receipt inspection never expires or renews a lease, even after timeout or restart", async t => {
  const f = fixture(t);
  let changes = 0;
  const a = f.gateway(undefined, () => { changes++; });
  const {generation, grant_request_id} = a.grant("fresh");
  const p = a.player("fresh"), transport = () => true;
  const {lease} = await p.call("claim", {client:"reader"}, async () => a.gate.claim("reader", "mcp"), transport);
  const request_id = "new";
  const inspect = (g = a) => g.control("receipt", {generation, grant_request_id, action_request_id:request_id});
  let pending!:CliResult;
  const result = await p.call("start_game", {lease, request_id, spec:{}}, args =>
    runMutation(a.gate, "start_game", String(lease), "mcp", async () => {
      pending = inspect();
      createGame(f.dir);
      const save = "T0001.SAV";
      mkdirSync(path.join(f.dir,"saves"));
      writeFileSync(path.join(f.dir,"saves",save),"A");
      const session = {...base, turn:1, year:-4000, latest_save:save, saved_seq:0, saved_hash:"",
        save_receipts:{[save]:{bytes:1,sha256:sha("A")}}};
      write(f.session,session);
      write(f.lock,{id,instance_id,dir:f.dir});
      const response = {...session,ok:true,checkpoint:{...session,ok:true,verified:true}};
      write(path.join(f.dir,"log.jsonl"),{request_id,command:"session new",session_id:id,instance_id,response});
      return response;
    },undefined,request_id,args), transport);
  assert.equal(result.ok,true);
  assert.equal(pending.outcome,"unknown");
  assert.equal(pending.live,false);
  const history = readFileSync(f.file);
  const healthy = inspect();
  assert.equal(healthy.outcome,"confirmed");
  assert.equal(healthy.live,true);
  f.advance(59000);
  assert.deepEqual(inspect(),healthy);
  f.advance(1001);
  assert.deepEqual(inspect(),{...healthy,live:false});
  assert.equal(changes,1);
  const restart = f.gateway();
  assert.deepEqual(inspect(restart),{...healthy,live:false});
  assert.equal(restart.lifecycle.authenticate("fresh"),undefined);
  assert.deepEqual(readFileSync(f.file),history);
  assert.equal(a.gate.leaseId(),null);
  assert.equal(changes,2);
});

test("an unsent command and a failed operation are distinct from an unknown host outcome", async t => {
  for (const type of ["unsent", "unconfirmed", "timeout"] as const) {
    const f = fixture(t), a = f.gateway();
    const {generation, grant_request_id} = a.grant("fresh");
    const p = a.player("fresh"),lease = await a.claim(p);
    const request_id = "attempt";
    const failure = await a.mutate(p,"start_game",lease,{request_id},raw({ok:false,error:type, ...(type==="unsent" && {dispatched:false})}));
    assert.equal(failure.ok,false);
    const proof = a.control("receipt",{generation,grant_request_id,action_request_id:request_id});
    assert.equal(proof.live,false);
    assert.equal(proof.result,undefined);
    assert.equal(proof.outcome,type==="unsent"?"failed":"unknown");
  }
});
