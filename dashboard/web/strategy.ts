import type { CityBrief, GameView, TileBrief } from "../src/types.js";
import { key, position, same, uniqueNamed, type Point, type Row } from "./model.js";

export type Goal = { horizon: string; text: string; due?: number; reported?: string };
export type Strategy = {
  turn?: number;
  title: string;
  goals: Goal[];
  plan: string;
  checks: string[];
  raw: string;
};

const trim = (line: string) =>
  line
    .replace(/[*_`]/gu, "")
    .replace(/^[\s#>\-+•|·]*(?:\d+[.、)）]\s*)?/u, "")
    .replace(/[| ]+$/u, "")
    .replace(/\s*\|\s*/gu, " ")
    .trim();
const heading = /^(?:第\s*(\d+)\s*回合|T\s*(\d+)\b)/iu;

export function strategyTurn(raw: string) {
  // The playbook requires the turn at the start. A deadline is not a timestamp.
  const first = raw.split(/\r?\n/u).map(trim).find(Boolean) || "";
  const match = first.match(heading);
  if (match) return Number(match[1] || match[2]);
}

/** The playbook prescribes headings but not Markdown syntax. Unrecognised prose
 * stays accessible in the source. A deadline or a missing goal is not a result. */
export function parseStrategy(raw: string): Strategy {
  const turn = strategyTurn(raw);
  const goals: Goal[] = [];
  const checks: string[] = [],
    plan: string[] = [];
  let title = "",
    section = "";
  for (const line of raw.split(/\r?\n/u)) {
    let text = trim(line);
    if (!text || /^[\s|:：\-]+$/u.test(text)) continue;
    if (!section && heading.test(text)) {
      title = text.replace(heading, "").replace(/^\s*(?:策略)?[：:·—\s-]*/u, "");
      continue;
    }
    const header = text.match(
      /^(长期|中期|短期)(?:目标|规划|计划)?(?=[\s：:（(到]|$)|^(法则核对|法则检查|(?:本回合|这一回合|当回合)(?:的?做法|计划|行动|安排|策略)?(?=[\s：:（(]|$)|行动计划|回合计划|策略目标|目标与期限)/u
    );
    if (header) {
      section = header[1] || (header[2].startsWith("法则") ? "checks" : header[2].includes("目标") ? "" : "plan");
      text = text.slice(header[0].length).replace(/^[\s：:]*/u, "");
      if (header[1]) goals.push({ horizon: header[1], text: "" });
    } else if (/^\s*#{1,4}\s+/u.test(line) && section !== "checks") {
      // Keep unknown headings out of a preceding goal, e.g. "局面分析".
      if (section !== "plan") section = "";
    }
    if (!text) continue;
    if (section === "checks") {
      if (!/^(?:名称|法则|条目)\s+(?:是否|生效|条件|状态|结果)/u.test(text)) checks.push(text);
    } else if (section === "plan") plan.push(text);
    else if (section && goals.length) {
      const goal = goals.at(-1)!;
      const due = text.match(/(?:截至|到|期限|最迟|于)?\s*(?:第\s*(\d+)\s*回合|T\s*(\d+))/iu);
      if (due && goal.due == null) {
        goal.due = Number(due[1] || due[2]);
        text = text.replace(
          /^[（(]?(?:期限[：:]?\s*)?(?:截至|到|最迟|于)?\s*(?:第\s*\d+\s*回合|T\s*\d+)(?:前|为止)?[）)]?[\s：:，,、-]*/iu,
          ""
        );
      }
      const status = text.match(/尚未完成|未完成|未达成|已达成|已完成|进行中|已调整|已推迟/u);
      if (status) goal.reported = status[0];
      goal.text = [goal.text, text.replace(/^[（(【[]?(?:已达成|已完成|进行中)[）)】\]]?[\s：:]*/u, "")]
        .filter(Boolean)
        .join(" ");
    }
  }
  const rank = ["短期", "中期", "长期"];
  return {
    raw,
    turn,
    title,
    goals: goals.filter((g) => g.text).sort((a, b) => rank.indexOf(a.horizon) - rank.indexOf(b.horizon)),
    plan: plan.join("\n"),
    checks,
  };
}

export function assessChecks(lines: string[]) {
  const active = lines.filter((line) => !/未生效|不适用/u.test(line));
  const passed = active.filter(
    (line) =>
      /通过(?:[。！？.!，,、\s）)；;]|$)/u.test(line) &&
      !/(?:不|未|无法|没|不能|尚需|待|是否|如果|若|须|需)[^。；，]{0,8}通过|通过[？?]/u.test(line)
  );
  const summary = !lines.length
    ? "暂无记录"
    : !active.length
      ? "Agent 自报未生效"
      : passed.length
        ? `Agent 自报通过 ${passed.length}/${active.length}`
        : "查看 Agent 自述";
  return { summary, passed: active.length > 0 && active.length === passed.length };
}

const coordinate = /(?:[（(]|坐标[：:\s]*)\s*(?:x\s*=\s*)?(\d+)\s*[,，、]\s*(?:y\s*=\s*)?(\d+)/iu;
export const mentionsPoint = (text: string) => coordinate.test(text);

/** A point is shown only on terrain the player had already explored. */
export function goalPoint(text: string, cities: CityBrief[], tiles: TileBrief[]): Point | undefined {
  const match = text.match(coordinate);
  const name = [...cities]
    .sort((a, b) => (b.name?.length || 0) - (a.name?.length || 0))
    .find((city) => city.name && text.includes(city.name))?.name;
  const point = match
    ? { x: Number(match[1]), y: Number(match[2]) }
    : position(uniqueNamed(cities, name));
  return point && tiles.some((tile) => same(tile, point)) ? point : undefined;
}

export function plannedSites(strategy: Strategy, view: GameView): Point[] {
  const sites = new Map<string, Point>();
  for (const { text } of strategy.goals) {
    if (!mentionsPoint(text)) continue;
    const p = goalPoint(text, view.cities, view.tiles);
    if (p) sites.set(key(p), p);
  }
  return [...sites.values()];
}

export function goalState(g: Goal, turn: number) {
  if (g.reported) return "自报" + g.reported;
  if (g.due == null) return "未列期限";
  if (turn > g.due) return "已过期限 · 待核实";
  return turn === g.due ? "本回合到期" : "计划中";
}

// Count only links visible on this map. No inference across a fog gap or map seam.
export function linkedCities({ tiles, cities }: GameView) {
  const towns = new Set(cities.map(key));
  const paths = new Set(tiles.filter((t) => (t.f & 16) || ((t.f & 2) && towns.has(key(t)))).map(key));
  let largest = 0;
  for (const city of cities) {
    const start = position(city);
    if (!start || !paths.delete(key(start))) continue;
    let count = 0;
    const queue = [start];
    for (const p of queue) {
      if (towns.has(key(p))) count++;
      for (const [dx, dy] of [
        [1, -1],
        [1, 1],
        [-1, -1],
        [-1, 1],
        [2, 0],
        [-2, 0],
        [0, 2],
        [0, -2],
      ]) {
        const next = { x: p.x + dx, y: p.y + dy };
        if (paths.delete(key(next))) queue.push(next);
      }
    }
    largest = Math.max(largest, count);
  }
  return largest;
}

export function evidence(goal: Goal, row: Row, frame: GameView) {
  const { text } = goal;
  const exact = frame.turn === row.turn;
  const point = exact ? goalPoint(text, frame.cities, frame.tiles) : undefined;
  const site = point && frame.cities.find((c) => same(c, point));
  if (mentionsPoint(text)) {
    if (!point) return;
    return {
      source: "局面记录",
      point,
      text: site
        ? `${key(point)} 现有己方城市${site.name}，规模 ${site.size ?? "未知"}`
        : `${key(point)} 未见己方城市`,
    };
  }
  if (exact && frame.tiles.length && frame.cities.length > 1 && /(?:道路|公路|修路)/u.test(text) && /连|通/u.test(text)) {
    return {
      source: "按可见道路推算",
      text: `最大连通范围覆盖 ${linkedCities(frame)} / ${frame.cities.length} 座己方城市`,
    };
  }
  const town = row.cities
    ?.filter((c) => c.name && text.includes(c.name))
    .sort((a, b) => b.name!.length - a.name!.length)[0];
  if (town && uniqueNamed(row.cities, town.name)) {
    return {
      source: "局面记录",
      point,
      text: [town.name, town.size != null && "规模 " + town.size, town.building && "正在生产" + town.building]
        .filter(Boolean)
        .join(" · "),
    };
  }
  if (row.cities && /(?:建|扩|拥有|达到).{0,20}城/u.test(text))
    return { source: "局面记录", text: `名册中有 ${row.cities.length} 座己方城市` };
  if (row.research && /研究|科研|科技/u.test(text)) return { source: "局面记录", text: "正在研究" + row.research };
}
