import { computed, ref, shallowRef, watch } from "vue";
import { defineStore } from "pinia";
import type { GameView } from "../src/types";
import { boardRow, changes, emptyGame, position, uniqueNamed, type Book, type Point, type Row } from "./model";
import { loadBook, loadFrame, loadStrategy, message } from "./api";
import { useLive } from "./live";
import { plannedSites, parseStrategy, strategyTurn } from "./strategy";
import { demoBook, demoFrame, demoStrategy } from "./demo";

export type Page = "map" | "games" | "assets" | "rules" | "lab";
export type Panel = "journal" | "cities" | "tile" | "goals" | "checks" | "run" | "source" | "recap";
export type Mode = "demo" | "live" | "record";
export type Source = { mode: Mode; id: string };

export function lastSeen(id: string) {
  if (!id) return;
  try {
    const n = localStorage.getItem("atlas.turn." + id);
    if (n !== null && /^\d+$/u.test(n)) return Number(n);
  } catch {
    /* storage is optional */
  }
}

export const useAtlas = defineStore("atlas", () => {
  const live = useLive();
  const ruleDrafts = new Map<string, { base: string; text: string }>();
  const page = ref<Page>("map"),
    panel = ref<Panel>("journal"),
    source = ref<Source>({ mode: "live", id: "" });
  const book = shallowRef<Book>(),
    error = ref(""),
    loading = ref(false),
    pending = ref(false);
  const selected = ref<number>(),
    pinned = ref<number>(),
    comparing = ref(false),
    beforeVisit = ref<number>();
  const scrubbing = ref(false),
    focus = ref(false),
    controls = ref(false),
    follow = ref(false),
    chosen = ref<Point>(),
    target = ref<Point>();
  const notice = ref(""),
    film = ref(false),
    ruleSource = ref<Source>(source.value);
  const demo = computed(() => source.value.mode === "demo");
  const atLive = computed(() => source.value.mode === "live");
  const now = computed(() =>
    atLive.value &&
    (!source.value.id || source.value.id === live.session?.id) &&
    live.game.inGame &&
    live.game.turn != null
      ? live.game
      : null
  );
  const history = computed(() => source.value.mode === "record" || selected.value != null);
  const rows = computed(() => {
    const saved = book.value?.rows || [];
    if (!now.value) return saved;
    const current = boardRow(now.value);
    return [...saved.filter((row) => row.turn < current.turn), current];
  });
  const latest = computed(() => rows.value.at(-1)?.turn);
  const turn = computed(() => selected.value ?? latest.value);
  const index = computed(() => rows.value.findIndex((r) => r.turn === turn.value));
  const current = computed(() => !history.value && now.value != null);
  const previous = computed(() => {
    const t = turn.value;
    if (t == null) return;
    if (pinned.value != null && pinned.value < t) return pinned.value;
    const frames = book.value?.frames || [];
    const earlier = frames.filter((n) => n < t);
    // Old games keep only sparse maps. Default to the preceding full keyframe.
    return earlier.filter((n) => n % 10 === 0).at(-1) ?? earlier.at(-1) ?? rows.value[index.value - 1]?.turn;
  });

  type Chapter = { board?: GameView; text: string; turn: number; warning?: string };
  const main = shallowRef<Chapter>(),
    base = shallowRef<Chapter>();
  const shown = computed(() => (comparing.value ? previous.value : turn.value));
  const chapter = computed(() => (comparing.value ? base.value : main.value));
  const comparison = computed(() => (base.value?.turn === previous.value ? base.value?.board : undefined));
  const board = computed(() => {
    if (!comparing.value && current.value) return now.value!;
    return chapter.value?.turn === shown.value ? (chapter.value?.board ?? emptyGame()) : emptyGame();
  });
  const row = computed<Row>(() => {
    if (board.value.turn != null && board.value.turn === shown.value)
      return { ...rows.value.find((r) => r.turn === shown.value), ...boardRow(board.value) };
    return rows.value.find((r) => r.turn === shown.value) || { turn: shown.value ?? 0 };
  });
  const baseRow = computed(() =>
    base.value?.turn === previous.value && base.value?.board && base.value.board.turn === previous.value
      ? boardRow(base.value.board)
      : rows.value.find((r) => r.turn === previous.value)
  );
  const deltas = computed(() => changes(comparing.value ? undefined : baseRow.value, row.value));
  const strategy = computed(() =>
    parseStrategy(chapter.value?.turn === shown.value ? (chapter.value?.text ?? "") : "")
  );
  const priorStrategy = computed(() =>
    parseStrategy(base.value?.turn === previous.value ? base.value?.text || "" : "")
  );
  const markers = computed(() =>
    board.value.turn === shown.value ? plannedSites(strategy.value, board.value) : []
  );
  const featured = computed(() => {
    const boardNow = board.value;
    if (chosen.value) return chosen.value;
    const fresh = deltas.value.find((c) => c.kind === "cityAdded");
    return position(uniqueNamed(boardNow.cities, fresh?.city)) ?? markers.value[0];
  });
  const recap = computed(() => {
    if (beforeVisit.value == null || latest.value == null || latest.value <= beforeVisit.value) return [];
    const saved = rows.value.filter((row) => row.turn >= beforeVisit.value!);
    if (saved[0]?.turn !== beforeVisit.value) return [];
    return saved.slice(1).flatMap((r, i) => changes(saved[i], r).map((c) => ({ ...c, turn: r.turn })));
  });
  function markRead() {
    beforeVisit.value = undefined;
    if (latest.value == null || !source.value.id) return;
    try {
      localStorage.setItem("atlas.turn." + source.value.id, String(latest.value));
    } catch {
      /* private mode */
    }
  }
  function remember() {
    if (!history.value && page.value === "map" && current.value && !comparing.value) markRead();
  }
  // Browsers may fire both pagehide and visibilitychange on the same departure,
  // even if a tab was already in the background when its page got discarded.
  let away = document.hidden;
  function leave() {
    if (!away) remember();
    away = true;
  }
  function visibility() {
    if (document.hidden) return leave();
    away = false;
    if (source.value.id && page.value === "map") {
      beforeVisit.value = lastSeen(source.value.id);
      if (atLive.value) live.revision++;
    }
  }
  let noticeTimer: ReturnType<typeof setTimeout>;
  function toast(text: string) {
    clearTimeout(noticeTimer);
    notice.value = text;
    noticeTimer = setTimeout(() => {
      notice.value = "";
    }, 4500);
  }
  function selectPanel(next: Panel) {
    panel.value = next;
    focus.value = false;
    if (next !== "tile" && next !== "goals") chosen.value = undefined;
  }
  function locate(point: Partial<Point>, move = true, detail = true) {
    const p = position(point);
    if (!p) return;
    chosen.value = p;
    if (move) target.value = { ...p };
    if (detail) selectPanel("tile");
  }
  const requestedSite = ref<string>();
  watch(
    [requestedSite, board, pending],
    ([name, view, waiting]) => {
      if (!name || waiting || comparing.value) return;
      const city = view.turn === shown.value && uniqueNamed(view.cities, name);
      requestedSite.value = undefined;
      if (city && position(city)) locate(city);
      else selectPanel("cities");
    },
    { flush: "post" }
  );

  function go(t?: number, city?: string) {
    film.value = false;
    requestedSite.value = city;
    selected.value = t === latest.value ? undefined : t;
    comparing.value = false;
    chosen.value = undefined;
    panel.value = "journal";
    if (t != null && latest.value === t && !history.value && !document.hidden) remember();
  }
  function comparePlan(t?: number) {
    if (t == null || latest.value == null || t >= latest.value) return;
    pinned.value = t;
    go();
    selectPanel("goals");
  }
  function navigate(next: Page) {
    if (!document.hidden) remember();
    page.value = next;
    controls.value = focus.value = film.value = comparing.value = false;
    if (next === "assets" || next === "games" || next === "lab") void live.refreshGames();
  }
  function rules(s?: Source) {
    ruleSource.value =
      s ||
      (page.value === "map" && (demo.value || history.value)
        ? { mode: demo.value ? "demo" : "record", id: source.value.id }
        : live.session
          ? { mode: "live", id: live.session.id }
          : source.value);
    navigate("rules");
  }

  let ticket = 0,
    fetchTicket = 0;
  const frameCache = new Map<number, Promise<GameView>>();
  async function refresh() {
    const stamp = ++ticket;
    const revision = live.revision;
    const { mode, id } = source.value;
    loading.value = !book.value;
    error.value = "";
    try {
      const result = mode === "demo" ? demoBook() : id ? await loadBook(id, book.value) : undefined;
      if (stamp !== ticket) return;
      book.value = result;
    } catch (e) {
      if (stamp === ticket) error.value = message(e);
    } finally {
      if (stamp === ticket) {
        loading.value = false;
        // The session and its first revision can arrive together. Finish loading
        // the book before checking for updates so unchanged pages can be reused.
        if (revision !== live.revision && id && id === live.session?.id && page.value === "map") void refresh();
      }
    }
  }
  async function open(mode: Mode, id = "", t?: number) {
    navigate("map");
    ++fetchTicket;
    source.value = { mode, id };
    book.value = main.value = base.value = undefined;
    frameCache.clear();
    pinned.value = undefined;
    beforeVisit.value = lastSeen(id);
    follow.value = false;
    go(t);
    await refresh();
  }
  function watchLive() {
    void open("live", live.session?.id);
  }
  async function chapterAt(t: number, liveNow = false): Promise<Chapter> {
    if (demo.value) return { turn: t, board: demoFrame(t), text: demoStrategy(t) };
    const b = book.value;
    if (!b) return { turn: t, text: "" };
    const frame = b.frames.filter((n) => n <= t).at(-1);
    let pendingFrame: Promise<GameView> | undefined;
    if (!liveNow && frame != null) {
      pendingFrame = frameCache.get(frame);
      if (!pendingFrame) {
        pendingFrame = loadFrame(b.index.id, frame);
        frameCache.set(frame, pendingFrame);
        if (frameCache.size > 8) frameCache.delete(frameCache.keys().next().value!);
      }
    }
    let warning = "";
    const [board, raw] = await Promise.all([
      pendingFrame?.catch((e) => {
        if (frame != null && frameCache.get(frame) === pendingFrame) frameCache.delete(frame);
        warning = message(e);
        return undefined;
      }),
      loadStrategy(b, t).catch((e) => {
        warning = message(e);
        return "";
      }),
    ]);
    const text = liveNow && b.current && strategyTurn(b.current) === t ? b.current : raw;
    return { turn: t, board, text, warning };
  }
  watch([book, turn, previous, current, scrubbing], async () => {
    const stamp = ++fetchTicket;
    if (turn.value == null) {
      main.value = base.value = undefined;
      pending.value = false;
      return;
    }
    pending.value = true;
    if (scrubbing.value && !demo.value) {
      // A long drag should not request maps for every turn crossed.
      await new Promise((resolve) => setTimeout(resolve, 90));
      if (stamp !== fetchTicket) return;
    }
    const [a, b] = await Promise.all([
      chapterAt(turn.value, current.value),
      previous.value == null ? undefined : chapterAt(previous.value),
    ]);
    if (stamp !== fetchTicket) return;
    main.value = a;
    base.value = b;
    pending.value = false;
  });
  watch(
    () => live.revision,
    () => {
      if (!loading.value && page.value === "map" && source.value.id && source.value.id === live.session?.id)
        void refresh();
    }
  );
  watch(
    () => live.session?.id ?? "",
    (id) => {
      const last = source.value.id;
      if (!atLive.value || page.value !== "map" || id === last) return;
      // Stay on the game being reviewed. Live viewers follow the next session.
      if (last && (history.value || film.value)) {
        source.value = { mode: "record", id: last };
        void refresh();
      } else watchLive();
    }
  );
  watch(
    () => live.game,
    (game, prev) => {
      if (!current.value || page.value !== "map" || !prev.inGame || comparing.value) return;
      if (!game.fresh || !prev.fresh || game.instance_id !== prev.instance_id) return;
      const fresh = game.cities.find((c) => !prev.cities.some((p) => p.name === c.name));
      if (fresh) toast("城市名册新增 " + fresh.name);
      else if (game.civ?.techs && prev.civ?.techs && game.civ.techs.length > prev.civ.techs.length)
        toast("第 " + game.turn + " 回合 · 掌握新科技");
      const unit = game.units.find((u) => u.index === game.activeUnit);
      if (
        follow.value &&
        (fresh ||
          (unit &&
            (prev.activeUnit !== game.activeUnit ||
              !prev.units.some((u) => u.index === unit.index && u.x === unit.x && u.y === unit.y))))
      )
        target.value = position(fresh || unit);
    }
  );

  return {
    page,
    panel,
    source,
    ruleSource,
    ruleDrafts,
    history,
    atLive,
    demo,
    book,
    rows,
    latest,
    turn,
    index,
    previous,
    pinned,
    chapter,
    comparison,
    strategy,
    priorStrategy,
    board,
    current,
    shown,
    row,
    baseRow,
    deltas,
    markers,
    featured,
    pending,
    loading,
    error,
    comparing,
    beforeVisit,
    recap,
    notice,
    scrubbing,
    focus,
    follow,
    controls,
    chosen,
    target,
    film,
    navigate,
    rules,
    locate,
    selectPanel,
    refresh,
    open,
    watchLive,
    go,
    comparePlan,
    toast,
    leave,
    visibility,
    remember,
    markRead,
    chapterAt,
  };
});
