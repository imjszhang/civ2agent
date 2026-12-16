import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, test, type Page } from "@playwright/test";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import net from "node:net";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";
import { startDashboard, type RunningDashboard } from "../src/server";
import { demoBook, demoFrame, demoStrategy } from "../web/demo";
import { zipFiles } from "../src/pack";

let dir: string, gamesDir: string, dash: RunningDashboard, board: ReturnType<typeof snapshot> | undefined;
let server: net.Server;
let answerDesktop: (answer: string) => void;
const errors: string[] = [];
const btn = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const nav = (page: Page, name: string) => btn(page, name).click();

const instance_id = "a".repeat(32);
const game_pid = 42;
const dialog_id = "window-48";
const expected = { id: "test", instance_id };

function snapshot(t: number) {
  const frame = demoFrame(t);
  return {
    ok: true,
    player_view: 1,
    in_game: true,
    game_pid, dialog_id,
    turn: t,
    year: frame.year,
    cities: frame.cities,
    civ: { ...frame.civ, name: "测试文明" },
    tiles: frame.tiles,
    foreign_cities: [{ name: "海港", x: 38, y: 44, owner: 2, size: 1 }],
    units: [{ index: 2, name: "移民", moves_left: 1, x: 32, y: 32 }],
    active_unit: 2,
    move_unit: 3,
    diplomacy: [{ name: "邻邦", civ: 2, status: "peace" }],
    dialog: {
      title: "选择科技",
      via: "game",
      options: [
        { index: 0, text: "贸易" },
        { index: 1, disabled: true, text: "大学" },
      ],
      buttons: ["确定"],
    },
  };
}

async function fixture(live = false) {
  const folder = path.join(gamesDir, "test");
  await mkdir(path.join(folder, "snapshots"), { recursive: true });
  await mkdir(path.join(folder, "agent", "strategy"), { recursive: true });
  await writeFile(
    path.join(folder, "session.json"),
    JSON.stringify({
      ...expected, game_pid,
      title: "沿海开拓",
      turn: 48,
      created: "2026-01-01",
      status: live ? "active" : "paused",
      rule: "basic",
      identity: { civ: "测试文明", leader: "玩家" },
    })
  );
  await writeFile(
    path.join(folder, "turns.jsonl"),
    demoBook()
      .rows.map((r) => JSON.stringify(r))
      .join("\n") + "\n"
  );
  await writeFile(
    path.join(folder, "runs.jsonl"),
    JSON.stringify({
      segment: 1,
      model: "test-model",
      target: "agent1",
      turn_before: 10,
      turn_after: 48,
      status: "completed",
      summary: "发展四城",
      usage: { inputTokens: 1600, outputTokens: 300, totalTokens: 1900 },
    }) + "\n"
  );
  await writeFile(path.join(folder, "snapshots", "T0010.json"), JSON.stringify(snapshot(10)));
  await writeFile(path.join(folder, "snapshots", "T0040.json"), JSON.stringify(snapshot(40)));
  await writeFile(path.join(folder, "snapshots", "T0048.json.gz"), gzipSync(JSON.stringify(snapshot(48))));
  await writeFile(path.join(folder, "agent", "strategy", "T0040.md"), demoStrategy(40));
  await writeFile(path.join(folder, "agent", "strategy.md"), demoStrategy(48));
  await writeFile(path.join(folder, "agent", "notes.md"), "实地笔记");
  await writeFile(path.join(folder, "agent", "rule.md"), "第一条法则");
  if (live) {
    board = snapshot(48);
    await writeFile(
      path.join(gamesDir, ".active"),
      JSON.stringify({ ...expected, dir: folder, since: "2026-02-01" })
    );
  }
  return folder;
}

// A private pipe and stub CLI isolate all game mutations. The page, gateway,
// session list, rule editor, stored records and SSE are the production code.
test.beforeEach(async ({ page }, info) => {
  errors.length = 0;
  page.on("pageerror", (e) => errors.push(e.message));
  dir = await mkdtemp(path.join(tmpdir(), "atlas-ui-"));
  process.env.CIV2AGENT_HOME = dir;
  gamesDir = path.join(dir, "games");
  await mkdir(gamesDir);
  const ctl = path.join(dir, "stub.py");
  await writeFile(
    ctl,
    `import sys, json, os
with open(os.path.join(os.environ['CIV2AGENT_GAMES_DIR'],'commands.txt'),'a') as f:
    f.write(json.dumps(sys.argv[1:])+'\\n')
print(json.dumps({'ok':True,'tools':[{'name':'state','description':'see state','kind':'observe','input_schema':{}}]}))
`
  );
  const pipe = process.platform === "win32" ? "\\\\.\\pipe\\atlas-" + randomUUID() : "/tmp/" + randomUUID();
  board = undefined;
  let paused = false;
  const handoff = info.title.includes("desktop handoff");
  const inspection = () => ({ ok:true, game_pid, session:1, desktop:"Civ2Agent-7-8", created:"22",
    background:true, paused, matches:paused, busy:false, unsafe:false });
  server = net.createServer((socket) => {
    socket.once("data", (data) => {
      const request = JSON.parse(String(data));
      const body =
        request.op === "snapshot"
          ? board
            ? { ...board, tiles: request.tiles ? board.tiles : undefined, desktop_paused:paused }
            : { ok: true, in_game: false }
          : { ok: true, protocol: 6, player_view: 1, background: true };
      socket.end(JSON.stringify(body) + "\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(pipe, resolve));
  dash = await startDashboard({
    host: "127.0.0.1",
    port: 0,
    token: info.title.includes("login") ? "test-token" : "",
    idleMs: 60000,
    desktop: handoff || info.title.includes("desktop consent") ? {
      async active() { return { ...expected, game_pid }; },
      async inspect() { return inspection(); },
      async control(_, action) {
        expect(handoff).toBe(true);
        paused = action === "freeze";
        return inspection();
      },
      async board() {
        expect(paused).toBe(true);
        return { ...board, human:1, difficulty:5, foreign_units:[], background:true, desktop_paused:paused,
          city_window:null, tax_window:null };
      },
      async exited() { return false; },
      open() {
        let signal = "home 0-2-0021";
        let pending: ((answer: string) => void) | undefined;
        return {
          async next() {
            if (signal) { const line = signal; signal = ""; return line; }
            return new Promise<string>(resolve => { pending = answerDesktop = resolve; });
          },
          send(line) {
            if (handoff && line === "arm") signal = "ready";
            else if (handoff && line === "enter") signal = "entered";
            else if (handoff && line.startsWith("review ")) expect(line).toBe("review 2");
            else expect(line).toBe("prompt");
          },
          stop() { pending?.("cancel"); },
        };
      },
    } : undefined,
    gamesDir,
    webDir: path.resolve("dist"),
    pipe,
    ctl,
    session: handoff || /manual recovery|close_game/.test(info.title) ? ctl : path.resolve("../cli/civ2session.py"),
    python: process.env.CIV2AGENT_PYTHON || (process.platform === "win32" ? "python" : "python3"),
  });
});
test.afterEach(async ({ page }) => {
  await test.step("close browser tab", () => page.close());
  await test.step("stop dashboard and events", () => dash.close());
  await test.step("stop the simulated pipe", () => new Promise<void>((resolve) => server.close(() => resolve())));
  await rm(dir, { recursive: true, force: true });
  expect(errors).toEqual([]);
});

test("tour, hold comparison, map hits, zoom, layers, focus and mobile sheet", async ({ page }) => {
  await page.goto(dash.url + "/#demo");
  await expect(page.getByRole("heading", { name: "奥斯蒂亚建城" })).toBeVisible();
  await page.keyboard.down("Space");
  await expect(page.locator(".story h2")).toHaveText("沿河去东岸建城");
  await page.keyboard.up("Space");
  await expect(page.locator(".story h2")).toHaveText("奥斯蒂亚建城");
  const box = (await page.locator(".map-canvas").boundingBox())!;
  await page.mouse.click(box.x + box.width * 0.6875, box.y + box.height * 0.5);
  await expect(page.locator(".pages h2")).toHaveText("奥斯蒂亚");
  await expect(page.locator(".bars")).toContainText("T48");
  await expect(page.locator(".yields dd")).toHaveText(["4", "2", "2"]);
  await expect(page.locator(".pages")).toContainText("暂无设施");
  await nav(page, "城市");
  await expect(page.locator(".pages")).toContainText("城市规模合计");
  await page.locator(".roster summary").click();
  await expect(page.locator(".roster p")).toHaveText("青铜器、制陶、字母、书写");
  await page.locator(".city-row").first().click();
  await expect(page.locator(".roster")).toHaveText("宫殿、谷仓、神殿");
  await page.locator(".bars button").first().click();
  await expect(page.locator(".identity")).toContainText("第 10 回合");
  await expect(page.locator(".pages h2")).toHaveText("罗马");
  await nav(page, "回到 T48");
  await nav(page, "放大");
  await nav(page, "菱形格网");
  await expect(btn(page, "菱形格网")).toHaveAttribute("aria-pressed", "true");
  await nav(page, "专注地图");
  await expect(page.locator(".journal")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await nav(page, "决策手记");
  await page.locator(".goal-card").click();
  await expect(page.locator(".pages")).toContainText("长期目标");
  await nav(page, "决策手记");
  await page.locator(".audit").click();
  await expect(page.locator(".pages")).toContainText("先看局面再下令");
  await page.setViewportSize({ width: 390, height: 844 });
  const grip = page.locator(".grip"),
    rect = (await grip.boundingBox())!;
  await page.mouse.move(100, rect.y + 5);
  await page.mouse.down();
  await page.mouse.move(100, rect.y - 130);
  await page.mouse.up();
  expect((await grip.boundingBox())!.y).toBeLessThan(rect.y - 80);
  expect(await page.evaluate(() => document.body.scrollWidth)).toBe(390);
  await nav(page, "播放纪事");
  await nav(page, "暂停");
  await nav(page, "结束纪事");
});

test("unverified historical records never disclose hidden fields or substitute zero", async ({ page }) => {
  const folder = await fixture();
  const legacy = { ...snapshot(48), player_view: undefined };
  await writeFile(path.join(folder, "snapshots", "T0048.json.gz"), gzipSync(JSON.stringify(legacy)));
  await page.goto(dash.url);
  await nav(page, "复盘");
  await page.locator(".record-title").click();
  await expect(page.locator(".nothing")).toContainText("旧版快照缺少可见性验证");
  await expect(page.locator(".science")).toContainText("进度未知");
  await expect(page.locator(".science i")).toHaveCount(0);
  await nav(page, "城市");
  await expect(page.locator(".pages")).not.toContainText("海港");
  await expect(page.locator(".pages")).toContainText("本回合的科技名称未核实");
  await page.locator(".city-row").first().click();
  await expect(page.locator(".pages")).toContainText("产出未核实");
  await expect(page.locator(".pages")).not.toContainText("谷仓、神殿");
  await expect(page.locator(".yields")).toHaveCount(0);
});

test("verified records keep last-seen size without guessing a city name or owner", async ({ page }) => {
  const folder = await fixture();
  const record = {
    ...snapshot(48),
    foreign_cities: [{ name: null, owner: null, size: 6, x: 38, y: 44 }],
    civ: { ...snapshot(48).civ, beakers: 0, research_cost: 2479 },
  };
  await writeFile(path.join(folder, "snapshots", "T0048.json.gz"), gzipSync(JSON.stringify(record)));
  await page.goto(dash.url);
  await nav(page, "复盘");
  await page.locator(".record-title").click();
  await expect(page.locator(".science")).toContainText("0 / 2479");
  await nav(page, "城市");
  const city = page.getByRole("button", { name: /曾见城市/ });
  await expect(city).toContainText("归属未知");
  await expect(city).toContainText("上次可见规模 6");
  await city.click();
  await expect(page.locator(".pages")).toContainText("上次可见规模");
  await expect(page.locator(".pages")).not.toContainText("每回合产出");
});

test("legacy turns name the exact map source, archived rules are read only and packs import", async ({ page }) => {
  await fixture();
  await page.goto(dash.url);
  await nav(page, "复盘");
  await page.locator(".record-title").click();
  await expect(page.locator(".identity")).toContainText("测试文明");
  await page.keyboard.press("ArrowLeft");
  await expect(page.locator(".story h2")).toHaveText("沿河去东岸建城");
  await page.keyboard.press("ArrowLeft");
  await expect(page.locator(".map-source")).toContainText("T10 快照");
  await expect(page.locator(".identity")).toContainText("第 30 回合");
  await nav(page, "笔记");
  await expect(page.locator(".pages pre")).toContainText("实地笔记");
  await nav(page, "法则");
  await expect(page.locator(".rule-text")).toHaveText("第一条法则");
  await expect(page.locator("textarea")).toHaveCount(0);
  await nav(page, "复盘");
  const zip = zipFiles([
    {
      name: "session.json",
      data: Buffer.from(JSON.stringify({ id: "second", title: "第二局", status: "paused" })),
    },
  ]);
  await page
    .locator("input[type=file]")
    .setInputFiles({ name: "second.zip", mimeType: "application/zip", buffer: zip });
  await expect(page.locator(".record")).toHaveCount(2);
  await nav(page, "对局比较");
  await expect(page.locator("tbody")).toContainText("test-model");
  await expect(page.locator("tbody")).toContainText("1,900");
  await expect(page.locator("tbody tr")).toHaveCount(2);
  const chart = page.getByRole("slider");
  await chart.click({ position: { x: 250, y: 95 } });
  const picked = await chart.getAttribute("aria-valuenow");
  await page.mouse.move(0, 0);
  await expect(chart).toHaveAttribute("aria-valuenow", picked!);
  await chart.press("ArrowRight");
  await expect(chart).toHaveAttribute("aria-valuenow", String(Number(picked) + 1));
});

test("controls block old desktop input and use indices for equal list labels", async ({ page }) => {
  await fixture(true);
  Object.assign(board!.dialog, { via: "mouse" });
  await page.goto(dash.url);
  await expect(page.locator(".watermark")).toContainText("现场");
  await nav(page, "操作台");
  await nav(page, "取得操作权");
  await expect(btn(page, "贸易")).toBeDisabled();
  await expect(page.locator(".drawer")).toContainText("无法在后台安全应答");
  Object.assign(board!.dialog, { via: "game", title: "选择", selected: 1, buttons: [],
    options: [{ index: 0, text: "启用", checked: true }, { index: 1, text: "相同", list: 0 },
      { index: 2, text: "相同", list: 1 }] });
  await expect(btn(page, "☑ 启用")).toHaveAttribute("aria-pressed", "true");
  await expect(btn(page, "列表 1 · 相同")).toHaveAttribute("aria-pressed", "true");
  const post = page.waitForRequest(req => req.method() === "POST" && req.url() === dash.url + "/play" &&
    req.postDataJSON().tool === "respond");
  await nav(page, "列表 2 · 相同");
  const request = await post;
  expect(request.postDataJSON().args).toEqual({ dialog_id, option: 2 });
  // The action receipt is written after dispatch. Wait for it before tearing down the game.
  expect(await (await request.response())?.json()).toMatchObject({ ok: true });
});

test("live stream, recap, strategy edits, rule versions and leased commands", async ({ page }) => {
  const folder = await fixture(true);
  await page.addInitScript(() => localStorage.setItem("atlas.turn.test", "40"));
  await page.goto(dash.url);
  await expect(page.locator(".identity")).toContainText("测试文明");
  await expect(page.locator(".science")).toContainText("46 / 72");
  await expect(page.locator(".recap")).toContainText("8 回合");
  await page.locator(".recap").click();
  await expect(page.locator(".pages")).toContainText("新增城市 1 座");
  await nav(page, "对照离开时的计划");
  await expect(page.locator(".comparison").first()).toContainText("现有己方城市奥斯蒂亚");
  await nav(page, "决策手记");
  await page.locator(".recap").click();
  await nav(page, "标为已读");
  await expect(page.locator(".recap")).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem("atlas.turn.test"))).toBe("48");
  await writeFile(path.join(folder, "agent/strategy.md"), "# 第 48 回合 · 新的策略\n## 本回合做法\n更新计划");
  await expect(page.locator(".story h2")).toHaveText("新的策略");
  await nav(page, "操作台");
  await nav(page, "取得操作权");
  await expect(btn(page, "大学")).toBeDisabled();
  await nav(page, "贸易");
  await expect(page.getByRole("status")).toHaveText("操作完成");
  expect(await readFile(path.join(gamesDir, "commands.txt"), "utf8")).toContain("respond");
  Object.assign(board!.dialog, {
    title: "自定世界大小",
    edits: [{ index: 0, text: "60" }, { index: 1, text: "80" }],
    options: [{ index: 0, text: "接受" }],
    buttons: [],
  });
  await expect(page.getByLabel("对话框输入 1")).toHaveValue("60");
  await expect(page.getByLabel("对话框输入 2")).toHaveValue("80");
  await page.getByLabel("对话框输入 1").fill("72");
  await page.getByLabel("对话框输入 2").fill("108");
  await nav(page, "接受");
  await expect
    .poll(async () => {
      const lines = (await readFile(path.join(gamesDir, "commands.txt"), "utf8")).trim().split("\n");
      return JSON.parse(JSON.parse(lines.at(-1)!).at(-1)).edit;
    })
    .toEqual(["72", "108"]);
  await nav(page, "交回操作权");
  await nav(page, "关闭操作台");
  await nav(page, "法则");
  const editor = page.getByRole("textbox", { name: "法则全文" });
  await expect(editor).toHaveValue("第一条法则");
  await editor.fill("第二条法则");
  await nav(page, "观战");
  await nav(page, "法则");
  await expect(editor).toHaveValue("第二条法则");
  await nav(page, "保存修改");
  await page.getByRole("button", { name: /第 1 版/ }).click();
  await nav(page, "与最新版对比");
  await expect(page.locator(".del")).toHaveText("第一条法则");
  await expect(page.locator(".ins")).toHaveText("第二条法则");
  await nav(page, "现在生效");
  await editor.fill("本地草稿");
  const other = await page.request.post(dash.url + "/rule", { data: { id: "test", text: "来自另一台设备" } });
  expect(other.ok()).toBeTruthy();
  await nav(page, "保存修改");
  await expect(page.getByRole("alert")).toContainText("法则已被修改");
  await nav(page, "重新载入");
  await expect(page.locator(".del")).toHaveText("来自另一台设备");
  await expect(page.locator(".ins")).toHaveText("本地草稿");
  await nav(page, "放弃草稿");
  await expect(editor).toHaveValue("来自另一台设备");
});

test("a long game reuses unchanged pages and re-reads only the changed turns", async ({ page }) => {
  const folder = await fixture(true);
  const file = path.join(folder, "turns.jsonl");
  const rows = Array.from({ length: 490 }, (_, i) => JSON.stringify({ turn: i + 1, gold: i }));
  const save = () => writeFile(file, rows.join("\n") + "\n");
  await save();
  board!.turn = 491;
  const offsets: number[] = [];
  page.on("request", (req) => {
    const params = new URL(req.url()).searchParams;
    if (params.get("part") === "turns") offsets.push(Number(params.get("offset")));
  });
  await page.goto(dash.url);
  await expect(page.locator(".identity")).toContainText("第 491 回合");
  await expect(page.getByRole("slider", { name: "选择回合" })).toHaveAttribute("max", "490");
  expect(offsets.slice(-3)).toEqual([0, 200, 400]);
  offsets.length = 0;
  await writeFile(path.join(folder, "agent/strategy.md"), "# 第 491 回合 · 沿海扩张");
  await expect(page.locator(".story h2")).toHaveText("沿海扩张");
  expect(offsets).toEqual([]);
  rows[231] = JSON.stringify({ turn: 232, gold: 9090 });
  await save();
  await expect.poll(() => offsets).toEqual([200]);
  await page.getByRole("slider", { name: "选择回合" }).evaluate((input: HTMLInputElement) => {
    input.value = "231";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await expect(page.locator(".identity")).toContainText("第 232 回合");
  await expect(page.locator(".measures")).toContainText("9,090 金");
  await expect(page.locator(".map-source")).toContainText("T48 快照");
});

test("closing a background tab keeps the last visible turn for a later visit", async ({ page }) => {
  await fixture(true);
  board = snapshot(40);
  await page.goto(dash.url);
  await expect(page.locator(".watermark")).toContainText("现场");
  await expect(page.locator(".identity")).toContainText("第 40 回合");
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  board = snapshot(48);
  await expect(page.locator(".identity")).toContainText("第 48 回合");
  const seen = await page.evaluate(() => {
    window.dispatchEvent(new Event("pagehide"));
    return localStorage.getItem("atlas.turn.test");
  });
  expect(seen).toBe("40");
  await page.reload();
  expect(await page.evaluate(() => localStorage.getItem("atlas.turn.test"))).toBe("40");
  await expect(page.locator(".recap")).toContainText("8 回合");
  await page.locator(".recap").click();
  await page.getByRole("button", { name: /新增城市 奥斯蒂亚/ }).click();
  await expect(page.locator(".pages h2")).toHaveText("奥斯蒂亚");
});

test("a live comparison refreshes turn and token totals without moving its cursor", async ({ page }) => {
  const folder = await fixture(true);
  await page.goto(dash.url);
  await expect(page.locator(".watermark")).toContainText("现场");
  await nav(page, "对局比较");
  const row = page.locator("tbody tr").first();
  await expect(row).toContainText("1,900");
  const plot = page.getByRole("slider");
  await plot.click({ position: { x: 207, y: 97 } });
  const selected = await plot.getAttribute("aria-valuenow");
  await page.mouse.move(0, 0);
  await appendFile(path.join(folder, "turns.jsonl"), JSON.stringify({ turn: 49, cities: [], gold: 65 }) + "\n");
  await appendFile(
    path.join(folder, "runs.jsonl"),
    JSON.stringify({
      segment: 2,
      turn_before: 48,
      turn_after: 49,
      status: "completed",
      usage: { inputTokens: 200, outputTokens: 30 },
    }) + "\n"
  );
  await expect(row).toContainText("2,130");
  await expect(row.locator("td").nth(4)).toHaveText("49");
  await expect(plot).toHaveAttribute("aria-valuenow", selected!);
});

test("waiting room has no runner controls and links to the read-only demo", async ({ page }) => {
  await page.goto(dash.url);
  await expect(page.getByLabel("MCP 服务地址")).toHaveValue(dash.url + "/mcp");
  await expect(btn(page, "开局")).toHaveCount(0);
  await nav(page, "查看只读示例");
  await expect(page.locator(".watermark")).toContainText("示例地图");
  await nav(page, "对局比较");
  await expect(btn(page, "配置实验")).toHaveCount(0);
  await nav(page, "观战");
  await expect(page.locator(".standby")).toContainText("等待对局");
});

test("close_game keeps or clears the live board on the first read and rejects replies from an exited process", async ({ page }) => {
  await fixture(true);
  await writeFile(path.join(dir, "stub.py"), `import json, os, sys
lock = os.path.join(os.environ['CIV2AGENT_GAMES_DIR'], '.active')
if sys.argv[1] == 'status':
    print(json.dumps(dict(ok=True, active=os.path.exists(lock))))
elif sys.argv[1] == 'close':
    keep = '--keep-running' in sys.argv
    if not keep: os.remove(lock)
    print(json.dumps(dict(ok=True, id='test', instance_id='${instance_id}', game_pid=${game_pid}, turn=48,
                          saved=True, exited=not keep, restored=not keep, unlocked=not keep)))
else:
    print(json.dumps(dict(ok=True, games=[], rules=[])))
`);
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", dash.url)));
  async function call(name: string, args: Record<string, unknown> = {}) {
    const result = await client.callTool({ name, arguments: args });
    return JSON.parse((result.content as { text: string }[])[0].text);
  }
  try {
    await page.goto(dash.url);
    await expect(page.locator(".identity")).toContainText("测试文明");
    const { lease } = await call("claim", { client: "close" });
    await expect.poll(async () => (await call("read_game")).instance_id).toBe(instance_id);
    const before = await call("read_game");
    expect(before).toMatchObject({ ...expected, game_pid, running: true, fresh: true });
    const close = (keep_running: boolean) => call("close_game", {
      ...expected, turn: 48, lease, request_id: randomUUID(), status: "paused", keep_running,
    });
    expect(await close(true)).toMatchObject({ exited: false, restored: false, unlocked: false });
    expect(await call("read_game")).toMatchObject({ ...expected, running: true });
    await expect.poll(async () => (await call("read_game")).fresh).toBe(true);
    expect(await close(false)).toMatchObject({ exited: true, restored: true, unlocked: true });
    const after = await call("read_game");
    expect(after).toMatchObject({ running: false, inGame: false, fresh: true, id: null, turn: null, game_pid: null });
    expect(after.revision).toBe(before.revision);
    expect(after.state_version).toBeGreaterThan(before.state_version);
    expect(await call("game_status", { id: "test" })).toMatchObject({ ok: true, active: false });
    await expect(page.locator(".standby")).toContainText("等待对局", { timeout: 2000 });
    // The intentionally stale test pipe still reports the previous process.
    await expect.poll(async () => (await call("read_game")).reason).toContain("已退出进程");
    expect(await call("read_game")).toMatchObject({ running: null, fresh: false, turn: null, inGame: false });
    await expect(page.locator(".standby")).toContainText("等待对局");
  } finally {
    await client.close();
  }
});

test("manual recovery checks the live game before clearing a write pause and never replays", async ({ page }) => {
  await fixture(true);
  const status = path.join(gamesDir, "target");
  await writeFile(status, "other");
  await writeFile(path.join(dir, "stub.py"), `import json, os, sys
root = os.environ['CIV2AGENT_GAMES_DIR']
if sys.argv[1] == 'status':
    with open(os.path.join(root, 'target')) as f:
        print(json.dumps(dict(ok=True, active=True, session=dict(id=f.read(), instance_id="${instance_id}", game_pid=${game_pid}, identity=dict(leader="JS"), turn=48),
                              game=dict(running=True, in_game=True))))
elif sys.argv[4] == 'state':
    turn = 49 if os.path.exists(os.path.join(root, 'advanced')) else 48
    print(json.dumps(dict(ok=True, in_game=True, turn=turn, game_pid=${game_pid}, year=-2000, cities=[], units=[], civ=dict(leader='JS'))))
else:
    print(json.dumps(dict(ok=False, error='timeout')))
`);
  const posts: Record<string, unknown>[] = [];
  page.on("request", r => {
    if (r.url() === dash.url + "/play" && r.method() === "POST") posts.push(r.postDataJSON());
  });
  await page.goto(dash.url);
  await expect(page.locator(".watermark")).toContainText("现场");
  await nav(page, "操作台");
  await nav(page, "取得操作权");
  await nav(page, "结束回合");
  await expect(page.locator(".state")).toHaveText("写入已暂停");
  await expect(page.getByRole("alert")).toHaveText("写入已暂停");
  await expect(page.locator(".drawer")).toContainText("当前局号　test");
  await expect(btn(page, "贸易")).toBeDisabled();
  await expect(btn(page, "结束回合")).toBeDisabled();
  await nav(page, "交回操作权");
  await expect(btn(page, "核对现场并解除暂停")).toHaveCount(0);
  await nav(page, "取得操作权");
  await nav(page, "核对现场并解除暂停");
  await expect(page.getByRole("status")).toContainText("与预期不符");
  await expect(btn(page, "贸易")).toBeDisabled();
  await writeFile(status, "test");
  await nav(page, "核对现场并解除暂停");
  await expect(page.getByRole("status")).toContainText("已核对现场（test · T48）");
  await expect(btn(page, "贸易")).toBeDisabled();
  await expect(page.getByRole("alert")).toHaveText("写入已暂停");
  await writeFile(path.join(gamesDir, "advanced"), "yes");
  board = { ...snapshot(48), turn: 49 };
  await expect(page.locator(".drawer")).toContainText("对局中 · T49");
  await nav(page, "核对现场并解除暂停");
  await expect(page.getByRole("status")).toContainText("已核对现场（test · T49）");
  await expect(btn(page, "贸易")).toBeEnabled();
  await expect(btn(page, "核对现场并解除暂停")).toHaveCount(0);
  expect(posts.map(p => p.op)).toEqual(["claim", "act", "release", "claim", "recover", "recover", "recover"]);
  expect(posts[1]).toMatchObject({ ...expected, request_id: expect.stringMatching(/^page-/), turn: 48, tool: "end-turn" });
  expect(posts.at(-1)).toEqual({ op: "recover", ...expected, turn: 49 });
});

test("a pending city window only allows a matching close and keeps the request IDs distinct", async ({ page }) => {
  await fixture(true);
  await writeFile(path.join(dir, "stub.py"), `import json, sys
if sys.argv[4] == 'respond':
    outcome = dict(ok=False, error='modal_open', effect='unknown', requires_response=True)
else:
    outcome = dict(ok=True, action_applied=True, effect='applied', requires_response=False)
print(json.dumps(outcome))
`);
  const actions: Record<string, unknown>[] = [];
  page.on("request", req => {
    if (req.url() !== dash.url + "/play" || req.method() !== "POST") return;
    const body = req.postDataJSON();
    if (body.op !== "act") return;
    actions.push(body);
    if (body.tool === "respond") Object.assign(board!, {
      dialog: null, dialog_id: "next-city", city_window: { modal: true, name: "罗马" },
    });
  });
  await page.goto(dash.url);
  await expect(page.locator(".watermark")).toContainText("现场");
  await nav(page, "操作台");
  await nav(page, "取得操作权");
  await nav(page, "贸易");
  await expect(page.getByRole("status")).toContainText("效果待确认");
  await expect(btn(page, "关闭城市窗口")).toBeEnabled();
  await expect(btn(page, "结束回合")).toBeDisabled();
  await expect(btn(page, "设定")).toBeDisabled();
  await nav(page, "关闭城市窗口");
  await expect(page.getByRole("status")).toHaveText("操作已生效");
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(actions).toHaveLength(2);
  expect(actions[0]).toMatchObject({ tool: "respond", args: { dialog_id } });
  expect(actions[1]).toMatchObject({ tool: "close-city", args: { dialog_id: "next-city" } });
  expect(actions[1].request_id).not.toBe(actions[0].request_id);
});

test("a lost page reply is queried by its original request number, including after refresh", async ({ page }) => {
  await fixture(true);
  await writeFile(path.join(dir, "stub.py"), `import json
print(json.dumps(dict(ok=True, effect="applied", action_applied=True, requires_response=True)))
`);
  const sent: Record<string, unknown>[] = [], lookedUp: string[] = [];
  await page.route("**/play*", async route => {
    const req = route.request();
    if (req.method() === "POST" && req.postDataJSON().op === "act") {
      sent.push(req.postDataJSON());
      await route.fetch();
      return route.abort("failed");
    }
    const id = new URL(req.url()).searchParams.get("request_id");
    if (id) {
      lookedUp.push(id);
      if (lookedUp.length === 1) return route.abort("failed");
    }
    return route.continue();
  });
  await page.goto(dash.url);
  await expect(page.locator(".watermark")).toContainText("现场");
  await nav(page, "操作台");
  await nav(page, "取得操作权");
  await nav(page, "贸易");
  await expect(btn(page, "查询原操作回执")).toBeEnabled();
  await expect(btn(page, "贸易")).toBeDisabled();
  await page.reload();
  await nav(page, "操作台");
  await nav(page, "查询原操作回执");
  await expect(page.getByRole("status")).toContainText("操作已生效，请处理当前窗口");
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ ...expected, request_id: expect.stringMatching(/^page-/), turn: 48,
    tool: "respond", args: { dialog_id, option: 0 } });
  expect(lookedUp).toEqual([sent[0].request_id, sent[0].request_id]);
  await expect(page.locator(".drawer")).toContainText(String(sent[0].request_id));
});

test("MCP controls play until explicit manual takeover, then must reclaim", async ({ page }) => {
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", dash.url)));
  async function call(name: string, args: Record<string, unknown>) {
    const result = await client.callTool({ name, arguments: args });
    const [block] = result.content as { text: string }[];
    return JSON.parse(block.text);
  }
  try {
    const first = await call("claim", { client: "观察页" });
    expect(first.ok).toBe(true);
    await page.goto(dash.url);
    await expect(page.locator(".state")).toHaveText("MCP 客户端 · 观察页");
    await fixture(true);
    expect((await call("write_notes", { ...expected, request_id: randomUUID(), text: "交接记录", lease: first.lease })).ok).toBe(true);
    expect((await call("write_strategy", { ...expected, request_id: randomUUID(), text: "# 第 48 回合 · 计划", lease: first.lease })).ok).toBe(true);
    await expect(page.locator(".watermark")).toContainText("现场");
    await nav(page, "操作台");
    await expect(btn(page, "贸易")).toBeDisabled();
    await expect(btn(page, "交回操作权")).toHaveCount(0);
    const foreign = await page.request.post(dash.url + "/play", {
      data: { op: "act", lease: first.lease, tool: "end-turn" },
    });
    expect((await foreign.json()).ok).toBe(false);
    await nav(page, "手动接管");
    await expect(btn(page, "确认接管")).toBeVisible();
    expect((await call("release", { lease: first.lease })).ok).toBe(true);
    const second = await call("claim", { client: "观察页" });
    await expect(btn(page, "确认接管")).toHaveCount(0);
    await nav(page, "手动接管");
    await nav(page, "确认接管");
    await expect(page.locator(".drawer")).toContainText("手动 · 本浏览器");
    expect(await call("read_game", {})).toMatchObject({ holder: "观察页", source: "page" });
    expect((await call("checkpoint", { ...expected, turn: 48, request_id: randomUUID(), lease: second.lease })).error).toBe("illegal");
    expect((await client.callTool({ name: "release", arguments: { client: "观察页" } })).isError).toBe(true);
    const denied = await call("claim", { client: "观察页" });
    expect(denied.error).toBe("busy");
    expect(denied.lease).toBeUndefined();
    await nav(page, "贸易");
    await expect(page.getByRole("status")).toHaveText("操作完成");
    await nav(page, "交回操作权");
    await expect(page.locator(".drawer")).toContainText("无人持有");
    const next = await call("claim", { client: "观察页" });
    expect(next.ok).toBe(true);
    expect(next.lease).not.toEqual(second.lease);
    expect(await call("get_context", {id:"test"})).toMatchObject({notes:"交接记录", strategy:"# 第 48 回合 · 计划"});
    await expect(page.locator(".state")).toHaveText("MCP 客户端 · 观察页");
    await expect(btn(page, "贸易")).toBeDisabled();
    await expect(page.locator(".drawer")).toContainText("手动 · respond · 操作完成");
  } finally {
    await client.close();
  }
});

test("timeline dragging, touch comparison and pinned plan evidence stay on the selected turns", async ({
  page,
}) => {
  await page.goto(dash.url + "/#demo");
  await expect(page.locator(".story h2")).toHaveText("奥斯蒂亚建城");
  const rail = (await page.locator(".rail").boundingBox())!;
  await page.mouse.move(rail.x + rail.width, rail.y + rail.height / 2);
  await page.mouse.down();
  await page.mouse.move(rail.x + rail.width * 0.25, rail.y + rail.height / 2, { steps: 12 });
  await page.mouse.up();
  await expect(page.locator(".identity")).toContainText("第 20 回合");
  await nav(page, "第 40 回合");
  await nav(page, "对照 T48 的结果");
  await expect(page.locator(".comparison").first()).toContainText("现有己方城市奥斯蒂亚");
  await expect(page.locator(".comparison").nth(1)).toContainText("正在生产图书馆");
  await expect(page.locator(".comparison").last()).toContainText("按可见道路推算");
  await nav(page, "T40 策略原文");
  await expect(page.locator(".pages pre")).toContainText("沿河去东岸建城");
  await nav(page, "决策手记");
  await nav(page, "第 30 回合");
  await page.setViewportSize({ width: 320, height: 568 });
  const compare = page.locator(".compare");
  const region = (await compare.boundingBox())!;
  const toolbar = (await page.locator(".tools").boundingBox())!;
  expect(region.x).toBeGreaterThan(toolbar.x + toolbar.width);
  await page.mouse.move(region.x + region.width / 2, region.y + region.height / 2);
  await page.mouse.down();
  await expect(page.locator(".identity")).toContainText("第 20 回合");
  await page.mouse.up();
  await expect(page.locator(".identity")).toContainText("第 30 回合");
  await nav(page, "回到 T48");
  await expect(page.locator(".identity")).toContainText("第 48 回合");
});

test("live observation follows successive games without mixing maps at the same turn", async ({ page }) => {
  const folder = await fixture();
  const active = path.join(gamesDir, ".active");
  await page.goto(dash.url);
  await expect(page.locator(".standby")).toContainText("等待对局");
  board = snapshot(48);
  await writeFile(active, JSON.stringify({ ...expected, dir: folder, since: "2026-04-01" }));
  await expect(page.locator(".watermark")).toContainText("现场");
  await expect(page.locator(".story h2")).toHaveText("奥斯蒂亚建城");
  board = undefined;
  await rm(active);
  await expect(page.locator(".standby")).toContainText("等待对局");
  const next = path.join(gamesDir, "next");
  await mkdir(path.join(next, "agent"), { recursive: true });
  await writeFile(
    path.join(next, "session.json"),
    JSON.stringify({ id: "next", instance_id: "b".repeat(32), game_pid, status: "active", title: "第二局", turn: 48 })
  );
  await writeFile(path.join(next, "agent", "strategy.md"), "# 第 48 回合 · 在北岸建城\n本回合做法：沿海开拓");
  board = { ...snapshot(48), tiles: [{ x: 20, y: 38, t: 2, f: 2 }] };
  board.civ.name = "第二文明";
  await writeFile(active, JSON.stringify({ id: "next", instance_id: "b".repeat(32), dir: next, since: "2026-04-02" }));
  await expect(page.locator(".story h2")).toHaveText("在北岸建城");
  await expect(page.locator(".identity")).toContainText("第二文明");
  await expect(page.locator(".watermark")).toContainText("1 格");
  board = undefined;
  await rm(active);
  await expect(page.locator(".standby")).toContainText("等待对局");
});

test("login protects the compiled app and historical frames until logout", async ({ page }) => {
  await fixture();
  await page.goto(dash.url);
  await expect(page).toHaveURL(dash.url + "/login");
  const frame = dash.url + "/record?id=test&part=snapshot&turn=48";
  expect((await page.request.get(frame)).status()).toBe(401);
  await page.getByLabel("令牌").fill("test-token");
  await nav(page, "进入");
  for (const route of ["/targets", "/guides"]) expect((await page.request.get(dash.url + route)).status()).toBe(404);
  await nav(page, "复盘");
  await page.locator(".record-title").click();
  await expect(page.locator(".identity")).toContainText("测试文明");
  expect((await page.request.get(frame)).ok()).toBeTruthy();
  await nav(page, "操作台");
  await nav(page, "退出登录");
  await expect(page).toHaveURL(dash.url + "/login");
  expect((await page.request.get(frame)).status()).toBe(401);
});

test.describe("touch screen", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });
  test("tapping a city and using the mobile map toolbar", async ({ page }) => {
    await page.goto(dash.url + "/#demo");
    await expect(page.locator(".identity")).toContainText("第 48 回合");
    const box = (await page.locator(".map-canvas").boundingBox())!;
    await page.touchscreen.tap(box.x + box.width * 0.81, box.y + box.height * 0.46);
    await expect(page.locator(".pages h2")).toHaveText("奥斯蒂亚");
    for (const label of ["世界", "地区", "城市"]) {
      const menu = btn(page, "地图图层与视角");
      const preset = page.locator(".layers").getByRole("button", { name: label, exact: true });
      await menu.tap();
      await preset.tap();
      await menu.tap();
      await expect(preset).toHaveAttribute("aria-pressed", "true");
      await menu.tap();
    }
    await btn(page, "专注地图").tap();
    await expect(page.locator(".journal")).toHaveCount(0);
    await btn(page, "返回观战台").tap();
    await expect(page.locator(".pages h2")).toHaveText("奥斯蒂亚");
  });
});

test("library snapshots edits, copies and round-trips a native save", async ({ page }) => {
  await page.goto(dash.url);
  await nav(page, "资料库");
  const name = page.getByPlaceholder("小写英文、数字、短横线或下划线");
  const body = page.getByLabel("资料正文");
  await name.fill("my-guide");
  await body.fill("原攻略");
  await nav(page, "保存到资料库");
  await expect(page.getByRole("status")).toContainText("已保存");
  await body.fill("新攻略");
  await nav(page, "保存到资料库");
  await nav(page, "载入版本 000001");
  await expect(body).toHaveValue("原攻略");
  await name.fill("guide-copy");
  await nav(page, "保存到资料库");
  await expect(btn(page,"guide-copy")).toBeVisible();
  await nav(page, "原生存档");
  await name.fill("imported");
  await page.locator("input[type=file]").setInputFiles({name:"rome.SAV",mimeType:"application/octet-stream",buffer:Buffer.from("sav")});
  await nav(page, "imported");
  const file = page.waitForEvent("download");
  await nav(page, "下载 import.SAV");
  expect(await readFile(await (await file).path(), "utf8")).toBe("sav");
});

test("desktop consent is a local question, with no browser approval or takeover", async ({ page }) => {
  await fixture(true);
  await page.goto(dash.url);
  await expect(page.locator(".watermark")).toContainText("现场");
  await nav(page, "操作台");
  await nav(page, "取得操作权");
  const post = page.waitForRequest(req => req.method() === "POST" && req.url() === dash.url + "/play" &&
    req.postDataJSON().op === "request_desktop");
  await nav(page, "请求切到游戏桌面");
  const body = (await post).postDataJSON();
  expect(body).toEqual({ op:"request_desktop", ...expected, revision:expect.any(Number) });
  await expect(page.locator(".drawer")).toContainText("等待 Windows 本机确认");
  await expect(btn(page, "请求切到游戏桌面")).toHaveCount(0);
  await expect(btn(page, "交回操作权")).toBeEnabled();
  answerDesktop("cancel");
  await expect(btn(page, "请求切到游戏桌面")).toBeEnabled();
  await expect(btn(page, "交回操作权")).toBeEnabled();
  await expect(page.locator(".drawer")).not.toContainText("实时预览");
});

test("desktop handoff survives browser reload and requires review, a new claim and live readback", async ({ page }) => {
  await fixture(true);
  Object.assign(board!.civ, { leader: "JS", gold: 40 });
  await writeFile(path.join(dir, "stub.py"), `import json, sys
if sys.argv[1] == 'status':
    print(json.dumps(dict(ok=True, active=True, session=dict(id='test', instance_id="${instance_id}", game_pid=${game_pid},
          identity=dict(leader="JS"), turn=48), game=dict(running=True, in_game=True))))
elif sys.argv[4] == 'state':
    print(json.dumps(dict(ok=True, in_game=True, turn=48, game_pid=${game_pid}, year=-2000,
          cities=[], units=[], civ=dict(leader="JS", gold=42))))
else:
    print(json.dumps(dict(ok=False, error='illegal')))
`);
  await page.goto(dash.url);
  await expect(page.locator(".watermark")).toContainText("现场");
  await nav(page, "操作台");
  await nav(page, "取得操作权");
  await nav(page, "请求切到游戏桌面");
  const drawer = page.locator(".drawer");
  await expect(drawer).toContainText("等待 Windows 本机确认");
  answerDesktop("auto");
  await expect(drawer).toContainText("Windows 人工操作中");
  await expect(btn(page, "取得操作权")).toBeDisabled();
  await page.reload();
  await expect(page.locator(".state")).toHaveText("Windows 人工操作中");
  await nav(page, "操作台");
  await expect(btn(page, "取得操作权")).toBeDisabled();
  await drawer.getByText("单步操作", { exact:true }).click();
  await expect(btn(page, "结束回合")).toBeDisabled();
  Object.assign(board!.civ, { gold: 42 });
  answerDesktop("returned");
  await expect(drawer).toContainText("需核对　文明");
  await expect(drawer).not.toContainText("毫秒");
  await expect(btn(page, "取得操作权")).toBeDisabled();
  answerDesktop("approve");
  await expect(page.locator(".state")).toHaveText("已返回 · 待核对");
  await nav(page, "取得操作权");
  await expect(btn(page, "结束回合")).toBeDisabled();
  await nav(page, "核对现场并解除暂停");
  await expect(drawer).toContainText("核验通过，已恢复后台操作");
  await expect(btn(page, "结束回合")).toBeEnabled();
});

test("v2 live observation shows game facts and ignores stale private strategy files", async ({ page }) => {
  const folder = await fixture(true);
  const file = path.join(folder, "session.json");
  const session = JSON.parse(await readFile(file, "utf8"));
  delete session.rule;
  await writeFile(file, JSON.stringify({ ...session, turn_records: 2, lifecycle: 1, record_mode: "managed" }));
  await page.goto(dash.url);
  await expect(page.locator(".identity")).toContainText("测试文明");
  await expect(btn(page, "游戏纪事")).toBeVisible();
  await expect(page.locator(".story")).toContainText("游戏现场与回合变化");
  await expect(btn(page, "法则")).toHaveCount(0);
  await expect(btn(page, "笔记")).toHaveCount(0);
  await expect(page.locator(".audit")).toHaveCount(0);
  await expect(page.locator(".provenance")).not.toContainText("策略原文");
  await expect(page.locator("body")).not.toContainText("第一条法则");
});
