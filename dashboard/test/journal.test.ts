import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Gate, runMutation, whenIdle } from "../src/gate.js";
import type { CliResult } from "../src/cli.js";

function temp(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "gateway-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const ctx = { id: "JS", instance_id: "1".repeat(32), turn: 1 };
function host(dir: string, synced = true) {
  const gate = new Gate(5000, Date.now, undefined, async () => synced, dir);
  const lease = String(gate.claim("player", "mcp").lease);
  const submit = (id: string, run: () => Promise<CliResult>, args: CliResult = ctx, tool = "end-turn") =>
    runMutation(gate, tool, lease, "mcp", run, undefined, id, args);
  return { gate, lease, submit };
}
const noWrite = async (): Promise<never> => assert.fail("a blocked operation ran");

test("resolving a lost import requires the exact SAV, version and generic mode", async t => {
  const root = temp(t);
  const data = Buffer.from("test").toString("base64");
  const args = { id: "saved", data, record_mode:"generic" };
  await host(root).submit("lost-import", async () => ({ok:false, error:"timeout"}), args, "import_save");
  const {gate,lease,submit} = host(root);
  const recover = () => runMutation(gate, "recover_game", lease, "mcp", async () => ({ok:true}),
    undefined, undefined, {resolve_request_id:"lost-import"});
  const dir = join(root,args.id);
  mkdirSync(join(dir,"saves"),{recursive:true});
  mkdirSync(join(dir,"executions"));
  writeFileSync(join(dir,"executions","head.json"),JSON.stringify({seq:0,hash:""}));
  const publish = (record_mode:string, turn_records:number) => writeFileSync(join(dir,"session.json"),
    JSON.stringify({id:args.id, record_mode,lifecycle:1,turn_records,latest_save:"import.SAV",imported:true}));
  writeFileSync(join(dir,"saves","import.SAV"),"test");
  publish("managed",2);
  assert.equal((await recover()).recovery_required,true);
  publish("generic",1);
  assert.equal((await recover()).recovery_required,true);
  publish("generic",2);
  writeFileSync(join(dir,"saves","import.SAV"),"other");
  assert.equal((await recover()).recovery_required,true);
  writeFileSync(join(dir,"saves","import.SAV"),"test");
  assert.equal((await recover()).recovery_required,false);
  assert.equal((await submit("lost-import",noWrite,args,"import_save")).error,"duplicate_request");
});

test("lost replies, 512 newer operations and a restart cannot replay a logical write", async t => {
  const dir = temp(t);
  const { gate, lease, submit } = host(dir);
  const secret = "unpublished city name";
  const args = { ...ctx, name: secret, lease };
  let writes = 0;
  await submit("one", async () => { writes++; return { ok: true, reason: secret, lease }; }, args, "found-city");
  for (let i = 0; i < 513; i++) {
    assert.equal((await submit("other-" + i, async () => ({ ok: true }))).ok, true);
  }
  const next = host(dir);
  assert.notEqual(lease, next.lease);
  const request = { name: secret, lease: next.lease, ...ctx };
  assert.equal((await next.submit("one", noWrite, request, "found-city")).error, "duplicate_request");
  for (const changed of [{ id: "same-leader" }, { instance_id: "b".repeat(32) }, { name: secret + "1" }])
    assert.equal((await next.submit("one", noWrite, { ...request, ...changed }, "found-city")).error, "request_conflict");
  assert.equal(writes, 1);
  assert.deepEqual(next.gate.writeStatus("one").requested_write, gate.writeStatus("one").requested_write);
  const path = join(dir, ".operations");
  for (const name of readdirSync(path)) {
    const text = readFileSync(join(path, name), "utf8");
    assert.ok(!text.includes(secret) && !text.includes(lease));
  }
});

test("client disconnect before server completion leaves a queryable reservation", async t => {
  const { gate, submit } = host(temp(t));
  let resolve!: (value: CliResult) => void;
  const deferred = new Promise<CliResult>(r => { resolve = r; });
  let writes = 0;
  const task = submit("delayed", async () => { writes++; return deferred; });
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(gate.writeStatus("delayed").requested_write?.status, "running");
  assert.equal((await submit("delayed", noWrite)).error, "duplicate_request");
  assert.equal((await submit("other", noWrite)).error, "busy");
  resolve({ ok: true, effect: "applied", turn_after: 2 });
  await task;
  assert.equal(writes, 1);
  assert.equal(gate.writeStatus("delayed").requested_write?.effect, "applied");
});

test("interruptions without a durable outcome survive claim, reads and same-turn recovery", async t => {
  for (const dispatched of [false, true]) {
    const dir = temp(t);
    const first = host(dir);
    assert.equal(first.gate.begin("end-turn", first.lease, "mcp", "lost", ctx).ok, true);
    if (dispatched) assert.ok(first.gate.dispatch());
    const next = host(dir);
    if (!dispatched) {
      const lost = next.gate.writeStatus("lost").requested_write;
      assert.equal(lost?.dispatched, false);
      assert.equal(lost?.error, "interrupted");
      assert.equal(next.gate.view().recovery_required, false);
      assert.equal((await next.submit("lost", noWrite)).error, "duplicate_request");
      continue;
    }
    const recover = async (turn: number) => runMutation(next.gate, "recover_game", next.lease, "mcp",
      async () => ({ ok: true, ...ctx, turn, in_game: true }), undefined, undefined, { ...ctx, turn });
    assert.equal(next.gate.writeStatus("lost").requested_write?.status, "unknown");
    assert.equal((await next.submit("lost", noWrite)).error, "duplicate_request");
    assert.equal((await recover(1)).recovery_required, true);
    assert.equal((await next.submit("new", noWrite)).error, "recovery_required");
    if (dispatched) {
      assert.equal((await recover(2)).recovery_required, false);
      assert.equal(host(dir).gate.writeStatus("lost").requested_write?.resolved, true);
    }
  }
});

test("storage failure, corrupt receipts, missing context or unsynchronized leases cannot dispatch", async t => {
  const dir = temp(t);
  const { gate, submit } = host(dir, false);
  assert.equal((await submit("m", noWrite, {})).error, "usage");
  assert.equal((await submit("unsynced", noWrite)).error, "lease_unsynced");
  assert.equal(gate.writeStatus().last_write?.dispatched, false);
  assert.equal((await submit("new", async () => ({ ok: true }), {}, "start_game")).ok, true);
  const journal = join(dir, ".operations");
  writeFileSync(join(journal, readdirSync(journal)[0]), "{");
  assert.equal((await host(dir).submit("after", noWrite)).error, "journal_error");
  rmSync(journal, { recursive:true });
  assert.equal((await submit("saving", noWrite)).error, "journal_error");
  assert.equal(gate.view().recovery_required, true);
});

test("a slow read cannot report a new holder's game or a closed game", async t => {
  const { gate, submit } = host(temp(t));
  const read = whenIdle(gate, async () => { await submit("close", async () => ({ ok: true }), ctx, "close_game"); return "stale"; },
    () => "busy");
  assert.equal(await read, "busy");
});

test("a lost modal response can only be followed by an identified, verified window action", async t => {
  const dir = temp(t);
  const first = host(dir);
  await first.submit("modal", async () => ({ ok: false, effect: "unknown", error: "timeout", requires_response: null }));
  const { gate, lease, submit } = host(dir);
  const inspection = await runMutation(gate, "recover_game", lease, "mcp",
    async () => ({ ok: true, ...ctx, in_game:true, dialog_id:"dialog-1", dialog:{title:"choose"} }), undefined, undefined, ctx);
  assert.equal(inspection.recovery_required, true);
  assert.equal(inspection.pending_dialog, true);
  assert.equal((await submit("blind", noWrite)).error, "recovery_required");
  assert.equal((await submit("stale", noWrite, { ...ctx, dialog_id:"wrong" }, "respond")).error, "recovery_required");
  await submit("incomplete", async () => ({ ok:true, action_applied:true, requires_response:false }),
    { ...ctx, dialog_id:"dialog-1" }, "respond");
  assert.equal(gate.writeStatus().recovery_required, true);
  await submit("answer", async () => ({ ok:true, dispatched:true, acknowledgement:false, effect:"applied",
    action_applied:true, requires_response:false }), { ...ctx, dialog_id:"dialog-1" }, "respond");
  assert.equal(host(dir).gate.writeStatus().recovery_required, false);
});

test("a different modal or an advanced turn cannot prove that checkpoint succeeded", async t => {
  const dir = temp(t);
  const { gate, submit, lease } = host(dir);
  await submit("cp", async () => ({ ok:false, error:"timeout" }), ctx, "checkpoint");
  for (const turn of [1, 2]) {
    const checked = await runMutation(gate, "recover_game", lease, "mcp",
      async () => ({ ok:true, ...ctx, active:true, in_game:true, turn, dialog_id:"other", dialog:{title:"other"} }),
      undefined, undefined, { ...ctx, turn, resolve_request_id:"cp" });
    assert.equal(checked.pending_dialog, false);
    assert.equal(checked.recovery_required, true);
  }
  assert.equal(host(dir).gate.writeStatus("cp").requested_write?.resolved, false);
  const rejected = await submit("late-cp", noWrite, ctx, "checkpoint");
  assert.equal(rejected.request_id, "late-cp");
  assert.equal(rejected.admitted, false);
  assert.equal(rejected.dispatched, false);
  assert.equal(rejected.session_id, ctx.id);
  assert.equal(rejected.instance_id, ctx.instance_id);
  assert.equal(gate.writeStatus("late-cp").requested_write, null);
});

test("an interrupted new game is recovered by its unique command log and live instance", async t => {
  const dir = temp(t);
  const first = host(dir);
  assert.equal(first.gate.begin("start_game", first.lease, "mcp", "new", {spec:{}}).ok, true);
  assert.ok(first.gate.dispatch());
  const { gate, lease } = host(dir);
  const data = { ...ctx, game_pid:42, turn_records:2, lifecycle:1,record_mode:"generic" };
  mkdirSync(join(dir, ctx.id,"executions"),{recursive:true});
  writeFileSync(join(dir,ctx.id,"executions","head.json"),JSON.stringify({seq:0,hash:""}));
  writeFileSync(join(dir, ctx.id, "session.json"), JSON.stringify(data));
  const recover = (id: string) => runMutation(gate, "recover_game", lease, "mcp",
    async () => ({ ...data, active:true, in_game:true, ok:true }), undefined, undefined, { ...ctx, resolve_request_id:id });
  assert.equal((await recover("new")).recovery_required, true);
  writeFileSync(join(dir, ctx.id, "log.jsonl"), JSON.stringify({ request_id:"new", session_id:ctx.id,
    instance_id:ctx.instance_id, command:"session new", response:{ ...data, ok:true } }));
  assert.equal((await recover("unrelated")).recovery_required, true);
  assert.equal((await recover("new")).recovery_required, false);
  const recovered = host(dir).gate.writeStatus("new").requested_write;
  assert.equal(recovered?.resolved, true);
  assert.equal(recovered?.id, ctx.id);
});
