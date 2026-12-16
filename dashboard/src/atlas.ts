import { readRecord } from "./record.js";
import type { CliResult } from "./cli.js";

const invalid = (reason: string) => ({ ok: false, error: "usage", reason }) as const;
const pageParts = ["turns", "index", "snapshot"];

/** Separate from MCP. The browser never asks for raw events, log lines or run files. */
export async function pageRecord(dir: string, params: URLSearchParams): Promise<CliResult> {
  const part = params.get("part") || "";
  if (!pageParts.includes(part)) return invalid("part 只能是 " + pageParts.join("、"));
  const query = { id: params.get("id") || "", part };
  const numbers: Record<string, number> = {};
  const keys = ["turn", "offset", "limit"];
  for (const key of params.keys())
    if (!["id","part",...keys].includes(key)) return invalid("不支持的参数");
  for (const key of keys) {
    const raw = params.get(key);
    if (raw === null) continue;
    if (!/^\d{1,8}$/u.test(raw)) return invalid(key + " 必须是非负整数");
    numbers[key] = Number(raw);
  }
  return readRecord(dir, { ...query, ...numbers }, true);
}
