import { runCli, type CliResult } from "./cli.js";
import { callArgs } from "./play.js";
import { runSession, sessionEnv } from "./session.js";

type Options = { python: string; session: string; ctl: string; gamesDir: string };

function record(value: unknown): CliResult {
  return value && typeof value === "object" && !Array.isArray(value) ? value as CliResult : {};
}

const wrongGame = { ok: false, error: "wrong_game", reason: "当前对局或回合与预期不符，请重新核对" };
const unavailable = { ok: false, error: "not_connected", reason: "无法核实游戏现场，请稍后再核对" };

/** Run under the write lock. No cached snapshot, event drain, replay, or lease in the response. */
export async function inspectGame(options: Options, id: unknown, turn: unknown, lastWrite: CliResult | null): Promise<CliResult> {
  if (typeof id !== "string" || (turn !== undefined && !Number.isSafeInteger(turn)))
    return { ok: false, error: "usage", reason: "需要 id 和可选的整数 turn" };
  const { python, session, gamesDir, ctl } = options;
  const status = await runSession(python, session, gamesDir, ["status", "--recovery"], 10_000);
  const empty = {
    ok: true, id, active: false, running: false, in_game: false, turn: null, year: null,
    state: null, dialog: null, last_write: lastWrite, recovery_required: false,
  };
  if (status.ok !== true) return status.error === "wrong_game" ? wrongGame : unavailable;
  const active = record(status.session);
  const game = record(status.game);
  const exited = game.running === false && game.in_game === false && game.process_exited === true;
  if (status.active === false && status.session === null) {
    if (!exited) return unavailable;
    return id === "" && turn === undefined ? empty : wrongGame;
  }
  if (!id || status.active !== true || active.id !== id) return wrongGame;
  if (game.running === false) {
    // After any command the game can exit, leaving its lock and backups for close_game.
    if (!exited || turn !== undefined) return unavailable;
    return { ...empty, active: true };
  }
  if (game.running !== true || typeof game.in_game !== "boolean") return unavailable;
  const read = (name: string, args: CliResult) =>
    runCli(python, ctl, callArgs(name, args, 2), 8000, sessionEnv(gamesDir));
  if (!game.in_game) {
    if (turn !== undefined) return wrongGame;
    const popup = await read("dialog", {});
    if (popup.ok !== true) return unavailable;
    return { ...empty, active: true, running: true, dialog: popup.dialog ?? null };
  }

  const live = await read("state", { only: "civ,cities,units,dialog,city_window,tax_window" });
  if (live.ok !== true || live.in_game !== true || !Number.isSafeInteger(live.turn) ||
      !live.civ || !Array.isArray(live.cities) || !Array.isArray(live.units)) return unavailable;
  // Mirror civ2session's check_same_game. The title changes with the government.
  const want = record(active.identity);
  const civ = record(live.civ);
  const who = { civ: civ.name, leader: civ.leader, human: live.human, difficulty: live.difficulty };
  if (Object.entries(who).some(([key, value]) => want[key] != null && want[key] !== value)
    || (typeof active.turn === "number" && Number(live.turn) < active.turn)
    || (turn !== undefined && live.turn !== turn)) return wrongGame;
  const { year, human, difficulty, active_unit, move_unit, cities, units, dialog, city_window, tax_window } = live;
  const state = { ok: true, in_game: true, turn: live.turn, year, human, difficulty, active_unit, move_unit,
    civ, cities, units, dialog, city_window, tax_window };
  return { ...empty, active: true, running: true, in_game: true, turn: live.turn, year, state, dialog: dialog ?? null };
}
