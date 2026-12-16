import { open, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { isStoredGame } from "./format.js";
import type { CommandView, SessionView } from "./types.js";
import { projectLog } from "./project.js";

export type Tail = { path: string | null; offset: number; rest: string };

export function freshTail(): Tail {
  return { path: null, offset: 0, rest: "" };
}

/** Read bytes appended since the last call. A replaced file starts over. */
export async function readAppended(tail: Tail): Promise<string[]> {
  if (!tail.path) return [];
  let size: number;
  try { size = (await stat(tail.path)).size; } catch { return []; }
  if (size < tail.offset) { tail.offset = 0; tail.rest = ""; }
  if (size === tail.offset) return [];
  const handle = await open(tail.path, "r");
  try {
    const buf = Buffer.alloc(size - tail.offset);
    await handle.read(buf, 0, buf.length, tail.offset);
    tail.offset = size;
    const parts = (tail.rest + buf.toString("utf8")).split(/\r?\n/u);
    tail.rest = parts.pop() ?? "";
    return parts.filter(line => line.trim());
  } finally {
    await handle.close();
  }
}

export async function readActive(gamesDir: string): Promise<{ id: string; dir: string; since: string; instance_id?: string } | null> {
  try {
    const value = JSON.parse(await readFile(path.join(gamesDir, ".active"), "utf8")) as unknown;
    if (typeof value !== "object" || value === null) return null;
    const row = value as Record<string, unknown>;
    if (typeof row.dir !== "string" || typeof row.id !== "string") return null;
    if (path.basename(row.dir) !== row.id || path.relative(gamesDir, row.dir) !== row.id) return null;
    return { id: row.id, dir: row.dir, instance_id: typeof row.instance_id === "string" ? row.instance_id : undefined, since: typeof row.since === "string" ? row.since : "" };
  } catch {
    return null;
  }
}

export async function readSession(dir: string, lock: { id: string; since: string; instance_id?: string }): Promise<SessionView> {
  let title = lock.id, status = "", instance_id: string | undefined, game_pid: number | undefined;
  try {
    const value = JSON.parse(await readFile(path.join(dir, "session.json"), "utf8")) as Record<string, unknown>;
    if (!isStoredGame(dir, value) || value.id !== lock.id) return null;
    if (lock.instance_id && /^[a-f0-9]{32}$/.test(lock.instance_id) && value.instance_id === lock.instance_id) {
      instance_id = lock.instance_id;
      if (typeof value.game_pid === "number" && Number.isSafeInteger(value.game_pid) && value.game_pid > 0) game_pid = value.game_pid;
    }
    if (typeof value.title === "string") title = value.title;
    if (typeof value.status === "string") status = value.status;
    return { turn_records: 2, record_mode: value.record_mode, id: lock.id, dir, since: lock.since,
      title, status, instance_id, game_pid };
  } catch { return null; }
}

export function commandFromLog(line: string): CommandView | null {
  try { return projectLog(JSON.parse(line)); } catch { return null; }
}
