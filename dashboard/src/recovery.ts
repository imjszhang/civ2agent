import { lstatSync } from "node:fs";
import path from "node:path";
import { runCli, type CliResult } from "./cli.js";
import { readActive } from "./follow.js";
import { callArgs } from "./play.js";
import { runSession, sessionEnv } from "./session.js";

type Options = { python: string; session: string; ctl: string; gamesDir: string };

function record(value: unknown): CliResult {
  return value && typeof value === "object" && !Array.isArray(value) ? value as CliResult : {};
}

const wrongGame = { ok: false, error: "wrong_game", reason: "当前对局或回合与预期不符，请重新核对" };
const unavailable = { ok: false, error: "not_connected", reason: "无法核实游戏现场，请稍后再核对" };

/** The lock can be malformed, or the pipe can be down while the game is
 * still running. Neither proves the game will survive a terminal restart. */
export async function independentSession({ gamesDir, session, python }: Options) {
  const file = lstatSync(path.join(gamesDir, ".active"), {throwIfNoEntry:false});
  if (!file) return true;
  if (!file.isFile()) return false;
  const lock = await readActive(gamesDir);
  if (!lock?.instance_id || path.resolve(lock.dir)!==path.resolve(gamesDir,lock.id)) return false;
  const live = await runSession(python, session, gamesDir, ["status","--recovery"], 10_000);
  const row = record(live.session), game = record(live.game);
  return live.ok===true && live.active===true && row.id===lock.id && row.instance_id===lock.instance_id &&
    row.status==="active" && Number.isSafeInteger(row.game_pid) && Number(row.game_pid)>0 &&
    game.running===true && game.in_game===true && game.game_pid===row.game_pid && game.process_independent===true;
}

/** Run under the write lock. No cached snapshot, event drain, replay, or lease in the response. */
export async function inspectGame(options: Options, id: unknown, turn: unknown, lastWrite: CliResult | null, instanceId?: unknown): Promise<CliResult> {
  if (typeof id !== "string" || (turn !== undefined && !Number.isSafeInteger(turn)))
    return { ok: false, error: "usage", reason: "需要 id 和可选的整数 turn" };
  const { python, session, gamesDir, ctl } = options;
  const inspect = () => runSession(python, session, gamesDir, ["status", "--recovery"], 10_000);
  const status = await inspect();
  const empty = {
    ok: true, id, instance_id: null, game_pid: null, dialog_id: null, active: false, running: false, in_game: false, turn: null, year: null,
    state: null, dialog: null, last_write: lastWrite, recovery_required: false,
  };
  if (status.ok !== true) return status.error === "wrong_game" ? wrongGame : unavailable;
  const active = record(status.session);
  const game = record(status.game);
  const exited = game.running === false && game.in_game === false && game.process_exited === true;
  if (status.active === false && status.session === null) {
    if (!exited) return unavailable;
    return id === "" && turn === undefined && instanceId === undefined ? empty : wrongGame;
  }
  if (!id || status.active !== true || active.id !== id || typeof instanceId !== "string" ||
      !/^[0-9a-f]{32}$/.test(instanceId) || active.instance_id !== instanceId) return wrongGame;
  if (game.running === false) {
    // The exited process can leave a lock and backups for recover_exited.
    if (!exited || turn !== undefined) return unavailable;
    return { ...empty, instance_id: instanceId, active: true };
  }
  if (game.running !== true || typeof game.in_game !== "boolean") return unavailable;
  if (!Number.isSafeInteger(active.game_pid) || Number(active.game_pid) < 1) return unavailable;
  const identified = { ...empty, instance_id: instanceId, game_pid: active.game_pid, active: true, running: true };
  const read = (name: string, args: CliResult) =>
    runCli(python, ctl, callArgs(name, args, 2), 8000, sessionEnv(gamesDir));
  // A direct CLI session can change the active lock while the pipe read is pending.
  // Do not use the old response to clear another instance's pending operation.
  const confirm = async (value: CliResult) => {
    const latest = await inspect();
    if (latest.ok !== true) return latest.error === "wrong_game" ? wrongGame : unavailable;
    const current = record(latest.session), process = record(latest.game);
    return latest.active === true && current.id === id && current.instance_id === instanceId &&
      current.game_pid === active.game_pid && process.running === true && process.in_game === game.in_game
      ? value : wrongGame;
  };
  if (!game.in_game) {
    if (turn !== undefined) return wrongGame;
    const popup = await read("dialog", {});
    if (popup.ok !== true) return unavailable;
    if (popup.game_pid !== active.game_pid || popup.in_game !== false) return wrongGame;
    return confirm({ ...identified, dialog: popup.dialog ?? null, dialog_id: popup.dialog_id ?? null });
  }

  const live = await read("state", { only: "civ,cities,units,dialog,city_window,tax_window" });
  if (live.ok !== true || live.in_game !== true || !Number.isSafeInteger(live.turn) ||
      !live.civ || !Array.isArray(live.cities) || !Array.isArray(live.units)) return unavailable;
  // Mirror civ2session's check_same_game. The title changes with the government.
  const want = record(active.identity);
  if (live.game_pid !== active.game_pid || (!want.civ && !want.leader)) return wrongGame;
  const civ = record(live.civ);
  const who = { civ: civ.name, leader: civ.leader, human: live.human, difficulty: live.difficulty };
  if (Object.entries(who).some(([key, value]) => want[key] != null && want[key] !== value)
    || (typeof active.turn === "number" && Number(live.turn) < active.turn)
    || (turn !== undefined && live.turn !== turn)) return wrongGame;
  const { year, human, difficulty, active_unit, move_unit, cities, units, dialog, dialog_id, game_pid, city_window, tax_window } = live;
  const state = { ok: true, in_game: true, ...(live.player_view === 1 && { player_view: 1 }), turn: live.turn, year, human, difficulty, active_unit, move_unit,
    civ, cities, units, dialog, dialog_id, game_pid, city_window, tax_window };
  return confirm({ ...identified, in_game: true, turn: live.turn, year, state, dialog: dialog ?? null, dialog_id: dialog_id ?? null });
}
