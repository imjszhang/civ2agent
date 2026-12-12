import { readRecord } from "./record.js";
import type { CliResult } from "./cli.js";

const invalid = (reason: string) => ({ ok: false, error: "usage", reason }) as const;
const pageParts = ["rule", "notes", "turns", "strategy", "index", "snapshot", "brief"];

/** Separate from MCP. The browser never asks for raw events, log lines or run files. */
export async function pageRecord(dir: string, params: URLSearchParams): Promise<CliResult> {
  const part = params.get("part") || "";
  if (!pageParts.includes(part)) return invalid("part 只能是 " + pageParts.join("、"));
  const query = { id: params.get("id") || "", part };
  const numbers: Record<string, number> = {};
  for (const key of ["turn", "version", "offset", "limit"]) {
    const raw = params.get(key);
    if (raw === null) continue;
    if (!/^\d{1,8}$/u.test(raw)) return invalid(key + " 必须是非负整数");
    numbers[key] = Number(raw);
  }
  return readRecord(dir, { ...query, ...numbers }, true);
}
