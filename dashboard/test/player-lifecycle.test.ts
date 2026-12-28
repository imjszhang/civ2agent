import { verifiedExit } from "../src/lifecycle-receipt.js";
import { strict as assert } from "node:assert";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { CliResult } from "../src/cli.js";
import { EMPTY, GAME_PROTOCOL } from "../src/game.js";
import type { McpDeps } from "../src/mcp.js";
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
    let status: NonNullable<McpDeps["readPlayerStatus"]> = async () => ({ ok: true, response: liveStatus });
    let snapshot = EMPTY;
    const lifecycle = new PlayerLifecycle({ gamesDir, gate, playTools: [], session: "", python: "",
      ctl: "", readSnapshot: () => snapshot, readMenu: () => menu(),
      readPlayerStatus: (pid, lease) => status(pid, lease), onActivity() {} }, "admin", clock);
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
      setStatus(read: typeof status) { status = read; },
      setSnapshot(value: typeof snapshot) { snapshot = value; },
      setMenu(read: typeof menu) { menu = read; } };
  }
  return { gateway, file, session, lock, dir, advance(ms: number) { now += ms; } };
}

const liveStatus = { ok: true, protocol: GAME_PROTOCOL, player_view: 1, game_pid: base.game_pid,
  turn, in_game: true, desktop_paused: false, background: true };

test("owner checks the game directly even if the spectator never refreshes, without renewing the lease", async t => {
  const f = fixture(t), a = f.gateway();
  const { p, lease } = await a.start();
  // Reproduce the incident: a connected, running, identified game kept
  // returning busy with no fresh turn for all 13 observations.
  const stalled = { ...EMPTY, busy: true, connected: true, running: true, inGame: true,
    id, instance_id, process_id: base.game_pid, reason: "private" };
  a.setSnapshot(stalled);
  const calls: unknown[] = [];
  a.setStatus(async (pid, key) => {
    calls.push([pid, key]);
    f.advance(100);
    return { ok: true, response: liveStatus };
  });
  for (let i = 1; i <= 15; ++i) {
    if (i === 14) a.setSnapshot({ ...stalled, id: "unrelated", instance_id: "old", process_id: 700, turn: 99 });
    const r = await p.call("read_game", {}, raw({}));
    assert.deepEqual([r.ok, r.busy, r.fresh, r.live_probe, r.view_busy, r.connected, r.inGame, r.running],
      [true, false, true, true, true, true, true, true]);
    assert.deepEqual([r.id, r.instance_id, r.game_pid, r.turn], [id, instance_id, base.game_pid, turn]);
    assert.deepEqual([r.lease_remaining_ms, r.grant_remaining_ms], [60000-i*100, 10000-i*100]);
    assert.doesNotMatch(JSON.stringify(r), /unrelated|private|"old"|"lease"/);
    assert.equal(JSON.stringify(r).includes(lease), false);
    assert.deepEqual(calls[i-1], [base.game_pid, lease]);
  }
  assert.equal((await p.call("read_game", { request_id: "start" }, raw({}))).live_probe, undefined);
  assert.equal(calls.length, 15);
});

test("no stale success when the spectator looks healthy but game-thread proof fails", async t => {
  const a = fixture(t).gateway();
  const { p } = await a.start();
  a.setSnapshot({ ...EMPTY, connected: true, running: true, inGame: true, fresh: true,
    id, instance_id, process_id: base.game_pid, turn });
  for (const error of ["timeout", "busy", "not_connected"] as const) {
    a.setStatus(async () => ({ ok: false, error, reason: "private" }));
    const r = await p.call("read_game", {}, raw({}));
    assert.deepEqual([r.busy, r.fresh, r.busy_reason, r.turn, r.id], [true, false, error, undefined, undefined]);
    assert.doesNotMatch(JSON.stringify(r), /private/);
  }
  a.setStatus(async () => ({ ok: false, error: "cli_fault", reason: "private" }));
  assert.equal((await p.call("read_game", {}, raw({}))).error, "wrong_game");
  a.setStatus(async () => ({ ok: true, response: { ok: false, error: "modal_open" } }));
  const blocked = await p.call("read_game", {}, raw({}));
  assert.deepEqual([blocked.busy, blocked.busy_reason, blocked.turn], [true, "system_dialog", undefined]);
  for (const data of [{ game_pid: 7 }, { protocol: 0 }, { player_view: 0 }, { in_game: false },
    { desktop_paused: true }, { desktop_paused: undefined }, { background: false }, { background: undefined },
    { turn: turn-1 }, { turn: null }, { ok: false, error: "lease_unsynced" }]) {
    a.setStatus(async () => ({ ok: true, response: { ...liveStatus, ...data } }));
    const r = await p.call("read_game", {}, raw({}));
    assert.deepEqual([r.ok, r.id, r.turn, r.holder], [false, undefined, undefined, undefined]);
  }
  a.setStatus(async () => ({ ok: true, response: { ...liveStatus, turn: turn+1 } }));
  assert.equal((await p.call("read_game", {}, raw({}))).busy_reason, "turn_changed");
  assert.equal(p.snapshot().match?.turn, turn);
});

test("discard an in-flight player sample after any authority, session or write change", async t => {
  for (const race of ["expiry", "release", "revoke", "disconnect", "swap", "restart", "write", "pause"]) {
    const f = fixture(t), a = f.gateway();
    const { p, lease } = await a.start();
    assert.ok((await p.call("state", {}, raw(board))).ok);
    let connected = true, sampled = false;
    a.setStatus(async () => {
      sampled = true;
      if (race === "expiry") f.advance(10000);
      if (race === "release") a.gate.release(lease, "mcp");
      if (race === "revoke") a.control("revoke");
      if (race === "disconnect") connected = false;
      if (race === "swap") write(f.lock, { id, dir: f.dir, instance_id: "2".repeat(32) });
      if (race === "restart") write(f.session, { ...base, game_pid: 123 });
      if (race === "pause") a.gate.freeze(a.gate.epoch());
      if (race === "write") await a.mutate(p, "rates", lease, { request_id: "changed" }, raw({ ok: true }));
      return { ok: true, response: liveStatus };
    });
    const result = await p.call("read_game", {}, raw({}), () => connected);
    assert.deepEqual([sampled, result.ok, result.id, result.turn, result.holder],
      [true, false, undefined, undefined, undefined], race);
  }
});

test("an in-flight write holds the player without waiting for the pipe or blocking receipt lookup", async t => {
  const a = fixture(t).gateway();
  const { p, lease } = await a.start();
  assert.ok((await p.call("state", {}, raw(board))).ok);
  let probes = 0, read: CliResult = {}, proof: CliResult = {};
  a.setStatus(async () => { probes++; return { ok: true, response: liveStatus }; });
  await a.mutate(p, "rates", lease, { request_id: "changing" }, async () => {
    read = await p.call("read_game", {}, raw({}));
    proof = await p.call("read_game", { request_id: "start" }, raw({}));
    return { ok: true };
  });
  assert.deepEqual([read.busy, read.busy_reason, probes], [true, "writing", 0]);
  assert.equal((proof.requested_write as CliResult).command, "start_game");
});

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
  dialog: { title: "advisor " + n, text:"", window:100+n, kind:"controls", via:"game",
    options:[{index:0,text:"取消"},{index:1,text:"确定"}] },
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

async function managed(t: TestContext, arrival: CliResult = modal(1),
    options: { record_mode?: "managed" | "generic"; turn_limit?: number; action_turn_limit?: number } = {}) {
  const f = fixture(t), a = f.gateway();
  const record_mode = options.record_mode ?? "managed";
  const g = a.grant("seg", { record_mode, ...options });
  const p = a.player("seg"), lease = await a.claim(p);
  const active = { ...base, saved_turn: turn, record_mode };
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
    if (record_mode === "managed") {
      const reg = await register(0, request_id, { action, turn: expected, parameters });
      assert.ok(reg.registered, JSON.stringify(reg));
    }
    const r = await a.mutate(p, action, lease, { ...parameters, request_id, turn: expected }, async () => {
      if ((outcome.checkpoint as CliResult)?.verified)
        write(f.session, { ...active, turn: outcome.turn_after, saved_turn: outcome.turn_after,
          latest_save: "T000" + outcome.turn_after + ".SAV" });
      write(head, { seq: seq += 2, hash: sha(request_id) });
      return { dispatched: true, turn_before: expected, game_pid: base.game_pid, acknowledgement: false,
        turn_advanced: expected !== outcome.turn_after, record_seq: seq, ...outcome };
    });
    assert.ok(r.dispatched, JSON.stringify(r));
    return r;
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

const clear = { dialog: null, dialog_id: null, city_window: null, tax_window: null };
const cityView = { dialog: null, city_window: { modal: true, city: 0, name: "北京" } };
const taxView = { dialog: null, city_window: null, tax_window: { tax_rate: 4, science_rate: 6, max_rate: 8 } };

const openCity = { city:7, name:"上海", modal:false };
const cityBoard = {...board, turn:4, cities:[{id:23, index:7, name:"上海"}, {id:25, index:8, name:"南京"}]};
const unlocked = {dialog:null, city_window:openCity};

for (const record_mode of ["managed", "generic"] as const) {
  test(record_mode + " replacement receipts link the old and new target without exposing handles", async t => {
    const a = await managed(t,modal(1),{record_mode});
    const dialog = {title:"report",kind:"controls",text:"same",via:"game",
      options:[{index:0,text:"A"},{index:1,text:"B"}]};
    await a.observe(1,{dialog:{...dialog,window:31},city_window:null});
    const reply = await a.page(1,{...modal(2),changed:true,raw_ok:true,raw_error:null,
      replaced_dialog_id:"42-1",dialog:{...dialog,window:32},city_window:null,tax_window:null});
    assert.equal(reply.replaced_dialog_id,"42-1");
    assert.equal(reply.dialog_id,"42-2");
    assert.deepEqual(reply.dialog,dialog);
    assert.deepEqual((await a.observe(2,{dialog:{...dialog,window:32},city_window:null})).window_actions,["respond"]);
    await a.page(2,{...answered(4),...clear});
  });

  test(record_mode + " production confirmation can leave an unlocked city to be closed once", async t => {
    const a = await managed(t, answered(4), {record_mode});
    const state = await a.p.call("state", {}, raw(cityBoard));
    const city = (state.cities as CliResult[])[0].index;
    assert.notEqual(city, openCity.city);
    await a.act("produce", 4, {city, item:"战士"}, {...modal(10), checkpoint:undefined, ok:false,
      error:"modal_open", effect:"unknown", action_applied:null, city_window:openCity}, "production");
    assert.deepEqual((await a.observe(10, {city_window:openCity})).window_actions, ["respond"]);
    await a.page(10, {ok:true, effect:"applied", action_applied:true, turn_after:4, requires_response:false,
      dialog_id:"42-11", ...unlocked});
    assert.equal(a.gate.writeStatus("production").requested_write?.resolved, true);
    const view = await a.observe(11, unlocked);
    assert.deepEqual(view.window_actions, ["close-city", "produce"]);
    assert.equal((view.city_window as CliResult).city, city);
    const params = {dialog_id:"42-11", city:(state.cities as CliResult[])[1].index, item:"战士"};
    if (record_mode === "managed")
      assert.equal((await a.register(11, "other", {action:"produce",parameters:params})).ok, false);
    assert.equal((await a.mutate(a.p, "produce", a.lease, {...params,turn:4,request_id:"other"},
      async () => assert.fail("other city"))).ok, false);
    await a.act("close-city", 4, {dialog_id:"42-11"}, {...answered(4), ...clear}, "close");
    assert.equal(a.gate.writeStatus("close").requested_write?.action_applied, true);
    assert.deepEqual((await a.observe(12, clear)).window_actions, []);
  });

  test(record_mode + " a village opens a new city before the first board containing it", async t => {
    const a = await managed(t, answered(4), {record_mode});
    const old = [{id:21,index:0,name:"北京"}, {id:23,index:7,name:"上海"}];
    const state = await a.p.call("state", {}, raw({...board, turn:4, cities:old}));
    const unit = (state.units as CliResult[])[0].index;
    await a.act("move",4,{unit,x:4,y:4},{ok:true,effect:"applied",action_applied:true,
      turn_after:4,requires_response:true,dialog_id:"42-10"});
    const village = { ...menu(10).dialog,title:"村落",text:"您发现了一个 进步的部落." };
    assert.deepEqual((await a.observe(10,{dialog:village,city_window:null})).window_actions,["respond"]);
    const city = {dialog:null,city_window:{name:"广州",city:8,modal:false}};
    await a.page(10,{ok:true,effect:"applied",action_applied:true,turn_after:4,requires_response:false,
      dialog_id:"42-11",...city});
    const unbound = await a.observe(11,city);
    assert.equal((unbound.city_window as CliResult).city,null);
    assert.deepEqual(unbound.window_actions,[]);
    assert.equal(a.control("status").verification_required,null);

    const fresh = await a.p.call("state",{only:"cities,city_window,dialog,tax_window"},
      raw({...menu(11,city), player_view:1,human_turn:true,cities:[...old,{id:25,index:8,name:"广州"}]}));
    const cities = fresh.cities as CliResult[];
    assert.deepEqual(cities.slice(0,2),state.cities);
    const ref = cities[2].index;
    assert.notEqual(ref,8);
    assert.equal(cities[2].id,ref);
    assert.equal((fresh.city_window as CliResult).city,ref);
    const parameters = {dialog_id:"42-11"};
    if (record_mode === "managed")
      assert.equal((await a.register(11,"no-dialog",{action:"close-city",parameters})).ok,false);
    const observed = await a.observe(11,city);
    assert.equal((observed.city_window as CliResult).city,ref);
    assert.deepEqual(observed.window_actions,["close-city","produce"]);
    await a.act("close-city",4,parameters,{...answered(4),...clear},"close");
    assert.deepEqual((await a.observe(12,clear)).window_actions,[]);

    // The status after release cannot diagnose the earlier empty action list.
    await a.p.call("release",{lease:a.lease},async () => a.gate.release(a.lease,"mcp"));
    assert.equal(a.control("status").verification_required,"recover_game");
    await a.claim(a.p);
    await a.p.call("state",{only:"cities,city_window,dialog,tax_window"},
      raw({...menu(13,city), player_view:1,human_turn:true,cities:[...old,{id:25,index:8,name:"广州"}]}));
    assert.deepEqual((await a.observe(13,city)).window_actions,[]);
    assert.equal(a.control("status").verification_required,"recover_game");
  });
}

test("nonmodal city permissions require a bound reference, valid control and fresh matching slot", async t => {
  const a = await managed(t, answered(4));
  assert.deepEqual((await a.observe(10, unlocked)).window_actions, []);
  await a.p.call("state", {}, raw(cityBoard));
  const close = () => a.register(11, "bad", {action:"close-city", parameters:{dialog_id:"42-11"}});
  for (const change of [{name:null,city:null},{name:"  "},{name:"南京"},{city:null},{city:8},{city:-1},
    {city:9},{modal:"false"},{modal:null}]) {
    const view = await a.observe(11, {dialog:null,city_window:{...openCity, ...change}});
    assert.deepEqual(view.window_actions, [], JSON.stringify(change));
    assert.equal((await close()).ok, false);
  }
  assert.deepEqual((await a.observe(11, {...unlocked,tax_window:taxView.tax_window})).window_actions, []);
  await a.observe(11, unlocked);
  for (const change of [{name:"南京"}, {city:8}, {modal:true}]) {
    a.setMenu(raw(menu(11, {dialog:null,city_window:{...openCity,...change}})));
    assert.equal((await close()).ok, false);
  }
  assert.equal(a.gate.writeStatus("bad").requested_write, null);
  a.control("stop");
  assert.deepEqual((await a.observe(11, unlocked)).window_actions, []);
  assert.equal((await close()).ok, false);
});

test("nonmodal cities do not expand production, stop or protection permissions", async t => {
  for (const entered of [modal(1), answered(4)]) {
    const a = await managed(t, entered, {turn_limit:entered.requires_response ? 8 : 4});
    await a.p.call("state", {}, raw(cityBoard));
    const view = await a.observe(4, unlocked);
    assert.deepEqual(view.window_actions, ["close-city"]);
    const args = {dialog_id:view.dialog_id, city:(view.city_window as CliResult).city, item:"战士"};
    assert.equal((await a.register(4, "bad", {action:"produce", parameters:args})).ok, false);
    await a.act("close-city", 4, {dialog_id:view.dialog_id}, answered(4));
  }
  const a = await managed(t, answered(4), {record_mode:"generic"});
  a.control("revoke");
  assert.equal(a.grant("protect", {id,protect:true}).protect, true);
  const p = a.player("protect"), lease = await a.claim(p);
  await p.call("recover_game", {id,instance_id,lease}, raw({...cityBoard,state:cityBoard}));
  await p.call("state", {}, raw(cityBoard));
  assert.deepEqual((await p.call("dialog", {}, raw(menu(3, unlocked)))).window_actions, []);
});

// A result on the old turn can cause arrival and a new, unrelated modal.
// Use a real Gate and registry, including a same-turn intermediate response.
async function chainedArrival(t: TestContext, record_mode: "managed" | "generic", fault = "") {
  const old = { ...modal(1, turn), ok:false, error:"modal_open", effect:"unknown",
    action_applied:null, checkpoint:undefined };
  const middle = { ...modal(2, turn), checkpoint:undefined };
  const a = await managed(t, old, {record_mode});
  const saved_hash = sha("prefix"), saved_seq = 140;
  write(a.session, {...a.active, saved_seq, saved_hash});
  await a.observe(1, {turn});
  const first = {dialog_id:"42-1",option:1}, last = {dialog_id:"42-2",option:1};
  await a.act("respond", turn, first, middle, "middle");
  assert.equal(a.gate.writeStatus().recovery_required, true);
  assert.equal(a.gate.writeStatus("advance").requested_write?.dialog_id, "42-2");
  await a.observe(2, {turn});
  if (record_mode === "managed") assert.equal((await a.register(2, "answer", {turn})).registered, true);
  const intent = (request_id:string, command:string, args:CliResult) => ({kind:"intent", request_id, command, args,
    ...(record_mode==="managed" && {action_digest:fingerprint("mcp", command, {id,instance_id,turn,...args})})});
  const result = (request_id:string, command:string, outcome:CliResult) => ({kind:"result", request_id, command,
    dispatched:true, acknowledgement:false, turn_before:turn, turn_advanced:outcome.turn_after !== turn, ...outcome});
  const rows:CliResult[] = [
    intent("advance", "end-turn", {}), result("advance", "end-turn", old),
    intent("middle", "respond", first), result("middle", "respond", middle),
    intent("answer", "respond", last), result("answer", "respond", modal(3)),
    {kind:"arrival", turn:4, from_turn:turn, request_id:"answer"},
    {kind:"resolution", request_id:"advance", effect:"unknown", evidence_request_id:"answer", observed_turn:4},
  ];
  // Forge a consistent hash chain for each semantic fault.
  if (fault === "old-window") rows[1].dialog_id = "42-27";
  if (fault === "wrong-answer") rows[7].evidence_request_id = "middle";
  if (fault === "wrong-arrival") rows[6].from_turn = 2;
  if (fault === "lost-resolution") rows.pop();
  if (fault === "foreign") rows[3].instance_id = "0".repeat(32);
  if (fault === "unverified") rows[3].action_applied = null;
  if (fault === "other-action") rows[2].action_digest = sha("foreign");
  let hash = saved_hash;
  const lines = rows.map((r, i) => {
    const data = {v:2, id, instance_id, turn, at:"now", seq:saved_seq+i+1, prev:hash, source:"mcp", ...r};
    hash = sha(JSON.stringify(data, (_, v) => v && typeof v==="object" && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])) : v));
    return {...data, hash};
  });
  for (const n of [3,4])
    writeFileSync(path.join(a.dir,"executions","T000"+n+".jsonl"),
      lines.filter(r=>r.turn===n).map(r=>JSON.stringify(r)+"\n").join(""));
  const record_seq = saved_seq + rows.length;
  write(a.head, {seq:record_seq, hash:fault==="broken-head" ? sha("unrelated") : hash});
  if (fault === "journal")
    write(path.join(path.dirname(a.file), ".operations", sha("middle") + ".json"), {});
  const complete = raw({...modal(3), game_pid:42, turn_before:turn, turn_advanced:true, record_seq,
    dispatched:true, acknowledgement:false, ...(fault==="record-error" && {record_error:"failed"})});
  if (fault === "restart" || fault === "reclaim") {
    const gate = fault === "restart" ? a.gateway().gate : a.gate;
    if (fault === "reclaim") assert.equal(gate.release(a.lease, "mcp").ok, true);
    const newLease = gate.claim("new", "mcp").lease as string;
    const reply = await runMutation(gate, "respond", newLease, "mcp", complete, undefined, "answer",
      {...last, id, instance_id, turn});
    return {...a, gate, reply};
  }
  const reply = await a.mutate(a.p,"respond",a.lease,{...last, turn, request_id:"answer"},complete);
  return { ...a, reply };
}

for (const mode of ["managed","generic"] as const) {
  test(mode + " verified reply transfers a new modal to the next-turn checkpoint without replay", async t => {
    const a = await chainedArrival(t, mode);
    assert.equal(a.reply.recovery_required, false);
    const prior = a.gate.writeStatus("advance").requested_write;
    assert.equal(prior?.resolved, true);
    assert.equal(prior?.effect, "unknown");
    assert.equal(prior?.dialog_id, "42-2");
    assert.equal(a.gate.writeStatus().last_write?.request_id, "answer");
    assert.equal(a.control("status").status, "recovery_required"); // checkpoint still missing
    const dialog = await a.observe(3);
    assert.equal(dialog.checkpoint_pending, true);
    assert.deepEqual(dialog.window_actions, ["respond"]);
    await a.page(3, answered(4));
    assert.equal(a.control("status").status, "active");
    assert.equal(a.gateway().gate.writeStatus("advance").requested_write?.resolved, true);
    assert.equal(a.gate.begin("end-turn", a.lease, "mcp", "advance", {id,instance_id,turn}).error,
      "duplicate_request");
  });
}

test("a reply indicating a new turn cannot by itself settle a pending write", async t => {
  for (const issue of ["old-window","wrong-answer","wrong-arrival","lost-resolution","foreign",
    "unverified","other-action","broken-head","record-error","journal"]) {
    const a = await chainedArrival(t, "managed", issue);
    assert.equal(a.reply.recovery_required, true, issue);
    assert.equal(a.gate.writeStatus("advance").requested_write?.resolved, false, issue);
    assert.equal(a.gate.writeStatus("advance").requested_write?.dialog_id, "42-2", issue);
    const dialog = await a.observe(3);
    assert.equal(dialog.checkpoint_pending, false, issue);
    assert.deepEqual(dialog.window_actions, [], issue);
    assert.equal((await a.register(3)).ok, false, issue);
  }
});

test("an identical arrival after restart or lease replacement grants no automatic recovery", async t => {
  for (const issue of ["restart", "reclaim"]) {
    const a = await chainedArrival(t, "generic", issue);
    assert.equal(a.reply.recovery_required, true, issue);
    assert.equal(a.gate.writeStatus("advance").requested_write?.resolved, false);
  }
});

test("same-turn registration rechecks topmost window and retires a moved or closed page", async t => {
  for (const target of [menu(13), menu(13, clear)]) {
    const a = await managed(t, answered(4));
    const first = await a.observe(12);
    assert.deepEqual(first.window_actions, ["respond"]);
    assert.equal(first.checkpoint_pending, false);
    a.setMenu(raw(target));
    const rejected = await a.register(12, "page");
    assert.deepEqual([rejected.status, rejected.error, rejected.registered, rejected.dispatched],
      ["active", "stale_dialog", false, false]);
    assert.equal(a.gate.writeStatus("page").requested_write, null);
    assert.equal((await a.register(13)).ok, false);
    await a.observe(12);
    assert.equal((await a.register(12)).ok, false);
    await a.observe(13);
    assert.equal((await a.register(13, "page")).error, "duplicate_request");
    await a.page(13, answered(4));
  }
});

test("a city may accept production only for its own opaque reference outside the checkpoint", async t => {
  const a = await managed(t, answered(4));
  assert.deepEqual((await a.observe(8, cityView)).window_actions, ["close-city"]);
  await a.p.call("state", {}, raw({...board, turn: 4, cities: [{id: 17, index: 0, name: "北京"}]}));
  const menu = await a.observe(9, cityView);
  const city = (menu.city_window as CliResult).city;
  assert.ok(city);
  assert.deepEqual(menu.window_actions, ["close-city", "produce"]);
  const params = { city, item: "战士", dialog_id: "42-9" };
  assert.equal((await a.register(9, "bad", {action:"produce", parameters:{...params, city:0}})).ok, false);
  await a.act("produce", 4, params, answered(4));
});

for (const record_mode of ["managed", "generic"] as const) {
  test(record_mode + " rejects the same unchanged window action under a new request number", async t => {
    const a = await managed(t, answered(4), { record_mode });
    await a.observe(3);
    await a.page(3, { ok:true, turn_after:4, effect:"unchanged", action_applied:false,
      requires_response:true, dialog_id:"42-3" });
    await a.observe(3);
    const result = record_mode === "managed" ? await a.register(3, "repeat") :
      await a.mutate(a.p, "respond", a.lease,
        {request_id:"repeat", turn:4, dialog_id:"42-3", option:1}, async () => assert.fail("repeated"));
    assert.equal(result.error, "duplicate_action");
    assert.equal(a.gate.writeStatus("repeat").requested_write, null);
    await a.observe(4);
    await a.page(4, { ...modal(5), effect: "partial", checkpoint: undefined });
    await a.observe(5);
    await a.act("respond", 4, { dialog_id:"42-5", text:"确定" }, answered(4));
  });

  test(record_mode + " reports permissions for checkpoint, limit, stop, and ordinary tax windows", async t => {
    const atEnd = await managed(t, modal(1), { record_mode, turn_limit:4 });
    assert.deepEqual((await atEnd.observe(2, taxView)).window_actions, []);
    assert.equal((await atEnd.mutate(atEnd.p, "rates", atEnd.lease,
      {turn:4, dialog_id:"42-2", request_id:"rates"}, async () => assert.fail("past limit"))).error, "turn_limit_reached");
    assert.deepEqual((await atEnd.observe(3, cityView)).window_actions, ["close-city"]);
    assert.equal((await atEnd.mutate(atEnd.p, "produce", atEnd.lease,
      {turn:4, dialog_id:"42-3", request_id:"produce"}, async () => assert.fail("past limit"))).ok, false);
    const normal = await managed(t, answered(4), { record_mode, action_turn_limit:4 });
    assert.deepEqual((await normal.observe(5, taxView)).window_actions, ["rates"]);
    await normal.act("rates", 4, {dialog_id:"42-5", tax:4, science:6}, answered(4));
    normal.control("stop");
    assert.deepEqual((await normal.observe(6, taxView)).window_actions, []);
    const pending = await managed(t, modal(1), {record_mode});
    assert.deepEqual((await pending.observe(2, cityView)).window_actions, ["close-city"]);
    assert.deepEqual((await pending.observe(3, taxView)).window_actions, ["rates"]);
    await pending.act("rates", 4, {dialog_id:"42-3", tax:4, science:6}, answered(4));
  });

  test(record_mode + " a clear observation alone cannot save and only the original arrival may settle once", async t => {
    const a = await managed(t, modal(1), {record_mode, turn_limit:4});
    const settle = (request_id:string, run:()=>Promise<CliResult> = async () => assert.fail("unexpected save")) =>
      a.mutate(a.p, "settle_checkpoint", a.lease, {request_id, turn:4}, run);
    assert.equal((await settle("unseen")).ok, false);
    await a.observe(2);
    assert.equal((await settle("covered")).ok, false);
    const read = await a.observe(3, clear);
    assert.deepEqual(read.window_actions, []);
    assert.equal(read.checkpoint_pending, true);
    await a.p.call("state", {}, raw({...board, turn:4, ...clear}));
    assert.equal(a.gate.writeStatus().last_write?.request_id, "advance");
    assert.equal(a.control("status").recovery_required, true);
    write(a.head, {seq:142,hash:sha("different-executions")});
    assert.equal((await settle("damaged")).ok, false);
    write(a.head, {seq:142,hash:sha("advance")});
    const result = await settle("complete", async () => {
      const latest_save = "T0004.SAV";
      write(a.session, {...a.active, turn:4, saved_turn:4, latest_save, saved_seq:142, saved_hash:sha("advance")});
      return {ok:true, id, instance_id, turn:4, game_pid:42, verified:true, latest_save};
    });
    assert.equal(result.verified, true, JSON.stringify(result));
    assert.equal((await a.observe(4, clear)).checkpoint_pending, false);
    assert.equal((await settle("duplicate")).ok, false);
    assert.equal(a.control("status").status, "active");
  });
}

test("corroborated turn readback keeps a vanishing report pending until a fresh clear board and one save", async t => {
  const report = {city_window:null, tax_window:null, dialog:{title:"国防部长", text:"部队伤亡情况",
    window:101, kind:"controls", via:"game", options:[{index:0,text:"伤亡统计时间轴"},{index:1,text:"确定"}]}};
  const a = await managed(t, {...modal(1), ...report, raw_ok:true, raw_error:null,
    turn_readback:"menu_after_timeout"});
  const advance = structuredClone(a.gate.writeStatus("advance").requested_write);
  assert.equal(advance?.effect, "applied");
  assert.equal((await a.register(1, "from-receipt")).ok, false);
  const read = await a.observe(1, report);
  assert.equal(read.checkpoint_pending, true);
  assert.deepEqual(read.window_actions, ["respond"]);
  a.setMenu(raw(menu(2, clear)));
  const stale = await a.register(1, "vanished");
  assert.deepEqual([stale.error, stale.registered, stale.dispatched], ["stale_dialog",false,false]);
  assert.equal(a.gate.writeStatus("vanished").requested_write, null);
  const board = await a.observe(2, clear);
  assert.equal(board.checkpoint_pending, true);
  assert.deepEqual(board.window_actions, []);
  const save = await a.mutate(a.p, "settle_checkpoint", a.lease, {request_id:"save",turn:4}, async () => {
    const latest_save = "T0004.SAV";
    write(a.session, {...a.active, turn:4, saved_turn:4, latest_save, saved_seq:142, saved_hash:sha("advance")});
    return {ok:true, id, instance_id, turn:4, game_pid:42, verified:true, latest_save};
  });
  assert.equal(save.verified, true, JSON.stringify(save));
  assert.equal(a.control("status").status, "active");
  assert.deepEqual(a.gate.writeStatus("advance").requested_write, advance);
  assert.equal((await a.observe(3, clear)).checkpoint_pending, false);
});

test("a timeout marker and a later clear board cannot upgrade an unknown turn result", async t => {
  const a = await managed(t, {ok:false, raw_ok:true, error:"unconfirmed", observation_error:"timeout",
    action_applied:null, effect:"unknown", turn_after:4, requires_response:null, turn_readback:"menu_after_timeout"});
  await a.observe(2, clear);
  const save = await a.mutate(a.p, "settle_checkpoint", a.lease, {request_id:"save",turn:4},
    async () => assert.fail("saved unresolved arrival"));
  assert.equal(save.ok, false);
  assert.equal(a.gate.writeStatus("advance").requested_write?.effect, "unknown");
  assert.equal(a.control("status").recovery_required, true);
});

test("first state verification never registers a rates operation which the scope cannot dispatch", async t => {
  const f = fixture(t), a = f.gateway();
  const g = a.grant("new", { record_mode:"managed" });
  const p = a.player("new"), lease = await a.claim(p);
  const session = {...base, saved_turn:turn, record_mode:"managed"};
  await a.mutate(p, "start_game", lease, {request_id:"start"}, async () => {
    createGame(f.dir);
    write(f.session, session);
    write(f.lock, {id, instance_id, dir:f.dir});
    return {...session, ok:true};
  });
  const screen = raw(menu(1, {...taxView, turn}));
  a.setMenu(screen);
  assert.deepEqual((await p.call("dialog", {}, screen)).window_actions, []);
  const register = () => a.lifecycle.controlLive({op:"register",task_id:"a", request_id:randomUUID(),
    generation:g.generation, id, instance_id, turn, action_request_id:"rates", action:"rates",
    parameters:{dialog_id:"42-1", tax:4, science:6}});
  assert.equal((await register()).error, "verification_required");
  await p.call("state", {}, raw(board));
  assert.deepEqual((await p.call("dialog", {}, screen)).window_actions, ["rates"]);
  assert.equal((await register()).registered, true);
});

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

async function refusedAfterAdmission(t: TestContext, record_mode: "managed" | "generic",
    {pending=true, replacement=false, fault=""} = {}) {
  const a = await managed(t, pending ? modal(1) : answered(4), {record_mode});
  await a.observe(2);
  const request_id = "old", params = {dialog_id:"42-2", option:1};
  if (record_mode === "managed") assert.equal((await a.register(2, request_id)).registered, true);
  const next = replacement ? menu(3) : menu(3, clear);
  a.setMenu(raw(next));
  const reply = await a.mutate(a.p, "respond", a.lease, {request_id, turn:4, ...params}, async () => {
    const result = {ok:false, raw_ok:false, error:"stale_dialog", raw_error:"stale_dialog",
      expired_dialog_id:params.dialog_id, turn_before:4, turn_after:4, turn_advanced:false, acknowledgement:false,
      effect:"blocked", dispatched:false, action_applied:false, requires_response:replacement,
      dialog_id:next.dialog_id, dialog:next.dialog, city_window:next.city_window, tax_window:null};
    const intent:CliResult = {kind:"intent", args:params, ...(record_mode === "managed" &&
      {action_digest:fingerprint("mcp", "respond", {id,instance_id,turn:4,...params})})};
    const refusal:CliResult = {kind:"result", ...result};
    if (fault==="digest") intent.action_digest = sha("foreign");
    if (fault==="argument") intent.args = {...params, option:7};
    if (fault==="old") refusal.expired_dialog_id = "42-1";
    if (fault==="instance") refusal.instance_id = "0".repeat(32);
    if (fault==="sent") refusal.dispatched = true;
    if (fault==="unknown") refusal.effect = "unknown";
    if (fault==="different") refusal.request_id = "other";
    let hash = sha(fault==="prefix" ? "other" : "advance");
    const lines = [intent, refusal].map((r, i) => {
      const row = {v:2, id, instance_id, turn:4, at:"now", seq:143+i, prev:hash, source:"mcp",
        command:"respond", request_id, ...r};
      hash = sha(JSON.stringify(row, (_, v) => v && typeof v==="object" && !Array.isArray(v)
        ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])) : v));
      return JSON.stringify({...row, hash})+"\n";
    });
    writeFileSync(path.join(a.dir, "executions", "T0004.jsonl"), lines.join(""));
    write(a.head, {seq:144, hash:fault==="head" ? sha("other") : hash});
    if (fault==="journal") write(path.join(path.dirname(a.file),".operations",sha("advance")+".json"), {});
    return {...result, game_pid:42, record_seq:fault==="missing" ? undefined : 144,
      ...(fault==="checkpoint" && {checkpoint:answered(4).checkpoint})};
  });
  return {...a, reply};
}

for (const mode of ["managed", "generic"] as const) {
  test(mode+" a proven post-admission refusal retains the original arrival and settles only once", async t => {
    const a = await refusedAfterAdmission(t, mode);
    assert.equal(a.reply.expired_dialog_id, "42-2", JSON.stringify(a.reply));
    assert.equal(a.reply.dispatched, false);
    assert.equal(a.gate.writeStatus("advance").requested_write?.dialog_id, "42-1");
    assert.equal(a.gate.writeStatus().last_write?.dialog_id, null);
    const settle = (request_id:string, run:()=>Promise<CliResult> = async () => assert.fail("unexpected save")) =>
      a.mutate(a.p, "settle_checkpoint", a.lease, {request_id, turn:4}, run);
    assert.equal((await settle("before-read")).ok, false);
    assert.deepEqual((await a.observe(2)).window_actions, []);
    assert.equal((await a.observe(3, clear)).checkpoint_pending, true);
    await a.p.call("state", {}, raw({...board, turn:4, ...clear}));
    const hash = JSON.parse(readFileSync(a.head,"utf8")).hash;
    const result = await settle("save", async () => {
      const latest_save = "T0004.SAV";
      write(a.session, {...a.active, turn:4, saved_turn:4, latest_save, saved_seq:144, saved_hash:hash});
      return {ok:true, id, instance_id, turn:4, game_pid:42, verified:true, latest_save};
    });
    assert.equal(result.verified, true, JSON.stringify(result));
    assert.equal((await settle("again")).ok, false);
  });

  test(mode+" a replacement window needs a new observation and request, same-turn never settles", async t => {
    for (const pending of [true,false]) {
      const a = await refusedAfterAdmission(t, mode, {pending, replacement:true});
      assert.equal(a.reply.expired_dialog_id, "42-2", JSON.stringify(a.reply));
      assert.deepEqual((await a.observe(2)).window_actions, []);
      const fresh = await a.observe(3);
      assert.equal(fresh.checkpoint_pending, pending);
      assert.deepEqual(fresh.window_actions, ["respond"]);
      assert.equal((await a.mutate(a.p, "respond", a.lease, {request_id:"old", turn:4, dialog_id:"42-3", option:1},
        async () => assert.fail("replayed"))).ok, false);
      await a.page(3, answered(4));
      assert.equal(a.control("status").status, "active");
    }
  });
}

test("an inconsistent window refusal fails closed even with a recomputed execution chain", async t => {
  for (const fault of ["digest","argument","old","instance","sent","unknown","different","prefix","head",
      "journal","missing","checkpoint"]) {
    const a = await refusedAfterAdmission(t, "managed", {fault});
    assert.equal(a.reply.record_error, "unverified_window", fault);
    assert.equal(a.reply.recovery_required, true);
    assert.equal((await a.mutate(a.p, "settle_checkpoint", a.lease, {request_id:"save", turn:4},
      async () => assert.fail("unexpected save"))).ok, false);
  }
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

// A pending arrival, a known city, then a different advisor above an anonymous
// city lock. Exercise the gateway, durable journal, v2 rows and real registration.
const advisor41 = (serial: number) => ({
  dialog_id:"42-"+serial, tax_window:null, city_window:{city:null,name:null,modal:true},
  dialog:{via:"game",kind:"list",window:100+serial,title:"顾问",text:"当前选择",
    options:[{index:0,text:"观察",id:1},{index:1,text:"不观察",id:0}]},
});
const city41 = (serial: number, city = 15) => ({dialog:null, tax_window:null, dialog_id:"42-"+serial,
  city_window:{city,name:city===15?"甲城":"乙城",modal:true}});

async function followFixture(t:TestContext, mode:"managed"|"generic"="managed", fault="", rates=false) {
  const a = await managed(t, modal(1), {record_mode:mode});
  const unresolved: string[] = [];
  let seq = 142, hash = sha("advance");
  const file = path.join(a.dir,"executions","T0004.jsonl");
  let data = "";
  async function step(command:string, request_id:string, before:CliResult, after:CliResult, option=1, replacement=false) {
    const first = request_id.startsWith("uncertain");
    if (first) unresolved.push(request_id);
    const done = after.dialog_id === null;
    const params:CliResult = {dialog_id:before.dialog_id, ...(command==="respond" && {option}),
      ...(command==="rates" && {tax:5,science:5})};
    const n = Number(String(before.dialog_id).split("-")[1]);
    const view = await a.observe(n,before);
    assert.equal(view.checkpoint_pending,true);
    assert.deepEqual(view.window_actions,[command]);
    if (mode==="managed") {
      const reg = await a.register(n,request_id,{action:command,parameters:params});
      assert.equal(reg.registered,true,JSON.stringify(reg));
    }
    return a.mutate(a.p,command,a.lease,{...params,request_id,turn:4},async()=>{
      const result:CliResult = {ok:!first, effect:first?"unknown":"applied", dispatched:true,
        acknowledgement:false, raw_ok:!first, raw_error:first?"modal_open":null, action_applied:first?null:true,
        requires_response:!done, turn_before:4,turn_after:4,turn_advanced:false,...after,
        ...(command!=="respond" && {window_resolved:!first || rates}), ...(first && {error:"modal_open"})};
      const intent:CliResult = {kind:"intent",args:params,command,request_id,snapshot:menu(n,before),
        ...(mode==="managed" && {action_digest:fingerprint("mcp",command,{id,instance_id,turn:4,...params})})};
      const row:CliResult = {kind:"result",command,request_id,...result};
      const list:CliResult[] = [intent,row];
      if (done) for (const original of fault==="reorder" ? [...unresolved].reverse() :
          fault==="missing" ? unresolved.slice(1) : unresolved)
        list.push({kind:"resolution",request_id:original,effect:"unknown",observed_turn:4,
        evidence_request_id:fault==="link"?"other":request_id});
      if (fault==="digest") intent.action_digest = sha("other");
      if (fault==="argument") intent.args = {dialog_id:"42-1"};
      if (fault==="before") intent.snapshot = menu(2,city41(2,7));
      if (fault==="instance") row.instance_id = "9".repeat(32);
      if (fault==="payload") row.dialog = advisor41(9).dialog;
      if (fault==="not-sent") row.dispatched = false;
      if (fault==="prefix") hash=sha("other");
      for (const r of list) {
        const item = {v:2, id, instance_id, turn:4, at:"now", seq:++seq, prev:hash, source:"mcp", ...r};
        hash=sha(JSON.stringify(item,(_,v)=>v && typeof v==="object" && !Array.isArray(v)
          ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])) : v));
        data+=JSON.stringify({...item,hash})+"\n";
      }
      writeFileSync(file,data);
      write(a.head,{seq,hash:fault==="head"?sha("other"):hash});
      const checkpoint=done ? {ok:true,verified:true,id,instance_id,turn:4,latest_save:"T0004.SAV"} :
        modal(3).checkpoint;
      if (done) write(a.session,{...a.active,turn:4,saved_turn:4,saved_seq:seq,
        saved_hash:fault==="save"?sha("other"):hash,latest_save:"T0004.SAV"});
      if (fault==="journal") write(path.join(path.dirname(a.file),".operations",sha("advance")+".json"),{});
      return {...result,game_pid:42,record_seq:seq,checkpoint,pending_action:first?command:null,
        ...(replacement && {changed:true,replaced_dialog_id:before.dialog_id})};
    });
  }
  const next = advisor41(3);
  const reply = await step(rates?"rates":"close-city","uncertain",
    rates ? {...taxView,dialog_id:"42-2"} : city41(2),next);
  return {...a,step,next,reply};
}

for (const mode of ["managed","generic"] as const) {
  test(mode+" retains one unknown, follows only the new prompt and clears once",async t=>{
    const a=await followFixture(t,mode);
    assert.equal(a.reply.record_error,undefined);
    assert.equal(a.reply.effect,"unknown");
    assert.equal(a.reply.recovery_required,true);
    assert.equal(a.gate.receiptLive(a.gate.epoch(),"uncertain"),false);
    assert.equal(JSON.stringify(a.reply).includes('"window"'),false);
    const view=await a.observe(3,a.next);
    assert.deepEqual(view.window_actions,["respond"]);
    assert.equal(view.checkpoint_pending,true);
    const done=await a.step("respond","skip",a.next,clear);
    assert.equal(done.ok,true,JSON.stringify(done));
    const old=a.gate.writeStatus("uncertain").requested_write!;
    assert.equal(old.effect,"unknown");
    assert.equal(old.resolved,true);
    assert.equal(a.control("status").status,"active");
    assert.equal((await a.observe(4,clear)).checkpoint_pending,false);
    assert.equal((await a.mutate(a.p,"settle_checkpoint",a.lease,{request_id:"double",turn:4},
      async()=>assert.fail("double save"))).dispatched,false);
  });
  test(mode+" chains an explicit advisor choice, a different city, and the next dialog",async t=>{
    const a=await followFixture(t,mode);
    const second=city41(4,7);
    await a.step("respond","inspect",a.next,second,0);
    assert.deepEqual((await a.observe(4,second)).window_actions,["close-city"]);
    await a.step("close-city","second",second,advisor41(5));
    assert.equal(a.gate.writeStatus("uncertain").requested_write?.resolved,false);
    assert.deepEqual((await a.observe(5,advisor41(5))).window_actions,["respond"]);
    assert.equal((await a.step("respond","answer",advisor41(5),clear)).ok,true);
    assert.equal(a.gate.writeStatus("uncertain").requested_write?.resolved,true);
  });
  test(mode+" follows successive unknown closes on one arrival and resolves each exactly once",async t=>{
    for(const count of [2,3]){
      const a=await followFixture(t,mode);
      let panel=a.next;
      for(let i=1;i<count;i++){
        const city=city41(2*i+2,6+i);
        city.city_window.name="城市"+i;
        assert.equal((await a.step("respond","visit"+i,panel,city,0)).ok,true);
        panel=advisor41(2*i+3);
        const closed=await a.step("close-city","uncertain"+i,city,panel);
        assert.equal(closed.record_error,undefined);
        assert.equal(closed.effect,"unknown");
        assert.equal(a.gate.writeStatus().unresolved.length,i+1);
        assert.deepEqual((await a.observe(2*i+3,panel)).window_actions,["respond"]);
        assert.deepEqual((await a.observe(2*i+3,{...panel,dialog:{...panel.dialog,window:777}})).window_actions,[]);
      }
      const result=await a.step("respond","done",panel,clear);
      assert.equal(result.ok,true,JSON.stringify(result));
      assert.equal(result.record_seq,142+5*count);
      assert.equal(a.gate.writeStatus().unresolved.length,0);
      for(let i=0;i<count;i++){
        const entry=a.gate.writeStatus("uncertain"+(i||"")).requested_write!;
        assert.equal(entry.effect,"unknown");
        assert.equal(entry.resolved,true);
      }
      assert.equal(a.control("status").status,"active");
      assert.equal((await a.observe(2*count+2,clear)).checkpoint_pending,false);
    }
  });
  for(const rates of [false,true]){
    test(mode+" pending "+(rates?"rates":"close-city")+" keeps a same-text list bound to its checkpoint",async t=>{
      const a=await followFixture(t,mode,"",rates);
      const next=advisor41(4);
      const reply=await a.step("respond","first",a.next,next,1,true);
      assert.equal(reply.record_error,undefined);
      assert.equal(reply.replaced_dialog_id,a.next.dialog_id);
      assert.equal(reply.dialog_id,next.dialog_id);
      assert.equal(reply.recovery_required,true);
      assert.equal(reply.effect,"applied");
      assert.equal((reply.checkpoint as CliResult).pending,true);
      assert.equal(a.gate.writeStatus("uncertain").requested_write?.resolved,false);
      const seen=await a.observe(4,next);
      assert.equal(seen.checkpoint_pending,true);
      assert.equal(seen.pending_window_request,undefined);
      assert.deepEqual(seen.window_actions,["respond"]);
      assert.deepEqual(seen.dialog,reply.dialog);
      assert.equal("window" in (reply.dialog as CliResult),false);
      const final=await a.step("respond","last",next,clear);
      assert.equal(final.recovery_required,false);
      assert.equal((final.checkpoint as CliResult).verified,true);
      const original=a.gate.writeStatus("uncertain").requested_write!;
      assert.equal(original.resolved,true);
      assert.equal(original.effect,"unknown");
      assert.equal((await a.observe(5,clear)).checkpoint_pending,false);
    });
  }
}
test("a chain blocks stale reads, repeated cities, revoked permits and unlinked resolutions",async t=>{
  for(const fault of ["reorder","missing","revisit","reused-slot","reused-name","lease","revoke","journal2","mixed"]){
    const a=await followFixture(t,"managed",fault,fault==="mixed");
    const second=city41(4,7), panel=advisor41(5);
    assert.equal((await a.step("respond","visit",a.next,second,0)).ok,true);
    const result=await a.step("close-city","uncertain2",second,panel);
    if(fault==="mixed"){
      assert.equal(result.record_error,"unverified_window");
      continue;
    }
    assert.equal(result.record_error,undefined);
    assert.deepEqual((await a.observe(5,panel)).window_actions,["respond"]);
    assert.notEqual((await a.register(4,"again",{action:"close-city",parameters:{dialog_id:"42-4"}})).registered,true);
    if(fault==="reorder" || fault==="missing"){
      const final=await a.step("respond","finish",panel,clear);
      assert.equal(final.record_error,"unverified_window");
    }else if(["revoke","revisit","reused-name","reused-slot"].includes(fault)){
      if(fault==="revoke")a.control("stop",{generation:a.g.generation});
      else {
        const next=city41(6,fault==="reused-name"?11:fault==="reused-slot"?7:15);
        if(fault==="reused-slot")next.city_window.name="新名字";
        assert.equal((await a.step("respond","again",panel,next,0)).record_error,"unverified_window");
      }
    }else if(fault==="lease")a.advance(60001);
    else write(path.join(path.dirname(a.file),".operations",sha("uncertain")+".json"),{});
    const blocked=await a.observe(5,panel);
    if (blocked.ok) assert.deepEqual(blocked.window_actions,[],fault);
    else assert.equal(blocked.error,"recovery_required",fault);
    assert.equal(a.gate.writeStatus().unresolved.length,2,fault);
  }
});
test("rates closing its target is not proof of the requested split", async t=>{
  const a=await followFixture(t,"managed","",true);
  assert.equal(a.reply.effect,"unknown");
  assert.deepEqual((await a.observe(3,a.next)).window_actions,["respond"]);
  assert.equal((await a.step("respond","answer",a.next,clear)).ok,true);
});
test("unknown follow requires matching pre-write and post-write evidence", async t=>{
  for(const fault of ["digest","argument","before","instance","payload","not-sent","prefix","head","journal","link","save"]){
    const a=await followFixture(t,"managed",fault);
    const result=["link","save"].includes(fault)?await a.step("respond","answer",a.next,clear):a.reply;
    assert.equal(result.record_error,"unverified_window",fault);
    assert.notEqual((await a.register(3)).registered,true);
  }
});
test("unknown follow cannot change a target, repeat a close, settle early, or outlive authorization",async t=>{
  const a=await followFixture(t);
  for(const change of [clear,city41(3),{dialog:null},advisor41(2),advisor41(4),{dialog:{...a.next.dialog,text:"变了"}},
      {dialog:{...a.next.dialog,window:999}},{dialog:{}},{tax_window:{max_rate:8}}]){
    assert.deepEqual((await a.observe(3,{...a.next,...change})).window_actions,[]);
    assert.notEqual((await a.register(3)).registered,true);
  }
  const b=await followFixture(t);
  await b.observe(3,b.next);
  b.setMenu(raw(menu(3,{...b.next,dialog:{...b.next.dialog,window:888}})));
  assert.notEqual((await b.register(3)).registered,true);
  assert.notEqual((await b.register(2,"again",{action:"close-city",parameters:{dialog_id:"42-2"}})).registered,true);
  assert.equal((await b.mutate(b.p,"settle_checkpoint",b.lease,{request_id:"early",turn:4},
    async()=>assert.fail("early save"))).dispatched,false);
  b.control("stop",{generation:b.g.generation});
  assert.deepEqual((await b.observe(3,b.next)).window_actions,[]);
  const c=await followFixture(t);
  const repeated=await c.step("respond","same",c.next,city41(4),0);
  assert.equal(repeated.record_error,"unverified_window");
  const d=await followFixture(t);
  d.advance(60001);
  assert.deepEqual((await d.observe(3,d.next)).window_actions,[]);
});

// The saved turn has not advanced yet. A real v2 intent/result pair and
// journal own the pending operation, unlike a checkpoint arrival.
const prompt = (n:number, changes:CliResult={}) => ({
  ...clear,dialog_id:"42-"+n,dialog:{title:"通知"+n,text:"消息"+n,kind:"controls",via:"game",
    window:100+n,options:[{index:0,text:"确定"}],...changes},
});
const beforeSave = (error = "timeout") => ({ok:false, verified:false, pending:true,
  stage:"pre_save", save_dispatched:false, turn:4, error});
const progressProof = () => ({origin:"advance",turn_key:sha(instance_id+":advance").slice(0,32),
  game_pid:42,from_turn:3,turn:4,arrived:true,ready:false,input:"menu",confirmations:1});
async function changing(t: TestContext, command="end-turn", panel:(n:number)=>{dialog:CliResult;dialog_id:string;city_window:null;tax_window:null}=prompt,
    direct?: {checkpoint:CliResult; window?:boolean; proof?:CliResult; generic?:boolean}) {
  const f=fixture(t), a=f.gateway();
  const record_mode=direct?.generic?"generic":"managed";
  const active = {...base,record_mode,saved_turn:turn,saved_seq:0,saved_hash:""};
  const g=a.grant("test",{record_mode});
  const p=a.player("test"), lease=await a.claim(p);
  const r=await a.mutate(p,"start_game",lease,{request_id:"start"},async()=>{
    createGame(f.dir);
    write(f.session,active);
    write(f.lock,{id,instance_id,dir:f.dir});
    return {ok:true,...active};
  });
  assert.equal(r.ok,true);
  const state=await p.call("state",{},raw(command==="produce"?{...cityBoard,turn}:board));
  const head=path.join(f.dir,"executions","head.json");
  let hash="";
  const records:CliResult[]=[];
  const append=(item:CliResult)=>{
    const data={v:2,id,instance_id,turn,at:"now",seq:records.length+1,prev:hash,source:"mcp",...item};
    hash=sha(JSON.stringify(data,(_,v)=>v && typeof v==="object" && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v));
    records.push({...data,hash});
    for(const n of [turn,turn+1])
      writeFileSync(path.join(f.dir,"executions","T000"+n+".jsonl"),
        records.filter(x=>x.turn===n).map(x=>JSON.stringify(x)+"\n").join(""));
    write(head,{seq:records.length,hash});
  };
  const register=(key:string,parameters:CliResult,action="respond",expected=turn)=>a.lifecycle.controlLive({
    op:"register",task_id:"a",request_id:randomUUID(),generation:g.generation,grant_request_id:g.grant_request_id,
    id,instance_id,turn:expected,action_request_id:key,action,parameters});
  const initial=direct ? {ok:true,raw_ok:true,raw_error:null,effect:"applied",dispatched:true,action_applied:true,
    acknowledgement:false,requires_response:!!direct.window,turn_before:turn,turn_after:turn+1,turn_advanced:true,
    ...(direct.window?panel(1):clear)} : {ok:false,error:"modal_open",raw_ok:false,raw_error:"modal_open",effect:"unknown",
    dispatched:true,action_applied:null,acknowledgement:false,requires_response:true,
    turn_before:turn,turn_after:turn,turn_advanced:false,...panel(1)};
  // Registration uses the public reference. The execution journal records
  // the translated slot and a digest of the original approved parameters.
  const params=command==="produce"?{city:(state.cities as CliResult[])[0].index}:
    command==="activate"?{unit:(state.units as CliResult[])[0].index}:{};
  const native=command==="produce"?{city:cityBoard.cities[0].index}:
    command==="activate"?{unit:board.units[0].index}:{};
  if(!direct?.generic)assert.equal((await register("advance",params,command)).registered,true);
  const start=await a.mutate(p,command,lease,{...params,request_id:"advance"},async()=>{
    append({kind:"intent",command,args:native,request_id:"advance",context:{},
      ...(command==="end-turn" && {turn_key:sha(instance_id+":advance").slice(0,32)}),
      ...(!direct?.generic && {action_digest:fingerprint("mcp",command,{...params,id,instance_id,turn})})});
    append({kind:"result",command,request_id:"advance",...initial});
    if(direct){
      append({kind:"arrival",request_id:"advance",from_turn:turn,turn:turn+1,turn_proof:direct.proof??progressProof()});
      return {...initial,game_pid:42,record_seq:3,checkpoint:direct.checkpoint};
    }
    return {...initial,game_pid:42,record_seq:2,pending_action:command};
  });
  if(!direct)assert.equal(start.pending_window_request,"advance",JSON.stringify(start));
  const screen=(n:number,changes:CliResult={})=>({ok:true,game_pid:42,in_game:true,turn,lease:{client:"client"},
    ...panel(n),...changes});
  const observe=(n:number,changes:CliResult={})=>{
    const fn=raw(screen(n,changes));
    a.setMenu(fn);
    return p.call("dialog",{},fn);
  };
  const answer=(n:number)=>({dialog_id:"42-"+n,option:0});
  const reply=async (key:string,n:number,end:number,next=0,
      {stale,page,delay,replacement}:{stale?:boolean;page?:string;delay?:CliResult;replacement?:boolean}={})=>{
    const args=answer(n),source=page?"page":"mcp";
    const run=async()=>{
      const env=JSON.parse(a.gate.modalEnv().CIV2_WINDOW_PROOF!);
      assert.equal(env.reply,key);
      assert.equal(env.target.id,args.dialog_id);
      assert.equal(env.tail,hash);
      const common={source,request_id:key,command:"respond"};
      append({kind:"intent",...common,context:{dialog:panel(n).dialog},args,...(!page && {
        action_digest:fingerprint("mcp","respond",{...args,id,instance_id,turn})})});
      const row={ok:!stale,dispatched:!stale,action_applied:!stale,acknowledgement:false,raw_ok:!stale,
        requires_response:!!next,turn_before:turn,turn_after:end,turn_advanced:end>turn,
        ...(stale?{error:"stale_dialog",raw_error:"stale_dialog",effect:"blocked",expired_dialog_id:args.dialog_id}:
          {raw_error:null,effect:"applied"}),...(next?panel(next):clear)};
      append({kind:"result",...common,...row});
      if(end>turn)append({kind:"arrival",source,turn:end,from_turn:turn,request_id:key,...(delay&&{turn_proof:delay})});
      if(!stale && (!next || end>turn))append({kind:"resolution",source,request_id:"advance",observed_turn:end,
        evidence_request_id:key,effect:"unknown"});
      if(end>turn && !next && !delay)write(f.session,{...active,turn:end,saved_turn:end,saved_seq:records.length,
        saved_hash:hash,latest_save:"T0004.SAV"});
      // As in the CLI, replacement evidence is on the response, not in the v2 row.
      return {...row,game_pid:42,record_seq:records.length,pending_action:null,
        ...(replacement && {changed:true,replaced_dialog_id:args.dialog_id}),...(end>turn && {
        checkpoint:delay?beforeSave():next?modal(next,end).checkpoint:{ok:true,verified:true,id,instance_id,turn:end,latest_save:"T0004.SAV"}})};
    };
    return page?runMutation(a.gate,"respond",page,"page",run,undefined,key,
      {op:"act",tool:"respond",id,instance_id,turn,args,dialog_id:args.dialog_id}):
      a.mutate(p,"respond",lease,{...args,request_id:key},run);
  };
  return {...f,...a,active,head,g,p,lease,records,answer,observe,reply,register,screen,append,start};
}

for (const error of ["timeout","modal_open","not_your_turn"]) {
  test("T185 applied reply waits for a fresh new window after pre-save "+error, async t=>{
    const a=await changing(t,"end-turn",prompt,{checkpoint:modal(1).checkpoint,window:true});
    const advance=structuredClone(a.gate.writeStatus("advance").requested_write);
    assert.deepEqual((await a.observe(1,{turn:4})).window_actions,["respond"]);
    const args=a.answer(1);
    assert.equal((await a.register("answer",args,"respond",4)).registered,true);
    const result=await a.mutate(a.p,"respond",a.lease,{...args,turn:4,request_id:"answer"},async()=>{
      const common={turn:4,command:"respond",request_id:"answer"};
      a.append({...common,kind:"intent",args,snapshot:a.screen(1,{turn:4}),
        action_digest:fingerprint("mcp","respond",{...args,id,instance_id,turn:4})});
      const row={...clear,ok:true,raw_ok:true,raw_error:null,turn_before:4,turn_after:4,turn_advanced:false,
        dispatched:true,action_applied:true,effect:"applied",acknowledgement:false,requires_response:false};
      a.append({...common,kind:"result",...row});
      return {...row,game_pid:42,record_seq:5,checkpoint:beforeSave(error)};
    });
    assert.equal(result.ok,true,JSON.stringify(result));
    assert.equal((result.checkpoint as CliResult).stage,"pre_save");
    assert.equal((result.checkpoint as CliResult).save_dispatched,false);
    assert.deepEqual((await a.observe(1,{turn:4})).window_actions,[]);
    assert.equal((await a.register("old",args,"respond",4)).ok,false);
    const newer=await a.observe(2,{turn:4});
    assert.equal(newer.checkpoint_pending,true);
    assert.deepEqual(newer.window_actions,["respond"]);
    assert.equal((await a.register("next",{},"end-turn",4)).ok,false);
    assert.equal((await a.register("new",a.answer(2),"respond",4)).registered,true);
    assert.deepEqual(a.gate.writeStatus("advance").requested_write,advance);
    assert.equal(a.gate.writeStatus("answer").requested_write?.dialog_id,null);
  });
}

test("direct arrival with an unreadable post-action screen may save once after a fresh player turn",async t=>{
  const a=await changing(t,"end-turn",prompt,{checkpoint:beforeSave()});
  const settle=(request_id:string,run=async ():Promise<CliResult>=>assert.fail("unexpected save"))=>
    a.mutate(a.p,"settle_checkpoint",a.lease,{turn:4,request_id},run);
  assert.equal(a.start.ok,true,JSON.stringify(a.start));
  assert.equal((await a.observe(1,{...clear,turn:4})).checkpoint_pending,true);
  assert.equal((await settle("no-state")).ok,false);
  await a.p.call("state",{},raw({...board,turn:4,human_turn:false,...clear}));
  assert.equal((await settle("ai-turn")).ok,false);
  await a.p.call("state",{},raw({...board,turn:4,human_turn:true,...clear}));
  const save=await settle("ready",async()=>{
    const latest_save="T0004.SAV";
    write(a.session,{...a.active,turn:4,saved_turn:4,latest_save,saved_seq:3,saved_hash:a.records[2].hash});
    return {ok:true,verified:true,id,instance_id,game_pid:42,turn:4,latest_save};
  });
  assert.equal(save.verified,true,JSON.stringify(save));
  assert.equal((await a.observe(1,{...clear,turn:4})).checkpoint_pending,false);
  assert.equal((await settle("again")).ok,false);
  assert.equal(a.control("status").status,"active");
});

test("a pre-save error cannot certify a dispatch, an unbound turn or a broken arrival",async t=>{
  for(const patch of [{stage:undefined},{save_dispatched:undefined},{save_dispatched:true},
      {stage:"save"},{turn:5},{error:"game_fault"},{verified:true}]){
    const a=await changing(t,"end-turn",prompt,{checkpoint:{...beforeSave(),...patch}});
    assert.deepEqual((await a.observe(2,{turn:4})).window_actions,[]);
    assert.equal((await a.register("new",a.answer(2),"respond",4)).ok,false);
  }
  for(const proof of [{},{...progressProof(),game_pid:43},{...progressProof(),origin:"other"}]){
    const a=await changing(t,"end-turn",prompt,{checkpoint:beforeSave(),proof});
    assert.equal(a.start.record_error,"unverified_checkpoint");
    assert.equal((await a.observe(2,{turn:4})).ok,false);
  }
});

test("generic deferred arrival grants only the new target on the original live lease and prefix",async t=>{
  const a=await changing(t,"end-turn",prompt,{checkpoint:beforeSave(),generic:true});
  assert.equal(a.start.ok,true,JSON.stringify(a.start));
  const v=await a.observe(2,{turn:4});
  assert.equal(v.checkpoint_pending,true);
  assert.deepEqual(v.window_actions,["respond"]);
  const refused=async (request_id:string,action:string,args:CliResult={})=>{
    const result=await a.mutate(a.p,action,a.lease,{turn:4,request_id,...args},
      async()=>assert.fail("unexpected dispatch"));
    assert.equal(result.ok,false);
  };
  await refused("repeat","end-turn");
  await refused("old","respond",a.answer(1));
  write(a.head,{seq:3,hash:sha("unrelated")});
  await refused("damaged","respond",a.answer(2));
  write(a.head,{seq:3,hash:a.records[2].hash});
  assert.ok(a.gate.release(a.lease,"mcp").ok);
  await a.claim(a.p);
  assert.deepEqual((await a.observe(3,{turn:4})).window_actions,[]);
});

test("a response can cross before saving only with a linked native arrival and resolution",async t=>{
  for(const proof of [progressProof(),{...progressProof(),turn_key:"foreign"}]){
    const a=await changing(t);
    await a.observe(1);
    assert.equal((await a.register("last",a.answer(1))).registered,true);
    const reply=await a.reply("last",1,4,0,{delay:proof});
    const good=proof.turn_key===progressProof().turn_key;
    assert.equal(reply.recovery_required,!good,JSON.stringify(reply));
    const old=a.gate.writeStatus("advance").requested_write!;
    assert.equal(old.effect,"unknown");
    assert.equal(old.resolved,good);
    const view=await a.observe(2,{turn:4});
    assert.equal(view.checkpoint_pending,good);
    assert.deepEqual(view.window_actions,good?["respond"]:[]);
  }
});

const report = (n:number) => prompt(n,{title:"旅行者报告",text:"某文明已放弃建造奇观"});

// T225: the selected control and the text stay identical while each native
// window changes. The original unknown still owns the chain, not the reply.
for(const command of ["end-turn","activate","produce"]){
  test(command+" permits a fresh MCP reply to each proven same-text successor on the original grant", async t=>{
    const a=await changing(t,command,report);
    const advance=command==="end-turn", count=advance?10:2;
    let expected=a.start.dialog;
    for(let n=1;n<=count;n++){
      const seen=await a.observe(n);
      assert.deepEqual(seen.window_actions,["respond"]);
      assert.equal(seen.pending_window_request,"advance");
      assert.equal(seen.checkpoint_pending,false);
      assert.deepEqual(seen.dialog,expected);
      assert.equal("window" in (seen.dialog as CliResult),false);
      const gate=await a.p.call("read_game",{request_id:"advance"},raw({}));
      assert.equal(gate.pending_dialog,true);
      assert.equal(gate.recovery_required,true);
      const first=gate.requested_write as CliResult;
      assert.equal(first.dialog_id,"42-1");
      assert.equal(first.effect,"unknown");
      assert.equal(first.resolved,false);
      assert.equal(a.gate.writeStatus().unresolved.length,1);
      const key="answer-"+n;
      if(n===2){
        assert.notEqual((await a.register("old",a.answer(1))).registered,true);
        assert.notEqual((await a.register("answer-1",a.answer(n))).registered,true);
        assert.notEqual((await a.register("repeat",{},"end-turn")).registered,true);
        assert.equal(a.records.length,4);
      }
      assert.equal((await a.register(key,a.answer(n))).registered,true);
      const final=n===count;
      const reply=await a.reply(key,n,final && advance?turn+1:turn,final?0:n+1,{replacement:!final});
      assert.equal(reply.record_error,undefined);
      assert.equal(reply.ok,true);
      assert.equal(reply.dispatched,true);
      assert.equal(reply.effect,"applied");
      assert.equal(reply.recovery_required,!final);
      if(!final){
        assert.equal(reply.record_seq,2*(n+1));
        assert.equal(reply.replaced_dialog_id,seen.dialog_id);
        assert.equal(reply.dialog_id,"42-"+(n+1));
        assert.deepEqual(reply.dialog,expected);
        assert.equal(a.records.some(r=>r.kind==="arrival" || r.kind==="resolution"),false);
        assert.equal(a.p.snapshot().match?.turn,turn);
        expected=reply.dialog;
      }
    }
    const original=a.gate.writeStatus("advance").requested_write!;
    assert.equal(original.effect,"unknown");
    assert.equal(original.resolved,true);
    assert.equal(a.gate.writeStatus().unresolved.length,0);
    assert.equal(a.records.filter(r=>r.kind==="arrival").length,Number(advance));
    assert.equal(a.records.filter(r=>r.kind==="resolution").length,1);
    assert.equal(a.records.at(-1)?.evidence_request_id,"answer-"+count);
    assert.equal(a.p.snapshot().match?.turn,turn+Number(advance));
    assert.deepEqual(a.records.filter(r=>r.kind==="intent").map(r=>r.request_id),
      ["advance",...Array.from({length:count},(_,i)=>"answer-"+(i+1))]);
  });
}

test("a claimed same-text replacement cannot override a redrawn handle or a reused generation",async t=>{
  for(const redraw of [true,false]){
    const panel=(n:number)=>n===1?report(n):redraw?
      {...report(n),dialog:{...report(n).dialog,window:101}}:{...report(n),dialog_id:"42-1"};
    const a=await changing(t,"end-turn",panel);
    await a.observe(1);
    assert.equal((await a.register("first",a.answer(1))).registered,true);
    await a.reply("first",1,turn,2,{replacement:true});
    assert.deepEqual((await a.observe(2)).window_actions,[]);
    assert.notEqual((await a.register("again",{dialog_id:panel(2).dialog_id,option:0})).registered,true);
    assert.equal(a.gate.writeStatus("advance").requested_write?.resolved,false);
    assert.equal(a.gate.writeStatus("again").requested_write,null);
    assert.equal(a.records.length,4);
  }
});

test("pending action keeps its first dialog when a fresh observation supersedes A and B",async t=>{
  const a=await changing(t);
  for (const n of [1,2,3]) {
    const view=await a.observe(n);
    assert.deepEqual(view.window_actions,["respond"]);
    assert.equal(view.pending_window_request,"advance");
    assert.equal(a.gate.writeStatus("advance").requested_write?.dialog_id,"42-1");
  }
  assert.equal((await a.register("old",a.answer(1))).ok,false);
  assert.equal((await a.register("again",{},"end-turn")).ok,false);
  assert.equal((await a.register("last",a.answer(3))).registered,true);
  const r=await a.reply("last",3,4);
  assert.equal(r.recovery_required,false,JSON.stringify(r));
  const old=a.gate.writeStatus("advance").requested_write!;
  assert.equal(old.resolved,true);
  assert.equal(old.effect,"unknown");
  assert.equal(old.dialog_id,"42-1");
  assert.equal(a.control("status").turn,4);
  assert.equal(a.records.length,6);
  assert.equal(a.records.filter(r=>r.kind==="arrival").length,1);
});

test("pending dialog replacement during registration and again after registration never replays",async t=>{
  const a=await changing(t);
  await a.observe(1);
  a.setMenu(raw(a.screen(2)));
  const stale=await a.register("stale",a.answer(1));
  assert.equal(stale.error,"stale_dialog");
  assert.equal(stale.registered,false);
  assert.equal(a.records.length,2);
  assert.equal(a.gate.writeStatus("stale").requested_write,null);
  assert.deepEqual((await a.observe(2)).window_actions,["respond"]);
  assert.equal((await a.register("blocked",a.answer(2))).registered,true);
  const r=await a.reply("blocked",2,3,3,{stale:true});
  assert.equal(r.expired_dialog_id,"42-2",JSON.stringify(r));
  assert.equal(r.dispatched,false);
  assert.equal(r.recovery_required,true);
  assert.deepEqual((await a.observe(2)).window_actions,[]);
  assert.deepEqual((await a.observe(4)).window_actions,["respond"]);
  assert.equal((await a.register("blocked",a.answer(4))).ok,false);
  assert.equal((await a.register("fresh",a.answer(4))).registered,true);
  assert.equal((await a.reply("fresh",4,3,5)).recovery_required,true);
  assert.deepEqual((await a.observe(6)).window_actions,["respond"]);
  assert.equal((await a.register("final",a.answer(6))).registered,true);
  assert.equal((await a.reply("final",6,4,7)).recovery_required,false);
  assert.equal(a.records.filter(r=>r.kind==="resolution").length,1);
  assert.equal(a.gate.writeStatus("advance").requested_write?.status,"unknown");
  assert.equal(a.control("status").status,"recovery_required"); // new arrival still needs a save
});

test("a different transport cannot renew the lease of an unresolved action",async t=>{
  const a=await changing(t);
  await a.observe(1);
  const result=await a.p.call("claim",{client:"client",lease:a.lease},
    async()=>{throw Error("unexpected renewal");},()=>true);
  assert.equal(result.error,"recovery_required");
  assert.equal(result.dispatched,false);
  assert.deepEqual((await a.observe(2)).window_actions,["respond"]);
  assert.equal(a.records.length,2);
});

test("a different saved prefix never grants a response",async t=>{
  const a=await changing(t);
  write(a.session,{...a.active,saved_hash:sha("fork"),saved_seq:1});
  assert.deepEqual((await a.observe(2)).window_actions,[]);
  assert.equal(a.records.length,2);
});

test("pending reads never authorize ambiguous, rolled back, foreign or unjournaled prompts",async t=>{
  const a=await changing(t);
  assert.deepEqual((await a.observe(3)).window_actions,["respond"]);
  for(const change of [clear,prompt(2),prompt(3,{text:"modified"}),prompt(4,{window:103}),prompt(4,{options:[]}),
      prompt(4,{via:"other"}),{unidentified_modal:true},{tax_window:{max_rate:10}},{dialog_id:"7-4"}])
    assert.deepEqual((await a.observe(4,change)).window_actions,[]);
  await a.observe(4);
  a.setMenu(raw(a.screen(4,prompt(4,{text:"modified"}))));
  assert.equal((await a.register("same",a.answer(4))).registered,undefined);
  write(a.head,{seq:2,hash:sha("bad")});
  assert.deepEqual((await a.observe(5)).window_actions,[]);
  assert.equal(a.records.length,2);
});


async function protectedNotice(t:TestContext,end:number) {
  const a=await changing(t);
  assert.deepEqual((await a.observe(2)).window_actions,["respond"]);
  assert.equal(a.control("revoke",{request_id:"rev",generation:a.g.generation}).granted,false);
  const page = a.gate.claim("operator","page").lease as string;
  const inspect=(n:number,change:CliResult={})=>runMutation(a.gate,"recover_game",page,"page",
    raw({ok:true,id,instance_id,turn,in_game:true,game_pid:42,...prompt(n,change),state:a.screen(n,prompt(n,change))}),
    undefined,undefined,{id,instance_id,turn});
  await inspect(3,{options:[{index:0,text:"确定"},{index:1,text:"取消"}]});
  assert.equal(a.gate.begin("respond",page,"page","choice",{id,instance_id,turn,dialog_id:"42-3",args:a.answer(3)}).ok,false);
  await inspect(3);
  assert.equal(a.gate.begin("respond",page,"page","wrong",{id,instance_id,turn,dialog_id:"42-3",
    args:{...a.answer(3),option:1}}).ok,false);
  const r=await a.reply("protected",3,end,0,{page});
  assert.equal(r.recovery_required,false,JSON.stringify(r));
  assert.equal(a.gate.writeStatus("advance").requested_write?.dialog_id,"42-1");
  assert.equal(a.gate.release(page,"page").ok,true);
  const dir=path.join(a.dir,"saves");
  mkdirSync(dir,{recursive:true});
  const row=JSON.parse(readFileSync(a.session,"utf8"));
  writeFileSync(path.join(dir,row.latest_save),"save");
  write(a.session,{...row,save_receipts:{[row.latest_save]:{bytes:4,sha256:sha("save")}}});
  return a;
}

for (const end of [turn,turn+1]) {
  test("revoked page protection reconciles only the verified position on turn "+end,async t=>{
    const a=await protectedNotice(t,end);
    const b=a.gateway();
    assert.equal(b.gate.writeStatus().last_write?.request_id,"protected");
    const state=b.control("status");
    assert.equal(state.status,"active",JSON.stringify(state));
    assert.equal(state.turn,end);
    assert.equal(state.protection_only,true);
    assert.equal((state.protection as CliResult).reply,"protected");
    assert.deepEqual(b.control("status"),state);
    const options={record_mode:"managed",id,generation:state.generation};
    assert.equal(b.grant("denied",options).ok,false);
    assert.equal(b.grant("old",{...options,generation:0,protect:true}).ok,false);
    assert.equal(b.grant("protect",{...options,protect:true}).turn,end);
    const p=b.player("protect");
    const lease=await b.claim(p);
    const r=await p.call("end-turn",{id,instance_id,lease,turn:end},raw({ok:true}));
    assert.equal(r.error,"protected");
  });
}

test("page protection fails closed on a missing save or corrupted resolution",async t=>{
  const a=await protectedNotice(t,4);
  const file=path.join(a.dir,"saves","T0004.SAV");
  writeFileSync(file,"wrong");
  assert.equal(a.control("status").status,"recovery_required");
  writeFileSync(file,"save");
  write(a.head,{seq:6,hash:sha("wrong")});
  assert.equal(a.control("status").status,"recovery_required");
  assert.equal(a.grant("new",{task_id:"b"}).ok,false);
});

test("an administrator's verified close never creates a player switch or a second close",async t=>{
  const a=await protectedNotice(t,4);
  const lease=a.gate.claim("operator","mcp").lease as string;
  const latest_save="T0004.SAV", turn=4;
  const close={...JSON.parse(readFileSync(a.session,"utf8")),status:"paused",restored_instance:instance_id};
  const snapshot="pauses/"+instance_id+".json.gz";
  mkdirSync(path.join(a.dir,"pauses"));
  writeFileSync(path.join(a.dir,snapshot),"pause");
  const {seq,hash}=JSON.parse(readFileSync(a.head,"utf8"));
  const response={ok:true,active:false,id,instance_id,turn,game_pid:42,latest_save,record_seq:seq,
    saved:true,unlocked:true,restored:true,exited:true,quit:{exited:true},pause_verified:true,files:{verified:true}};
  await runMutation(a.gate,"close_game",lease,"mcp",async()=>{
    rmSync(a.lock);
    write(a.session,{...close,pause:{turn,instance_id,save:latest_save,seq,hash,snapshot,sha256:sha("pause")}});
    writeFileSync(path.join(a.dir,"log.jsonl"),JSON.stringify({command:"session close",request_id:"manual",
      session_id:id,instance_id,response})+"\n");
    return response;
  },undefined,"manual",{id,instance_id,turn,status:"paused",keep_running:false});
  a.gate.release(lease,"mcp");
  assert.equal(a.grant("after-close",{task_id:"b"}).ok,true);
  assert.equal(a.control("status",{task_id:"b"}).status,"new");
  const b=a.gateway(), status=b.control("status");
  assert.equal(status.status,"paused",JSON.stringify(status));
  assert.equal((status.protection as CliResult).close,"manual");
  assert.equal(status.protection_only,true);
  assert.deepEqual(b.control("status"),status);
  assert.equal(b.grant("deny",{record_mode:"managed",id,generation:status.generation,protect:true}).ok,false);
  assert.equal(b.grant("deny2",{record_mode:"managed",id,generation:status.generation}).ok,false);
  assert.equal(b.grant("next",{task_id:"b"}).ok,true);
  assert.equal(b.gate.writeStatus().last_write?.request_id,"manual");
});

async function interruptedExit(t:TestContext) {
  const a=await changing(t);
  rmSync(path.join(a.dir,"executions","T0004.jsonl")); // changing() creates an empty next-turn placeholder.
  assert.equal(a.control("revoke",{request_id:"rev",generation:a.g.generation}).granted,false);
  const lease=a.gate.claim("operator","mcp").lease as string;
  const latest_save=base.latest_save,dir=path.join(a.dir,"saves");
  mkdirSync(dir,{recursive:true});
  writeFileSync(path.join(dir,latest_save),"save");
  const recovered={...a.active,restored_instance:instance_id,status:"interrupted",
    progress_gap:true,interruption:"result_unverified",save_receipts:{[latest_save]:{bytes:4,sha256:sha("save")}}};
  const response={ok:true,id,instance_id,turn,game_pid:42,latest_save,active:false,record_seq:2,
    saved:false,unlocked:true,exited:true,restored:true,progress_gap:true,status:"interrupted",
    pending_records:1,record_error:"result_unverified",interruption:"result_unverified",
    files:{verified:true,checked:2,total:2}};
  const log=path.join(a.dir,"log.jsonl");
  const record={command:"session recover-exited",request_id:"exit",session_id:id,instance_id,response};
  const result=await runMutation(a.gate,"recover_exited",lease,"mcp",async()=>{
    rmSync(a.lock);
    write(a.session,recovered);
    writeFileSync(log,JSON.stringify(record)+"\n");
    return response;
  },undefined,"exit",{id,instance_id});
  assert.equal(result.ok,true);
  assert.equal(a.gate.release(lease,"mcp").ok,true);
  return {...a,log,record,recovered};
}

test("verified exit retires only the interrupted instance and never proves the earlier operation",async t=>{
  const a=await interruptedExit(t);
  assert.equal(verifiedExit(a.dir,a.gate,a.recovered).seq,2);
  for (const v of [a,a.gateway()]) {
    const st=v.control("status");
    assert.equal(st.status,"interrupted",JSON.stringify(st));
    assert.equal(st.restored,true);
    assert.equal(st.progress_gap,true);
    assert.equal((st.exit as CliResult).seq,2);
    assert.equal((st.exit as CliResult).pending,1);
    assert.equal(v.gate.writeStatus("advance").requested_write?.effect,"unknown");
    assert.equal(v.grant("same",{record_mode:"managed",id,generation:a.g.generation}).ok,false);
    assert.equal(v.grant("protect",{record_mode:"managed",id,generation:a.g.generation,protect:true}).ok,false);
    assert.equal(v.grant(randomUUID(),{task_id:"fresh"}).ok,true);
    assert.equal(v.gate.writeStatus().last_write?.request_id,"exit");
  }
});

test("wrong restoration, PID, lost receipt, changed tail or missing save keep the barrier",async t=>{
  const a=await interruptedExit(t);
  assert.equal(verifiedExit(a.dir,a.gate,a.recovered).seq,2);
  function blocked(){
    assert.equal(a.control("status").status,"recovery_required");
    assert.equal(a.grant("new",{task_id:"b"}).ok,false);
  }
  for(const patch of [{game_pid:70},{pending_records:0},{files:{verified:true,checked:1,total:2}},
      {exited:false},{active:true},{unlocked:false},{restored:false},{record_seq:0},{saved:true}]) {
    write(a.log,{...a.record,response:{...a.record.response,...patch}});
    blocked();
  }
  write(a.log,{...a.record,request_id:"other"});blocked();
  write(a.log,a.record);
  write(a.lock,{id,instance_id,dir:a.dir});blocked();rmSync(a.lock);
  write(a.session,{...a.recovered,restored_instance:"7".repeat(32)});blocked();write(a.session,a.recovered);
  const save=path.join(a.dir,"saves",base.latest_save);
  writeFileSync(save,"bad");blocked();writeFileSync(save,"save");
  const file=path.join(a.dir,"executions","T0003.jsonl");
  writeFileSync(file,readFileSync(file,"utf8").replace("通知1","通知2"));blocked();
});

const palacePanel = (n:number) => n===1 ? prompt(n) : {...clear,dialog_id:"42-"+n,dialog:{
  title:"奇观",text:n===3?"皇宫改建":"皇宫",kind:"controls",via:"game",film_kind:"palace",scene:n===3?1:0,
  palace:[1,1,0,1,0,1,4,4,0,n===4?1:0],options:[{index:0,text:"继续"}]}};

test("advisor followed by three palace pages stays on the same verified write until one arrival",async t=>{
  const a=await changing(t,"end-turn",palacePanel);
  for(const n of [1,2,3,4]) {
    const seen=await a.observe(n);
    assert.deepEqual(seen.window_actions,["respond"]);
    assert.equal(seen.pending_window_request,"advance");
    assert.equal("window" in (seen.dialog as CliResult),false);
    const key="step-"+n;
    assert.equal((await a.register(key,a.answer(n))).registered,true);
    const r=await a.reply(key,n,n===4?4:3,n===4?0:n+1);
    assert.equal(r.recovery_required,n!==4,JSON.stringify(r));
    assert.equal(r.record_error,undefined);
  }
  assert.equal(a.records.length,12);
  assert.equal(a.records.filter(r=>r.kind==="arrival").length,1);
  assert.equal(a.gate.writeStatus("advance").requested_write?.effect,"unknown");
  assert.equal(a.gate.writeStatus("advance").requested_write?.resolved,true);
});
test("an untyped page, an invalid upgrade and a changed option cannot authorize another response",async t=>{
  const a=await changing(t);
  const bare={title:"奇观",text:"皇宫",kind:"controls",via:"game",options:[{index:0,text:"继续"}]};
  const bad=await a.observe(2,{dialog:bare});
  assert.deepEqual(bad.window_actions,[]);
  assert.equal(bad.interface_error,"unsupported_interface");
  assert.equal((await a.register("bad",a.answer(2))).ok,false);
  const valid=await a.observe(2,palacePanel(2));
  assert.deepEqual(valid.window_actions,["respond"]);
  a.setMenu(raw(a.screen(2,{dialog:{...palacePanel(2).dialog,text:"内容变化"}})));
  assert.equal((await a.register("changed",a.answer(2))).ok,false);
  assert.deepEqual((await a.observe(3,palacePanel(3))).window_actions,[]);
  assert.equal(a.records.length,2);
});

async function lateTurn(a:Awaited<ReturnType<typeof changing>>, window:string|null=null,
    bad:CliResult={}, key="confirmed") {
  const args={id,instance_id,lease:a.lease,turn:4,request_id:key,origin_request_id:"advance"};
  return a.mutate(a.p,"confirm_turn",a.lease,args,async()=>{
    const auth=a.lifecycle.dispatchAuthorization(a.p,"confirm_turn",args);
    const proof=auth.proof as CliResult;
    assert.equal(proof?.request,"advance");
    assert.equal(proof.window,window);
    assert.equal(proof.tail,a.records.at(-1)!.hash);
    a.append({kind:"arrival",request_id:"advance",confirmed_by:key,from_turn:3,turn:4,dialog_id:window,
      turn_proof:{origin:"advance",turn_key:sha(instance_id+":advance").slice(0,32),game_pid:42,
        from_turn:3,turn:4,arrived:true,ready:!window,input:"menu",confirmations:1},...bad});
    return {ok:true,id,instance_id,game_pid:42,turn_before:3,turn_after:4,turn:4,verified:true,dispatched:false,
      record_seq:a.records.length,record_hash:a.records.at(-1)!.hash,origin_request_id:"advance",observed_dialog_id:window};
  });
}

test("late crossing requires one explicit proof before any save or action",async t=>{
  await verifyLateCrossing(await changing(t),3);
});

test("after same-text replies a different report may disappear before the one confirmed arrival",async t=>{
  const a=await changing(t,"end-turn",n=>n<=2?report(n):prompt(n));
  for(const n of [1,2]){
    const key="answer-"+n;
    assert.equal((await a.observe(n)).pending_window_request,"advance");
    assert.equal((await a.register(key,a.answer(n))).registered,true);
    const reply=await a.reply(key,n,turn,n+1,{replacement:n===1});
    assert.equal(reply.recovery_required,true);
    assert.equal(reply.effect,"applied");
  }
  assert.deepEqual((await a.observe(3)).window_actions,["respond"]);
  await verifyLateCrossing(a,7);
  assert.deepEqual(a.records.map(r=>r.kind),["intent","result","intent","result","intent","result","arrival"]);
  assert.equal((await a.mutate(a.p,"settle_checkpoint",a.lease,{turn:4,request_id:"repeat-save"},
    async()=>assert.fail("duplicate save"))).dispatched,false);
});

async function verifyLateCrossing(a:Awaited<ReturnType<typeof changing>>, arrivalSeq:number) {
  assert.equal((await a.observe(1,clear)).waiting_turn_request,"advance");
  assert.equal((await lateTurn(a)).ok,false);
  const menu=await a.observe(1,{...clear,turn:4});
  assert.equal(menu.turn_candidate,"advance");
  assert.equal(menu.checkpoint_pending,false);
  assert.deepEqual(menu.window_actions,[]);
  assert.equal(a.p.snapshot().match?.turn,3);
  assert.equal(a.gate.writeStatus().unresolved.length,1);
  assert.equal((await a.register("old",a.answer(1))).ok,false);
  const verified=await lateTurn(a);
  assert.equal(verified.ok,true,JSON.stringify(verified));
  const original=a.gate.writeStatus("advance").requested_write!;
  assert.equal(original.effect,"unknown");
  assert.equal(original.dialog_id,"42-1");
  assert.equal(original.resolved,true);
  assert.equal(a.p.snapshot().match?.turn,4);
  assert.equal(a.records.length,arrivalSeq);
  assert.equal((await lateTurn(a,null,{},"again")).ok,false);
  const fresh=await a.observe(1,{...clear,turn:4});
  assert.equal(fresh.checkpoint_pending,true);
  assert.equal(JSON.parse(readFileSync(a.session,"utf8")).turn,3);
  const save=await a.mutate(a.p,"settle_checkpoint",a.lease,{turn:4,request_id:"save"},async()=>{
    const latest_save="T0004.SAV";
    write(a.session,{...a.active,turn:4,saved_turn:4,latest_save,saved_seq:arrivalSeq,saved_hash:a.records.at(-1)!.hash});
    return {ok:true,verified:true,id,instance_id,turn:4,game_pid:42,latest_save};
  });
  assert.equal(save.ok,true,JSON.stringify(save));
  assert.equal((await a.observe(1,{...clear,turn:4})).checkpoint_pending,false);
}

test("next-turn choice is observed again under the confirmed checkpoint",async t=>{
  const a=await changing(t);
  const next=await a.observe(2,{turn:4});
  assert.equal(next.turn_candidate,"advance");
  assert.deepEqual(next.window_actions,[]);
  const confirmed=await lateTurn(a,"42-2");
  assert.equal(confirmed.ok,true,JSON.stringify(confirmed));
  const fresh=await a.observe(2,{turn:4});
  assert.equal(fresh.checkpoint_pending,true);
  assert.deepEqual(fresh.window_actions,["respond"]);
});

test("missing candidate, stale grant, wrong tail and malformed evidence never clear the old result",async t=>{
  for(const change of [{turn:5,...clear},{turn:4},{turn:4,...clear,unidentified_modal:true}]){
    const a=await changing(t);
    assert.equal((await a.observe(1,change)).turn_candidate,undefined);
    assert.equal((await lateTurn(a)).ok,false);
  }
  for(const bad of [{confirmed_by:"other"},{prev:"wrong"},{turn_proof:{}},{from_turn:1},{dialog_id:"42-2"}]){
    const a=await changing(t);
    await a.observe(1,{...clear,turn:4});
    assert.equal((await lateTurn(a,null,bad)).ok,false);
    assert.equal(a.gate.writeStatus("advance").requested_write?.resolved,false);
  }
  const a=await changing(t);
  await a.observe(1,{...clear,turn:4});
  a.advance(60001);
  assert.equal((await lateTurn(a)).ok,false);
  assert.equal(a.records.length,2);
});

test("crossing at registration retires only the old reply and requires a fresh dialog",async t=>{
  for(const atRegistration of [{...clear},{...clear,turn:4},{turn:4}]) {
    const a=await changing(t);
    await a.observe(1);
    a.setMenu(raw(a.screen(2,atRegistration)));
    const stale=await a.register("discarded",a.answer(1));
    assert.equal(stale.error,"stale_dialog",JSON.stringify(stale));
    assert.equal(stale.registered,false);
    assert.equal(stale.dispatched,false);
    assert.equal(a.gate.writeStatus("discarded").requested_write,null);
    assert.equal(a.records.length,2);
    assert.equal((await lateTurn(a)).ok,false);
    assert.equal((await a.observe(2,{...clear,turn:4})).turn_candidate,"advance");
    assert.equal((await lateTurn(a)).ok,true);
  }
  for(const bad of [{turn:5},{turn:4,game_pid:44},{turn:4,lease:{client:"lost"}}]){
    const a=await changing(t);
    await a.observe(1);
    a.setMenu(raw(a.screen(2,{...clear,...bad})));
    assert.equal((await a.register("unsafe",a.answer(1))).error,"recovery_required");
    assert.equal(a.records.length,2);
  }
});

test("a proven same-turn clear refusal cannot consume the pending end-turn",async t=>{
  const a=await changing(t);
  await a.observe(1);
  assert.equal((await a.register("retired",a.answer(1))).registered,true);
  const r=await a.reply("retired",1,3,0,{stale:true});
  assert.equal(r.dispatched,false,JSON.stringify(r));
  assert.equal(r.recovery_required,true);
  assert.equal(a.records.length,4);
  assert.equal((await a.observe(1,clear)).waiting_turn_request,"advance");
  assert.equal((await a.observe(1,{...clear,turn:4})).turn_candidate,"advance");
  assert.equal((await lateTurn(a)).ok,true);
  assert.equal(a.records.length,5);
});
