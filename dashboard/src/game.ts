import { pipeRequest } from "./pipe.js";
import type { CityBrief, CivBrief, DialogBrief, DiplomacyBrief, ForeignCityBrief, ForeignUnitBrief, GameView, TileBrief, UnitBrief } from "./types.js";

/** The protocol this page speaks. The DLL's kProtocolVersion must match. */
export const GAME_PROTOCOL = 4;

const TILES_MS = 5000;

const EMPTY: GameView = {
  connected: false, busy: false, reason: "游戏没有开", inGame: false, turn: null, year: null,
  civ: null, cities: [], units: [], foreignUnits: [], foreignCities: [], tiles: [],
  diplomacy: [], dialog: null, cityWindow: null, taxWindow: null,
  activeUnit: null, moveUnit: null, notice: null,
};

/** tilesAt is when the map was last fetched. protocol is null until the first hello. */
export type ReadCursor = { tilesAt: number; protocol: number | null };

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
  if (previous?.connected) return { view: { ...previous, busy: true, reason }, cursor, settled: false, dllLease: null };
  return { view: { ...EMPTY, reason }, cursor, settled: true, dllLease: null };
}

function fromBody(body: Record<string, unknown>, tiles: TileBrief[], busy: boolean, reason: string): GameView {
  return {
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
 * The map is fetched again only when the turn or the match changes, a write
 * just finished, or the last map is older than five seconds. A failed read
 * keeps the previous picture and sets busy. settled is false when a requested
 * map did not arrive, so the caller retries.
 */
export async function readGame(
  pipe: string,
  previous: GameView | null,
  cursor: ReadCursor,
  afterWrite: boolean,
  now = Date.now(),
): Promise<ReadResult> {
  const ask = (payload: Record<string, unknown>, timeoutMs: number) =>
    pipeRequest(payload, { path: pipe, timeoutMs, connectMs: 2000 });

  const snap = await ask({ op: "snapshot", tiles: false }, 12000);
  if (!snap.ok && snap.absent) return { view: { ...EMPTY }, cursor, settled: true, dllLease: null };
  if (!snap.ok) return held(previous, snap.reason, cursor);

  let next = cursor;
  let protocolReason = "";
  let helloBody: Record<string, unknown> | null = null;
  const hello = async (): Promise<Record<string, unknown> | null> => {
    if (helloBody) return helloBody;
    const reply = await ask({ op: "hello" }, 4000);
    if (!reply.ok) return null;
    helloBody = reply.response;
    if (next.protocol === null && typeof helloBody.protocol === "number") {
      next = { ...next, protocol: helloBody.protocol };
      if (helloBody.protocol !== GAME_PROTOCOL) {
        protocolReason = `协议是 ${helloBody.protocol}，观察页要的是 ${GAME_PROTOCOL}`;
      }
    }
    return helloBody;
  };
  if (next.protocol === null) await hello();

  const body = snap.response;
  if (body.ok !== true) {
    const status = await hello();
    if (!status) return held(previous, protocolReason || String(body.reason ?? "局面暂时读不到"), next);
    return {
      view: {
        ...EMPTY, connected: true, busy: true, inGame: status.in_game === true,
        reason: protocolReason || String(body.reason ?? status.reason ?? "局面暂时读不到"),
        cityWindow: asObject<GameView["cityWindow"]>(status.city_window),
        taxWindow: asObject<GameView["taxWindow"]>(status.tax_window),
      },
      cursor: next,
      settled: true,
      dllLease: leaseHeld(status),
    };
  }

  const inGame = body.in_game === true;
  const turn = typeof body.turn === "number" ? body.turn : null;
  const changed = !previous || previous.turn !== turn || previous.inGame !== inGame;
  const stale = now - next.tilesAt >= TILES_MS;
  let tiles: TileBrief[] = inGame ? (previous?.tiles ?? []) : [];
  let settled = !inGame;
  if (inGame && (changed || stale || afterWrite || next.tilesAt === 0)) {
    const full = await ask({ op: "snapshot", tiles: true }, 12000);
    if (!full.ok || full.response.ok !== true) {
      const reason = protocolReason || (full.ok ? String(full.response.reason ?? "地图暂时读不到") : full.reason);
      return { view: fromBody(body, tiles, true, reason), cursor: next, settled: false, dllLease: leaseHeld(body) };
    }
    tiles = asList<TileBrief>(full.response.tiles);
    next = { ...next, tilesAt: now };
    settled = true;
  } else if (inGame) {
    settled = true;
  }

  return { view: fromBody(body, tiles, protocolReason !== "", protocolReason), cursor: next, settled, dllLease: leaseHeld(body) };
}
