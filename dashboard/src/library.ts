import path from "node:path";
import { runCli } from "./cli.js";
import { sessionEnv } from "./session.js";

export const libraryOps = ["list", "read", "history", "put", "saves", "import_save", "export_save"];

export function library(
  host: {python: string; session: string; gamesDir: string},
  op: string, input: Record<string, unknown>,
) {
  const script = path.join(path.dirname(host.session), "civ2library.py");
  return runCli(host.python, script, [op], 15000, sessionEnv(host.gamesDir), JSON.stringify(input));
}
