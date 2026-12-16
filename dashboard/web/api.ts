import type { GameView } from "../src/types";
import { emptyGame, type Book, type Index, type Row } from "./model";
import { strategyTurn } from "./strategy";

export async function api<T>(url: string, data?: unknown, keepOutcome = false) {
  const zip = data instanceof File;
  const response = await fetch(
    url,
    data === undefined
      ? { cache: "no-store" }
      : {
          method: "POST",
          headers: { "content-type": zip ? "application/zip" : "application/json" },
          body: zip ? data : JSON.stringify(data),
        }
  );
  if (response.status === 401) throw new Error("登录已失效，请刷新页面");
  const result = await response.json();
  if (!response.ok || (!keepOutcome && !result.ok)) throw new Error(result.reason || result.error || "读取失败");
  return result as T;
}
export const message = (e: unknown) => (e instanceof Error ? e.message : "无法连接观察页");
export function read<T>(id: string, part: string, params: Record<string, string | number> = {}) {
  const query = new URLSearchParams({ id, part });
  for (const [k, v] of Object.entries(params)) query.set(k, String(v));
  return api<T>("/record?" + query);
}

function items<T>(list?: T[]) {
  return Array.isArray(list) ? list.filter((v) => v && typeof v === "object" && !Array.isArray(v)) : [];
}

async function turnRows(id: string, index: Index, previous?: Book) {
  const pages: Row[][] = [];
  const size = index.turnPageSize || 200;
  for (let offset = 0; offset < index.turns; offset += size) {
    const i = pages.length;
    const hash = index.turnPages?.[i];
    if (hash && previous?.index.id === id && previous.index.turnPages?.[i] === hash && previous.pages?.[i]) {
      pages.push(previous.pages[i]);
      continue;
    }
    const limit = Math.min(size, index.turns - offset);
    const { rows } = await read<{ rows: Row[] }>(id, "turns", { limit, offset });
    const page: Row[] = [];
    for (const row of rows) {
      if (!Number.isInteger(row?.turn) || row.turn < 0 || row.turn > 9999) continue;
      if (row.cities != null) row.cities = items(row.cities);
      if (row.diplomacy != null) row.diplomacy = items(row.diplomacy);
      page.push(row);
    }
    pages.push(page);
    if (rows.length < limit) break;
  }
  return pages;
}

function turns(files: string[]) {
  return [...new Set(files.filter((f) => /^T\d{4}\./u.test(f)).map((f) => Number(f.slice(1, 5))))].sort(
    (a, b) => a - b
  );
}
export async function loadBook(id: string, previous?: Book): Promise<Book> {
  const index = await read<Index>(id, "index");
  const [pages, current] = await Promise.all([
    turnRows(id, index, previous),
    index.currentStrategy ? strategyText(id) : "",
  ]);
  const frames = turns(index.snapshots),
    strategies = turns(index.strategies);
  const map = new Map(pages.flat().map((row) => [row.turn, row]));
  for (const turn of [...frames, ...strategies, strategyTurn(current)]) {
    if (turn != null && !map.has(turn)) map.set(turn, { turn });
  }
  return {
    index: { ...index, id },
    pages,
    rows: [...map.values()].sort((a, b) => a.turn - b.turn),
    frames,
    strategies,
    current,
  };
}

export async function loadFrame(id: string, turn: number): Promise<GameView> {
  const { snapshot: s } = await read<{
    snapshot: {
      visibility?: GameView["visibility"];
      year: number;
      turn: number;
      civ?: GameView["civ"];
      cities?: GameView["cities"];
      units?: GameView["units"];
      tiles?: GameView["tiles"];
      diplomacy?: GameView["diplomacy"];
      foreign_cities?: GameView["foreignCities"];
      foreign_units?: GameView["foreignUnits"];
      active_unit?: number;
      move_unit?: number;
    };
  }>(id, "snapshot", { turn });
  return {
    ...emptyGame(),
    visibility: s.visibility,
    inGame: true,
    turn: s.turn,
    year: s.year,
    civ: s.civ || null,
    cities: items(s.cities).filter((c) => typeof c.name === "string"),
    units: items(s.units).filter((u) => !u.name || typeof u.name === "string"),
    foreignCities: items(s.foreign_cities).filter((c) => c.name == null || typeof c.name === "string"),
    foreignUnits: items(s.foreign_units).filter((u) => !u.name || typeof u.name === "string"),
    tiles: items(s.tiles),
    diplomacy: items(s.diplomacy),
    activeUnit: s.active_unit ?? null,
    moveUnit: s.move_unit ?? null,
  };
}

async function strategyText(id: string, turn?: number) {
  const result = await read<{ strategy: string; truncated: boolean }>(id, "strategy", turn == null ? {} : { turn });
  return result.strategy + (result.truncated ? "\n…超过阅读上限，仅显示前段" : "");
}
export async function loadStrategy(book: Book, turn: number) {
  if (book.strategies.includes(turn)) {
    const text = await strategyText(book.index.id, turn);
    if ((strategyTurn(text) ?? turn) !== turn) throw new Error("策略标题与归档回合不符，请核对原始文件");
    return text;
  }
  if (strategyTurn(book.current) === turn) return book.current;
  return "";
}
