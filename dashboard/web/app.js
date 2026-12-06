import { state } from "./state.js";
import { KEEP_ACTIONS, KEEP_COMMANDS, KEEP_THOUGHTS } from "./format.js";
import { renderMap } from "./map.js";
import { renderGame, renderGateway } from "./game.js";
import { renderRun } from "./run.js";
import { keepText, renderFeed, trimFeed } from "./feed.js";
import { renderHold, renderPlayDialog, renderPlayMode } from "./play.js";
import { showReview, syncRecords } from "./records.js";

const link = document.querySelector("#link");
const prompt = document.querySelector("#prompt");

function renderAll() {
  renderGateway();
  renderPlayMode();
  renderMap();
  renderGame();
  renderPlayDialog();
  renderRun();
  prompt.textContent = state.prompt;
  renderFeed();
}

function onThought(data) {
  const last = state.thoughts.at(-1);
  if (data.done) {
    if (last) last.done = true;
  } else if (last && !last.done) {
    last.text = keepText(last.text + data.text);
  } else {
    const thought = { text: keepText(data.text), done: false };
    state.thoughts.push(thought);
    state.feed.push({ kind: "thought", item: thought });
    if (state.thoughts.length > KEEP_THOUGHTS) state.thoughts.shift();
    trimFeed();
  }
  renderFeed();
}

const source = new EventSource("/events");
source.onopen = () => { link.textContent = "已连接观察页"; };
source.onerror = () => { link.textContent = "观察页连接中断，正在重试"; };
source.addEventListener("snapshot", event => {
  Object.assign(state, JSON.parse(event.data));
  state.feed = [
    ...state.thoughts.map(item => ({ kind: "thought", item })),
    ...state.actions.map(item => ({ kind: "action", item })),
    ...state.commands.map(item => ({ kind: "command", item })),
  ];
  renderAll();
  syncRecords();
  showReview();
});
source.addEventListener("gateway", event => { state.gateway = JSON.parse(event.data); renderGateway(); renderPlayMode(); });
source.addEventListener("game", event => { state.game = JSON.parse(event.data); renderMap(); renderGame(); });
source.addEventListener("session", event => { state.session = JSON.parse(event.data); renderRun(); renderPlayMode(); syncRecords(); showReview(); });
source.addEventListener("run", event => { state.run = JSON.parse(event.data); renderRun(); });
source.addEventListener("prompt", event => { if (!state.prompt) { state.prompt = JSON.parse(event.data).text; prompt.textContent = state.prompt; } });
source.addEventListener("thought", event => onThought(JSON.parse(event.data)));
source.addEventListener("action", event => {
  const item = JSON.parse(event.data);
  state.actions.push(item);
  state.feed.push({ kind: "action", item });
  if (state.actions.length > KEEP_ACTIONS) state.actions.shift();
  trimFeed();
  renderFeed();
});
source.addEventListener("command", event => {
  const item = JSON.parse(event.data);
  state.commands.push(item);
  state.feed.push({ kind: "command", item });
  if (state.commands.length > KEEP_COMMANDS) state.commands.shift();
  trimFeed();
  renderFeed();
});
source.addEventListener("earlier", event => { state.earlier = JSON.parse(event.data); renderRun(); });
source.addEventListener("reset", event => {
  const scope = JSON.parse(event.data).scope;
  state.run = null; state.prompt = ""; state.thoughts = []; state.actions = []; state.feed = [];
  if (scope === "session") { state.commands = []; state.session = null; state.earlier = null; }
  renderAll();
  syncRecords();
  showReview();
});
