import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { spectatorServer } from "./server.mjs";

const webDir = fileURLToPath(new URL("../build/spectator/", import.meta.url));

async function listen(t, server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return "http://127.0.0.1:" + server.address().port;
}

async function dashboard(t, dir, port, title, turn, errors, slotId) {
  const tokenFile = join(dir, String(port));
  await writeFile(tokenFile, "fixture-" + port);
  // The two game directories can have identical IDs, but different live instances.
  const id = "20260101-120000", instance_id = String(port).repeat(8);
  const game = {
    id, instance_id, process_id: port, connected: true, running: true, inGame: true,
    fresh: true, busy: false, civ: { name: title }, turn, year: -3000,
    tiles: [{ x: 0, y: 0, t: 1, f: 0 }], cities: [], units: [], diplomacy: [],
    foreignCities: [], foreignUnits: [],
  };
  const session = { id, instance_id, game_pid: port, status: "active", title,
    since: new Date(Date.now() - (5000 - port) * 10000).toISOString() };
  let stream, subscriptions = 0;
  const send = (event, data) => stream.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const snapshot = (session, slot_id = slotId) => send("snapshot", { game, session, slot_id, gateway: { lan: true }, commands: [] });
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (req.headers.authorization !== "Bearer fixture-" + port || req.method !== "GET") {
      errors.push("unexpected upstream auth or method on " + port);
    } else if (url.pathname === "/events") {
      subscriptions++;
      stream = res;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      snapshot(null); // A shared pipe alone must not select this source.
      return;
    } else if (url.pathname === "/games") {
      res.writeHead(200, { "Content-Type": "application/json", ...(slotId && { "X-Civ2-Slot": slotId }) });
      return res.end(JSON.stringify({ ok: true, games: [{ id, title: title + "档案", turn }] }));
    } else if (url.pathname === "/record" && url.searchParams.get("id") === id) {
      const part = url.searchParams.get("part");
      if (!["index", "turns"].includes(part)) errors.push("unexpected record part " + part);
      const value = part === "index" ? { id, snapshots: [], turns: 1 } : { rows: [{ turn: turn - 1 }] };
      res.writeHead(200, { "Content-Type": "application/json", ...(slotId && { "X-Civ2-Slot": slotId }) });
      return res.end(JSON.stringify({ ok: true, ...value }));
    } else errors.push(req.method + " " + req.url);
    res.writeHead(400).end();
  });
  const origin = await listen(t, server);
  return {
    source: { port, tokenFile, origin, slotId }, title, turn, game, send,
    get subscriptions() { return subscriptions; },
    disconnect: () => stream.end(),
    mismatch: () => snapshot(session, "ffffffffffff"),
    connected: once(server, "request", { signal: AbortSignal.timeout(15000) }),
    start: () => {
      send("reset", { scope: "session" });
      send("session", session);
      send("game", game);
    },
    stop: () => send("reset", { scope: "session" }),
  };
}

test("one open spectator follows 4733 then 4732 and returns to standby without taking control", async t => {
  const dir = await mkdtemp(join(tmpdir(), "civ2-spectator-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const errors = [];
  const first = await dashboard(t, dir, 4733, "罗马人", 9, errors);
  const second = await dashboard(t, dir, 4732, "埃及人", 17, errors);
  const sources = [second.source, first.source];
  const origin = await listen(t, spectatorServer({ sources, webDir, key: "test-viewer" }));
  const browser = await chromium.launch({
    channel: process.env.ATLAS_BROWSER_CHANNEL || (existsSync(chromium.executablePath()) ? undefined : "chrome"),
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ extraHTTPHeaders: { Authorization: "Bearer test-viewer" } });
  page.setDefaultTimeout(6000);
  let navigations = 0;
  page.on("pageerror", e => errors.push(e.message));
  page.on("request", req => {
    if (req.isNavigationRequest()) navigations++;
    if (req.method() !== "GET" || /\/(play|mcp)(?:[/?]|$)/.test(req.url())) errors.push(req.method() + " " + req.url());
  });
  const readOnly = async () => {
    assert.equal(await page.getByRole("button", { name: /操作台|接管|现场状态与操作/ }).count(), 0);
  };
  const standby = async () => {
    await page.getByRole("heading", { name: "等待对局" }).waitFor();
    await page.getByText(/已连接游戏主机/).waitFor();
    await readOnly();
  };
  const live = async ({ source, title, turn }) => {
    await page.locator("header").getByText(source.port + " · 只读观战").waitFor();
    await page.getByRole("heading", { name: title }).waitFor();
    // This row comes from the port-specific /record, not the SSE snapshot.
    await page.getByRole("button", { name: "按住对照 T" + (turn - 1) }).waitFor();
    await readOnly();
  };
  await page.goto(origin);
  await Promise.all([first.connected, second.connected]);
  await standby();
  first.start();
  await live(first);
  second.start();
  first.stop();
  await live(second);
  second.stop();
  await standby();
  assert.equal(navigations, 1);
  assert.deepEqual(errors, []);
});

test("three live maps, isolated failures, auto-follow and pinned history share one stream per upstream", async t => {
  const dir = await mkdtemp(join(tmpdir(), "civ2-overview-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const errors = [];
  const dashboards = await Promise.all([
    dashboard(t, dir, 4732, "正式", 11, errors),
    dashboard(t, dir, 4733, "测试", 13, errors),
    dashboard(t, dir, 4901, "罗马人", 14, errors, "012345abcd01"),
    dashboard(t, dir, 4902, "埃及人", 21, errors, "012345abcd02"),
    dashboard(t, dir, 4903, "波斯人", 27, errors, "012345abcd03"),
  ]);
  const boards = dashboards.slice(2);
  const [a, b, c] = boards;
  const reserve = dashboards[1];
  reserve.source.standby = true;
  const sources = dashboards.map(s => s.source);
  const origin = await listen(t, spectatorServer({ sources, webDir, key: "test-viewer" }));
  const browser = await chromium.launch({
    channel: process.env.ATLAS_BROWSER_CHANNEL || (existsSync(chromium.executablePath()) ? undefined : "chrome"),
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ extraHTTPHeaders: { Authorization: "Bearer test-viewer" } });
  page.setDefaultTimeout(6000);
  page.on("pageerror", e => errors.push(e.message));
  const reads = [];
  page.on("request", req => {
    const url = new URL(req.url());
    if (req.method() !== "GET" || url.origin !== origin || /\/(play|mcp)|token|fixture/.test(req.url()))
      errors.push(req.method() + " " + req.url());
    if (/\/(record|games)$/u.test(url.pathname)) reads.push(url.pathname);
  });
  const overview = page.getByRole("heading", { name: "多局总览" });
  const card = s => page.getByRole("article", { name: "来源 " + s.source.port });
  const pin = s => page.getByRole("button", { name: "固定观战 " + s.source.port });
  await page.goto(origin);
  await Promise.all(dashboards.map(s => s.connected));
  await overview.waitFor();
  for (const [i, s] of boards.entries()) {
    const tiles = [];
    const size = 8 + i * 2;
    for (let x = 0; x <= 2 * size; x++) {
      for (let y = x % 2; y <= 2 * size; y += 2) {
        if (Math.hypot(x - size, y - size) > size + Math.sin(x + y)) continue;
        const land = x > size * 0.5 + Math.sin(y) * 2 && y + x < size * 2.75 + Math.cos(x) * 2;
        tiles.push({ x, y, t: land ? (x * 7 + y * 3 + i) % 6 : 10, f: 0 });
      }
    }
    Object.assign(s.game, { tiles, year: -3300 + i * 300, civ: { name: s.title, gold: 32 + 5 * i },
      cities: [{ name: "首都", x: size, y: size }], units: [{ x: size, y: size + 2, name: "移民" }] });
    s.start();
    s.send("gateway", { source: "mcp", holder: "civ2-f3e8c31e-2645-4188-b0f1-55dcc87c88cf" });
    await card(s).getByText("自动玩家占用", { exact: true }).waitFor();
    await card(s).getByText("T" + s.turn, { exact: true }).waitFor();
    await card(s).getByRole("heading", { name: s.title }).waitFor();
    await card(s).getByText(/本次运行 \d\d:\d\d:\d\d/).waitFor();
    const drawn = await card(s).locator("canvas").evaluate(el =>
      el.getContext("2d").getImageData(0, 0, el.width, el.height).data.some(v => v));
    assert.equal(drawn, true);
  }
  a.send("game", { ...a.game, turn: 15 });
  await card(a).getByText("T15", { exact: true }).waitFor();
  await page.getByText("T14 → T15").waitFor();
  b.send("gateway", { source: null, holder: null });
  await card(b).getByText("操作权空闲").waitFor();
  // Start at phone dimensions to exercise the real mobile viewport rather
  // than resize the existing desktop tab between rendered frames.
  const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true,
    hasTouch: true, extraHTTPHeaders: { Authorization: "Bearer test-viewer" } });
  phone.setDefaultTimeout(6000);
  phone.on("pageerror", e => errors.push(e.message));
  await phone.goto(origin);
  await phone.getByRole("article", { name: "来源 4903" }).waitFor();
  assert.equal(await phone.getByRole("navigation").count(), 1);
  assert.equal(await phone.locator(".overview").evaluate(el => el.scrollWidth <= el.clientWidth), true);
  assert.equal(await phone.locator(".mast").evaluate(el => el.scrollWidth <= el.clientWidth), true);
  for (const s of boards) {
    const panel = phone.getByRole("article", { name: "来源 " + s.source.port });
    await panel.evaluate(el => el.scrollIntoView({ block: "center", behavior: "instant" }));
    assert.equal(await panel.evaluate(el => {
      const box = el.getBoundingClientRect();
      return box.top >= document.querySelector(".mast").getBoundingClientRect().bottom && box.bottom <= innerHeight;
    }), true);
    await panel.getByRole("button", { name: "固定观战 " + s.source.port }).tap({ trial: true });
  }
  assert.ok(await phone.locator(".overview").evaluate(el => el.scrollTop > 0));
  await phone.close();
  b.send("gateway", { recovery_required: true });
  await card(b).getByText("写入暂停，待核对").waitFor();
  b.send("gateway", { source: null });
  assert.deepEqual(reads, []);
  await pin(b).click();
  await page.getByRole("heading", { name: b.title }).waitFor();
  await page.getByRole("button", { name: "按住对照 T20" }).waitFor();
  assert.deepEqual([...new Set(reads)], ["/4902/record"]);
  await page.getByLabel("选择观战来源").selectOption("4901");
  await page.getByRole("heading", { name: a.title }).waitFor();
  await page.getByRole("button", { name: "按住对照 T13" }).waitFor();
  a.stop();
  await page.getByRole("heading", { name: "等待对局" }).waitFor();
  await page.getByLabel("选择观战来源").selectOption("");
  await page.getByRole("heading", { name: c.title }).waitFor();
  await page.getByRole("button", { name: "按住对照 T26" }).waitFor();
  await page.getByRole("button", { name: "多局总览" }).click();
  await card(c).waitFor();
  await page.getByRole("navigation").getByRole("button", { name: "复盘" }).click();
  await page.getByRole("heading", { name: "埃及人档案" }).waitFor();
  await page.getByLabel("选择观战来源").selectOption("4903");
  await page.getByRole("heading", { name: "波斯人档案" }).waitFor();
  assert.equal(await page.getByRole("heading", { name: "埃及人档案" }).count(), 0);
  await page.getByRole("button", { name: "多局总览" }).click();
  await card(c).waitFor();
  assert.ok(dashboards.every(s => s.subscriptions === 1));
  a.start();
  await card(a).waitFor();
  const tally = page.locator(".tally");
  reserve.disconnect();
  await pin(reserve).getByText("预留待机").waitFor();
  assert.doesNotMatch(await tally.innerText(), /待核对/);
  await pin(reserve).getByText("空闲").waitFor();
  reserve.start();
  await card(reserve).getByText("T13", { exact: true }).waitFor();
  reserve.mismatch();
  await pin(reserve).getByText("请核对来源或凭据").waitFor();
  assert.match(await tally.innerText(), /1\s*待核对/);
  b.mismatch();
  await pin(b).getByText("请核对来源或凭据").waitFor();
  assert.equal(await card(b).count(), 0);
  c.disconnect();
  await pin(c).getByText("离线，自动重试").waitFor();
  assert.match(await tally.innerText(), /3\s*待核对/);
  assert.equal(await card(c).count(), 0);
  assert.equal(await card(a).count(), 1);
  await pin(c).getByText("空闲").waitFor();
  c.start();
  await card(c).getByRole("heading", { name: c.title }).waitFor();
  await page.getByRole("button", { name: "自动跟随最新对局" }).click();
  await page.getByRole("heading", { name: c.title }).waitFor();
  assert.equal(await page.getByRole("button", { name: /操作台|接管|现场状态与操作/ }).count(), 0);
  assert.deepEqual(errors, []);
});
