import { computed, ref, shallowRef } from "vue";
import { defineStore } from "pinia";
import type { GameView, GatewayView, SessionView, CommandView, Snapshot } from "../src/types";
import { retainCommands } from "../src/retain";
import { api, bindSource, message, spectator, watchPort } from "./api";
import { emptyGame, type Game } from "./model";

export type PlayResult = {
  ok: boolean | null;
  holding?: boolean;
  reason?: string;
  error?: string;
  id?: string;
  instance_id?: string;
  turn?: number | null;
  running?: boolean;
  active?: boolean;
  status?: string;
  request_id?: string;
  effect?: "blocked" | "unchanged" | "partial" | "applied" | "unknown";
  acknowledgement?: boolean;
  requires_response?: boolean;
  recovery_required?: boolean;
};

// crypto.randomUUID is unavailable on some HTTP LAN pages.
function requestId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return "page-" + Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}

const REQUEST_KEY = "atlas.pending.request";
export type WatchSource = {
  port: number;
  slotId?: string;
  standby?: boolean;
  state: "idle" | "checking" | "connecting" | "offline" | "denied" | "live" | "busy";
  title?: string;
  turn?: number | null;
  serial?: number;
  started?: number;
  year?: number;
  civ?: string;
  cities?: number;
  units?: number;
  gold?: number;
  owner?: "desktop" | "player" | "page" | "mcp" | null;
  activity?: "recovery" | "working" | "dialog" | "stale";
  explored?: number;
  markers?: [number, number][];
  map?: string;
};
export const sourceStatus = {
  idle: "空闲", checking: "核对对局中", connecting: "连接中", offline: "离线，自动重试",
  denied: "请核对来源或凭据", live: "进行中", busy: "处理中",
};
export function sourceLabel(s: WatchSource) {
  const title = s.title || (s.slotId ? "实例 " + s.slotId : s.port === 4732 ? "正式" : "测试");
  return [s.port, title, s.turn != null ? "T" + s.turn : undefined].filter(Boolean).join(" · ");
}
const online = (s: WatchSource) => !["connecting", "offline", "denied"].includes(s.state);

export const useLive = defineStore("live", () => {
  const watchSources = ref<WatchSource[]>([]);
  const pinnedPort = ref<number>();
  const overview = ref(spectator && location.hash !== "#demo");
  let initialView = overview.value;
  const connected = ref(false),
    ready = ref(false),
    holding = ref(false),
    pending = ref(false);
  const game = shallowRef<GameView>(emptyGame());
  const session = ref<SessionView>(null);
  const gateway = ref<GatewayView>({
    lan: false,
    command: null,
    last: null,
    source: null,
    revision: 0,
    recovery_required: false,
    pending_dialog: false,
    holder: null,
    since: null,
  });
  const commands = ref<Snapshot["commands"]>([]);
  const revision = ref(0),
    games = ref<Game[]>([]),
    gamesError = ref("");
  const busy = computed(() => Boolean(gateway.value.command || pending.value));
  const present = computed(() => Boolean(session.value || game.value.inGame || game.value.dialog));
  const owner = computed(() => {
    if (!connected.value) return "连接中断，待确认";
    const { source, holder } = gateway.value;
    if (gateway.value.desktop?.phase === "foreground") return "Windows 本机";
    if (source === "mcp") return "MCP 客户端 · " + holder;
    if (source === "page") return holding.value ? "手动 · 本浏览器" : "手动 · 其他浏览器";
    return "无人持有";
  });
  const state = computed(() => {
    if (!connected.value) return ready.value ? "连接中断 · 重连中" : "正在连接";
    const { source, command } = gateway.value;
    if (command === "recover_game") return "正在核对现场";
    if (gateway.value.desktop?.phase === "foreground") return "Windows 人工操作中";
    if (gateway.value.desktop?.phase === "recheck") return "已返回 · 待核对";
    if (gateway.value.recovery_required) return "写入已暂停";
    if (command) return (source === "mcp" ? "MCP" : "手动") + " · " + command;
    if (source) return owner.value;
    if (game.value.dialog) return "等待应答";
    return present.value ? "等待操作" : "等待开局";
  });
  let gamesRequest = 0,
    leaseRequest = 0;
  async function refreshGames() {
    const ticket = ++gamesRequest;
    try {
      const result = await api<{ games: Game[] }>("/games");
      if (ticket !== gamesRequest) return;
      games.value = (result.games || [])
        .filter((g) => g?.id)
        .reverse()
        .sort((a, b) => Number(!!b.active) - Number(!!a.active));
      gamesError.value = "";
    } catch (e) {
      if (ticket === gamesRequest) gamesError.value = message(e);
    }
  }
  async function checkLease() {
    const ticket = ++leaseRequest;
    try {
      const result = await api<{ holding: boolean }>("/play");
      if (ticket === leaseRequest) holding.value = result.holding;
    } catch {
      if (ticket === leaseRequest) holding.value = false;
    }
  }
  // Keep only the operation number, never parameters or credentials. A browser
  // refresh can then check a lost reply without resubmitting the command.
  const pendingReceipt = ref(sessionStorage.getItem(REQUEST_KEY));
  function clearReceipt() {
    sessionStorage.removeItem(REQUEST_KEY);
    pendingReceipt.value = null;
  }
  async function readReceipt(): Promise<PlayResult> {
    const id = pendingReceipt.value;
    if (!id) throw new Error("没有待查操作");
    const { requested_write: row } = await api<{ requested_write: PlayResult | null }>(
      "/play?request_id=" + encodeURIComponent(id)
    );
    if (!row || row.request_id !== id) throw new Error("未查到回执，请核对现场，勿重发命令");
    if (row.status === "running") throw new Error("操作仍在执行，请稍后再查");
    if (id === pendingReceipt.value) clearReceipt();
    return row;
  }
  async function play(body: Record<string, unknown>): Promise<PlayResult> {
    if (pending.value) throw new Error("上一条操作尚未完成");
    const mutation = body.op === "act";
    if (mutation) {
      if (pendingReceipt.value) throw new Error("请先核对上一条操作的结果");
      const request_id = requestId();
      sessionStorage.setItem(REQUEST_KEY, request_id);
      pendingReceipt.value = request_id;
      body = { ...body, request_id };
    }
    pending.value = true;
    const ticket = ++leaseRequest;
    try {
      const result = await api<PlayResult>("/play", body, mutation);
      if (ticket === leaseRequest) holding.value = result.holding === true;
      else void checkLease();
      if (mutation) clearReceipt();
      return result;
    } catch (e) {
      void checkLease();
      if (mutation) return await readReceipt();
      throw e;
    } finally {
      pending.value = false;
    }
  }
  const byPort = new Map<number, number>();
  function setCatalog(sources: WatchSource[]) {
    watchSources.value = sources;
    byPort.clear();
    sources.forEach((s, i) => byPort.set(s.port, i));
  }
  function changeSource(port?: number, slotId?: string) {
    if (!bindSource(port, slotId)) return;
    ++gamesRequest;
    games.value = [];
    gamesError.value = "";
  }
  function standby(sources: WatchSource[]) {
    setCatalog(sources);
    const port = pinnedPort.value ?? watchPort.value;
    let chosen = sources.find(s => s.port === port);
    if (!pinnedPort.value && (!chosen || !online(chosen))) chosen = sources.find(online) ?? chosen;
    connected.value = !!chosen && online(chosen);
    ready.value = true;
    if (overview.value) changeSource();
    else changeSource(chosen?.port, chosen?.slotId);
    gateway.value = { lan: true, revision: 0, source: null, command: null, last: null,
      holder: null, since: null, recovery_required: false, pending_dialog: false };
    game.value = emptyGame();
    session.value = null;
    commands.value = [];
  }
  let activeStream: EventSource | undefined;
  let retiring: EventSource | undefined;
  let retirement: ReturnType<typeof setTimeout> | undefined;
  function retire() {
    clearTimeout(retirement);
    retiring?.close();
    retiring = undefined;
  }
  function watchSource(choice?: number | "all") {
    if (!spectator || (typeof choice === "number" && !byPort.has(choice))) return;
    initialView = false;
    if (overview.value ? choice === "all" : choice === pinnedPort.value) return;
    overview.value = choice === "all";
    pinnedPort.value = choice === "all" ? undefined : choice;
    standby(watchSources.value);
    connect();
  }
  function connect() {
    // Overlap only the handshake. Switching the last viewer should not tear
    // down and restart every upstream subscription. Ignore old events below.
    retire();
    retiring = activeStream;
    if (retiring) retirement = setTimeout(retire, 2000);
    const pin = pinnedPort.value;
    const path = overview.value ? "./events?overview=1" :
      spectator ? "./events?catalog=1" + (pin ? "&port=" + pin : "") : "/events";
    const stream = activeStream = new EventSource(path);
    stream.onopen = () => { if (stream === activeStream) retire(); };
    stream.onerror = () => {
      if (stream !== activeStream) return;
      retire();
      if (spectator) standby(watchSources.value.map(s => ({ port: s.port, slotId: s.slotId, state: "offline" })));
      connected.value = false;
      holding.value = false;
    };
    function listen<T>(event: string, apply: (data: T) => void) {
      stream.addEventListener(event, (e) => {
        if (stream === activeStream) apply(JSON.parse((e as MessageEvent).data));
      });
    }
    function disconnect() {
      retire();
      activeStream?.close();
      activeStream = undefined;
    }
    if (overview.value) {
      // Keep the legacy one- and two-host landing page on automatic follow.
      // Only the overview protocol may update these cards, never a board delta.
      listen<WatchSource[]>("sources", rows => {
        setCatalog(rows);
        connected.value = ready.value = true;
        if (initialView && rows.length < 3 && !rows.some(row => row.slotId)) watchSource();
        initialView = false;
      });
      listen<WatchSource>("source", row => {
        const i = byPort.get(row.port);
        if (i === undefined) return;
        const previous = watchSources.value[i];
        if (row.slotId !== previous.slotId) {
          watchSources.value[i] = { port: row.port, slotId: previous.slotId, state: "denied" };
          return;
        }
        if (row.serial && previous.serial === row.serial && row.map === undefined) row.map = previous.map;
        watchSources.value[i] = row;
      });
      return disconnect;
    }
    if (spectator) {
      listen<WatchSource[]>("sources", setCatalog);
      listen<WatchSource[]>("standby", standby);
      listen<WatchSource>("source", row => {
        const i = byPort.get(row.port);
        if (i === undefined) return;
        watchSources.value[i] = row;
        if (present.value || (pin && row.port !== pin)) return;
        if (pin || row.port === watchPort.value || (!connected.value && online(row))) {
          const chosen = pin || online(row) ? row : watchSources.value.find(online) ?? row;
          changeSource(chosen.port, chosen.slotId);
          connected.value = online(chosen);
        }
      });
    }
    listen<Snapshot & { port?: number; slotId?: string }>("snapshot", (s) => {
      if (spectator) {
        if (overview.value || !s.port || (pin && s.port !== pin)) return;
        const index = byPort.get(s.port);
        if (index === undefined || watchSources.value[index].slotId !== s.slotId) return;
        changeSource(s.port, s.slotId);
      }
      game.value = s.game;
      session.value = s.session;
      gateway.value = s.gateway;
      commands.value = s.commands;
      const reconnecting = ready.value;
      connected.value = ready.value = true;
      revision.value++;
      if (!spectator) {
        void checkLease();
        if (reconnecting) void refreshGames();
      }
    });
    listen<GameView>("game", (data) => {
      game.value = data;
    });
    listen<SessionView>("session", (data) => {
      session.value = data;
      if (!spectator) void refreshGames();
    });
    listen<GatewayView>("gateway", (data) => {
      const changed = gateway.value.revision !== data.revision;
      gateway.value = data;
      if (changed) {
        ++leaseRequest;
        holding.value = false;
        if (!spectator && data.source === "page") void checkLease();
      }
    });
    listen("reset", () => { commands.value = []; });
    listen<CommandView>("command", (command) => {
      commands.value.push(command);
      retainCommands(commands.value);
    });
    listen<{ id: string }>("revision", (data) => {
      if (session.value?.id === data.id) revision.value++;
    });
    return disconnect;
  }
  return {
    watchSources,
    overview,
    pinnedPort,
    watchSource,
    connected,
    ready,
    busy,
    present,
    owner,
    state,
    gateway,
    session,
    holding,
    pending,
    game,
    commands,
    games,
    gamesError,
    checkLease,
    play,
    readReceipt,
    pendingReceipt,
    revision,
    connect,
    refreshGames,
  };
});
