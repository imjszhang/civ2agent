import { state } from "./state.js";
import { THOUGHT_CHARS } from "./format.js";

const feed = document.querySelector("#feed");

function nearEnd(el) {
  return el.scrollHeight - el.scrollTop - el.clientHeight < 32;
}

function trimChildren(el, limit) {
  while (el.children.length > limit) el.firstElementChild.remove();
}

function keepText(text) {
  return text.length > THOUGHT_CHARS ? text.slice(-THOUGHT_CHARS) : text;
}

function thoughtNode(thought) {
  const p = document.createElement("p");
  p.className = thought.done ? "thought" : "thought open";
  p.textContent = thought.text;
  return p;
}

function actionNode(action) {
  const li = document.createElement("li");
  li.className = action.kind === "tool" ? "tool" : "";
  const text = document.createElement("span");
  text.textContent = action.text;
  li.append(text);
  return li;
}

function commandNode(command) {
  const li = document.createElement("li");
  li.className = command.ok ? "command ok feed-line" : "command bad feed-line";
  const time = document.createElement("time");
  time.textContent = command.time.slice(11, 19);
  const text = document.createElement("span");
  text.textContent = `${command.command}${command.ok ? "" : "　" + (command.reason || command.error || "")}`;
  li.append(time, text);
  return li;
}

const FEED_EMPTY = { thought: "还没有思考记录", action: "还没有行动", command: "还没有命令" };
let feedKind = "thought";

function feedShown(kind) {
  return kind === feedKind;
}

function trimFeed() {
  const thoughts = new Set(state.thoughts);
  const actions = new Set(state.actions);
  const commands = new Set(state.commands);
  state.feed = state.feed.filter(entry => {
    if (entry.kind === "thought") return thoughts.has(entry.item);
    if (entry.kind === "action") return actions.has(entry.item);
    return commands.has(entry.item);
  });
}

function renderFeed() {
  const follow = nearEnd(feed);
  feed.replaceChildren();
  for (const entry of state.feed) {
    if (!feedShown(entry.kind)) continue;
    if (entry.kind === "thought") feed.append(thoughtNode(entry.item));
    else if (entry.kind === "action") feed.append(actionNode(entry.item));
    else feed.append(commandNode(entry.item));
  }
  if (follow) feed.scrollTop = feed.scrollHeight;
}

for (const tab of document.querySelectorAll(".tab")) {
  tab.addEventListener("click", () => {
    feedKind = tab.dataset.feed;
    for (const item of document.querySelectorAll(".tab")) {
      const on = item === tab;
      item.classList.toggle("on", on);
      item.setAttribute("aria-selected", on ? "true" : "false");
    }
    feed.dataset.empty = FEED_EMPTY[feedKind] || "还没有记录";
    renderFeed();
  });
}

export { renderFeed, trimFeed, keepText, feedShown };
