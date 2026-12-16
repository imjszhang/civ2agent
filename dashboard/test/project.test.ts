import assert from "node:assert/strict";
import test from "node:test";
import { commandFromLog, freshTail, readAppended } from "../src/follow.js";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

test("a log line keeps the command and drops the state body", () => {
  const command = commandFromLog(JSON.stringify({
    time: "2026-10-25T17:18:56", command: "state",
    response: { ok: false, error: "modal_open", reason: "已有对话框", cities: [{ name: "罗马" }] },
  }));
  assert.deepEqual(command, { time: "2026-10-25T17:18:56", command: "state", ok: false, error: "modal_open", reason: "已有对话框" });
});

test("a tail reads only the bytes added since last time", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "civ2-dash-"));
  const file = path.join(dir, "log.jsonl");
  await writeFile(file, "{\"a\":1}\n{\"b\":");
  const tail = freshTail();
  tail.path = file;
  assert.deepEqual(await readAppended(tail), ['{"a":1}']);
  await appendFile(file, "2}\n");
  assert.deepEqual(await readAppended(tail), ['{"b":2}']);
  await rm(dir, { recursive: true, force: true });
});
