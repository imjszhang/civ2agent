// Isolated, read-only tour. These are protocol-shaped inputs to the same renderer,
// journal and comparison logic as an actual game. Never mixed with /games.
import type { CityBrief, GameView, TileBrief } from "../src/types";
import { boardRow, emptyGame, type Book } from "./model";

export const demoTurns = [10, 20, 30, 40, 48];
const names = ["罗马", "维爱", "那不勒斯", "奥斯蒂亚"];
const locations = [
  [26, 30],
  [20, 38],
  [28, 46],
  [36, 34],
];
const stats = [[2], [3, 1], [4, 2, 1], [5, 3, 2], [6, 3, 2, 1]];
const facts = [
  [
    "先让罗马长大",
    "优先积累粮食，留出人口生产移民。维持科研投入，暂缓向外扩张。",
    "把罗马规模提升到 3",
    "在西部平原建立第二座城",
    "沿河流发展农业和道路",
  ],
  [
    "维爱成为第二座城",
    "西侧的平原适合发展农业。维爱建城后，先连接首都，再寻找南面的沿海据点。",
    "在西部平原建立第二座城",
    "连接罗马与维爱",
    "沿河流发展农业和道路",
  ],
  [
    "沿海的第一座城市",
    "那不勒斯已经建成。南岸先积累粮食，让罗马腾出产能，准备建设图书馆。",
    "在南岸建立据点",
    "在罗马建设图书馆",
    "让南部城市承担扩张任务",
  ],
  [
    "沿河去东岸建城",
    "河口附近有草原，东侧临海。计划派移民向东，在第 50 回合前建起第四座城。",
    "在东岸建立第四座城",
    "在罗马建成图书馆",
    "让四座城市由道路相连",
  ],
  [
    "奥斯蒂亚建城",
    "移民已在河口建城，比计划早了两个回合。下一步修路，让新城与罗马相连。",
    "在东岸建立第四座城",
    "在罗马建成图书馆",
    "让四座城市由道路相连",
  ],
];
export const demoRules =
  "# 基本法则\n\n## 先看局面再下令\n\n何时生效：每一回合。\n\n必须：按现在的画面写这一回合的做法。对话框还开着就先回答，再做别的。\n\n不能：停在对话框上不选、也不结束回合。不能写画面上做不到的事。";
export function demoStrategy(turn: number) {
  const i = demoTurns.indexOf(turn);
  const [title, plan, short, mid, long] = facts[i];
  const due = [20, 20, 30, 50, 50][i];
  return `# 第 ${turn} 回合 · ${title}
## 长期目标
到第 ${due + 30} 回合：${long}
## 中期目标
到第 ${due + 10} 回合：${mid}
## 短期目标
到第 ${due} 回合：${[1, 2, 4].includes(i) ? "已完成 " : ""}${short}${i >= 3 ? "（36, 34）" : ""}
## 本回合做法
${plan}
## 法则核对
- 先看局面再下令：已查看局面，没有待处理的对话框。本条生效，核对通过。`;
}

function terrain(stage: number) {
  const tiles: TileBrief[] = [];
  const river = new Set([
    "4,26",
    "6,26",
    "8,26",
    "10,26",
    "12,26",
    "14,26",
    "15,27",
    "16,28",
    "17,29",
    "18,30",
    "20,30",
    "22,30",
    "23,29",
    "24,28",
    "25,29",
    "26,30",
    "27,31",
    "29,31",
    "30,30",
    "32,30",
    "33,31",
    "34,32",
    "35,33",
    "36,34",
    "38,34",
    "20,18",
    "21,19",
    "22,20",
    "22,22",
    "21,23",
    "21,25",
    "22,26",
    "23,27",
    "19,31",
    "18,32",
    "17,33",
    "17,35",
    "18,36",
    "19,37",
    "20,38",
    "21,39",
    "21,41",
    "20,42",
    "19,43",
    "19,45",
    "20,46",
    "21,47",
    "21,49",
    "20,50",
    "24,40",
    "25,41",
    "26,42",
    "27,43",
    "28,44",
    "28,46",
    "29,47",
    "30,48",
  ]);
  const roads = new Set([
    ...(stage > 0 ? ["26,30", "25,31", "24,32", "23,33", "22,34", "21,35", "21,37", "20,38"] : []),
    ...(stage > 1
      ? ["26,32", "27,33", "28,34", "29,35", "29,37", "28,38", "28,40", "27,41", "27,43", "28,44", "28,46"]
      : []),
    ...(stage > 2 ? ["28,30", "30,30", "31,31"] : []),
  ]);
  for (let y = 0; y <= 68; y++)
    for (let x = y % 2; x <= 60; x += 2) {
      const k = x + "," + y;
      const oval = (cx: number, cy: number, w: number, h: number) => ((x - cx) / w) ** 2 + ((y - cy) / h) ** 2 < 1;
      if (!oval(24 + stage, 32, 21 + 2.8 * stage + Math.cos(y / 2), 26 + 2.5 * stage + Math.sin(x / 2))) continue;
      const edge = 38 - Math.max(0, y - 32) * 0.51 + Math.sin(y * 0.62) * 1.4 + Math.cos(y * 1.7) * 0.54;
      const main = (x < edge || oval(36, 34, 3.5, 3)) && !oval(25, 52, 2.4, 6.3);
      const isles =
        oval(37.5, 45, 2.5, 2.7) ||
        oval(40, 30, 1.1, 2.4) ||
        oval(42, 26, 1, 2) ||
        oval(46, 14, 3.5, 7) ||
        oval(46, 59, 4, 8) ||
        k === "39,39" ||
        k === "32,52";
      const ridge =
        Math.abs(y - 19 - Math.sin(x * 0.49) * 1.9) < 1.7 ||
        (Math.abs(y - 39 - (x - 14) * 1.5) < 2 && x < 22) ||
        oval(25, 39, 2.4, 2.2) ||
        oval(32, 24, 2.5, 2.8) ||
        oval(45, 18, 2.3, 2);
      const woods =
        oval(14, 29, 4.1, 4) ||
        oval(19, 26, 2.7, 3.8) ||
        oval(24, 24, 3.7, 2.9) ||
        oval(31, 36, 2.6, 3.1) ||
        oval(33, 28, 2, 3) ||
        oval(31, 19, 3.6, 4) ||
        oval(37, 45, 2, 2.4) ||
        oval(16, 51, 5.6, 5.6) ||
        oval(21, 43, 2.9, 2) ||
        oval(23, 40, 1.6, 2.5) ||
        oval(45, 15, 2.7, 4) ||
        Math.sin(x * y) > 0.98;
      const farm =
        oval(24, 32, 2.4, 2.9) ||
        oval(28, 32, 1.8, 1.9) ||
        (stage > 0 && oval(19, 35, 1.6, 1.5)) ||
        (stage > 1 && oval(26, 44, 1.7, 2)) ||
        (stage > 2 && oval(33, 33, 1.6, 1.6));
      const type =
        !main && !isles
          ? 10
          : river.has(k)
            ? 2
            : ridge
              ? 5
              : farm
                ? 1
                : woods
                  ? 3
                  : Math.cos(x * 0.5 + y * 0.25) > 0.18
                    ? 1
                    : 2;
      const city = locations.slice(0, stats[stage].length).some(([a, b]) => a === x && b === y);
      tiles.push({
        x,
        y,
        t: type | 64 | (type !== 10 && river.has(k) ? 128 : 0),
        f: (city ? 2 : farm && type < 3 ? 12 : 0) | (roads.has(k) ? 16 : 0),
      });
    }
  return tiles;
}

export function demoFrame(turn: number): GameView {
  const i = demoTurns.indexOf(turn);
  const cities: CityBrief[] = stats[i].map((size, n) => ({
    index: n,
    name: names[n],
    size,
    x: locations[n][0],
    y: locations[n][1],
    output: { food: size * 2 + 2, shields: size + 1, trade: size * 2 },
    improvement_names: n === 0 ? ["宫殿", "谷仓", "神殿"] : [],
    building_name: [i < 3 ? "移民" : "图书馆", "移民", "谷仓", "战士"][n],
  }));
  return {
    ...emptyGame(),
    inGame: true,
    turn,
    year: -4000 + turn * 50,
    cities,
    tiles: terrain(i),
    units: i === 3 ? [{ index: 3, x: 32, y: 32, name: "移民", moves_left: 3 }] : [],
    civ: {
      name: "罗马共和国",
      leader: "凯撒",
      government: 5,
      gold: [36, 63, 87, 118, 146][i],
      research_name: ["制陶", "字母", "书写", "贸易", "贸易"][i],
      techs: [1, 2, 3, 4].slice(0, Math.min(4, i + 1)),
      tech_names: ["青铜器", "制陶", "字母", "书写"].slice(0, i + 1),
      beakers: [14, 26, 29, 12, 46][i],
      research_cost: [24, 40, 52, 72, 72][i],
      tax_rate: 4,
      science_rate: 6,
      lux_rate: 0,
    },
    moveUnit: 3,
  };
}

export function demoBook(): Book {
  const rows = demoTurns.map((t, i) => ({
    ...boardRow(demoFrame(t)),
    label: ["罗马初建", "建立维爱", "南岸建城", "提出东进计划", "东岸建城"][i],
  }));
  return {
    index: {
      id: "",
      title: "罗马共和国",
      status: "paused",
      turn: 48,
      snapshots: [],
      strategies: [],
      turns: rows.length,
      runs: [],
      versions: [],
      rule: "basic",
    },
    rows,
    frames: demoTurns,
    strategies: demoTurns,
    current: demoStrategy(48),
  };
}
