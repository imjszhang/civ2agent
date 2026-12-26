import { createServer, type ServerResponse } from "node:http";
import { rm } from "node:fs/promises";
import { lstatSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadDotenv } from "../../dotenv.mjs";
import type { CliResult } from "./cli.js";
import { readActive } from "./follow.js";
import { EMPTY } from "./game.js";
import { createGameFollower } from "./follow-game.js";
import { createSessionFollower } from "./follow-session.js";
import { Desktop } from "./desktop.js";
import { desktopHost, type DesktopHost } from "./desktop-host.js";
import { Gate } from "./gate.js";
import { DEFAULT_PIPE, pipeRequest, managedPipe } from "./pipe.js";
import { ownSlot, privateProfileReady, selectedSlot, SLOT_PROFILE } from "./slot.js";
import { listenLines } from "./lan.js";
import { createLeaseSync } from "./lease-sync.js";
import { bearerOk, bindAllowed, createMcpHandler, type McpDeps } from "./mcp.js";
import { sendJson } from "./http.js";
import { loadPlayTools } from "./play.js";
import { createRouter } from "./routes.js";
import { independentSession } from "./recovery.js";
import type { GameView, GatewayView, Snapshot } from "./types.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DASHBOARD = path.dirname(HERE);
const AGENT = path.dirname(DASHBOARD);

export type DashboardOptions = {
  host: string;
  port: number;
  token: string;
  python: string;
  ctl: string;
  session: string;
  gamesDir: string;
  webDir: string;
  idleMs: number;
  /** Named pipe of the injected DLL. Tests pass a pipe that is not the game. */
  pipe?: string;
  /** Local companion only. No HTTP option can enable this. */
  desktop?: string | DesktopHost;
  /** For isolated fixtures with no injected DLL. Never set by optionsFromEnv. */
  skipLeaseSync?: boolean;
  /** Supplied only by a supervised, dedicated slot worker. */
  pool?: { poolId: string; slotId: string; blocked: () => string | null };
};

export type RunningDashboard = {
  port: number;
  url: string;
  close: () => Promise<void>;
  requestShutdown: () => Promise<boolean>;
};

function sleep(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export async function startDashboard(options: DashboardOptions): Promise<RunningDashboard> {
  const slot = selectedSlot();
  const pool = options.pool;
  if (pool && (!slot || pool.slotId !== slot.id || !/^[a-f0-9]{12}$/.test(pool.poolId) ||
      options.port === 4733 || options.port < 1024 || !/^[a-f0-9]{64}$/.test(options.token)))
    throw Error("受管实例与登记配置不符");
  if (slot) {
    if (!Number.isInteger(options.port) || options.port <= 0 || options.port > 65535 || options.port === 4732) {
      throw Error("实例需要显式指定独立的 DASHBOARD_PORT，保留默认端口 4732");
    }
    if (!options.token) throw Error("实例需要单独设置 DASHBOARD_TOKEN");
    options = { ...options, gamesDir: slot.gamesDir, desktop: undefined, skipLeaseSync: false };
  }
  if (options.token !== options.token.trim()) throw Error("DASHBOARD_TOKEN 不能带首尾空格");
  if (!bindAllowed(options.host, options.token)) {
    throw new Error("监听局域网地址时必须设置 DASHBOARD_TOKEN");
  }
  const playTools = await loadPlayTools(options.python, options.ctl, options.gamesDir, slot?.id);
  if (pool && !playTools.length) throw Error("受管实例未提供可用工具，拒绝加入实例池");
  if (playTools.length === 0) console.error("没有读到 civ2ctl 工具表，代打工具未注册");
  // The lifecycle constructor can reconcile the on-disk registry. Claim
  // exclusive ownership before constructing the gate, not after listening.
  const release = slot && await ownSlot(slot.gamesDir);
  try {
    return await startOwned(options, slot, playTools, release);
  } catch (error) {
    await release?.();
    throw error;
  }
}

async function startOwned(options: DashboardOptions, slot: ReturnType<typeof selectedSlot>,
    playTools: McpDeps["playTools"], release?: () => Promise<void>): Promise<RunningDashboard> {
  const pool = options.pool;
  const lan = options.host !== "127.0.0.1" && options.host !== "::1" && options.host !== "localhost";
  const marker = (name: string) => !!lstatSync(path.join(options.gamesDir, name), { throwIfNoEntry: false });
  if (!slot) await rm(path.join(options.gamesDir, ".lease"), { force: true });
  else if (marker(".lease")) throw Error("仍有实例操作权文件，请先核实原网关");

  const pipePath = slot ? managedPipe(slot, options.python) : options.pipe ?? DEFAULT_PIPE;
  let stopped = false;
  let gate!: Gate;
  const lease = createLeaseSync(pipePath, options.idleMs, () => gate, () => stopped);
  gate = new Gate(options.idleMs, Date.now, lease.pushLease,
    options.skipLeaseSync ? async () => true : lease.confirm, options.gamesDir);
  const snapshot: Snapshot = {
    game: { ...EMPTY, state_version: 0 }, session: null, gateway: { lan, ...gate.view() },
    commands: [],
  };
  const clients = new Set<ServerResponse>();

  function send(res: ServerResponse, event: string, data: unknown) {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  function broadcast(event: string, data: unknown) {
    for (const client of clients) send(client, event, data);
  }

  function publish() {
    const next: GatewayView = { lan, ...gate.view() };
    if (JSON.stringify(next) === JSON.stringify(snapshot.gateway)) return;
    snapshot.gateway = next;
    broadcast("gateway", next);
  }

  let stateVersion = 0;
  function showGame(next: GameView) {
    const view = { ...next, state_version: stateVersion };
    if (JSON.stringify(view) === JSON.stringify(snapshot.game)) return;
    view.state_version = ++stateVersion;
    snapshot.game = view;
    broadcast("game", view);
  }

  const game = createGameFollower(pipePath, snapshot, gate, showGame, lease, async () => {
    const lock = await readActive(options.gamesDir);
    const session = snapshot.session;
    return !stopped && lock?.id === session?.id && lock?.instance_id === session?.instance_id
      && lock?.dir === session?.dir;
  });
  const followSession = createSessionFollower(options.gamesDir, snapshot, broadcast, game.reset);

  function markWrite(command?: string, result?: CliResult) {
    if (command && result?.ok === true && result.unlocked === true &&
        (command === "close_game" || command === "recover_exited")) {
      // Publish the confirmed exit as the first new board, before the session reset.
      if (pool && result.exited === true && result.restored === true && result.active === false) lease.confirmedExit();
      followSession.reset(() => game.markWrite(command, result));
    } else if (command) {
      if (result?.ok === true && (command === "start_game" || command === "resume_game")) followSession.reset();
      game.markWrite(command, result);
    }
    publish();
  }

  // The trusted player performs a final independent status read after the
  // revocation reply. Allow it to finish even if the operator is draining.
  let allowShutdownAt = 0;
  const poolBlock = pool && ((statusOnly = false) => {
    const reason = pool.blocked();
    if (reason) return reason;
    if (!privateProfileReady(options.gamesDir, pool.slotId)) return "profile_unavailable";
    // A running game routinely has a pending write. It is busy throughout.
    if (statusOnly && marker(".active")) return "busy";
    // A missing .active alone cannot attest to a clean exit after a crash.
    // Apply the same check to status, the grant and the actual launch.
    try {
      if (readdirSync(options.gamesDir).some(name => /^\.(?:checkpoint|turn)-.*\.pending$/i.test(name)))
        return "recovery_required";
    } catch { return "recovery_required"; }
    return null;
  });
  const deps: McpDeps = {
    poolBlock,
    onRevoked: pool ? () => { allowShutdownAt = performance.now() + 60_000; } : undefined,
    python: options.python,
    ctl: options.ctl,
    session: options.session,
    gamesDir: options.gamesDir,
    gate,
    playTools,
    readSnapshot: () => snapshot.game,
    readPlayerStatus: (pid, lease) => pipeRequest({
      op: "player_status", expected_pid: pid, lease, timeout_ms: 1000,
    }, { path: pipePath, connectMs: 500, timeoutMs: 2000 }),
    readMenu: async () => {
      const result = await pipeRequest({ op: "menu" }, { path: pipePath });
      return result.ok ? result.response : { ok: false };
    },
    onActivity: markWrite,
  };
  const mcp = createMcpHandler(deps, options.token);
  const host = typeof options.desktop === "string" ? desktopHost(options, options.pipe ?? DEFAULT_PIPE, options.desktop) : options.desktop;
  const desktop = new Desktop(gate, options.gamesDir, host, () => {
    game.markWrite("desktop");
    publish();
  }, lease.syncLease);
  publish();
  const route = createRouter({
    slotId: slot?.id,
    desktop,
    options, playTools, gate, mcp, snapshot, clients, send, publish, markWrite,
  });
  let requests = 0;
  const server = createServer((req, res) => {
    if (stopped) { res.writeHead(503).end(); return; }
    if (pool && req.url === "/pool/status") {
      res.setHeader("Cache-Control", "no-store");
      if (req.method !== "GET" || !bearerOk(req.headers.authorization, options.token)) {
        res.writeHead(403).end(); return;
      }
      try {
        const reason = poolBlock!(true) ?? (gate.view().recovery_required ? "recovery_required" :
          marker(".active") || marker(".lease") || !gate.idleForRestart(gate.epoch()) || !mcp.idleForRestart()
            ? "busy" : null);
        sendJson(res, 200, { ok: true, poolId: pool.poolId, slotId: pool.slotId, profile: SLOT_PROFILE,
          available: !reason, ...(reason && {reason}) });
      } catch { res.writeHead(503).end(); }
      return;
    }
    requests++;
    void route(req, res).finally(() => { requests--; });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, () => resolve());
  });
  const address = server.address();
  const bound = typeof address === "object" && address ? address.port : options.port;
  const pageHost = options.host === "0.0.0.0" || options.host === "::" ? "127.0.0.1" : options.host;

  void (async function loops() {
    let lastGame = -Infinity;
    while (!stopped) {
      const now = performance.now();
      let delay = 400;
      try {
        publish();
        await followSession();
        // Empty pool lanes have no board. Only the lifecycle launch can
        // activate one. Don't spawn observers just to prove idle repeatedly.
        const empty = pool && !snapshot.session && !snapshot.game.connected && !marker(".active");
        if (empty && !clients.size && !gate.activity()) delay = 2000;
        const interval = slot && !clients.size ? 4000 : 1000;
        if (!stopped && !empty && (game.refreshDue() || now - lastGame >= interval)) {
          lastGame = now;
          await game.followGame();
        }
      } catch (cause) {
        showGame({ ...snapshot.game, fresh: false, running: null, busy: true, reason: cause instanceof Error ? cause.message : "观察中断" });
      }
      await sleep(delay);
    }
  })();

  const dashboard: RunningDashboard = {
    port: bound,
    url: `http://${pageHost}:${bound}`,
    async requestShutdown() {
      const epoch = gate.epoch();
      const idle = () => !stopped && !requests && (!pool ||
        (performance.now() >= allowShutdownAt && !marker(".active") && !marker(".lease"))) &&
        gate.idleForRestart(epoch) && mcp.idleForRestart();
      if (!idle() || !await independentSession(options) || !idle()) return false;
      await dashboard.close();
      return true;
    },
    async close() {
      stopped = true;
      desktop.close();
      const held = gate.leaseId();
      if (held) lease.queueRelease(held);
      if (lease.hasPending()) await lease.syncLease().catch(() => undefined);
      if (typeof pipePath !== "string") pipePath.close();
      for (const client of clients) client.end();
      clients.clear();
      await mcp.close();
      await new Promise<void>(resolve => {
        server.close(() => resolve());
        // EventSource clients can start reconnecting during teardown.
        server.closeAllConnections();
      });
      await release?.();
    },
  };
  return dashboard;
}

function optionsFromEnv(): DashboardOptions {
  return {
    host: process.env.DASHBOARD_HOST || "127.0.0.1",
    port: Number(process.env.DASHBOARD_PORT || 4732),
    token: process.env.DASHBOARD_TOKEN || "",
    python: process.env.CIV2AGENT_PYTHON || (process.platform === "win32" ? "python" : "python3"),
    ctl: path.join(AGENT, "cli", "civ2ctl.py"),
    session: path.join(AGENT, "cli", "civ2session.py"),
    gamesDir: process.env.CIV2AGENT_GAMES_DIR || path.join(dataHome(), "games"),
    webDir: path.join(DASHBOARD, "dist"),
    desktop: process.platform === "win32" && process.env.CIV2AGENT_DESKTOP === "1"
      ? path.join(AGENT, "build", "bin", "civ2agent-desktop.exe") : undefined,
    idleMs: Number(process.env.GATE_LEASE_IDLE_MS || 600_000),
  };
}

function invokedDirectly(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  const invoked = path.resolve(entry);
  const self = fileURLToPath(import.meta.url);
  return process.platform === "win32" ? invoked.toLowerCase() === self.toLowerCase() : invoked === self;
}

function dataHome() {
  return path.resolve(process.env.CIV2AGENT_HOME || path.join(homedir(), ".civ2agent"));
}

if (invokedDirectly()) {
  if (process.env.CIV2AGENT_SLOT_DIR === undefined) {
    loadDotenv(path.join(AGENT, ".env"));
    loadDotenv(path.join(dataHome(), ".env"));
  }
  const options = optionsFromEnv();
  startDashboard(options).then(running => {
    for (const line of listenLines(options.host, running.port)) console.log(line);
    let closing = false;
    const shutdown = async () => {
      if (closing) return;
      closing = true;
      try {
        if (await running.requestShutdown()) return;
      } catch { /* an unavailable lock or failed check must keep the gateway alive */ }
      console.error("尚未确认游戏进程独立、授权已收回且无在途请求，网关保留运行");
      closing = false;
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  }).catch(error => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}

export type { CommandView, SessionView } from "./types.js";
