import { existsSync, lstatSync } from "node:fs";
import path from "node:path";
import { selectedSlot } from "./slot.js";

/** Persistent sessions and review bundles are distinct formats. Neither is
 * inferred from missing metadata or the absence of private files. */
type Row = Record<string, unknown>;
export type RecordMode = "managed" | "generic";

export function isGame(row: Row): row is Row & {record_mode: RecordMode; turn_records: 2} {
  return row.turn_records === 2 && row.lifecycle === 1 &&
    (row.record_mode === "managed" || row.record_mode === "generic") &&
    (!("imported" in row) || (row.imported === true && row.record_mode === "generic")) &&
    !["decisions","review_only","review_format","request","guide","rule","strategy","notes","last_run"].some(key => key in row);
}

export function isReview(row: Row) {
  return row.review_only === true && row.review_format === 2 && row.status === "paused" &&
    Object.keys(row).every(key => ["id","title","turn","year","created","identity","status","review_only","review_format"].includes(key));
}

/** Mirror civ2lib.store.load for host reads that do not invoke the CLI.
 * A header alone must never turn an old directory into a playable game. */
export function isStoredGame(dir: string, row: Row): row is Row & {record_mode: RecordMode; turn_records: 2} {
  if (!isGame(row)) return false;
  // Imported saves are unbound until resumed. Live games must belong here.
  if (("slot_id" in row || row.status === "active") && row.slot_id !== selectedSlot()?.id) return false;
  const executions = path.join(dir, "executions");
  try {
    return lstatSync(dir).isDirectory() && lstatSync(path.join(dir,"session.json")).isFile() &&
      lstatSync(executions).isDirectory() && lstatSync(path.join(executions,"head.json")).isFile() &&
      !["agent","brief.md","runs","runs.jsonl","decisions"].some(name => existsSync(path.join(dir,name)));
  } catch { return false; }
}
