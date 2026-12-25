/** A confirmed advance can precede its save while the game opens a series of
 * windows. Keep this evidence only for the lifetime of the originating grant.
 * Never change the journal's historical dialog_id to describe a later window. */
import { windowSample, type WindowFollow } from "../../cli/window-follow.mjs";
import type { CliResult } from "./cli.js";
import type { Gate } from "./gate.js";
import type { Match, PlayerMemory } from "./player.js";

export type CheckpointDialog = {
  confirmed?: boolean;
  // An applied action may have no next window. Only an explicit pre-save
  // receipt can carry an unsaved turn across that gap.
  deferred?: boolean;
  arrival: string; request: string; epoch: string; turn: number; sequence: number; latestWindow: number;
  observed?: WindowTarget;
  // This cursor is independent of the latest observation. It cannot be
  // advanced by a read, a refusal or a changed window generation.
  follow?: WindowFollow;
  // The latest journal entry may describe a clear screen. The arrival
  // remains anchored to the original successful, durable advance.
  expired?: boolean;
};

export type WindowTarget = { id: string; action: string; city?: number; name?: string; modal?: boolean };
const object = (v: unknown): v is CliResult => !!v && typeof v === "object" && !Array.isArray(v);

function bound(menu: CliResult, match: Match, gate?: Gate) {
  return menu.ok === true && menu.in_game === true && menu.game_pid === match.game_pid &&
    menu.turn === match.turn && !menu.desktop_paused && !menu.unidentified_modal &&
    (menu.instance_id === undefined || menu.instance_id === match.instance_id) &&
    (!gate || (object(menu.lease) && typeof menu.lease.client === "string" &&
      menu.lease.client === gate.holderName()));
}

/** Missing fields, a city lock and a closing system dialog are not a clear board. */
export function clearMenu(menu: CliResult, match: Match, gate?: Gate) {
  return bound(menu, match, gate) && menu.dialog_id === null && menu.dialog === null &&
    menu.city_window === null && menu.tax_window === null && !menu.dialog_open;
}

/** The DLL increments this process-local generation for the entire window
 * stack. A city underneath an advisor is not the target of the response. */
export function dialogTarget(menu: CliResult, match: Match, pending: {latestWindow: number},
    gate?: Gate): WindowTarget | undefined {
  if (!bound(menu, match, gate)) return;
  const { dialog_id: id, dialog, city_window: city, tax_window: tax } = menu;
  if (typeof id !== "string" || !validWindow(id, match) || windowGeneration(id) < pending.latestWindow) return;
  let target: WindowTarget;
  if (object(dialog)) {
    if (!windowSample(menu,match.game_pid,!!gate)) return;
    target = { id, action: "respond" };
  }
  else if (dialog !== null) return;
  // modal describes the DLL lock. A production confirmation may leave an
  // unlocked, visible city open. Only a locked, newly founded city can be
  // closed before the player has observed its opaque reference.
  else if (object(city) && typeof city.modal === "boolean" && typeof city.name === "string" && city.name.trim() &&
      tax === null && (gate ? Number.isSafeInteger(city.city) && Number(city.city) >= 0 :
        city.modal || (Number.isSafeInteger(city.city) && Number(city.city) > 0)))
    target = { id, action: "close-city", name: city.name, modal: city.modal,
      ...(typeof city.city === "number" && {city: city.city}) };
  else if (object(tax) && windowSample(menu,match.game_pid,!!gate)) target = { id, action: "rates" };
  else return;
  pending.latestWindow = windowGeneration(id);
  return target;
}

function validWindow(id: string, match: Match) {
  return id.startsWith(match.game_pid + "-") && /^\d+-[1-9]\d*$/.test(id) &&
    Number.isSafeInteger(windowGeneration(id));
}

const windowGeneration = (id: string) => Number(id.split("-")[1]);

/** A timeout alone does not say which side of the save dispatch failed. */
export function deferredCheckpoint(result: CliResult, turn: number) {
  const cp = result.checkpoint;
  return object(cp) && cp.stage === "pre_save" && cp.save_dispatched === false &&
    cp.ok === false && cp.pending === true && cp.verified === false && cp.turn === turn &&
    (cp.error === "timeout" || cp.error === "not_your_turn" || cp.error === "modal_open") &&
    (result.requires_response === true || result.requires_response === false && result.effect === "applied" &&
      result.dialog_id === null && result.dialog === null && result.city_window === null && result.tax_window === null);
}

/** Validate the guard's newer screen only to retire the old generation.
 * This screen grants no action or checkpoint permission. */
export function retiredWindow(result: CliResult, match: Match, target: WindowTarget) {
  if (result.expired_dialog_id !== target.id || !validWindow(target.id, match) ||
      result.game_pid !== match.game_pid || result.turn_after !== match.turn) return;
  const floor = windowGeneration(target.id) + 1;
  const sample = { ...result, ok: true, in_game: true, turn: match.turn };
  if (clearMenu(sample, match) && result.requires_response === false) return floor;
  const cursor = {latestWindow: floor};
  if (dialogTarget(sample, match, cursor)) return cursor.latestWindow;
}

export function checkpointDialog(gate: Gate, memory: PlayerMemory, command: string, request: string,
    result: CliResult, previous?: CheckpointDialog, floor = 0): CheckpointDialog | undefined {
  const { match } = memory;
  const cp = result.checkpoint, sequence = result.record_seq;
  if (!match || result.ok !== true || result.game_pid !== match.game_pid ||
      result.request_id !== request || !memory.requests.includes(request) ||
      result.record_error || result.unidentified_modal || result.recovery_required !== false ||
      typeof sequence !== "number" || !Number.isSafeInteger(sequence) || sequence <= 0 ||
      !object(cp) || cp.ok !== false || cp.verified !== false || cp.pending !== true ||
      cp.turn !== match.turn) return;
  const deferred = result.requires_response !== true || cp.error !== "modal_open";
  if ((deferred || "stage" in cp || "save_dispatched" in cp) && !deferredCheckpoint(result, match.turn)) return;
  const last = gate.writeStatus().last_write;
  if (!last || last.request_id !== request || last.command !== command || last.source !== "mcp" ||
      last.id !== match.id || last.instance_id !== match.instance_id || last.turn_after !== match.turn ||
      last.status !== "completed" || last.phase !== "returned" || last.ok !== true ||
      last.dispatched !== true || last.acknowledgement !== false || last.action_applied !== true ||
      (last.effect !== "applied" && !(previous && command === "respond" && last.effect === "partial")) ||
      last.requires_response !== result.requires_response || last.turn !== last.turn_before) return;
  const epoch = gate.epoch();
  if (!gate.receiptLive(epoch, request)) return;
  let latestWindow = previous?.latestWindow ?? floor;
  if (last.requires_response) {
    if (!last.dialog_id || !validWindow(last.dialog_id, match)) return;
    latestWindow = windowGeneration(last.dialog_id);
    if (deferred && last.effect === "applied" && latestWindow <= (previous?.latestWindow ?? floor)) return;
  } else {
    // Retire the acknowledged generation even if the next read returns a
    // stale copy of it. A later observation is still required to do anything.
    if (last.dialog_id !== null) return;
    if (latestWindow) latestWindow++;
  }
  if (last.turn_advanced === true && last.turn_before === match.turn - 1 && !previous)
    return { arrival: request, request, epoch, turn: match.turn, sequence, latestWindow, deferred };
  if (previous?.turn === match.turn && previous.sequence + 2 === sequence && latestWindow >= previous.latestWindow &&
      previous.observed?.action === command && last.turn_before === match.turn && last.turn_advanced === false)
    return { arrival: previous.arrival, request, epoch, turn: match.turn, sequence, latestWindow,
      deferred: deferred || previous.deferred };
}
