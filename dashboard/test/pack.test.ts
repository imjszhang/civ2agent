import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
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
