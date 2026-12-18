import { visibleBoard, visibleDialog } from "./visible.js";
import { pipeRequest } from "./pipe.js";
import type { CityBrief, CivBrief, DialogBrief, DiplomacyBrief, ForeignCityBrief, ForeignUnitBrief, GameView, TileBrief, UnitBrief } from "./types.js";

/** The protocol this page speaks. The DLL's kProtocolVersion must match. */
export const GAME_PROTOCOL = 6;

const TILES_MS = 5000;
export const VIEW_DEADLINE_MS = 2000;

export const EMPTY: GameView = {
  fresh: false, running: null, process_id: null, dialog_id: null, id: null, instance_id: null,
  connected: false, busy: false, reason: "管道未连接，进程状态待确认", inGame: false, turn: null, year: null,
  civ: null, cities: [], units: [], foreignUnits: [], foreignCities: [], tiles: [],
  diplomacy: [], dialog: null, cityWindow: null, taxWindow: null,
  activeUnit: null, moveUnit: null, notice: null,
};

/** tilesAt is when the map was last fetched. protocol is null until the first hello. */
export type ReadCursor = { tilesAt: number; protocol: number | null; sight?: string };

// All locations that contribute to the native sight test. Losing a unit or
// leaving the player's turn must invalidate live terrain within the same turn.
function sight(body: Record<string, unknown>): string {
  const positions = (list: unknown) => asList<CityBrief | UnitBrief>(list).map(o => [o?.x, o?.y]);
  return JSON.stringify([body.human, body.human_turn, positions(body.cities), positions(body.units)]);
}

/** dllLease is true when the game holds one, false when it does not, null when this read did not say. */
export type ReadResult = { view: GameView; cursor: ReadCursor; settled: boolean; dllLease: boolean | null };

function asList<T>(value: unknown): T[] {
  return Array.isArray(value) ? value as T[] : [];
}

function asObject<T>(value: unknown): T | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as T : null;
}

function leaseHeld(body: Record<string, unknown> | null): boolean | null {
  if (!body || !("lease" in body)) return null;
  return body.lease !== null && typeof body.lease === "object";
}

function held(previous: GameView | null, reason: string, cursor: ReadCursor): ReadResult {
  if (previous?.connected) return { view: { ...previous, connected: false, busy: true, fresh: false, running: null, reason }, cursor, settled: false, dllLease: null };
  return { view: { ...EMPTY, busy: true, reason }, cursor, settled: true, dllLease: null };
}

function fromBody(body: Record<string, unknown>, tiles: TileBrief[], busy: boolean, reason: string): GameView {
  // The main menu has no board and therefore no player_view marker.
  body = body.in_game === true ? visibleBoard(body) : {
    game_pid: body.game_pid, dialog_id: body.dialog_id, dialog: visibleDialog(body.dialog)
  };
  return {
    human: typeof body.human === "number" ? body.human : undefined,
    fresh: !busy, running: true, process_id: typeof body.game_pid === "number" ? body.game_pid : null,
    dialog_id: typeof body.dialog_id === "string" ? body.dialog_id : null,
    connected: true, busy, reason, inGame: body.in_game === true,
    turn: typeof body.turn === "number" ? body.turn : null,
    year: typeof body.year === "number" ? body.year : null,
    civ: asObject<CivBrief>(body.civ),
    cities: asList<CityBrief>(body.cities),
    units: asList<UnitBrief>(body.units),
    foreignUnits: asList<ForeignUnitBrief>(body.foreign_units),
    foreignCities: asList<ForeignCityBrief>(body.foreign_cities),
    tiles,
    diplomacy: asList<DiplomacyBrief>(body.diplomacy),
    dialog: asObject<DialogBrief>(body.dialog),
    cityWindow: asObject<GameView["cityWindow"]>(body.city_window),
    taxWindow: asObject<GameView["taxWindow"]>(body.tax_window),
    activeUnit: typeof body.active_unit === "number" ? body.active_unit : null,
    moveUnit: typeof body.move_unit === "number" ? body.move_unit : null,
    notice: asObject<GameView["notice"]>(body.notice),
  };
}

/**
 * One read-only look at the game, over the pipe, without starting Python.
 * Refresh the map on changes to sight, turn or match, after writes,
 * or after five seconds. A failed read
 * keeps the previous picture and sets busy. settled is false when a requested
 * map did not arrive, so the caller retries.
 */
export async function readGame(
  pipe: string,
  previous: GameView | null,
  cursor: ReadCursor,
  afterWrite: boolean,
  now = Date.now(),
  manual = false,
): Promise<ReadResult> {
  const ask = (payload: Record<string, unknown>, timeoutMs: number, connectMs = VIEW_DEADLINE_MS) =>
    pipeRequest(payload, { path: pipe, timeoutMs, connectMs });

  // Even an absent pipe requires a session check before the view deadline.
  const snap = await ask({ op: "snapshot", tiles: false }, 12000, VIEW_DEADLINE_MS - 500);
  if (!snap.ok && snap.absent) return { view: { ...EMPTY }, cursor, settled: true, dllLease: null };
  if (!snap.ok) return held(previous, snap.reason, cursor);

  const processChanged = previous && (snap.response.game_pid ?? null) !== (previous.process_id ?? null);
  let next = processChanged ? { protocol: null, tilesAt: 0 } : cursor;
  let protocolReason = next.protocol !== null && next.protocol !== GAME_PROTOCOL
    ? `协议是 ${next.protocol}，观察页要的是 ${GAME_PROTOCOL}` : "";
  let helloBody: Record<string, unknown> | null = null;
  const hello = async (): Promise<Record<string, unknown> | null> => {
    if (helloBody) return helloBody;
    const reply = await ask({ op: "hello" }, 4000);
    if (!reply.ok || reply.response.ok !== true || typeof reply.response.protocol !== "number") return null;
    helloBody = reply.response;
    if (helloBody.protocol === GAME_PROTOCOL && helloBody.background !== true) {
      protocolReason = manual && helloBody.desktop_paused === true ? "Windows 人工操作中" : "游戏桌面隔离待确认";
      next = { ...next, protocol: null };
    } else if (next.protocol === null && typeof helloBody.protocol === "number") {
      next = { ...next, protocol: helloBody.protocol };
      if (helloBody.protocol !== GAME_PROTOCOL) {
        protocolReason = `协议是 ${helloBody.protocol}，观察页要的是 ${GAME_PROTOCOL}`;
      }
    }
    return helloBody;
  };
  if (next.protocol === null && !(await hello())) protocolReason = "游戏协议待确认";

  const body = snap.response;
  if (body.in_game === true && body.ok === true && body.player_view !== 1) {
    return {view:{...EMPTY,busy:true,reason:"游戏端缺少玩家视角保护"},cursor:{tilesAt:0,protocol:null},settled:false,dllLease:null};
  }
  if (body.ok !== true) {
    const status = await hello();
    if (!status) return held(previous, protocolReason || String(body.reason ?? "局面暂时读不到"), next);
    return {
      view: {
        ...EMPTY, connected: true, busy: true, running: true,
        process_id: typeof status.game_pid === "number" ? status.game_pid : null, inGame: status.in_game === true,
        reason: protocolReason || String(body.reason ?? status.reason ?? "局面暂时读不到"),
        cityWindow: asObject<GameView["cityWindow"]>(status.city_window),
        taxWindow: asObject<GameView["taxWindow"]>(status.tax_window),
      },
      cursor: next,
      settled: true,
      dllLease: leaseHeld(status),
    };
  }

  const checkDesktop = (row: Record<string, unknown>) => {
    if (row.background !== false && row.desktop_paused !== true) return;
    protocolReason = row.desktop_paused === true ? (manual ? "Windows 人工操作中" : "桌面交还待核验") : "游戏桌面隔离待确认";
    next = { ...next, protocol: null };
  };
  checkDesktop(body);
  const inGame = body.in_game === true;
  const turn = typeof body.turn === "number" ? body.turn : null;
  const changed = processChanged || !previous?.connected || previous.human !== body.human ||
    previous.turn !== turn || previous.inGame !== inGame || next.sight !== sight(body);
  const stale = now - next.tilesAt >= TILES_MS;
  let tiles: TileBrief[] = inGame && !changed ? (previous?.tiles ?? []) : [];
  let settled = !inGame;
  if (inGame && (changed || stale || afterWrite || next.tilesAt === 0)) {
    const full = await ask({ op: "snapshot", tiles: true, omit_reports: true }, 12000);
    if (!full.ok || full.response.ok !== true || (full.response.in_game === true && !Array.isArray(full.response.tiles))) {
      const reason = protocolReason || (full.ok ? String(full.response.reason ?? "地图暂时读不到") : full.reason);
      return { view: fromBody(body, tiles, true, reason), cursor: next, settled: false, dllLease: leaseHeld(body) };
    }
    // The turn may have advanced between the two snapshots. Use the whole
    // response from a single instant, never the first body with the second map.
    if ((body.game_pid ?? null) !== (full.response.game_pid ?? null)) {
      return { view: { ...EMPTY, busy: true, reason: "游戏进程已切换，正在重新核对" },
        cursor: { tilesAt: 0, protocol: null }, settled: false, dllLease: null };
    }
    const complete = full.response;
    checkDesktop(complete);
    if (complete.in_game === true && complete.player_view !== 1)
      return {view:{...EMPTY,busy:true,reason:"游戏端缺少玩家视角保护"},cursor:{tilesAt:0,protocol:null},settled:false,dllLease:null};
    tiles = complete.in_game === true ? asList<TileBrief>(visibleBoard(complete).tiles) : [];
    next = { ...next, tilesAt: now, sight: sight(complete) };
    return { view: fromBody(complete, tiles, protocolReason !== "", protocolReason),
      cursor: next, settled: true, dllLease: leaseHeld(complete) };
  } else if (inGame) {
    settled = true;
  }

  return { view: fromBody(body, tiles, protocolReason !== "", protocolReason), cursor: next, settled, dllLease: leaseHeld(body) };
}
