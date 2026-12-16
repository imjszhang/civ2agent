import path from "node:path";
import { stat } from "node:fs/promises";
import { commandFromLog, freshTail, readActive, readAppended, readSession, type Tail } from "./follow.js";
import { retainCommands } from "./retain.js";
import type { Snapshot } from "./types.js";

export function createSessionFollower(gamesDir: string, snapshot: Snapshot, broadcast: (event: string, data: unknown) => void, onChange: () => void) {
  let revision = "";
  let instance: string | undefined;
  let generation = 0;
  let checkAt = 0;
  let sessionDir: string | null = null;
  let logTail: Tail = freshTail();
  function clearSession(invalidate = onChange) {
    invalidate();
    snapshot.commands = [];
    snapshot.session = null;
    broadcast("reset", { scope: "session" });
    if (!sessionDir) broadcast("session", null);
  }

  function reset(invalidate = onChange) {
    generation++;
    sessionDir = null;
    instance = undefined;
    clearSession(invalidate);
  }

  async function followSession() {
    const ticket = generation;
    const lock = await readActive(gamesDir);
    if (ticket !== generation) return;
    const dir = lock?.dir ?? null;
    if (dir !== sessionDir || instance !== lock?.instance_id) {
      instance = lock?.instance_id;
      sessionDir = dir;
      revision = "";
      checkAt = 0;
      logTail = freshTail();
      clearSession();
      if (lock && dir) {
        const opened = await readSession(dir, lock);
        if (ticket !== generation) return;
        snapshot.session = opened;
        logTail.path = path.join(dir, "log.jsonl");
        broadcast("session", snapshot.session);
      }
    }
    if (!sessionDir) return;
    if (Date.now() >= checkAt) {
      checkAt = Date.now() + 1000;
      const dir = sessionDir;
      const files = [".", "session.json", "executions/head.json", "turns.jsonl", "snapshots"];
      const stamp = (await Promise.all(files.map(file => stat(path.join(dir, file))
        .then(s => s.mtimeMs).catch(() => 0)))).join(",");
      if (ticket !== generation) return;
      if (stamp !== revision && lock) {
        const updated = await readSession(dir, lock);
        if (ticket !== generation) return;
        const switched = updated?.game_pid !== snapshot.session?.game_pid || updated?.instance_id !== snapshot.session?.instance_id;
        if (switched) onChange();
        if (switched || updated?.record_mode !== snapshot.session?.record_mode ||
            updated?.title !== snapshot.session?.title || updated?.status !== snapshot.session?.status) {
          snapshot.session = updated;
          broadcast("session", snapshot.session);
        }
        broadcast("revision", { id: lock.id });
      }
      revision = stamp;
    }
    if (!snapshot.session) return;
    for (const line of await readAppended(logTail)) {
      if (ticket !== generation) return;
      const command = commandFromLog(line);
      if (command) {
        snapshot.commands.push(command);
        retainCommands(snapshot.commands);
        broadcast("command", command);
      }
    }
  }
  return Object.assign(followSession, { reset });
}
