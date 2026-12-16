import assert from "node:assert/strict";
import test from "node:test";
import { changes, cityScale, emptyGame, key, milestones, unitText } from "../web/model.js";
import { diamond, outlines, project, tileText, unproject } from "../web/map/grid.js";
import {
  assessChecks,
  evidence,
  goalPoint,
  goalState,
  linkedCities,
  parseStrategy,
  plannedSites,
  strategyTurn,
} from "../web/strategy.js";

const tile = (x: number, y: number, f = 0) => ({ x, y, t: 66, f });
const road = [tile(6, 2, 2), tile(7, 3, 16), tile(9, 3, 48), tile(10, 4, 2)];
const cities = [
  { name: "罗马", x: 6, y: 2 },
  { name: "东罗马", x: 10, y: 4 },
];

test("strategy headings and tables separate the dated plan, deadlines and law checks", () => {
  const raw = [
    "# 第 40 回合 · 沿河东进",
    "| 类型 | 期限 | 内容 |",
    "| --- | --- | --- |",
    "| 长期目标 | T80 | 道路相连 |",
    "## 中期目标（到第 60 回合）",
    "在罗马建设图书馆",
    "- **短期目标**：到第 50 回合前：进行中 在 (10, 4) 建城",
    "## 这一回合的做法",
    "先向东移动。",
    "## 法则核对",
    "| 名称 | 生效 | 结果 |",
    "| 城市 | 生效 | 通过 |",
    "- 外交：未生效",
  ].join("\r\n");
  const result = parseStrategy(raw);
  assert.equal(result.raw, raw);
  assert.equal(result.turn, 40);
  assert.equal(result.title, "沿河东进");
  assert.equal(result.plan, "先向东移动。");
  assert.deepEqual(
    result.goals.map((g) => [g.horizon, g.due, g.text]),
    [
      ["短期", 50, "在 (10, 4) 建城"],
      ["中期", 60, "在罗马建设图书馆"],
      ["长期", 80, "道路相连"],
    ]
  );
  assert.equal(goalState(result.goals[0], 40), "自报进行中");
  assert.equal(goalState(result.goals[1], 70), "已过期限 · 待核实");
  assert.equal(assessChecks(result.checks).summary, "Agent 自报通过 1/1");
  assert.equal(strategyTurn("长期目标：到第 60 回合"), undefined);
  assert.equal(strategyTurn("\n# T19 · 计划\n到第 60 回合"), 19);
  assert.deepEqual(parseStrategy("任意未标明的文字").goals, []);
});

test("no success is inferred for missing, conditional or failed checks", () => {
  for (const line of [
    "未生效",
    "不通过",
    "无法通过。",
    "本条未全部通过",
    "要通过之后才能下令",
    "需要通过",
    "是否通过？",
  ])
    assert.equal(assessChecks([line]).passed, false, line);
  assert.equal(assessChecks([]).passed, false);
  assert.equal(assessChecks(["核对通过", "修订后未通过"]).summary, "Agent 自报通过 1/2");
});

test("goal matching respects explored coordinates, name priority, network gaps and snapshot turn", () => {
  const frame = { ...emptyGame(), turn: 42, cities, tiles: road };
  const goal = { horizon: "短期", text: "建城（10，4）" };
  assert.deepEqual(goalPoint("开拓东罗马", cities, road), { x: 10, y: 4 });
  assert.equal(goalPoint("罗马移民前往（40,22）", cities, road), undefined);
  assert.equal(goalPoint("开拓东罗马", cities, []), undefined);
  const plan = parseStrategy("第 42 回合\n短期目标：建城 (10,4)\n中期目标：拓展 (10,4)\n长期目标：开拓 (40,22)");
  assert.deepEqual(plannedSites(plan, frame), [{ x: 10, y: 4 }]);
  assert.match(evidence(goal, { turn: 42 }, frame)!.text, /东罗马/u);
  assert.equal(evidence(goal, { turn: 43 }, frame), undefined);
  assert.equal(linkedCities(frame), 2);
  assert.equal(linkedCities({ ...frame, tiles: road.slice(1) }), 1);
  assert.equal(linkedCities({ ...frame, tiles: road.filter((t) => t.x !== 7) }), 1);
  assert.equal(evidence({ ...goal, text: "让道路连接城市" }, { turn: 42 }, frame)?.source, "按可见道路推算");
});

test("city and technology facts come only from observed data, keyframes preserve both ends", () => {
  const a = { turn: 1, cities: [{ name: "罗马", size: 1 }], techs: 3 };
  const b = { turn: 2, cities: [{ name: "罗马", size: 2 }, cities[1]], techs: 4 };
  assert.deepEqual(
    changes(a, b).map((d) => d.title),
    ["新增城市 东罗马", "罗马规模增长", "掌握新科技"]
  );
  assert.deepEqual(changes(a, { turn: 2 }), []);
  const rows = Array.from({ length: 40 }, (_, i) => ({ ...(i < 19 ? a : b), turn: i + 1 }));
  assert.deepEqual(milestones(rows, 3), [0, 19, 39]);
});

test("unknown fields and ambiguous names do not become city or military facts", () => {
  assert.equal(cityScale({ turn: 1, cities: [] }), 0);
  assert.equal(cityScale({ turn: 2, cities: [{ size: 2 }, {}] }), undefined);
  assert.equal(cityScale({ turn: 3, cities: [{ size: 2 }, { size: 1 }] }), 3);
  const duplicates = cities.map((c, i) => ({ ...c, name: "同名", size: i + 1 }));
  assert.equal(goalPoint("同名", duplicates, road), undefined);
  assert.deepEqual(changes({ turn: 1, cities: duplicates }, { turn: 2, cities: duplicates }), []);
  const foreign = { civ: 4, orders: -1, automated: true, stacked: true, health: 100 };
  assert.equal(unitText(foreign), "文明 4");
  assert.equal(unitText({ orders: -1 }), "未显示命令");
  assert.equal(unitText({ moves_left: -1 }, 3), "");
  assert.equal(tileText({ x: 2, y: 4, t: null, f: 66 }), "地形未知");
  assert.equal(tileText({ x: 2, y: 4, t: 2, f: 2 }), "草原");
  assert.equal(tileText({ x: 2, y: 4, t: null, f: 16 }), "地形未知 · 道路");
  assert.equal(linkedCities({ ...emptyGame(), cities, tiles: [road[0], tile(7, 3, 2), ...road.slice(2)] }), 1);
});

test("documentaries cover all eras even when many cities were founded early", () => {
  const rows = Array.from({ length: 102 }, (_, i) => ({
    turn: i + 1,
    cities: Array(Math.min(19, i)).fill(cities[0]),
    techs: i < 91 ? 2 : 3,
  }));
  const scenes = milestones(rows);
  assert.equal(scenes.length, 12);
  assert.equal(scenes[0], 0);
  assert.deepEqual(scenes.slice(-2), [91, 101]);
  assert.deepEqual(milestones(rows, 2), [0, 101]);
  assert.deepEqual(milestones([], 12), []);
});

test("the projected diamond under the cursor has the source parity and supports fractional camera coordinates", () => {
  for (const scale of [0.03, 0.74, 1.8, 4.5]) {
    const cam = { x: 37.5, y: 21.25, scale };
    for (const tile of road) {
      const pt = project(tile, cam, 1187, 793);
      const source = unproject({ x: pt.x + 15 * scale, y: pt.y - 7 * scale }, cam, 1187, 793);
      assert.equal(key(diamond(source)), key(tile));
    }
  }
  assert.equal(tileText({ x: 2, y: 4, t: 128 + 64 + 2, f: 48 + 12 }), "草原 · 河流 · 铁路 · 农田");
});

test("coasts join edge neighbours, keep point contacts separate and preserve inland holes", () => {
  assert.equal(outlines([tile(0, 0), tile(1, 1)])[0].length, 6);
  assert.equal(outlines([tile(0, 0), tile(2, 0)]).length, 2);
  const island = [];
  for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) if (a || b) island.push(tile(4 + a + b, 4 + a - b));
  assert.deepEqual(
    outlines(island)
      .map((r) => r.length)
      .sort((a, b) => a - b),
    [4, 12]
  );
});
