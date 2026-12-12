import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { pageRecord, readTargets, runVariants } from "../src/atlas.js";
import { validWorld } from "../src/world.js";
import { readRecord } from "../src/record.js";

async function game(): Promise<{ dir: string; id: string; done: () => Promise<void> }> {
  const root = await mkdtemp(path.join(tmpdir(), "civ2-record-"));
  const id = "sample";
  const dir = path.join(root, id);
  await mkdir(path.join(dir, "agent", "strategy"), { recursive: true });
  await mkdir(path.join(dir, "snapshots"), { recursive: true });
  await mkdir(path.join(dir, "runs", "s001-demo-cursor"), { recursive: true });
  await writeFile(path.join(dir, "session.json"), JSON.stringify({
    id, title: "样例", status: "paused", turn: 2, year: -3950, latest_save: "T0002.SAV",
    identity: { civ: "罗马人", leader: "凯撒" }, spec: { difficulty: "deity" },
    request: "快攻", guide: "jin-yuan-rush", rule: "basic", segments: 1, saves: ["T0002.SAV"],
  }));
  await writeFile(path.join(dir, "turns.jsonl"), [
    JSON.stringify({ turn: 1, year: -4000, gold: 0 }),
    JSON.stringify({ turn: 2, year: -3950, gold: 1 }),
  ].join("\n") + "\n");
  await writeFile(path.join(dir, "agent", "notes.md"), "笔记正文");
  await writeFile(path.join(dir, "agent", "strategy.md"), "当前策略");
  await writeFile(path.join(dir, "agent", "strategy", "T0001.md"), "第一回合");
  await writeFile(path.join(dir, "snapshots", "T0001.json"), JSON.stringify({ ok: true, turn: 1 }));
  await writeFile(path.join(dir, "runs.jsonl"), JSON.stringify({
    segment: 1, target: "cursor", status: "completed", turn_before: 1, turn_after: 2, summary: "建了首都",
  }) + "\n");
  await writeFile(path.join(dir, "runs", "s001-demo-cursor", "result.json"), JSON.stringify({ status: "completed", text: "建了首都" }));
  await writeFile(path.join(dir, "log.jsonl"), JSON.stringify({
    time: "t", command: "state", response: { ok: true, turn: 1, tiles: [1, 2, 3], reason: "x".repeat(500) },
  }) + "\n");
  return { dir: root, id, done: () => rm(root, { recursive: true, force: true }) };
}

test("the index lists the review files and does not inline a save", async () => {
  const sample = await game();
  try {
    const index = await readRecord(sample.dir, { id: sample.id });
    assert.equal(index.ok, true);
    assert.equal(index.turn, 2);
    assert.equal(index.civ, "罗马人");
    assert.deepEqual(index.saves, ["T0002.SAV"]);
    assert.equal(index.turns, 2);
    assert.deepEqual(index.snapshots, ["T0001.json"]);
    assert.deepEqual(index.strategies, ["T0001.md"]);
    assert.equal(index.log_lines, 1);
    assert.equal((index.runs as { summary: string }[])[0]?.summary, "建了首都");
    const notes = await readRecord(sample.dir, { id: sample.id, part: "notes" });
    assert.equal(notes.notes, "笔记正文");
    const strategy = await readRecord(sample.dir, { id: sample.id, part: "strategy", turn: 1 });
    assert.equal(strategy.strategy, "第一回合");
    const snap = await readRecord(sample.dir, { id: sample.id, part: "snapshot", turn: 1 });
    assert.equal((snap.snapshot as { turn: number }).turn, 1);
    const logged = await readRecord(sample.dir, { id: sample.id, part: "log" });
    const row = (logged.rows as { command: string; reason?: string; tiles?: unknown }[])[0];
    assert.equal(row?.command, "state");
    assert.equal(row?.tiles, undefined);
    assert.ok((row?.reason ?? "").length <= 200);
    assert.equal((await readRecord(sample.dir, { id: sample.id, part: "run", run: "../session.json" })).ok, false);
    assert.equal((await readRecord(sample.dir, { id: "../other" })).ok, false);
  } finally {
    await sample.done();
  }
});

test("page review supports compressed snapshots, rejects missing or mismatched turns and excludes leases", async (t) => {
  const sample = await game();
  t.after(sample.done);
  const folder = path.join(sample.dir, sample.id, "snapshots");
  const board = { turn: 2, tiles: [{ x: 2, y: 4, t: 129, f: 2 }] };
  await writeFile(
    path.join(folder, "T0002.json.gz"),
    gzipSync(JSON.stringify({ ...board, lease: { id: "omitted" } }))
  );
  await writeFile(path.join(folder, "T0003.json.gz"), "invalid gzip");
  await writeFile(path.join(folder, "T0004.json"), JSON.stringify(board));
  await writeFile(path.join(folder, "other.json"), "irrelevant");
  const query = (q: string) => pageRecord(sample.dir, new URLSearchParams("id=sample&" + q));
  const index = await query("part=index");
  assert.deepEqual(index.snapshots, ["T0001.json", "T0002.json.gz", "T0003.json.gz", "T0004.json"]);
  assert.equal(index.currentStrategy, true);
  assert.equal("log_lines" in index, false);
  assert.deepEqual((await query("part=snapshot&turn=2")).snapshot, board);
  for (const turn of ["", "1.5", "1e0", "-1", "10000", "3", "4", "5"]) {
    assert.equal((await query("part=snapshot&turn=" + turn)).ok, false);
  }
  for (const part of ["log", "run", "runs", "../runs", ""]) assert.equal((await query("part=" + part)).ok, false);
  const turns = await query("part=turns&offset=0&limit=1");
  assert.equal(turns.total, 2);
  assert.deepEqual(turns.rows, [{ turn: 1, year: -4000, gold: 0 }]);
});

test("page version lookup uses a fixed name and run summaries identify the rules in force", async (t) => {
  const sample = await game();
  t.after(sample.done);
  const dir = path.join(sample.dir, sample.id),
    versions = path.join(dir, "agent", "rules");
  await mkdir(versions);
  const hash = createHash("sha256").update("原文").digest("hex");
  await writeFile(path.join(dir, "agent", "rule.md"), "新版");
  await writeFile(path.join(versions, "v0001.md"), "原文");
  await writeFile(
    path.join(versions, "log.jsonl"),
    JSON.stringify({ version: 1, time: "now", hash, file: "../notes.md" })
  );
  await writeFile(
    path.join(dir, "runs.jsonl"),
    JSON.stringify({
      segment: 1,
      rule_hash: hash,
      model: "example",
      usage: { inputTokens: 9, outputTokens: 3 },
      private: "not included",
    })
  );
  const query = (q: string) => pageRecord(sample.dir, new URLSearchParams("id=sample&" + q));
  const index = await query("part=index");
  assert.deepEqual(index.versions, [{ version: 1, time: "now", hash }]);
  assert.notEqual(index.ruleHash, hash);
  const [run] = index.runs as Array<{ ruleHash: string; usage: { total: number } }>;
  assert.equal(run.ruleHash, hash);
  assert.equal(run.usage.total, 12);
  assert.equal("private" in run, false);
  assert.equal((await query("part=rule&version=1")).rule, "原文");
  assert.equal((await query("part=rule&version=0")).ok, false);
  assert.equal((await query("part=rule&version=../notes")).ok, false);
});

test("experiments share validated dialog choices and only publish registered target names", async (t) => {
  const sample = await game();
  t.after(sample.done);
  const runner = path.join(sample.dir, "runner.mjs");
  await writeFile(
    path.join(sample.dir, "targets.json"),
    JSON.stringify({
      default: "beta",
      targets: { alpha: { exe: "path" }, beta: { auth: "private" }, "../skip": {} },
    })
  );
  assert.deepEqual(await readTargets(runner), { targets: ["alpha", "beta"], default: "beta" });
  const variants = [
    { target: "alpha", rule: "basic" },
    { target: "beta", rule: "none" },
  ];
  assert.deepEqual(await runVariants(runner, { variants }, 2, ""), { ok: true, variants });
  assert.equal((await runVariants(runner, { variants }, 1, "")).ok, false);
  assert.equal((await runVariants(runner, { variants }, 2, sample.id)).ok, false);
  assert.equal((await runVariants(runner, { target: "unknown" }, 1, "")).ok, false);
  assert.equal((await runVariants(runner, { variants: [[]] }, 1, "")).ok, false);
  assert.equal((await runVariants(runner, { target: ["alpha"] }, 1, "")).ok, false);
  assert.equal((await runVariants(runner, { rule: "../file" }, 1, "")).ok, false);
  const world = {
    tribe: "罗马",
    map_size: "large",
    civs: 7,
    barbarians: "roaming",
    difficulty: "king",
    rules: "standard",
  };
  assert.equal(validWorld(world), true);
  for (const input of [
    "world.json",
    null,
    [world],
    { ...world, civs: 8 },
    { ...world, difficulty: "constructor" },
    { ...world, id: "other" },
  ])
    assert.equal(validWorld(input), false);
});
