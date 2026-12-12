#!/usr/bin/env node
// Let an agent CLI play a civ2agent game, a stretch of turns at a time.
// js-agent-runtime starts the chosen harness (Codex, Claude Code, DeepSeek
// Harness, OpenCode, Cursor Agent) in the game's agent/ folder; the agent
// checkpoints each turn and this program records the run.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { plan, probe } from "js-agent-runtime";
import { loadDotenv } from "../dotenv.mjs";
import { AGENT_ROOT, CLI, RUNNER_DIR, lastJson, loadGuides, loadTargets, pickTarget } from "./lib.mjs";
import { playGame } from "./play.mjs";

function usage() {
  let listed = "（注册表读不了）";
  try {
    const pairs = Object.entries(loadGuides());
    listed = pairs.length ? pairs.map(([name, item]) => `${name}（${item.title}）`).join("、") : "无";
  } catch {
    listed = "（注册表读不了）";
  }
  return `用法：
  node civ2-play.mjs targets
  node civ2-play.mjs probe [--target NAME]
  node civ2-play.mjs new (--spec FILE | --request 文字) [--title T] [--guide jin-yuan] [选项]
  node civ2-play.mjs resume DIR [--guide jin-yuan] [选项]

选项：
  --target NAME        用哪个 agent（targets.json 里的名字，默认是它的 default）
  --targets FILE       targets 文件，默认 runner/targets.json
  --turns N            这次玩多少回合，默认 10
  --segment-turns K    每段 agent 运行玩多少回合，默认 5
  --segment-minutes M  每段最长多少分钟，默认 60
  --keep-open          玩完不收尾（不退出游戏，锁也留着）
  --guide NAME         可选攻略，名字在 runner/guides/registry.json 注册。现有：${listed}。agent 通读全文。无论有没有攻略，每回合都自己写 strategy.md，再按 rule.md 核对
  --python PATH        运行 civ2 命令行的 Python，默认 CIV2AGENT_PYTHON 或 python`;
}

// Wait for the current Python operation to finish even when cancelled. Killing
// setup or close halfway through could leave user files or the game lock behind.
function sessionCommand(python, args) {
  return new Promise(resolve => {
    const child = spawn(python, [CLI.session, ...args], {
      // Direct CLI: Ctrl+C belongs to this runner, not the save in progress.
      detached: process.platform !== "win32" && !process.send, stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, PYTHONIOENCODING: "utf-8" }, timeout: 15 * 60_000, windowsHide: true,
    });
    let stdout = "", problem;
    child.on("error", error => { problem = error; });
    child.stdout.setEncoding("utf8").on("data", chunk => {
      if (stdout.length + chunk.length > 1024 * 1024) problem = new Error("输出过长");
      else if (!problem) stdout += chunk;
    });
    child.on("close", code => {
      try {
        // Python refusals deliberately exit nonzero and print a structured reason.
        if (problem) throw problem;
        if (code === null || child.killed) throw new Error("会话命令被中断或超时");
        const value = lastJson(stdout);
        if (typeof value?.ok !== "boolean" || (code !== 0 && value.ok))
          throw new Error("返回值和退出状态不符");
        resolve(value);
      } catch (cause) {
        resolve({ ok: false, uncertain: Boolean(child.pid), reason: `civ2session.py ${args[0]}: ${cause.message}` });
      }
    });
  });
}

function say(line) {
  process.stderr.write(`${new Date().toISOString().slice(11, 19)} ${line}\n`);
}

function notify(type) {
  if (process.connected) process.send({ type }, () => {}); // disconnect also requests cancellation
}

async function control() {
  const controller = new AbortController();
  process.once("SIGINT", () => { say("stopping after this step (Ctrl+C again to force)"); controller.abort(); });
  if (process.send) {
    // The Dashboard can request stop even before we have loaded the target.
    await new Promise(resolve => {
      const stop = () => { controller.abort(); resolve(); };
      process.once("disconnect", stop);
      process.on("message", message => {
        if (message?.type === "stop") stop();
        if (message?.type === "start") resolve();
      });
      if (process.connected) notify("ready");
      else stop();
    });
  }
  return controller.signal;
}

function positiveInt(values, name, fallback) {
  const value = values[name];
  if (value === undefined) return fallback;
  if (!/^\d+$/u.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1)
    throw new Error(`--${name} 需要正整数`);
  return Number(value);
}

async function main(argv) {
  loadDotenv(path.join(AGENT_ROOT, ".env"));
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true, options: {
      target: { type: "string" }, targets: { type: "string" }, turns: { type: "string" },
      "segment-turns": { type: "string" }, "segment-minutes": { type: "string" }, "keep-open": { type: "boolean" },
      spec: { type: "string" }, request: { type: "string" }, title: { type: "string" }, guide: { type: "string" },
      rule: { type: "string" }, python: { type: "string" }, help: { type: "boolean" },
    },
  });
  const [command, dirArg] = positionals;
  if (values.help || !command) return { ok: true, usage: usage() };
  if (!["targets", "probe", "new", "resume"].includes(command)) throw new Error(`没有命令 ${command}`);
  const loaded = loadTargets(values.targets ?? path.join(RUNNER_DIR, "targets.json"));
  if (command === "targets")
    return { ok: true, default: loaded.default, targets: Object.values(loaded.targets).map(t => ({ name: t.name, ...t.harness, auth: t.backend.auth })) };
  const target = pickTarget(loaded, values.target);
  const timeoutMs = positiveInt(values, "segment-minutes", command === "probe" ? 1 : 60) * 60_000;
  const turns = positiveInt(values, "turns", 10);
  const step = positiveInt(values, "segment-turns", 5);
  // plan validates the adapter/backend and deadline without starting a process.
  // Each real run is planned again with the actual game workspace and prompt.
  const check = plan({ runId: "civ2-probe", workspace: RUNNER_DIR, prompt: "probe", target, timeoutMs });
  if (command === "probe") {
    const login = ["chatgpt", "claude-subscription", "claude-config", "cursor-login"].includes(target.backend.auth);
    return { target: target.name, ...(await probe(check, { checkExecutable: true, checkLogin: login })) };
  }

  const args = [command];
  if (command === "new") {
    if (!values.spec && !values.request) throw new Error("new 需要 --spec 或 --request");
    if (values.spec) args.push("--spec", values.spec);
    if (values.request) args.push("--request", values.request);
    if (values.title) args.push("--title", values.title);
  } else {
    if (!dirArg || !existsSync(dirArg)) throw new Error("resume 需要游戏局目录");
    args.push(path.resolve(dirArg));
  }
  if (values.guide) args.push("--guide", values.guide);
  if (values.rule) args.push("--rule", values.rule);
  const python = values.python ?? process.env.CIV2AGENT_PYTHON ?? "python";
  const signal = await control();
  return playGame({
    args, target, turns, step, timeoutMs, python, keepOpen: values["keep-open"], signal, notify, say,
    session: (...params) => sessionCommand(python, params),
  });
}

try {
  const result = await main(process.argv.slice(2));
  process.stdout.write(JSON.stringify(result) + "\n");
  process.exitCode = result.ok ? 0 : 1;
} catch (error) {
  process.stdout.write(JSON.stringify({
    ok: false, outcome: "config_error", error: "runner", reason: error.message, segments: [], cleanup: { status: "skipped" },
  }) + "\n");
  process.exitCode = 2;
} finally {
  if (process.connected) process.disconnect();
}
