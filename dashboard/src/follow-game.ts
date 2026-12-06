import { readGame, type ReadCursor } from "./game.js";
import type { Gate } from "./gate.js";
import type { GameView, Snapshot } from "./types.js";

export function createGameFollower(
  pipePath: string,
  snapshot: Snapshot,
  gate: Gate,
  showGame: (next: GameView) => void,
  lease: { clearSynced: () => void; needsSync: () => boolean; syncLease: () => Promise<void> },
) {
  let cursor: ReadCursor = { tilesAt: 0, protocol: null };
  let dirtyTiles = true;

  return {
    markWrite() {
      dirtyTiles = true;
    },
    async followGame() {
      const reason = gate.activity();
      if (reason) {
        showGame({ ...snapshot.game, busy: true, reason });
        return;
      }
      const afterWrite = dirtyTiles;
      dirtyTiles = false;
      const read = await readGame(
        pipePath, snapshot.game.connected ? snapshot.game : null, cursor, afterWrite,
      );
      cursor = read.cursor;
      if (!read.view.connected) cursor = { tilesAt: 0, protocol: null };
      if (afterWrite && !read.settled) dirtyTiles = true;
      if (read.dllLease === false) lease.clearSynced();
      if (read.view.connected && lease.needsSync()) void lease.syncLease();
      showGame(read.view);
    },
  };
}
