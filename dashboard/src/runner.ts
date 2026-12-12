import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { lastJson } from "./cli.js";

// Only project known codes. Runner output can contain paths, credentials and agent text.
const failures = new Map([
  ["config_error", "Agent 配置或运行参数无效，请检查 targets.json"],
  ["timed_out", "Agent 运行超时"],
  ["failed", "Agent 执行失败，请查看主机上的运行记录"],
  ["no_progress", "回合没有推进或无法确认进度"],
  ["setup_failed", "开局未完成，请检查开局设置和游戏对话框"],
  ["session_error", "游戏会话操作失败"],
  ["close_failed", "游戏收尾失败"],
]);
const details = new Map([
  ["executable", "Agent 程序无法启动或版本不兼容"],
  ["login", "Agent 登录检查失败"],
  ["credential", "Agent 凭据不可用"],
  ["context", "无法读取游戏进度"],
  ["record-run", "无法写入本段运行记录"],
  ["new", "无法创建游戏局"],
  ["resume", "无法续玩这一局"],
]);

type Result = { kind: "completed" | "cancelled" | "error"; message: string };
const error = (message: string): Result => ({ kind: "error", message });
const uncertain = "未确认存盘和收尾，请检查游戏窗口与当前局状态";

export function runnerResult(stdout: string, exit: number | null): Result {
  const data = lastJson(stdout);
  if (!data || exit === null) return error(`Runner 异常退出或缺少结果，${uncertain}`);
  const { outcome, cleanup, code } = data;
  const closed = cleanup && typeof cleanup === "object" ? cleanup as Record<string, unknown> : null;
  const invalid = error(`Runner 返回的结果与退出状态不符，${uncertain}`);
  if (typeof outcome !== "string" || data.ok !== (exit === 0) || data.ok !== (outcome === "completed"))
    return invalid;

  let reason: string;
  if (outcome === "completed") reason = "已完成";
  else if (outcome === "cancelled") reason = "已取消";
  else {
    const failure = failures.get(outcome);
    if (!failure) return invalid;
    reason = (typeof code === "string" ? details.get(code) : undefined) ?? failure;
  }
  if (data.sessionError) reason += "，游戏进度或运行记录不完整";
  if (closed?.warning) reason += "，本回合未能存盘";
  if (closed?.restoreWarning) reason += "，缺少备份清单，未能确认文件恢复";
  if (closed?.status === "failed" || outcome === "close_failed") {
    if (outcome !== "close_failed") reason += "，收尾失败";
    return error(`${reason}，${uncertain}`);
  }
  if (closed?.status === "closed") {
    reason += closed.saved === true && !closed.warning ? "，已存盘并收尾" : "，已收尾";
  } else if (closed?.status !== "skipped" || data.ok) return invalid;
  if (closed.warning || closed.restoreWarning || data.sessionError) return error(`${reason}，已停止后续安排`);
  if (outcome === "completed" || outcome === "cancelled") return { kind: outcome, message: reason };
  return error(reason);
}

function forceStop(child: ChildProcess) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") {
    const taskkill = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
    const kill = spawn(taskkill, ["/PID", String(child.pid), "/T", "/F"], {
      windowsHide: true, stdio: "ignore", timeout: 10_000,
    });
    kill.on("error", () => child.kill("SIGKILL"));
    kill.on("exit", code => { if (code !== 0) child.kill("SIGKILL"); });
  } else child.kill("SIGKILL");
}

/** One batch holds the lease until its last child closes, including during cancellation. */
export class RunnerManager {
  playing = "";
  playError = "";
  playNotice = "";
  stopping = false;
  shuttingDown = false;
  private cancel?: () => void;
  private done = Promise.resolve();

  // Allow a pending Python new/resume/close to finish its 15-minute deadline.
  constructor(private readonly stopMs = 30_000, private readonly sessionMs = 16 * 60_000) {}

  get busy(): boolean { return Boolean(this.playing); }

  stop() {
    if (!this.busy || this.stopping) return;
    this.stopping = true;
    this.playing = "停止中，等待当前操作和游戏收尾";
    this.cancel?.();
  }

  shutdown() {
    this.shuttingDown = true;
    this.stop();
    return this.done;
  }

  start(commands: string[][], env: NodeJS.ProcessEnv, turns: number, publish: () => void, release: () => void) {
    if (this.busy || this.shuttingDown) throw new Error("Runner 不可用");
    this.playError = this.playNotice = "";
    this.done = (async () => {
      try {
        for (const [index, args] of commands.entries()) {
          if (this.stopping) break;
          const label = `第 ${index + 1}/${commands.length} 局`;
          this.playing = `正在玩${label}，每局 ${turns} 回合`;
          publish();
          const result = await this.runOnce(args, env);
          if (result.kind === "error") {
            this.playError = `${label}${result.message}`;
            break;
          }
          if (result.kind === "cancelled" || this.stopping || index + 1 === commands.length) {
            this.playNotice = `${label}${result.message}`;
            if (result.kind === "completed" && index + 1 < commands.length) this.playNotice += "，已取消后续安排";
            break;
          }
        }
      } catch {
        this.playError = "无法启动 Runner，请检查游戏主机上的运行配置";
      } finally {
        this.playing = "";
        this.stopping = false;
        release();
        publish();
      }
    })();
  }

  private runOnce(args: string[], env: NodeJS.ProcessEnv): Promise<Result> {
    return new Promise(resolve => {
      const child = spawn(process.execPath, args, { windowsHide: true, env, stdio: ["ignore", "pipe", "ignore", "ipc"] });
      let phase: "starting" | "ready" | "opening" | "opened" | "closing" = "starting";
      let forced = false, failed = false;
      let timer: NodeJS.Timeout | undefined;
      const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          forced = true;
          this.playing = "停止超时，正在强制结束 Runner";
          forceStop(child);
        }, phase === "opening" || phase === "closing" ? this.sessionMs : this.stopMs);
      };
      function send(type: "start" | "stop") {
        if (child.connected) child.send({ type }, err => { if (err) failed = true; });
      }
      this.cancel = () => {
        if (phase !== "starting") send("stop");
        arm();
      };
      child.on("message", message => {
        if (!message || typeof message !== "object" || !("type" in message)) return;
        if (message.type === "ready" && phase === "starting") {
          phase = "ready";
          send(this.stopping ? "stop" : "start");
          return;
        }
        if (message.type === "opening" && phase === "ready") phase = "opening";
        else if (message.type === "opened" && phase === "opening") phase = "opened";
        else if (message.type === "closing" && phase !== "closing") phase = "closing";
        else return;
        if (this.stopping) arm();
      });
      let stdout = "", overflow = false;
      child.stdout!.setEncoding("utf8").on("data", (text: string) => {
        if (stdout.length + text.length > 16 * 1024 * 1024) overflow = true;
        if (!overflow) stdout += text;
      });
      child.on("error", () => { failed = true; });
      child.once("close", code => {
        clearTimeout(timer);
        this.cancel = undefined;
        if (forced) resolve(error(`停止超时，已强制结束 Runner，${uncertain}`));
        else if (failed || overflow) resolve(error(`Runner 通信异常，${uncertain}`));
        else resolve(runnerResult(stdout, code));
      });
    });
  }
}
