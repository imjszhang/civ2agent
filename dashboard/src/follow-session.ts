import path from "node:path";
import { stat } from "node:fs/promises";
import { commandFromLog, earlierUsage, freshTail, latestEvents, piecesFromRuntime, readActive, readAppended, readPlanBrief, readSession, type Tail } from "./follow.js";
import { foldUsage, mergeRun, runChanged } from "./project.js";
import { retainActions, retainCommands, retainThoughts } from "./retain.js";
import type { Piece, Snapshot } from "./types.js";

export function createSessionFollower(gamesDir: string, snapshot: Snapshot, broadcast: (event: string, data: unknown) => void, onChange: () => void) {
  let revision = "";
  let instance: string | undefined;
  let generation = 0;
  let checkAt = 0;
  let sessionDir: string | null = null;
  let eventsTail: Tail = freshTail();
  let logTail: Tail = freshTail();
  let plannedFile: string | null = null;

  function apply(piece: Piece) {
    if (piece.event === "thought") {
      const last = snapshot.thoughts.at(-1);
      if (piece.data.done) {
        if (last) last.done = true;
      } else if (last && !last.done) last.text += piece.data.text;
      else snapshot.thoughts.push({ text: piece.data.text, done: false });
      retainThoughts(snapshot.thoughts);
    } else if (piece.event === "action") {
      snapshot.actions.push(piece.data);
      retainActions(snapshot.actions);
    } else if (piece.event === "prompt" && !snapshot.prompt) snapshot.prompt = piece.data.text;
    else if (piece.event === "command") {
      snapshot.commands.push(piece.data);
      retainCommands(snapshot.commands);
    }
    else if (piece.event === "usage") {
      if (!snapshot.run) return;
      const usage = foldUsage(snapshot.run.adapter, snapshot.run.usage, piece.data);
      if (!runChanged(snapshot.run, { ...snapshot.run, usage })) return;
      snapshot.run = { ...snapshot.run, usage };
      broadcast("run", snapshot.run);
      return;
    } else if (piece.event === "run") {
      const next = mergeRun(snapshot.run, piece.data);
      if (!runChanged(snapshot.run, next)) return;
      snapshot.run = next;
      broadcast("run", snapshot.run);
      return;
    }
    broadcast(piece.event, piece.data);
  }

  function clearAgent() {
    snapshot.run = null;
    snapshot.prompt = "";
    snapshot.thoughts = [];
    snapshot.actions = [];
    broadcast("reset", { scope: "agent" });
  }

  function clearSession(invalidate = onChange) {
    invalidate();
    snapshot.earlier = null;
    broadcast("earlier", null);
    clearAgent();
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
      eventsTail = freshTail();
      logTail = freshTail();
      plannedFile = null;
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
      const files = snapshot.session?.turn_records === 2
        ? ["session.json", "executions/head.json", "turns.jsonl", "snapshots"]
        : ["session.json", "agent/strategy.md", "agent/strategy", "agent/rule.md", "turns.jsonl", "runs.jsonl", "snapshots"];
      const stamp = (await Promise.all(files.map(file => stat(path.join(dir, file))
        .then(s => s.mtimeMs).catch(() => 0)))).join(",");
      if (ticket !== generation) return;
      if (stamp !== revision && lock) {
        if (!revision || stamp.split(",")[0] !== revision.split(",")[0]) {
          const updated = await readSession(dir, lock);
          if (ticket !== generation) return;
          const switched = updated?.game_pid !== snapshot.session?.game_pid || updated?.instance_id !== snapshot.session?.instance_id;
          if (switched) onChange();
          if (switched || updated?.turn_records !== snapshot.session?.turn_records ||
              updated?.title !== snapshot.session?.title || updated?.status !== snapshot.session?.status) {
            snapshot.session = updated;
            broadcast("session", snapshot.session);
          }
        }
        broadcast("revision", { id: lock.id });
      }
      revision = stamp;
    }
    const events = snapshot.session?.turn_records === 2 ? null : await latestEvents(sessionDir);
    if (ticket !== generation) return;
    if (events !== eventsTail.path) {
      const previous = await earlierUsage(sessionDir, events);
      if (ticket !== generation) return;
      snapshot.earlier = previous;
      broadcast("earlier", snapshot.earlier);
      eventsTail = { path: events, offset: 0, rest: "" };
      plannedFile = null;
      clearAgent();
    }
    for (const line of await readAppended(logTail)) {
      if (ticket !== generation) return;
      const command = commandFromLog(line);
      if (command) apply({ event: "command", data: command });
    }
    if (ticket !== generation) return;
    for (const line of await readAppended(eventsTail)) {
      if (ticket !== generation) return;
      for (const piece of piecesFromRuntime(line)) apply(piece);
    }
    if (ticket !== generation) return;
    if (events && plannedFile !== events) {
      plannedFile = events;
      const plan = await readPlanBrief(events);
      if (ticket !== generation) return;
      if (plan) {
        apply({
          event: "run",
          data: {
            runId: snapshot.run?.runId ?? "",
            ...(snapshot.run?.adapter ? {} : { adapter: plan.adapter }),
            ...(snapshot.run?.target ? {} : { target: plan.target }),
            requestedModel: plan.requestedModel,
            ...(snapshot.run?.effort ? {} : { effort: plan.effort }),
          },
        });
      }
    }
  }
  return Object.assign(followSession, { reset });
}
