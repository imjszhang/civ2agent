import { readFile } from "node:fs/promises";
import path from "node:path";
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

const safeTarget = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/u;

/** Project only configured names. targets.json also contains private executable and auth settings. */
export async function readTargets(script: string) {
  try {
    const config = JSON.parse(await readFile(path.join(path.dirname(script), "targets.json"), "utf8"));
    if (!config?.targets || typeof config.targets !== "object" || Array.isArray(config.targets))
      return { targets: [], default: "" };
    const targets = Object.keys(config.targets).filter((name) => safeTarget.test(name));
    return { targets, default: targets.includes(config.default) ? config.default : targets[0] || "" };
  } catch {
    return { targets: [], default: "" };
  }
}

export type Variant = { target: string; rule: string };
export async function runVariants(script: string, body: CliResult, games: number, resume: string) {
  const rows = body.variants ?? Array(games).fill(body);
  if (!Array.isArray(rows) || rows.length !== games || (resume && body.variants))
    return invalid("实验配置必须与新局数量一致");
  const variants: Variant[] = [];
  let targets: string[] | undefined;
  for (const row of rows) {
    if (!row || typeof row !== "object" || Array.isArray(row)) return invalid("每一局都需要配置");
    if (
      (row.target != null && typeof row.target !== "string") ||
      (row.rule != null && typeof row.rule !== "string")
    )
      return invalid("Agent 和法则应为登记的名称");
    const target = (row.target ?? "").trim();
    const rule = (row.rule ?? "").trim();
    if (rule && !/^[a-z0-9-]{1,40}$/u.test(rule)) return invalid("法则名字只能是注册表里的英文标识，或 none");
    if (target) {
      targets ??= (await readTargets(script)).targets;
      if (!targets.includes(target)) return invalid("请使用 runner/targets.json 中的 Agent");
    }
    variants.push({ target, rule });
  }
  return { ok: true as const, variants };
}
