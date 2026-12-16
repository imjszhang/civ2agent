import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { pageRecord } from "../src/atlas.js";
import { readRecord } from "../src/record.js";

async function game(): Promise<{ dir: string; id: string; done: () => Promise<void> }> {
  const root = await mkdtemp(path.join(tmpdir(), "civ2-record-"));
  const id = "sample";
  const dir = path.join(root, id);
  await mkdir(path.join(dir,"executions"),{recursive:true});
  await writeFile(path.join(dir,"executions","head.json"),JSON.stringify({seq:0,hash:""}));
  await mkdir(path.join(dir, "snapshots"), { recursive: true });
  await writeFile(path.join(dir, "session.json"), JSON.stringify({
    id, title: "样例", status: "paused", turn: 2, year: -3950, latest_save: "T0002.SAV",
    identity: { civ: "罗马人", leader: "凯撒" }, spec: { difficulty: "deity" },
    lifecycle: 1, turn_records: 2, record_mode: "generic", saves: ["T0002.SAV"],
  }));
  await writeFile(path.join(dir, "turns.jsonl"), [
    JSON.stringify({ player_view:1, turn: 1, year: -4000, gold: 0 }),
    JSON.stringify({ player_view:1, turn: 2, year: -3950, gold: 1 }),
  ].join("\n") + "\n");
  await writeFile(path.join(dir, "snapshots", "T0001.json"), JSON.stringify({ player_view: 1, ok: true, turn: 1 }));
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
    assert.equal("strategies" in index, false);
    assert.equal("runs" in index, false);
    assert.equal(index.log_lines, 1);
    for (const part of ["rule","notes","strategy","run","runs","brief"])
      assert.equal((await readRecord(sample.dir,{id:sample.id,part})).ok,false);
    const snap = await readRecord(sample.dir, { id: sample.id, part: "snapshot", turn: 1 });
    assert.equal((snap.snapshot as { turn: number }).turn, 1);
    const logged = await readRecord(sample.dir, { id: sample.id, part: "log" });
    const row = (logged.rows as { command: string; reason?: string; tiles?: unknown }[])[0];
    assert.equal(row?.command, "state");
    assert.equal(row?.tiles, undefined);
    assert.ok((row?.reason ?? "").length <= 200);
    assert.equal((await readRecord(sample.dir, { id: "../other" })).ok, false);
  } finally {
    await sample.done();
  }
});

test("page review supports compressed snapshots, rejects missing or mismatched turns and excludes leases", async (t) => {
  const sample = await game();
  t.after(sample.done);
  const folder = path.join(sample.dir, sample.id, "snapshots");
  const board = { player_view: 1, turn: 2, tiles: [{ x: 2, y: 4, t: 129, f: 2 }] };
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
  assert.equal("currentStrategy" in index, false);
  assert.equal("log_lines" in index, false);
  assert.deepEqual((await query("part=snapshot&turn=2")).snapshot, board);
  for (const turn of ["", "1.5", "1e0", "-1", "10000", "3", "4", "5"]) {
    assert.equal((await query("part=snapshot&turn=" + turn)).ok, false);
  }
  for (const part of ["log", "run", "runs", "../runs", ""]) assert.equal((await query("part=" + part)).ok, false);
  const turns = await query("part=turns&offset=0&limit=1");
  assert.equal(turns.total, 2);
  assert.deepEqual(turns.rows, [{ player_view:1, turn: 1, year: -4000, gold: 0 }]);
});

test("all record slices reject unversioned, mixed or swapped sessions", async t => {
  const sample = await game();
  t.after(sample.done);
  const id = sample.id;
  for (const patch of [{turn_records: undefined},{turn_records:1},{record_mode:null},{id:"other"},{request:"private"}]) {
    await writeFile(path.join(sample.dir,id,"session.json"), JSON.stringify({
      id,lifecycle:1,turn_records:2,record_mode:"managed",...patch,
    }));
    for (const part of ["index","snapshot","turns","log"])
      assert.equal((await readRecord(sample.dir,{id,part,turn:1})).ok,false);
  }
});
