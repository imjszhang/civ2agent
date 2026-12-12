import assert from "node:assert/strict";
import { fork, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { RUNNER_DIR, loadTargets } from "../lib.mjs";
import { playGame } from "../play.mjs";

const cli = path.join(RUNNER_DIR, "civ2-play.mjs");
const example = path.join(RUNNER_DIR, "targets.example.json");
const target = loadTargets(example).targets.codex;

function folder(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "civ2-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Move the observed session forward only as each fake agent returns.
function game(turns, { command = "resume", runtime = "completed", responses = {}, stopAt } = {}) {
  const dir = path.join(tmpdir(), "g1");
  const controller = new AbortController();
  const calls = [], messages = [], records = [];
  let index = 0;
  const state = () => typeof turns[index] === "object" && turns[index] !== null
    ? turns[index] : { status: "active", turn: turns[index] };
  const options = {
    args: [command], turns: 5, step: 3, timeoutMs: 60_000, target, python: "python",
    signal: controller.signal, notify: type => messages.push(type), say() {},
    async session(op, ...args) {
      calls.push(op);
      if (stopAt === op) controller.abort();
      if (op === "close") assert.deepEqual(args, ["--expected-dir", dir]);
      if (op === "record-run") records.push(JSON.parse(args[1]));
      if (responses[op]) return responses[op];
      switch (op) {
        case "new": case "resume": return { ok: true, dir, status: state().status };
        case "context": return { ok: true, ...state(), workspace: path.join(dir, "agent"), segments: 3 + index };
        case "status": return { ok: true, active: state().status !== "setup", session: state() };
        case "record-run": return { ok: true };
        case "close": return { ok: true, checkpoint: { ok: true } };
        default: assert.fail(op);
      }
    },
    async execute(_plan, { signal }) {
      assert.equal(signal, controller.signal);
      assert.equal(signal.aborted, false);
      if (stopAt === "run") controller.abort();
      if (++index >= turns.length) throw new Error("unexpected extra segment");
      return { text: "一段", status: signal.aborted ? "cancelled" : runtime, error: runtime === "failed" ? "failed" : null };
    },
  };
  return { play: extra => playGame({ ...options, ...extra }), calls, records, messages, dir, controller };
}

test("a partial segment can continue to the original goal, preserving segment numbers", async () => {
  const g = game([10, 12, 14, 15]);
  const result = await g.play();
  assert.equal(result.ok, true);
  assert.equal(result.outcome, "completed");
  assert.deepEqual(g.records.map(r => [r.segment, r.goal_turn]), [[4, 13], [5, 15], [6, 15]]);
  assert.equal(result.cleanup.saved, true);
  assert.deepEqual(g.messages, ["opening", "opened", "closing"]);
  assert.equal(g.calls.filter(c => c === "close").length, 1);
});

test("a confirmed game end or exceeding the goal finishes the task", async () => {
  for (const next of [{ status: "ended", turn: 11 }, 17])
    assert.equal((await game([10, next]).play()).outcome, "completed");
});

test("setup and a recoverable start dialog may use the first segment", async () => {
  const setup = { status: "setup", turn: null };
  const started = game([setup, 1, 4, 6], { command: "new" });
  assert.equal((await started.play()).ok, true);
  const failed = { status: "failed", turn: null };
  const g = game([failed, 6], { command: "new", responses: {
    new: { ok: false, dir: started.dir, active: true, status: "failed", error: "modal_open" },
  } });
  assert.equal((await g.play()).ok, true);
  const stalled = game([setup, setup], { command: "new" });
  assert.equal((await stalled.play()).outcome, "setup_failed");
  assert.ok(!stalled.calls.includes("close"));
  assert.equal((await game([setup, failed], { command: "new" }).play()).outcome, "setup_failed");
});

test("completed segments without measurable progress cannot count as success or loop", async () => {
  for (const [a, b] of [[10, 10], [10, 9], [10, null], [null, null]]) {
    const g = game([a, b], { command: "new" });
    const result = await g.play();
    assert.equal(result.ok, false);
    assert.equal(result.outcome, "no_progress");
    assert.equal(g.records.length, 1);
    assert.equal(g.records[0].status, "completed");
  }
  const unknown = game([null]);
  assert.equal((await unknown.play()).outcome, "no_progress");
  assert.equal(unknown.records.length, 0);
});

test("stop before opening, during opening, in a segment, or between segments", async () => {
  const never = game([10]);
  never.controller.abort();
  assert.equal((await never.play()).outcome, "cancelled");
  assert.deepEqual(never.calls, []);
  for (const stopAt of ["resume", "context", "run", "record-run"]) {
    const g = game([10, 12], { stopAt });
    const result = await g.play();
    assert.equal(result.ok, false);
    assert.equal(result.outcome, "cancelled");
    assert.equal(g.records.length, ["run", "record-run"].includes(stopAt) ? 1 : 0);
    if (stopAt === "run") assert.equal(g.records[0].status, "cancelled");
    assert.equal(g.calls.filter(c => c === "close").length, 1);
  }
});

test("context and record failures stop the session even with a successful agent", async () => {
  for (const op of ["context", "record-run"]) {
    const g = game([10, 15], { responses: { [op]: { ok: false, reason: "error" } } });
    const result = await g.play();
    assert.equal(result.outcome, "session_error");
    assert.equal(result.code, op);
    assert.equal(result.cleanup.status, "closed");
  }
});

test("open failures only close sessions acquired by the failed operation", async () => {
  for (const active of [false, true]) {
    const g = game([10], { responses: { resume: { ok: false, reason: "refused", dir: path.join(tmpdir(), "g1"), active } } });
    assert.equal((await g.play()).outcome, "session_error");
    assert.equal(g.calls.includes("close"), active);
    assert.ok(!g.calls.includes("context"));
  }
});

test("runtime outcomes, close errors and checkpoint warnings are independent", async () => {
  for (const runtime of ["failed", "cancelled", "timed_out", "completed"]) {
    const g = game([10, 15], { runtime, responses: { close: { ok: false, reason: "dialog" } } });
    const result = await g.play();
    assert.equal(result.ok, false);
    assert.equal(result.outcome, runtime === "completed" ? "close_failed" : runtime);
    assert.equal(result.cleanup.reason, "dialog");
    assert.equal(g.records[0].status, runtime);
  }
  const warning = game([10, 15], { responses: { close: { ok: true, warning: "存盘失败" } } });
  const result = await warning.play();
  assert.equal(result.cleanup.warning, "存盘失败");
  assert.equal(result.cleanup.saved, false);
  const restore = game([10, 15], { responses: { close: { ok: true, files: { note: "没有备份清单" } } } });
  assert.equal((await restore.play()).cleanup.restoreWarning, "没有备份清单");
  const keep = game([10, 15]);
  assert.equal((await keep.play({ keepOpen: true })).cleanup.status, "skipped");
  assert.ok(!keep.calls.includes("close"));
});

test("an exception still attempts a single guarded close", async () => {
  const g = game([10]);
  const result = await g.play({ execute: async () => { throw new Error("boom"); } });
  assert.equal(result.outcome, "failed");
  assert.equal(result.reason, "boom");
  assert.equal(result.cleanup.status, "closed");
});

test("new and resume reject invalid plans and numbers before launching Python", t => {
  const dir = folder(t);
  const invalid = JSON.parse(readFileSync(example, "utf8"));
  delete invalid.targets.codex.backend.model;
  const config = path.join(dir, "bad.json");
  writeFileSync(config, JSON.stringify(invalid));
  for (const command of [["new", "--request", "test"], ["resume", dir]]) {
    for (const extra of [[], ["--turns", "0"], ["--turns", "3x"], ["--segment-turns", "-1"], ["--segment-minutes", "999999"]]) {
      const result = spawnSync(process.execPath, [cli, ...command, "--python", "never-run-python", "--targets",
        extra.length ? example : config, "--target", "codex", ...extra], { encoding: "utf8" });
      assert.equal(result.status, 2, result.stdout);
      assert.equal(JSON.parse(result.stdout).outcome, "config_error");
      if (!extra.length) assert.match(result.stdout, /backend.model/u);
    }
  }
});

test("IPC stop before start cancels without calling Python or hanging on the channel", { timeout: 10_000 }, async t => {
  const child = fork(cli, ["new", "--request", "test", "--targets", example, "--python", "never-run-python"], { silent: true });
  t.after(() => child.kill());
  let stdout = "";
  child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
  const close = once(child, "close");
  const [message] = await once(child, "message");
  assert.equal(message.type, "ready");
  child.send({ type: "stop" });
  assert.equal((await close)[0], 1);
  assert.equal(JSON.parse(stdout).outcome, "cancelled");
});

test("runtime executable failure is reported even without a started event", async t => {
  const dir = folder(t);
  const workspace = path.join(dir, "agent");
  mkdirSync(workspace);
  const g = game([10], { responses: {
    resume: { ok: true, dir }, context: { ok: true, status: "active", turn: 10, segments: 0, workspace },
    close: { ok: true },
  } });
  const result = await g.play({
    execute: undefined,
    target: { ...target, harness: { ...target.harness, executable: path.join(dir, "missing.exe") } },
    keepOpen: true,
  });
  assert.equal(result.outcome, "failed", result.reason);
  assert.equal(result.code, "executable");
  assert.equal(g.records[0].status, "failed");
});
