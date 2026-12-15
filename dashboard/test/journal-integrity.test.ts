import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Gate, runMutation } from "../src/gate.js";

const context = { id: "JS", instance_id: "b".repeat(32), turn: 4 };
const digest = (id: string) => createHash("sha256").update(id).digest("hex");

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "journal-integrity-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, ".operations");
  const index = join(root, ".operations.index");
  let dispatched = 0;
  const start = () => {
    const gate = new Gate(5000, Date.now, undefined, async () => true, root);
    const lease = String(gate.claim("test", "mcp").lease);
    const submit = (id: string) => runMutation(gate, "end-turn", lease, "mcp", async () => {
      dispatched++;
      return { ok: true, effect: "applied", turn_after: 5 };
    }, undefined, id, { ...context, lease });
    return { gate, submit };
  };
  return { start, dir, index, count: () => dispatched };
}

test("the independent index only appends reservation hashes, never outcomes or credentials", async t => {
  const { index, count, start } = fixture(t);
  const first = start();
  assert.equal((await first.submit("before")).ok, true);
  const second = start();
  assert.equal((await second.submit("before")).error, "duplicate_request");
  assert.equal((await second.submit("after")).ok, true);
  assert.equal(readFileSync(index, "utf8"), digest("before") + "\n" + digest("after") + "\n");
  assert.equal(start().gate.writeStatus().journal_error, false);
  assert.equal(count(), 2);
});

for (const loss of ["one receipt", "all receipts", "index", "index entry", "partial line", "duplicate line"]) {
  test("a restart cannot dispatch after losing or corrupting " + loss, async t => {
    const { dir, index, count, start } = fixture(t);
    const first = start();
    assert.equal((await first.submit("original")).ok, true);
    assert.equal((await first.submit("next")).ok, true);
    const data = readFileSync(index, "utf8");
    switch (loss) {
      case "one receipt": rmSync(join(dir, digest("original") + ".json")); break;
      case "all receipts": rmSync(dir, { recursive: true }); break;
      case "index": rmSync(index); break;
      case "index entry": writeFileSync(index, data.slice(65)); break;
      case "partial line": writeFileSync(index, data.slice(0, -1)); break;
      case "duplicate line": writeFileSync(index, data + data); break;
    }
    const next = start();
    assert.equal(next.gate.writeStatus().journal_error, true);
    assert.equal((await next.submit("original")).error, "journal_error");
    assert.equal((await next.submit("fresh")).error, "journal_error");
    assert.equal(count(), 2);
  });
}

test("an interrupted index append blocks dispatch before and after restart", async t => {
  const { index, count, start } = fixture(t);
  const first = start();
  assert.equal((await first.submit("original")).ok, true);
  writeFileSync(index, "");
  assert.equal((await first.submit("next")).error, "journal_error");
  assert.equal((await start().submit("next")).error, "journal_error");
  assert.equal(count(), 1);
});
