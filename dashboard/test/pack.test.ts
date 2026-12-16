import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { readRecord } from "../src/record.js";
import { packGame, unpackGame, unzipFiles, zipFiles } from "../src/pack.js";

test("an entry that inflates past its declared size is refused before it is held", () => {
  const zip = zipFiles([{ name: "session.json", data: Buffer.alloc(4 * 1024 * 1024) }]);
  const central = zip.readUInt32LE(zip.length - 22 + 16);
  zip.writeUInt32LE(10, central + 24);
  assert.throws(() => unzipFiles(zip), /校验失败/);
});

test("a pack round-trips a game and leaves the user's backup out", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "civ2-pack-"));
  const source = path.join(root, "from");
  const games = path.join(root, "games");
  const id = "kept";
  await mkdir(path.join(source, "backup"), { recursive: true });
  await mkdir(path.join(source, "saves"), { recursive: true });
  await mkdir(path.join(source, "agent", "decisions"), { recursive: true });
  const log = path.join("agent", "decisions", "T0001.jsonl");
  await writeFile(path.join(source, log), '{"decision":"private plan"}\n');
  await mkdir(games, { recursive: true });
  await writeFile(path.join(source, "session.json"), JSON.stringify({ id, title: "样例", status: "paused" }));
  await writeFile(path.join(source, "agent-note.txt"), "笔记");
  await writeFile(path.join(source, "saves", "T0001.SAV"), Buffer.from("save"));
  await writeFile(path.join(source, "backup", "secret.txt"), "用户的");
  try {
    const review = unzipFiles((await packGame(source, true)).zip);
    assert.deepEqual(review.map(f => f.name), ["session.json"]);
    assert.equal(JSON.parse(review[0].data.toString()).review_only, true);
    const pending = path.join(root, ".turn-from.pending");
    await writeFile(pending, "interrupted");
    await assert.rejects(packGame(source), /决策记录/);
    await rm(pending);
    await mkdir(path.join(games, "exists"));
    const clash = zipFiles([{name:"session.json",data:Buffer.from('{"id":"exists"}')}]);
    assert.equal((await unpackGame(games, clash, null)).ok, false);
    const packed = await packGame(source);
    assert.equal(packed.files, 4);
    assert.equal(unzipFiles(packed.zip).find(file => file.name === "agent/decisions/T0001.jsonl")
      ?.data.toString(), '{"decision":"private plan"}\n');
    const imported = await unpackGame(games, packed.zip, null);
    assert.equal(imported.ok, true);
    assert.equal(imported.id, id);
    assert.equal(await readFile(path.join(games, id, "agent-note.txt"), "utf8"), "笔记");
    assert.equal((await readFile(path.join(games, id, "saves", "T0001.SAV"))).toString(), "save");
    await assert.rejects(() => readFile(path.join(games, id, "backup", "secret.txt")));
    assert.equal((await unpackGame(games, packed.zip, null)).ok, false);
    assert.equal((await unpackGame(games, packed.zip, id)).error, "usage");
    const slipped = zipFiles([{ name: "../outside.txt", data: Buffer.from("no") }, { name: "session.json", data: Buffer.from(JSON.stringify({ id: "other" })) }]);
    const refused = await unpackGame(games, slipped, null);
    assert.equal(refused.ok, false);
    await assert.rejects(() => readFile(path.join(root, "outside.txt")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("v2 archives retain execution evidence, isolate public reviews and reject mixed or downgraded records", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "civ2-pack-v2-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const id = "game12", dir = path.join(root, id), games = path.join(root, "imported");
  const session = { id, title: "样例", status: "paused", turn: 3, lifecycle: 1, turn_records: 2, record_mode: "managed" };
  const journal = "executions/T0003.jsonl", row = '{"v":2,"command":"move"}\n';
  await mkdir(path.join(dir, "executions"), {recursive: true});
  await mkdir(path.join(dir, "saves"));
  await writeFile(path.join(dir, journal), row);
  await writeFile(path.join(dir, "executions/head.json"), "{}");
  await writeFile(path.join(dir, "saves/T0003.SAV"), "save");
  await writeFile(path.join(dir, "session.json"), JSON.stringify(session));
  const packed = await packGame(dir);
  const files = unzipFiles(packed.zip);
  assert.deepEqual(files.map(file => file.name).sort(), ["executions/T0003.jsonl","executions/head.json","saves/T0003.SAV","session.json"]);
  assert.equal((await unpackGame(games, packed.zip, null)).ok, true);
  assert.equal(await readFile(path.join(games, id, journal), "utf8"), row);
  for (const override of [{turn_records: 3}, {record_mode:["managed"]}, {guide:"private"}, {turn_records: 1, record_mode: undefined}]) {
    const alternate = zipFiles(files.map(file => file.name === "session.json"
      ? {...file, data: Buffer.from(JSON.stringify({...session, id:"other", ...override}))} : file));
    assert.equal((await unpackGame(games, alternate, null)).ok, false);
  }

  await mkdir(path.join(dir, "agent"));
  await writeFile(path.join(dir, "agent/strategy.md"), "private");
  await assert.rejects(packGame(dir), /混入/);
  const index = await readRecord(root, {id}, true);
  assert.equal(index.turn_records, 2);
  assert.equal(index.record_mode, "managed");
  assert.equal(index.currentStrategy, false);
  assert.deepEqual(index.strategies, []);
  assert.equal((await readRecord(root, {id, part:"strategy"})).ok, false);
  const review = unzipFiles((await packGame(dir, true)).zip);
  assert.deepEqual(review.map(file => file.name), ["session.json"]);
  const publicSession = JSON.parse(review[0]!.data.toString());
  assert.equal(publicSession.review_only, true);
  assert.equal(publicSession.record_mode, undefined);
});
