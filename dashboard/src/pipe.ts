import net from "node:net";

/** The pipe the injected DLL serves. One instance, so each call connects and leaves. */
export const DEFAULT_PIPE = "\\\\.\\pipe\\civ2agent-v6-player1-reports2";

export type PipeResponse = { ok: true; response: Record<string, unknown> };
export type PipeFailure = {
  ok: false;
  error: "not_connected" | "busy" | "timeout" | "cli_fault";
  reason: string;
  /** The pipe name did not exist for the whole connect window. Process state remains unknown. */
  absent?: true;
};
export type PipeResult = PipeResponse | PipeFailure;

export type PipeRequestOptions = {
  path?: string;
  /** How long to wait for the pipe to accept the connection. */
  connectMs?: number;
  /** How long to wait for one JSON line, including the connect. */
  timeoutMs?: number;
};

const RETRY_MS = 100;

/**
 * One request, one connection. The DLL accepts a single client, so holding
 * the socket would block civ2ctl. The DLL closes its one pipe instance before
 * creating the next, so ENOENT between two clients is retried until connectMs;
 * an absent pipe alone cannot establish that the game exited. Other connect
 * failures are treated as busy.
 */
export function pipeRequest(payload: Record<string, unknown>, options: PipeRequestOptions = {}): Promise<PipeResult> {
  const path = options.path ?? DEFAULT_PIPE;
  const connectMs = options.connectMs ?? 2000;
  const timeoutMs = options.timeoutMs ?? 8000;
  const started = Date.now();
  const canRetry = () => Date.now() - started + RETRY_MS < connectMs;
  return new Promise(resolve => {
    let settled = false;
    let opened = false;
    let buf = "";
    let socket = new net.Socket();
    let retryTimer: NodeJS.Timeout | undefined;
    let missing = false;
    const absent: PipeFailure = { ok: false, error: "not_connected", reason: "未检测到游戏管道", absent: true };
    const finish = (result: PipeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(connectTimer);
      clearTimeout(timer);
      clearTimeout(retryTimer);
      socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => finish({
      ok: false,
      error: opened ? "timeout" : "busy",
      reason: opened ? "管道没有在时限内回答" : "管道正被占用",
    }), timeoutMs);
    const connectTimer = setTimeout(() => {
      if (!opened) finish(missing ? absent : { ok: false, error: "busy", reason: "管道正被占用" });
    }, connectMs);
    const take = () => {
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      const line = buf.slice(0, nl).replace(/\r$/, "");
      try {
        const parsed: unknown = JSON.parse(line);
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          finish({ ok: false, error: "cli_fault", reason: "游戏返回的不是 JSON" });
          return;
        }
        const response = parsed as Record<string, unknown>;
        delete response.id;
        finish({ ok: true, response });
      } catch {
        finish({ ok: false, error: "cli_fault", reason: "游戏返回的不是 JSON" });
      }
    };
    const connect = () => {
      missing = false;
      socket.setEncoding("utf8");
      socket.on("connect", () => {
        opened = true;
        clearTimeout(connectTimer);
        socket.write(`${JSON.stringify(payload)}\n`);
      });
      socket.on("data", (chunk: string) => {
        buf += chunk;
        take();
      });
      socket.on("error", (err: NodeJS.ErrnoException) => {
        if (opened || err.code !== "ENOENT") {
          finish({ ok: false, error: "busy", reason: "管道正被占用" });
          return;
        }
        missing = true;
        if (!canRetry()) {
          finish(absent);
          return;
        }
        retryTimer = setTimeout(() => {
          if (settled) return;
          // A delayed timer can run in the same tick as the deadline. Do not
          // clear the last ENOENT for a connection that has no time to finish.
          if (!canRetry()) return finish(absent);
          socket.destroy();
          socket = new net.Socket();
          connect();
        }, RETRY_MS);
      });
      socket.on("close", () => {
        if (settled || missing) return;
        finish(opened
          ? { ok: false, error: "not_connected", reason: "游戏没有响应就断开了连接" }
          : { ok: false, error: "busy", reason: "管道正被占用" });
      });
      socket.connect(path);
    };
    connect();
  });
}
