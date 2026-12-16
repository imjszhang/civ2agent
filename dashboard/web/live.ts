import { computed, ref, shallowRef } from "vue";
import { defineStore } from "pinia";
import type { GameView, GatewayView, SessionView, CommandView, Snapshot } from "../src/types";
import { retainCommands } from "../src/retain";
import { api, message } from "./api";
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
export const useLive = defineStore("live", () => {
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
  function connect() {
    const stream = new EventSource("/events");
    stream.onerror = () => {
      connected.value = false;
      holding.value = false;
    };
    function listen<T>(event: string, apply: (data: T) => void) {
      stream.addEventListener(event, (e) => apply(JSON.parse((e as MessageEvent).data)));
    }
    listen<Snapshot>("snapshot", (s) => {
      game.value = s.game;
      session.value = s.session;
      gateway.value = s.gateway;
      commands.value = s.commands;
      const reconnecting = ready.value;
      connected.value = ready.value = true;
      revision.value++;
      void checkLease();
      if (reconnecting) void refreshGames();
    });
    listen<GameView>("game", (data) => {
      game.value = data;
    });
    listen<SessionView>("session", (data) => {
      session.value = data;
      void refreshGames();
    });
    listen<GatewayView>("gateway", (data) => {
      const changed = gateway.value.revision !== data.revision;
      gateway.value = data;
      if (changed) {
        ++leaseRequest;
        holding.value = false;
        if (data.source === "page") void checkLease();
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
    return () => stream.close();
  }
  return {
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
