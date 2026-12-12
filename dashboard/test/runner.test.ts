import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { RunnerManager, runnerResult } from "../src/runner.js";
import { startDashboard } from "../src/server.js";

test("only a completed and closed game with a matching exit code can advance the batch", () => {
  const good = { ok: true, outcome: "completed", cleanup: { status: "closed" } };
  assert.equal(runnerResult(JSON.stringify(good), 0).kind, "completed");
  for (const [text, code] of [
    ["", 0], ["not json", 0], [JSON.stringify(good), 2], [JSON.stringify(good), null],
    [JSON.stringify({ ...good, cleanup: null }), 0], [JSON.stringify({ ...good, outcome: "cancelled" }), 0],
    [JSON.stringify({ ...good, cleanup: { status: "skipped" } }), 0],
  ] as const) assert.equal(runnerResult(text, code).kind, "error");
  const warning = runnerResult(JSON.stringify({ ...good, cleanup: { status: "closed", warning: "secret" } }), 0);
  assert.equal(warning.kind, "error");
  assert.match(warning.message, /未能存盘/);
  assert.doesNotMatch(warning.message, /secret/);
  const missing = runnerResult(JSON.stringify({ ...good, cleanup: { status: "closed", restoreWarning: "secret" } }), 0);
  assert.equal(missing.kind, "error");
  assert.match(missing.message, /未能确认文件恢复/);
  assert.doesNotMatch(missing.message, /secret/);
});

test("safe diagnostics preserve cancellation, execution and cleanup failures independently", () => {
  function result(outcome: string, fields: object = {}) {
    return runnerResult(JSON.stringify({
      ok: false, outcome, reason: "secret", cleanup: { status: "closed" }, ...fields,
    }), 1);
  }
  assert.equal(result("cancelled").kind, "cancelled");
  assert.match(result("config_error").message, /配置/);
  assert.match(result("no_progress").message, /推进/);
  assert.match(result("timed_out").message, /超时/);
  assert.match(result("failed", { code: "login" }).message, /登录/);
  assert.match(result("failed", { code: "credential" }).message, /凭据/);
  assert.match(result("failed", { code: "executable" }).message, /程序/);
  const combined = result("cancelled", {
    sessionError: { reason: "secret" }, cleanup: { status: "failed", reason: "secret", warning: "secret" },
  });
  assert.equal(combined.kind, "error");
  assert.match(combined.message, /取消.*记录不完整.*未能存盘.*收尾失败/);
  assert.doesNotMatch(combined.message, /secret/);
});

async function waitFor(check: () => Promise<boolean>) {
  for (let i = 0; i < 250; i++) {
    if (await check()) return;
    await sleep(20);
  }
  assert.fail("runner did not reach expected state");
}

test("stop waits for the child, rejects writes, releases once, and shutdown also drains cleanup", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "civ2-stop-"));
  const ctl = path.join(dir, "tools.mjs"), runner = path.join(dir, "play.mjs");
  const log = path.join(dir, "log"), done = path.join(dir, "done");
  const read = () => readFile(log, "utf8").catch(() => "");
  await writeFile(ctl, 'console.log(JSON.stringify({ok:true,tools:[]}));');
  await writeFile(runner, `
    import { appendFileSync, existsSync } from "node:fs";
    import { setTimeout } from "node:timers/promises";
    const log = s => appendFileSync(${JSON.stringify(log)}, s);
    process.on("message", async ({ type }) => {
      if (type === "start") { log("start "); return; }
      log("stop ");
      process.send({ type: "closing" });
      for (let n=0;n<300 && !existsSync(${JSON.stringify(done)});n++) await setTimeout(20);
      log("closed ");
      console.log(JSON.stringify({ok:false, outcome:"cancelled",cleanup:{status:"closed"}}));
      process.exitCode = 1;
      process.disconnect();
    });
    process.send({ type: "ready" });
  `);
  const dash = await startDashboard({
    host: "127.0.0.1", port: 0, token: "", python: process.execPath, ctl, session: ctl,
    gamesDir: dir, webDir: dir, pipe: path.join(dir, "absent"), idleMs: 60000, runner,
  });
  async function play(op: string, fields: object = {}) {
    const response = await fetch(dash.url + "/play", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ op, ...fields }),
    });
    return response.json();
  }
  const run = { request: "test", games: 3 };
  let closing: Promise<void> | undefined;
  try {
    const { lease } = await play("claim");
    assert.equal((await play("run", { ...run, lease })).ok, true);
    await waitFor(async () => await read() === "start ");
    assert.equal((await play("release", { lease })).error, "busy");
    assert.equal((await play("stop", { lease })).stopping, true);
    assert.equal((await play("stop", { lease })).stopping, true);
    await waitFor(async () => await read() === "start stop ");
    assert.equal((await play("run", run)).error, "busy");
    assert.equal((await play("act", { lease, tool: "checkpoint" })).error, "busy");
    assert.equal((await play("release")).error, "busy");
    await fetch(dash.url + "/logout", {
      method: "POST", headers: { cookie: "civ2agent_lease=" + lease }, redirect: "manual",
    });
    assert.equal((await play("claim", { client: "other" })).error, "busy");
    await writeFile(done, "");
    await waitFor(async () => !(await play("stop")).stopping);
    assert.equal(await read(), "start stop closed ");
    const next = await play("claim");
    assert.notEqual(next.lease, lease);
    assert.equal((await play("stop")).stopping, false);
    assert.equal((await play("claim")).lease, next.lease);
    assert.equal((await play("run", run)).ok, true);
    await waitFor(async () => (await read()).endsWith("start "));
    closing = dash.close();
    await closing;
    assert.equal(await read(), "start stop closed start stop closed ");
  } finally {
    await writeFile(done, "");
    await (closing ?? dash.close());
    await rm(dir, { recursive: true, force: true });
  }
});

test("a nonresponsive child is force-stopped only after the grace period", async () => {
  const manager = new RunnerManager(150, 200);
  let releases = 0;
  manager.start([["-e", "setInterval(()=>{}, 1000)"]], process.env, 1, () => {}, () => { releases++; });
  const stopped = manager.shutdown();
  assert.equal(manager.busy, true);
  assert.equal(releases, 0);
  await stopped;
  assert.equal(releases, 1);
  assert.equal(manager.busy, false);
  assert.match(manager.playError, /强制结束.*未确认存盘/);
});

test("a failure blocks the remaining games and never forwards the child diagnostics", async () => {
  const manager = new RunnerManager();
  const first = ["-e", `
    console.error("secret");
    console.log(JSON.stringify({ok:false,outcome:"failed",code:"login",reason:"secret",cleanup:{status:"closed"}}));
    process.exitCode=1;
  `];
  manager.start([first, ["-e", "process.exit(1)"]], process.env, 1, () => {}, () => {});
  await waitFor(async () => !manager.busy);
  assert.match(manager.playError, /第 1\/2 局.*登录/);
  assert.doesNotMatch(manager.playError, /secret/);
});
