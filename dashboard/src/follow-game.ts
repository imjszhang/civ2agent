import type { CliResult } from "./cli.js";
import { EMPTY, readGame, VIEW_DEADLINE_MS, type ReadCursor } from "./game.js";
import type { Gate } from "./gate.js";
import type { PipeTarget } from "./pipe.js";
import type { GameView, Snapshot } from "./types.js";

export function createGameFollower(
  pipePath: PipeTarget,
  snapshot: Snapshot,
  gate: Gate,
  showGame: (next: GameView) => void,
  lease: { clearSynced: () => void; needsSync: () => boolean; syncLease: () => Promise<void> },
  sameSession: () => Promise<boolean>,
) {
  let cursor: ReadCursor = { tilesAt: 0, protocol: null };
  let dirtyTiles = true;
  let generation = 0;
  let exitedPid: number | null = null;

  function reset() {
    generation++;
    exitedPid = null;
    cursor = { tilesAt: 0, protocol: null };
    dirtyTiles = true;
    lease.clearSynced();
    showGame({ ...EMPTY, reason: "正在核对现场" });
  }

  return {
    reset,
    refreshDue: () => dirtyTiles && !gate.activity(),
    markWrite(command: string, result?: CliResult) {
      generation++;
      dirtyTiles = true;
      const closed = command === "close_game" || command === "recover_exited";
      const exited = closed && result?.exited === true;
      // Restoring files can fail after exit. Keep the lock in view, never the old board.
      if (exited || (closed && result?.unlocked === true) ||
          (command === "recover_game" && result?.ok === true && result.running === false)) {
        cursor = { tilesAt: 0, protocol: null };
        lease.clearSynced();
        const verified = exited || result?.running === false;
        const active = result?.unlocked !== true && result?.active !== false;
        if (verified) exitedPid = typeof result?.game_pid === "number" ? result.game_pid : snapshot.game.process_id ?? null;
        showGame({ ...EMPTY, fresh: verified, running: verified ? false : null,
          id: active && typeof result?.id === "string" ? result.id : null,
          instance_id: active && typeof result?.instance_id === "string" ? result.instance_id : null,
          reason: verified ? (active ? "游戏已退出，仍有活动锁" : "游戏已退出") : "已交回对局，正在核对进程" });
        return;
      }
      showGame({ ...snapshot.game, busy: true, fresh: false,
        reason: gate.activity() ?? "正在更新现场" });
    },
    async followGame() {
      if (gate.activity()) return;
      const ticket = generation;
      const afterWrite = dirtyTiles;
      const session = snapshot.session;
      let expired = false;
      const valid = () => !expired && generation === ticket && !gate.activity() && snapshot.session === session;
      // A slow pipe must not keep old controls enabled while waiting for a snapshot.
      const timer = setTimeout(() => {
        if (!valid()) return;
        expired = true;
        dirtyTiles = true;
        showGame({ ...snapshot.game, busy: true, running: null, fresh: false, reason: "读取超时，现场待确认" });
      }, VIEW_DEADLINE_MS);
      try {
        const reuse = snapshot.game.connected && (snapshot.game.id ?? null) === (session?.id ?? null) &&
          (snapshot.game.instance_id ?? null) === (session?.instance_id ?? null);
        const read = await readGame(pipePath, reuse ? snapshot.game : null,
          reuse ? cursor : { tilesAt: 0, protocol: null }, afterWrite, performance.now(),
          gate.view().desktop?.phase === "foreground");
        if (!valid()) return;
        const same = await sameSession();
        if (!valid()) return;
        if (!same || (session?.game_pid && read.view.connected && read.view.process_id !== session.game_pid)) {
          reset();
          return;
        }
        if (read.view.connected && exitedPid !== null && exitedPid === read.view.process_id) {
          // A contradictory reply for the exited process cannot repopulate the board.
          showGame({ ...EMPTY, busy: true, reason: "已退出进程仍有回包，现场待确认" });
          return;
        }
        cursor = read.view.connected ? read.cursor : { tilesAt: 0, protocol: null };
        dirtyTiles = !read.settled;
        if (!read.view.connected || read.dllLease === false) lease.clearSynced();
        if (read.view.connected && lease.needsSync()) void lease.syncLease();
        // Preserve only a *fresh* exit. A later rejected launch can leave the
        // old running=false on a busy frame. The next pipe miss must clear it.
        if (!read.view.connected && snapshot.game.running === false && snapshot.game.fresh &&
            !snapshot.game.busy && !read.view.busy) return;
        const identified = !!(session?.instance_id && session.game_pid && read.view.process_id === session.game_pid);
        const view = { ...read.view, id: session?.id ?? null, instance_id: session?.instance_id ?? null };
        if (session && !identified && view.connected) {
          view.fresh = false;
          view.busy = true;
          view.reason = "无法确认对局实例或游戏进程";
        }
        showGame(view);
      } catch {
        if (valid()) showGame({ ...EMPTY, busy: true, reason: "读取失败，现场待确认" });
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
