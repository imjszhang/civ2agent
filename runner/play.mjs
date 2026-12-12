// One new or resumed game. Runtime status belongs to a segment. Only the
// session's observed turns (or an explicit end) tell us if the task is done.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { plan, run } from "js-agent-runtime";
import { agentEnv, buildPrompt, describeEvent, segmentGoal } from "./lib.mjs";

function runtimeCode(error) {
  if (/^(Executable metadata check failed|OpenCode requires|Claude subscription requires|Cursor Agent requires)/u.test(error))
    return "executable";
  if (/^Native (?:CLI|Cursor) did not confirm/u.test(error)) return "login";
  if (/^(Missing credential|Credential resolution failed)/u.test(error)) return "credential";
}

// Keep this record compatible with runs.jsonl even if the session fails to
// report the turn after a run. A missing turn is never inferred from the goal.
async function segment({ dir, target, python, number, goal, goalTurn, before, timeoutMs, signal, say, execute = run }) {
  const stamp = new Date().toISOString().replace(/[-:T]/gu, "").slice(0, 14);
  const id = `s${String(number).padStart(3, "0")}-${stamp}`;
  const execution = plan({
    runId: `${path.basename(dir)}-${id}`.slice(0, 120), workspace: before.workspace,
    prompt: buildPrompt({ sessionDir: dir, python }), target, timeoutMs, maxOutputBytes: 64 * 1024 * 1024,
  });
  say(`segment ${number}: ${target.name} (${target.harness.adapter}) — ${goal}`);
  // Identify the text available when the segment began, even if it changes mid-run.
  const ruleFile = path.join(before.workspace, "rule.md");
  const ruleHash = existsSync(ruleFile) ? createHash("sha256").update(readFileSync(ruleFile)).digest("hex") : null;
  const result = await execute(execution, {
    signal, env: agentEnv(), runDir: path.join(dir, "runs", `${id}-${target.name}`),
    onEvent: event => { const line = describeEvent(event); if (line) say(line); },
  });
  return {
    segment: number, target: target.name, rule_hash: ruleHash, adapter: target.harness.adapter, status: result.status,
    error: result.error, turn_before: before.turn, turn_after: null, goal_turn: goalTurn,
    duration_ms: result.durationMs, usage: result.usage, cost: result.cost, model: result.responseModel,
    summary: result.text.slice(0, 2000),
  };
}

const cancelled = { outcome: "cancelled", reason: "已取消" };
const completed = { outcome: "completed" };
const sessionError = (code, response) => ({ outcome: "session_error", code, reason: response.reason ?? `${code} 失败` });
const validTurn = turn => Number.isSafeInteger(turn) && turn >= 0;

async function advance(options, dir, segments) {
  const { session, signal, say, turns, step } = options;
  let now = await session("context", dir);
  if (!now.ok) return sessionError("context", now);
  if (signal.aborted) return cancelled;
  if (now.status === "ended") return completed;
  if (!Number.isSafeInteger(now.segments) || now.segments < 0)
    return sessionError("context", { reason: "无法确认游戏段数" });
  // A request-only new game may need its first segment to run setup first.
  // Never assume turn 1 for a resumed game whose turn is unknown.
  if (!validTurn(now.turn) && !(options.args[0] === "new" && now.turn === null))
    return { outcome: "no_progress", reason: "无法确认起始回合" };
  const until = (now.turn ?? 1) + turns;
  let number = now.segments;
  while (!signal.aborted) {
    const goalTurn = Math.min(until, (now.turn ?? 1) + step);
    const goal = segmentGoal({ ...now, turn: now.turn ?? 1 }, goalTurn);
    const before = await session("context", dir, "--goal", goal);
    if (!before.ok) return sessionError("context", before);
    if (signal.aborted) return cancelled;
    if (before.status === "ended") return completed;
    if (before.turn !== now.turn || before.status !== now.status)
      return sessionError("context", { reason: "开始新段前游戏状态发生变化" });
    const record = await segment({ ...options, dir, number: ++number, goal, goalTurn, before });
    segments.push(record);
    now = await session("context", dir, "--goal", goal);
    if (now.ok) record.turn_after = now.turn;
    const written = await session("record-run", dir, JSON.stringify(record));
    say(`segment ${number}: ${record.status}, turn ${before.turn ?? "-"} -> ${record.turn_after ?? "-"}`);
    const issue = !now.ok ? sessionError("context", now) : !written.ok ? sessionError("record-run", written) : null;
    if (record.status !== "completed" || signal.aborted) {
      const result = record.status === "completed" ? cancelled
        : { outcome: record.status, reason: record.error, code: runtimeCode(record.error) };
      return issue ? { ...result, sessionError: issue } : result;
    }
    if (issue) return issue;
    if (now.status === "ended") return completed;
    if (["setup", "starting", "failed"].includes(now.status))
      return { outcome: "setup_failed", reason: "Agent 已结束，开局尚未完成" };
    if (now.status !== "active" || !validTurn(now.turn))
      return { outcome: "no_progress", reason: "无法确认当前回合" };
    if (validTurn(before.turn) && now.turn <= before.turn)
      return { outcome: "no_progress", reason: `回合没有推进（${before.turn} → ${now.turn}）` };
    if (now.turn >= until) return completed;
  }
  return cancelled;
}

async function closeGame(session, opened, segments) {
  const { dir } = opened;
  // A request creates a folder but takes no lock until the agent runs setup.
  if (opened.status === "setup") {
    const state = await session("status", dir);
    if (state.ok && state.active === false && state.session?.status === "setup") return { status: "skipped" };
  }
  // The check is inside Python's close command, where the global lock is read.
  const closed = await session("close", "--expected-dir", dir);
  segments.push({ close: closed });
  if (!closed.ok) return { status: "failed", reason: closed.reason ?? "收尾失败", warning: closed.result?.warning };
  return {
    status: "closed", warning: closed.warning, restoreWarning: closed.files?.note,
    saved: !closed.warning && closed.checkpoint?.ok === true,
  };
}

export async function playGame(options) {
  const { session, args, signal, keepOpen, notify, say } = options;
  const segments = [];
  let cleanup = { status: "skipped" };
  if (signal.aborted) return { ok: false, ...cancelled, segments, cleanup };
  notify("opening");
  const opened = await session(...args);
  notify("opened");
  const { dir } = opened;
  // If Python died before it identified the match, its effects are unknown.
  // Never guess which .active belongs to this invocation.
  if (opened.uncertain) cleanup = { status: "failed", reason: "无法确认开局或续玩后的游戏状态" };
  // A dialog outside the spec is recoverable. Refused opens must never close
  // a pre-existing session, even if it happens to be the requested directory.
  const recoverable = args[0] === "new" && opened.status === "failed" && opened.active &&
    (opened.error === "modal_open" || opened.dialog);
  let result;
  try {
    if (signal.aborted) result = cancelled;
    else if (!dir || (!opened.ok && !recoverable)) result = sessionError(args[0], opened);
    else result = await advance(options, dir, segments);
  } catch (error) {
    result = { outcome: "failed", reason: error.message };
  }
  if (!keepOpen && dir && (opened.ok || opened.active === true)) {
    notify("closing");
    try {
      cleanup = await closeGame(session, opened, segments);
    } catch (error) {
      cleanup = { status: "failed", reason: error.message };
    }
    say(`close: ${cleanup.reason ?? cleanup.status}`);
    if (cleanup.warning) say(cleanup.warning);
    if (cleanup.restoreWarning) say(cleanup.restoreWarning);
  }
  if (result.outcome === "completed") {
    if (signal.aborted) result = cancelled;
    else if (cleanup.status === "failed") result = { outcome: "close_failed", reason: cleanup.reason };
  }
  return { ok: result.outcome === "completed", ...result, dir, segments, cleanup };
}
