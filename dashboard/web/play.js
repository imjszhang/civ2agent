import { state } from "./state.js";
import { loadRules } from "./rules.js";

const playHold = document.querySelector("#play-hold");
const playNote = document.querySelector("#play-note");
const playDialog = document.querySelector("#play-dialog");
let holding = false;
let dialogKey = "";

function numberField(form, name) {
  const value = Number(new FormData(form).get(name));
  return Number.isInteger(value) ? value : null;
}

const playIdle = document.querySelector("#play-idle");
const playLive = document.querySelector("#play-live");
const playLiveNote = document.querySelector("#play-live-note");
const playSteps = document.querySelector("#play-steps");

function playMode() {
  const view = state.gateway;
  if (view?.playing || view?.command) return "running";
  if (state.session?.id) return "held";
  return "idle";
}

function renderPlayMode() {
  const mode = playMode();
  const title = state.session?.title;
  playIdle.hidden = mode !== "idle";
  playLive.hidden = mode === "idle";
  document.querySelector("#play-resume").hidden = mode !== "held";
  document.querySelector("#play-stop").hidden = mode !== "running";
  playSteps.hidden = mode !== "held";
  if (mode !== "held") playSteps.open = false;
  if (mode === "held") {
    playLiveNote.textContent = title ? `「${title}」还锁着。可以接着玩。` : "这一局还锁着。可以接着玩。";
  } else if (mode === "running") {
    playLiveNote.textContent = title ? `正在跑「${title}」。开新局要先停下。` : "这一局正在跑。开新局要先停下。";
  }
}

function renderHold() {
  playHold.textContent = holding ? "本页持有操作权" : "还没有操作权";
  playHold.classList.toggle("ok", holding);
  renderPlayMode();
}

function renderPlayDialog() {
  const options = state.game?.dialog?.options || [];
  const key = JSON.stringify(options.map(option => [option.index, option.text, option.disabled]));
  if (key === dialogKey) return;
  dialogKey = key;
  playDialog.replaceChildren();
  for (const option of options) {
    if (option.disabled) continue;
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = option.text || String(option.index);
    button.addEventListener("click", () => {
      const args = option.text ? { text: option.text } : { option: option.index };
      act("respond", args);
    });
    playDialog.append(button);
  }
}

async function play(body) {
  const response = await fetch("/play", {
    method: body.op ? "POST" : "GET",
    headers: body.op ? { "content-type": "application/json" } : {},
    body: body.op ? JSON.stringify(body) : undefined,
  });
  let result = {};
  try { result = await response.json(); } catch { result = { ok: false, reason: "没有返回 JSON" }; }
  if (typeof result.holding === "boolean") holding = result.holding;
  playNote.textContent = body.op ? (result.playing || (result.ok ? "完成" : (result.reason || "失败"))) : "";
  if (!result.ok && result.reason) playNote.className = "bad";
  else playNote.className = result.ok ? "ok" : "";
  renderHold();
  return result;
}

async function act(tool, args) {
  if (!holding) {
    playNote.className = "bad";
    playNote.textContent = "先取得操作权";
    return;
  }
  await play({ op: "act", tool, args });
}

document.querySelector("#play-run").addEventListener("submit", event => {
  event.preventDefault();
  const data = new FormData(event.target);
  play({
    op: "run",
    request: data.get("request") || "",
    guide: data.get("guide") || "",
    games: Number(data.get("games")),
    turns: Number(data.get("turns")),
    rule: data.get("rule") || "",
  });
});
document.querySelector("#play-resume").addEventListener("click", () => {
  const turns = Number(new FormData(document.querySelector("#play-run")).get("turns"));
  const guide = new FormData(document.querySelector("#play-run")).get("guide") || "";
  if (!state.session?.id) {
    playNote.className = "bad";
    playNote.textContent = "没有正在进行的局";
    return;
  }
  play({ op: "run", resume: state.session.id, turns, guide });
});
document.querySelector("#play-stop").addEventListener("click", () => play({ op: "stop" }));
document.querySelector("#play-claim").addEventListener("click", () => play({ op: "claim", client: "观察页" }));
document.querySelector("#play-release").addEventListener("click", () => play({ op: "release" }));
document.querySelector("#play-end").addEventListener("click", () => act("end-turn", {}));
document.querySelector("#play-save").addEventListener("click", () => act("checkpoint", {}));
for (const [id, tool, fields] of [
  ["#play-move", "move", ["unit", "x", "y"]],
  ["#play-produce", "produce", ["city", "item"]],
  ["#play-rates", "rates", ["tax", "science"]],
]) {
  document.querySelector(id).addEventListener("submit", event => {
    event.preventDefault();
    const args = {};
    for (const name of fields) {
      if (name === "item") args.item = new FormData(event.target).get("item") || "";
      else args[name] = numberField(event.target, name);
    }
    if (Object.values(args).some(value => value === null || value === "")) {
      playNote.className = "bad";
      playNote.textContent = "先填全这一行";
      return;
    }
    act(tool, args);
  });
}
play({}).then(() => renderHold());

async function loadGuides() {
  const select = document.querySelector("#play-run select[name=guide]");
  try {
    const listed = await (await fetch("/guides")).json();
    for (const guide of listed.guides || []) {
      const option = document.createElement("option");
      option.value = guide.name;
      option.textContent = guide.title || guide.name;
      select.append(option);
    }
  } catch { /* the page still runs without a guide */ }
}
loadGuides();


loadRules();
export { play, act, renderHold, renderPlayMode, renderPlayDialog };
