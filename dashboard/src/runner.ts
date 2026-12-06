import { spawn, type ChildProcess } from "node:child_process";

/** One civ2-play process at a time, and the line the page shows while it runs. */
export class RunnerManager {
  playing = "";
  private runToken = 0;
  private runner: ChildProcess | null = null;

  get busy(): boolean { return this.runner !== null; }

  stop() {
    this.runToken += 1;
    const child = this.runner;
    this.runner = null;
    this.playing = "";
    if (child?.pid && process.platform === "win32") {
      spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    } else child?.kill();
  }

  /** The token captured when a stretch starts. A later stop makes it stale. */
  token(): number { return this.runToken; }

  runOnce(args: string[], env: NodeJS.ProcessEnv, token: number): Promise<number> {
    return new Promise(resolve => {
      if (token !== this.runToken) { resolve(1); return; }
      const child = spawn(process.execPath, args, { windowsHide: true, env, stdio: "ignore" });
      this.runner = child;
      const finish = (code: number) => {
        if (this.runner === child) this.runner = null;
        resolve(code);
      };
      child.on("error", () => finish(1));
      child.on("close", code => finish(code ?? 1));
    });
  }
}
