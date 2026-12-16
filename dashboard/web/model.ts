import type { DiplomacyBrief, GameView, TokenCount, UnitBrief, ForeignUnitBrief } from "../src/types.js";

export type Point = { x: number; y: number };
export const position = (p: Partial<Point> | undefined): Point | undefined =>
  p && Number.isInteger(p.x) && Number.isInteger(p.y) ? { x: p.x!, y: p.y! } : undefined;
export const key = (p: Partial<Point>) => `${p.x},${p.y}`;
export const same = (a?: Partial<Point>, b?: Partial<Point>) => a && b && a.x === b.x && a.y === b.y;
export const nums = new Intl.NumberFormat("zh-CN");
export const number = (value?: number | null) => (value == null ? "—" : nums.format(value));
export const year = (y?: number | null) =>
  y == null ? "纪年未知" : (y < 0 ? "公元前 " + -y : "公元 " + y) + " 年";
export const rate = (n?: number) => (n == null ? "—" : n * 10 + "%");
export const gov = ["无政府", "专制", "君主", "共产", "原教旨", "共和", "民主"];
export const difficulties = {
  chieftain: "酋长",
  warlord: "军阀",
  prince: "王子",
  king: "国王",
  emperor: "皇帝",
  deity: "神级",
};
export const sizes = { small: "小", medium: "中", large: "大" };
const inks = ["#445964", "#2d5680", "#5d4784", "#1d6866", "#71421f", "#345a37", "#7f4367", "#425883"];
export const foreignInk = (civ?: number | null) => inks[civ ?? -1] || "#64615d";
export const status: Record<string, string> = {
  running: "进行中",
  active: "进行中",
  paused: "已暂停",
  ended: "已结束",
  starting: "开局中",
  setup: "待开局",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消",
  timed_out: "超时",
  war: "战争",
  peace: "和平",
  ceasefire: "停火",
  alliance: "同盟",
  none: "无条约",
};
export const formatStatus = (s?: string) => (s ? status[s] || s : "未知");
export function unitText(u: UnitBrief & ForeignUnitBrief, move?: number | null) {
  if ("civ" in u) return u.civ != null ? "文明 " + u.civ : "所属文明未知";
  const order: Record<number, string> = { [-1]: "未显示命令", 0: "待命", 1: "设防中", 2: "已设防", 3: "睡眠", 6: "灌溉" };
  let left = "";
  if (u.moves_left != null && u.moves_left >= 0 && move != null && move > 0) {
    const m = move,
      n = Math.floor(u.moves_left / m),
      r = u.moves_left % m;
    left = "移动 " + (r ? (n ? n + " " : "") + r + "/" + m : n);
  }
  return [
    left,
    u.orders == null ? "" : order[u.orders] || "命令 " + u.orders,
    u.veteran && "老兵",
    u.att != null && u.def != null && "攻 " + u.att + " 防 " + u.def,
  ]
    .filter(Boolean)
    .join(" · ");
}

export type Game = {
  turn_records?: number;
  record_mode?: "managed" | "generic";
  review_only?: boolean;
  id: string;
  title: string;
  status: string;
  turn?: number;
  year?: number;
  civ?: string;
  active?: boolean;
};
export type RecordRun = {
  segment: number;
  target?: string;
  status?: string;
  model?: string;
  adapter?: string;
  usage?: TokenCount;
  summary?: string;
  turn_before?: number;
  turn_after?: number;
  duration?: number;
  ruleHash?: string | null;
};
export type Version = { version: number; time?: string; hash?: string };
export type Index = Game & {
  leader?: string;
  guide?: string;
  rule?: string;
  request?: string;
  spec?: Record<string, unknown>;
  currentStrategy?: boolean;
  snapshots: string[];
  strategies: string[];
  turns: number;
  turnPages?: string[];
  turnPageSize?: number;
  runs: RecordRun[];
  versions: Version[];
  ruleHash?: string | null;
};
export type Row = {
  turn: number;
  year?: number;
  gold?: number;
  cities?: { name?: string; size?: number; building?: string; x?: number; y?: number }[];
  units?: number;
  techs?: number;
  government?: number;
  tax?: number;
  science?: number;
  lux?: number;
  diplomacy?: DiplomacyBrief[];
  research?: string;
  beakers?: number | null;
  cost?: number | null;
  label?: string;
};
export type Book = {
  index: Index;
  rows: Row[];
  pages?: Row[][];
  frames: number[];
  strategies: number[];
  current: string;
};
export const emptyGame = (): GameView => ({
  connected: false,
  busy: false,
  reason: "",
  inGame: false,
  turn: null,
  year: null,
  civ: null,
  cities: [],
  units: [],
  tiles: [],
  diplomacy: [],
  foreignUnits: [],
  foreignCities: [],
  activeUnit: null,
  moveUnit: null,
  dialog: null,
  notice: null,
  taxWindow: null,
  cityWindow: null,
});
export function boardRow(view: GameView): Row {
  const civ = view.civ;
  return {
    turn: view.turn!,
    year: view.year ?? undefined,
    gold: civ?.gold,
    government: civ?.government,
    research: civ?.research_name,
    beakers: civ?.beakers,
    cost: civ?.research_cost,
    cities: view.cities.map((c) => ({ name: c.name, size: c.size, building: c.building_name, x: c.x, y: c.y })),
    techs: civ?.techs?.length,
    units: view.units.length,
    diplomacy: view.diplomacy,
    tax: civ?.tax_rate,
    science: civ?.science_rate,
    lux: civ?.lux_rate,
  };
}
export function uniqueNamed<T extends { name?: string }>(cities?: T[], name?: string): T | undefined {
  if (!name || !cities) return;
  const matches = cities.filter((c) => c.name === name);
  return matches.length === 1 ? matches[0] : undefined;
}
export function cityScale(row?: Row) {
  if (!row?.cities || row.cities.some((c) => c.size == null)) return undefined;
  return row.cities.reduce((sum, c) => sum + c.size!, 0);
}

export type Change = {
  title: string;
  value: string;
  icon: string;
  city?: string;
  turn?: number;
  kind?: "cityAdded" | "technology" | "contact";
  count?: number;
};
export function changes(before: Row | undefined, now: Row): Change[] {
  const out: Change[] = [];
  const old = before?.cities;
  if (old && now.cities) {
    for (const city of now.cities) {
      if (uniqueNamed(now.cities, city.name) && !old.some((c) => c.name === city.name))
        out.push({
          kind: "cityAdded",
          title: "新增城市 " + city.name,
          icon: "arch",
          city: city.name,
          value: "城市 +1",
        });
    }
    for (const city of old) {
      if (uniqueNamed(old, city.name) && !now.cities.some((c) => c.name === city.name))
        out.push({ title: city.name + " 离开名册", icon: "arch", value: "城市 −1" });
    }
    for (const city of now.cities) {
      const was = uniqueNamed(now.cities, city.name) && uniqueNamed(old, city.name);
      if (was?.size != null && city.size != null && was.size !== city.size)
        out.push({
          title: city.name + (was.size < city.size ? "规模增长" : "规模减少"),
          icon: "trend",
          city: city.name,
          value: was.size + " → " + city.size,
        });
    }
  }
  if (before?.techs != null && now.techs != null && now.techs > before.techs)
    out.push({
      kind: "technology",
      count: now.techs - before.techs,
      title: "掌握新科技",
      icon: "flask",
      value: "科技 +" + (now.techs - before.techs),
    });
  if (
    now.research &&
    now.research === before?.research &&
    before.beakers != null &&
    now.beakers != null &&
    now.beakers !== before.beakers
  )
    out.push({ title: now.research + "研究进度", icon: "flask", value: before.beakers + " → " + now.beakers });
  if (before?.diplomacy)
    for (const d of now.diplomacy || []) {
      const last = before.diplomacy.find((c) => c.civ === d.civ);
      if (!last || d.status !== last.status)
        out.push({
          kind: last ? undefined : "contact",
          title: (last ? "关系变化 · " : "初次接触 · ") + (d.name || "文明 " + d.civ),
          icon: "flag",
          value: formatStatus(d.status),
        });
    }
  if (now.research && before?.research !== now.research)
    out.push({ title: "研究 " + now.research, icon: "flask", value: "科研" });
  for (const c of now.cities || []) {
    const was = uniqueNamed(now.cities, c.name) && uniqueNamed(old, c.name);
    if (c.building && (was || !before) && was?.building !== c.building)
      out.push({ title: c.name + "生产" + c.building, icon: "arch", value: "生产", city: c.name });
  }
  if (now.gold != null && now.gold !== before?.gold)
    out.push({
      title: "国库结余",
      icon: "coin",
      value: (before?.gold != null ? before.gold + " → " : "") + now.gold + " 金",
    });
  if (before?.units != null && now.units != null && now.units !== before.units)
    out.push({ title: "单位数", icon: "shield", value: before.units + " → " + now.units });
  return out;
}

export function headline(rows: Row[], i: number) {
  const row = rows[i];
  if (!row) return "";
  if (row.label) return row.label;
  if (i === 0) return "初始记录";
  const change = changes(rows[i - 1], row)[0];
  return change && change.icon !== "coin" ? change.title : row.research ? "研究" + row.research : year(row.year);
}

export function milestones(rows: Row[], max = 12): number[] {
  if (rows.length <= max) return rows.map((_, i) => i);
  if (max < 2) return max === 1 ? [0] : [];
  function weight(i: number) {
    const r = rows[i],
      prev = rows[i - 1];
    if (r.cities?.length !== prev.cities?.length) return 5;
    if (r.diplomacy?.length !== prev.diplomacy?.length) return 4;
    if (r.techs !== prev.techs) return 3;
    if (cityScale(r) !== cityScale(prev)) return 2;
    return r.research !== prev.research ? 1 : 0;
  }
  // Opening and closing shots are fixed. Pick the most consequential change
  // in each intervening period so early expansion cannot crowd out later ages.
  const selected = [0];
  const boundary = (i: number) => 1 + Math.floor((i * (rows.length - 2)) / (max - 2));
  for (let i = 0; i < max - 2; i++) {
    const from = boundary(i),
      until = boundary(i + 1);
    const mid = (from + until - 1) / 2;
    let best = from;
    for (let j = from + 1; j < until; j++) {
      if (weight(j) > weight(best) || (weight(j) === weight(best) && Math.abs(j - mid) < Math.abs(best - mid)))
        best = j;
    }
    selected.push(best);
  }
  return [...selected, rows.length - 1];
}
