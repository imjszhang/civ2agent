import { isGame, isReview, isStoredGame } from "./format.js";
import { reviewBoard, visibleTurn } from "./visible.js";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";

import type { CliResult } from "./cli.js";
import { openGame } from "./session.js";

const PARTS = ["index", "turns", "snapshot", "log"] as const;
type Part = typeof PARTS[number];

const decompress = promisify(gunzip);
const TURN_PAGE_SIZE = 200;

export type RecordQuery = {
  id: string;
  part?: string;
  turn?: number;
  offset?: number;
  limit?: number;
};

function usage(reason: string): CliResult {
  return { ok: false, error: "usage", reason };
}

function turnTag(turn: number): string | null {
  if (!Number.isInteger(turn) || turn < 0 || turn > 9999) return null;
  return `T${String(turn).padStart(4, "0")}`;
}

async function readText(file: string): Promise<string | null> {
  try {
    return await readFile(file, "utf8");
  } catch {
    return null;
  }
}

function lines(text: string | null) {
  return text ? text.split(/\r?\n/u).filter(line => line.trim()) : [];
}

function parseLine(line: string): unknown {
  try { return JSON.parse(line); }
  catch { return { raw: line.slice(0, 200) }; }
}

function jsonLines(text: string | null): unknown[] {
  return lines(text).map(parseLine);
}

// Identical pages survive SSE updates, reconnects and edits to unrelated files.
// A changed line (including a partial append) invalidates only its own page.
function turnPages(rows: string[]) {
  const hashes: string[] = [];
  for (let i = 0; i < rows.length; i += TURN_PAGE_SIZE) {
    const page = rows.slice(i, i + TURN_PAGE_SIZE).join("\n");
    hashes.push(createHash("sha256").update(page).digest("hex"));
  }
  return { turnPages: hashes, turnPageSize: TURN_PAGE_SIZE };
}

function windowOf<T>(items: T[], offset: number | undefined, limit: number | undefined, fallback: number, max: number): { rows: T[]; total: number; offset: number } {
  const cap = Math.min(Math.max(limit ?? fallback, 1), max);
  const start = offset === undefined ? Math.max(0, items.length - cap) : Math.max(0, Math.floor(offset));
  return { rows: items.slice(start, start + cap), total: items.length, offset: start };
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function logOutline(row: unknown): Record<string, unknown> {
  const item = record(row);
  if (!item) return { raw: String(row).slice(0, 200) };
  const response = record(item.response) ?? {};
  const reason = typeof response.reason === "string" ? response.reason.slice(0, 200) : undefined;
  return {
    time: item.time, command: item.command, ok: response.ok, error: response.error, reason,
    turn: response.turn, year: response.year,
  };
}

async function names(dir: string, suffix: string): Promise<string[]> {
  try {
    const found = await readdir(dir);
    return found.filter(name => name.toLowerCase().endsWith(suffix)).sort();
  } catch {
    return [];
  }
}

/** Read one review slice of a game folder. Saves are names only. No pipe. */
export async function readRecord(gamesDir: string, query: RecordQuery, page = false): Promise<CliResult> {
  const found = openGame(gamesDir, query.id);
  if (found.ok !== true) return found;
  const part = (query.part ?? "index") as Part;
  if (!PARTS.includes(part)) return usage(`part 只能是 ${PARTS.join("、")}`);
  const dir = found.dir;
  let session;
  try { session = record(JSON.parse(await readFile(path.join(dir, "session.json"), "utf8"))); }
  catch { return usage("无法读取 session.json"); }
  if (!session || session.id !== query.id || !(isStoredGame(dir, session) || isReview(session)))
    return usage("对局编号或记录版本不符");
  if (part === "index") return index(dir, page, session);
  if (part === "turns") return turns(dir, query.offset, query.limit);
  if (part === "snapshot") return snapshot(dir, query.turn);
  return log(dir, query.offset, query.limit);
}

async function index(dir: string, page: boolean, session: Record<string, unknown>): Promise<CliResult> {
  const turnLines = lines(await readText(path.join(dir, "turns.jsonl")));
  const logText = page ? null : await readText(path.join(dir, "log.jsonl"));
  const identity = record(session.identity);
  const snapshots = (await names(path.join(dir, "snapshots"), "")).filter(name => /^T\d{4}\.json(?:\.gz)?$/u.test(name));
  return {
    ok: true,
    id: session.id, title: session.title, status: session.status,
    created: session.created, updated: session.updated, closed: session.closed,
    turn: session.turn, year: session.year, latest_save: session.latest_save,
    civ: identity?.civ, leader: identity?.leader,
    spec: session.spec,
    ...(isGame(session) ? { turn_records: session.turn_records, record_mode: session.record_mode }
                       : { review_only: true, review_format: 2 }),
    saves: Array.isArray(session.saves) ? session.saves : [],
    turns: turnLines.length,
    ...(page ? turnPages(turnLines) : {}),
    snapshots,
    ...(page ? {} : { log_lines: lines(logText).length }),
  };
}

async function turns(dir: string, offset: number | undefined, limit: number | undefined): Promise<CliResult> {
  const rows = lines(await readText(path.join(dir, "turns.jsonl")));
  const page = windowOf(rows, offset, limit, 40, TURN_PAGE_SIZE);
  try { return { ok: true, ...page, rows: page.rows.map(line=>visibleTurn(parseLine(line))) }; }
  catch { return usage("回合记录缺少玩家视角标记"); }
}

async function snapshot(dir: string, turn: number | undefined): Promise<CliResult> {
  if (turn === undefined) return usage("snapshot 需要 turn");
  const tag = turnTag(turn);
  if (!tag) return usage("turn 是 0 到 9999 的整数");
  const file = path.join(dir, "snapshots", `${tag}.json`);
  let text = await readText(file);
  try {
    if (text === null) {
      const compressed = await readFile(file + ".gz").catch(() => null);
      if (!compressed) return usage(`没有快照 ${tag}`);
      text = (await decompress(compressed, { maxOutputLength: 16 * 1024 * 1024 })).toString("utf8");
    }
    const state = record(JSON.parse(text));
    if (!state || state.turn !== turn) return usage(`快照 ${tag} 回合不符`);
    if (state.player_view !== 1) return usage("快照缺少玩家视角标记");
    delete state.lease;
    return { ok: true, turn, snapshot: reviewBoard(state) };
  } catch {
    return usage(`快照 ${tag} 不是 JSON`);
  }
}

async function log(dir: string, offset: number | undefined, limit: number | undefined): Promise<CliResult> {
  const rows = jsonLines(await readText(path.join(dir, "log.jsonl"))).map(logOutline);
  const page = windowOf(rows, offset, limit, 40, 100);
  return { ok: true, ...page };
}
