import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { CliResult } from "./cli.js";
import { fingerprint } from "./journal.js";
import { openGame } from "./session.js";

interface Pending {
  command: string;
  source: string;
  request_id: string | null;
  id: string | null;
  instance_id: string | null;
  turn: number | null;
  digest: string;
}

const SESSION = new Map([["start_game", "session new"], ["resume_game", "session resume"], ["checkpoint", "session checkpoint"]]);

/** Corroborate the exact request on the game host. Only the verdict and identity
 * leave this function. An absent log, partial file, or ambiguous match proves nothing. */
export function corroborate(root: string, item: Pending, live: CliResult) {
  const id = item.command === "import_save" ? item.id : live.id;
  if (!id || typeof id !== "string") return;
  const found = openGame(root, id);
  if (!found.ok) return;
  try {
    const dir = found.dir;
    if (realpathSync(dir) !== join(realpathSync(root), id)) return;
    const session = JSON.parse(readFileSync(join(dir, "session.json"), "utf8"));
    if (session.id !== id) return;
    if (item.command === "import_save") {
      if (session.latest_save !== "import.SAV") return;
      const data = readFileSync(join(dir, "saves", "import.SAV")).toString("base64");
      if (fingerprint(item.source, item.command, {id, data}) === item.digest) return { id, instance_id: null };
      return;
    }
    const instance_id = live.instance_id;
    if (typeof instance_id !== "string" || session.instance_id !== instance_id || live.active !== true ||
        live.in_game !== true || live.game_pid !== session.game_pid ||
        (item.instance_id && item.instance_id !== instance_id) ||
        (item.command !== "start_game" && item.id !== id)) return;
    if (item.command === "write_notes" || item.command === "write_strategy") {
      if (session.turn_records === 2) return;
      const text = readFileSync(join(dir, "agent", item.command.slice(6) + ".md"), "utf8");
      if (fingerprint(item.source, item.command, { id, instance_id, text }) === item.digest) return { id, instance_id };
      if (item.command === "write_strategy" && item.turn === live.turn && item.turn === session.turn &&
          typeof item.turn === "number" && Number.isSafeInteger(item.turn)) {
        const tag = "T" + String(item.turn).padStart(4, "0");
        const markdown = readFileSync(join(dir, "agent", "strategy", tag + ".md"), "utf8");
        const plans = readFileSync(join(dir, "agent", "decisions", tag + ".jsonl"), "utf8")
          .trim().split("\n").map(line => JSON.parse(line)).filter(row => row.kind === "plan");
        const plan = plans.at(-1);
        if (plan?.request_id !== item.request_id || plan?.instance_id !== instance_id || plan.id !== id ||
            plan.turn !== item.turn || plan.text !== text || markdown !== text) return;
        const { steps, reason, skipped, cancelled, turn } = plan;
        if (fingerprint(item.source, item.command, { id, instance_id, text, steps, reason, skipped, cancelled, turn }) === item.digest)
          return { id, instance_id };
      }
      return;
    }
    const command = SESSION.get(item.command);
    if (!command) return;
    const rows = readFileSync(join(dir, "log.jsonl"), "utf8").trim().split("\n")
      .map(line => JSON.parse(line)).filter(row => row.request_id === item.request_id);
    if (rows.length !== 1 || rows[0].command !== command || rows[0].session_id !== id ||
        rows[0].instance_id !== instance_id) return;
    const result = rows[0].response;
    if (result.ok !== true || result.id !== id || result.instance_id !== instance_id ||
        live.turn !== result.turn || live.turn !== session.turn || (item.turn !== null && item.turn !== live.turn)) return;
    if (item.command === "checkpoint" || result.checkpoint) {
      const cp = result.checkpoint ?? result;
      if (!cp.verified || cp.latest_save !== session.latest_save || !/^[TP][0-9]{4}(-[a-f0-9]{8})?\.SAV$/.test(cp.latest_save)) return;
      const recorded = session.save_receipts?.[cp.latest_save];
      const bytes = readFileSync(join(dir, "saves", cp.latest_save));
      if (!bytes.length || recorded?.bytes !== bytes.length ||
          createHash("sha256").update(bytes).digest("hex") !== recorded.sha256) return;
    }
    return { id, instance_id };
  } catch { return; }
}
