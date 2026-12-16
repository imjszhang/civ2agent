import type { CommandView } from "./types.js";

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export function projectLog(value: unknown): CommandView | null {
  const row = record(value);
  if (!row || typeof row.command !== "string" || typeof row.time !== "string") return null;
  const response = record(row.response) ?? {};
  return {
    time: row.time,
    command: row.command,
    ok: response.ok === true,
    error: typeof response.error === "string" ? response.error : "",
    reason: typeof response.reason === "string" ? response.reason : "",
  };
}
