import { createServer, type ServerResponse } from "node:http";
import { rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadDotenv } from "../../dotenv.mjs";
import type { CliResult } from "./cli.js";
import { createGameFollower } from "./follow-game.js";
import { createSessionFollower } from "./follow-session.js";
import { Gate } from "./gate.js";
import { DEFAULT_PIPE } from "./pipe.js";
import { listenLines } from "./lan.js";
import { createLeaseSync } from "./lease-sync.js";
import { bindAllowed, createMcpHandler, type McpDeps } from "./mcp.js";
import { loadPlayTools } from "./play.js";
import { createRouter } from "./routes.js";
import { RunnerManager } from "./runner.js";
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
  /** civ2-play.mjs. Tests pass a short script so a run does not start the game. */
  runner?: string;
  /** Named pipe of the injected DLL. Tests pass a pipe that is not the game. */
  pipe?: string;
};

export type RunningDashboard = {
  port: number;
  url: string;
  close: () => Promise<void>;
};

const emptyGame = (): GameView => ({
  connected: false, busy: false, reason: "还没有读到游戏", inGame: false, turn: null, year: null,
  civ: null, cities: [], units: [], foreignUnits: [], foreignCities: [], tiles: [],
  diplomacy: [], dialog: null, cityWindow: null, taxWindow: null,
  activeUnit: null, moveUnit: null, notice: null,
});

function sleep(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export async function startDashboard(options: DashboardOptions): Promise<RunningDashboard> {
  if (!bindAllowed(options.host, options.token)) {
    throw new Error("监听局域网地址时必须设置 DASHBOARD_TOKEN");
  }
  const lan = options.host !== "127.0.0.1" && options.host !== "::1" && options.host !== "localhost";
  const playTools = await loadPlayTools(options.python, options.ctl, options.gamesDir);
  if (playTools.length === 0) console.error("没有读到 civ2ctl 工具表，代打工具未注册");
  await rm(path.join(options.gamesDir, ".lease"), { force: true });

  const pipePath = options.pipe ?? DEFAULT_PIPE;
  let stopped = false;
  let gate!: Gate;
  const lease = createLeaseSync(pipePath, options.idleMs, () => gate, () => stopped);
  gate = new Gate(options.idleMs, Date.now, lease.pushLease);
  const snapshot: Snapshot = {
    game: emptyGame(), session: null, gateway: { lan, holder: null, command: null, since: null, last: null, playing: null },
    run: null, earlier: null, prompt: "", thoughts: [], actions: [], commands: [],
  };
  const clients = new Set<ServerResponse>();
  const runs = new RunnerManager();

  function send(res: ServerResponse, event: string, data: unknown) {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  function broadcast(event: string, data: unknown) {
    for (const client of clients) send(client, event, data);
  }

  function publish() {
    const view = gate.view();
    const next: GatewayView = {
      lan, ...view, playing: runs.playing || null, stopping: runs.stopping,
      playError: runs.playError || null, playNotice: runs.playNotice || null,
    };
    if (JSON.stringify(next) === JSON.stringify(snapshot.gateway)) return;
    snapshot.gateway = next;
    broadcast("gateway", next);
  }

  function showGame(next: GameView) {
    if (JSON.stringify(next) === JSON.stringify(snapshot.game)) return;
    snapshot.game = next;
    broadcast("game", next);
  }

  const game = createGameFollower(pipePath, snapshot, gate, showGame, lease);
  const followSession = createSessionFollower(options.gamesDir, snapshot, broadcast, () => {
    // Different games can report the same turn. Never reuse another game's tiles.
    game.markWrite();
    showGame(emptyGame());
  });

  function markWrite() {
    game.markWrite();
    publish();
  }

  function gameDown(): boolean {
    return !snapshot.game.connected && !runs.busy && !runs.playing;
  }

  function claimClient(client: string): CliResult {
    if (gate.holderName() !== client.trim() && gameDown()) gate.releaseIdle();
    return gate.claim(client);
  }

  const deps: McpDeps = {
    python: options.python,
    ctl: options.ctl,
    session: options.session,
    gamesDir: options.gamesDir,
    gate,
    playTools,
    readSnapshot: () => snapshot.game,
    onActivity: markWrite,
    gameDown,
  };
  const mcp = createMcpHandler(deps, options.token);
  const route = createRouter({
    options, playTools, gate, mcp, snapshot, clients, send, publish, claimClient, runs,
    runnerScript: options.runner ?? path.join(AGENT, "runner", "civ2-play.mjs"),
    markWrite,
  });
  const server = createServer((req, res) => {
    if (runs.shuttingDown) { res.writeHead(503).end(); return; }
    void route(req, res);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, () => resolve());
  });
  const address = server.address();
  const bound = typeof address === "object" && address ? address.port : options.port;
  const pageHost = options.host === "0.0.0.0" || options.host === "::" ? "127.0.0.1" : options.host;

  void (async function loops() {
    let lastGame = 0;
    while (!stopped) {
      const now = Date.now();
      try {
        publish();
        await followSession();
        if (now - lastGame >= 1000) { lastGame = now; await game.followGame(); }
      } catch (cause) {
        showGame({ ...snapshot.game, busy: true, reason: cause instanceof Error ? cause.message : "观察中断" });
      }
      await sleep(400);
    }
  })();

  return {
    port: bound,
    url: `http://${pageHost}:${bound}`,
    async close() {
      const drained = runs.shutdown();
      publish();
      await drained;
      stopped = true;
      const held = gate.leaseId();
      if (held) lease.queueRelease(held);
      if (lease.hasPending()) await lease.syncLease().catch(() => undefined);
      for (const client of clients) client.end();
      clients.clear();
      await mcp.close();
      await new Promise<void>(resolve => {
        server.close(() => resolve());
        // EventSource clients can start reconnecting during teardown.
        server.closeAllConnections();
      });
    },
  };
}

function optionsFromEnv(): DashboardOptions {
  return {
    host: process.env.DASHBOARD_HOST || "127.0.0.1",
    port: Number(process.env.DASHBOARD_PORT || 4732),
    token: process.env.DASHBOARD_TOKEN || "",
    python: process.env.CIV2AGENT_PYTHON || (process.platform === "win32" ? "python" : "python3"),
    ctl: path.join(AGENT, "cli", "civ2ctl.py"),
    session: path.join(AGENT, "cli", "civ2session.py"),
    gamesDir: process.env.CIV2AGENT_GAMES_DIR || path.join(AGENT, "games"),
    webDir: path.join(DASHBOARD, "dist"),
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

if (invokedDirectly()) {
  loadDotenv(path.join(AGENT, ".env"));
  const options = optionsFromEnv();
  startDashboard(options).then(running => {
    for (const line of listenLines(options.host, running.port)) console.log(line);
    let closing = false;
    const shutdown = () => {
      if (closing) return;
      closing = true;
      void running.close().catch(() => { process.exitCode = 1; });
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  }).catch(error => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}

export type { CommandView, RunView, SessionView, ThoughtView } from "./types.js";
