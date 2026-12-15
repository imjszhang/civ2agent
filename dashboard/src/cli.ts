import { spawn } from "node:child_process";

export type CliResult = Record<string, unknown>;

export function lastJson(stdout: string): CliResult | null {
  const line = stdout.split(/\r?\n/u).filter(item => item.trim()).at(-1);
  if (!line) return null;
  try {
    const value = JSON.parse(line) as unknown;
    return typeof value === "object" && value !== null ? value as CliResult : null;
  } catch {
    return null;
  }
}

/** Run a civ2ctl / civ2session command. The last stdout line is its JSON result. */
export function runCli(python: string, script: string, args: string[], timeoutMs: number, env?: NodeJS.ProcessEnv, input?: string): Promise<CliResult> {
  return new Promise(resolve => {
    const child = spawn(python, [script, ...args], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"], env });
    child.stdin.on("error", () => {}); // Early CLI exit is reported below.
    child.stdin.end(input);
    let out = "";
    let err = "";
    let settled = false;
    const finish = (value: CliResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk: Buffer) => { err += chunk.toString("utf8"); });
    child.on("error", () => {
      // A failed kill does not prove that the child has stopped.
      if (!timedOut) finish({ ok: false, error: "not_connected", reason: "没有找到 Python" });
    });
    child.on("close", () => {
      if (timedOut) return finish({ ok: false, error: "timeout", reason: "网关等待超时，需核对现场" });
      const parsed = lastJson(out);
      if (parsed) finish(parsed);
      else finish({ ok: false, error: "cli_fault", reason: err.trim().slice(0, 200) || "命令没有输出" });
    });
  });
}
