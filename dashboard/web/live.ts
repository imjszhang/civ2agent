import { computed, ref, shallowRef } from "vue";
import { defineStore } from "pinia";
import type { GameView, GatewayView, SessionView, RunView, Snapshot, TokenCount, Piece } from "../src/types";
import { retainActions, retainCommands, retainThoughts } from "../src/retain";
import { api, message } from "./api";
import { emptyGame, type Game } from "./model";

type Choice = { name: string; title: string };
export const useLive = defineStore("live", () => {
  const connected = ref(false),
    ready = ref(false),
    holding = ref(false),
    pending = ref(false);
  const game = shallowRef<GameView>(emptyGame());
  const session = ref<SessionView>(null),
    run = ref<RunView | null>(null),
    earlier = ref<TokenCount | null>(null);
  const gateway = ref<GatewayView>({
    lan: false,
    command: null,
    last: null,
    playing: null,
    holder: null,
    since: null,
  });
  const prompt = ref(""),
    thoughts = ref<Snapshot["thoughts"]>([]),
    actions = ref<Snapshot["actions"]>([]),
    commands = ref<Snapshot["commands"]>([]);
  const revision = ref(0),
    games = ref<Game[]>([]),
    gamesError = ref(""),
    guides = ref<Choice[]>([]),
    rules = ref<Choice[]>([{ name: "basic", title: "基本" }]),
    targets = ref<string[]>([]),
    defaultTarget = ref("");
  const running = computed(() => Boolean(gateway.value.playing));
  const busy = computed(() => Boolean(gateway.value.command || running.value || pending.value));
  const present = computed(() => Boolean(session.value || game.value.inGame || game.value.dialog || running.value));
  const model = computed(() => run.value?.target || run.value?.adapter || "Agent");
  const state = computed(() => {
    if (!connected.value) return ready.value ? "连接中断 · 重连中" : "正在连接";
    if (gateway.value.command) return "执行 " + gateway.value.command;
    if (gateway.value.stopping) return "停止中";
    if (gateway.value.playError) return gateway.value.playError;
    if (running.value || (!gateway.value.playNotice && run.value?.status === "running")) return model.value + " 托管中";
    if (game.value.dialog) return "等待应答";
    if (session.value || game.value.inGame) return "等待操作";
    return "未开局";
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
  async function play(body: Record<string, unknown>) {
    if (pending.value) throw new Error("上一条操作尚未完成");
    pending.value = true;
    try {
      const result = await api<{ holding: boolean; playing?: string; reason?: string }>("/play", body);
      ++leaseRequest;
      holding.value = result.holding;
      if (result.playing && !gateway.value.holder) void checkLease();
      return result;
    } catch (e) {
      void checkLease();
      throw e;
    } finally {
      pending.value = false;
    }
  }
  function reset(all: boolean) {
    run.value = null;
    prompt.value = "";
    thoughts.value = [];
    actions.value = [];
    if (all) {
      commands.value = [];
      earlier.value = null;
    }
  }
  function push(piece: Piece) {
    switch (piece.event) {
      case "action":
        actions.value.push(piece.data);
        retainActions(actions.value);
        break;
      case "command":
        commands.value.push(piece.data);
        retainCommands(commands.value);
        break;
      case "prompt":
        prompt.value ||= piece.data.text;
        break;
      case "thought": {
        const last = thoughts.value.at(-1);
        if (piece.data.done) {
          if (last) last.done = true;
        } else if (last && !last.done) last.text += piece.data.text;
        else thoughts.value.push(piece.data);
        retainThoughts(thoughts.value);
      }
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
      run.value = s.run;
      earlier.value = s.earlier;
      prompt.value = s.prompt;
      thoughts.value = s.thoughts;
      actions.value = s.actions;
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
      if (gateway.value.holder !== data.holder) void checkLease();
      gateway.value = data;
    });
    listen<RunView>("run", (data) => {
      run.value = data;
    });
    listen<TokenCount | null>("earlier", (data) => {
      earlier.value = data;
    });
    listen<{ scope: string }>("reset", (data) => reset(data.scope === "session"));
    listen<{ id: string }>("revision", (data) => {
      if (session.value?.id === data.id) revision.value++;
    });
    for (const event of ["action", "command", "thought", "prompt"])
      listen(event, (data) => push({ event, data } as Piece));
    void api<{ guides: Choice[] }>("/guides")
      .then((v) => {
        guides.value = v.guides || [];
      })
      .catch(() => {});
    void api<{ rules: Choice[] }>("/rules")
      .then((v) => {
        if (v.rules?.length) rules.value = v.rules;
      })
      .catch(() => {});
    void api<{ targets: string[]; default: string }>("/targets")
      .then((v) => {
        targets.value = v.targets;
        defaultTarget.value = v.default;
      })
      .catch(() => {});
    return () => stream.close();
  }
  return {
    connected,
    ready,
    busy,
    running,
    present,
    model,
    state,
    gateway,
    session,
    holding,
    pending,
    game,
    run,
    earlier,
    thoughts,
    actions,
    commands,
    prompt,
    games,
    gamesError,
    rules,
    guides,
    targets,
    defaultTarget,
    checkLease,
    play,
    revision,
    connect,
    refreshGames,
  };
});
