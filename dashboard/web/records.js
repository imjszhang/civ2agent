import { state } from "./state.js";
import { table, yearText } from "./format.js";
import { play } from "./play.js";
import { markRuleReadonly, openCurrentRule } from "./rules.js";

const records = document.querySelector("#pack-list");
const GAME_STATUS = { paused: "已暂停", ended: "已结束", running: "进行中", starting: "开局中", active: "进行中" };
const packNote = document.querySelector("#pack-note");
const ruleEdit = document.querySelector("#rule-edit");
const ruleView = document.querySelector("#rule-view");
let viewedId = "";
let listedFor;

function editingActive() {
  const active = state.session?.id || "";
  return !viewedId || viewedId === active;
}

function syncRecords() {
  const id = state.session?.id || "";
  if (id === listedFor) return;
  listedFor = id;
  loadRecords();
}

async function recordPart(id, part) {
  const response = await fetch(`/record?id=${encodeURIComponent(id)}&part=${part}`);
  return response.json();
}

async function showReview() {
  const editing = editingActive();
  ruleEdit.hidden = !editing;
  ruleView.hidden = editing;
  if (editing) {
    openCurrentRule();
    return;
  }
  markRuleReadonly();
  const id = viewedId;
  const [rule, notes, strategy, turns] = await Promise.all([
    recordPart(id, "rule"), recordPart(id, "notes"), recordPart(id, "strategy"), recordPart(id, "turns"),
  ]);
  document.querySelector("#review-rule").textContent = rule.ok ? (rule.rule || "") : (rule.reason || "");
  document.querySelector("#review-notes").textContent = notes.ok ? (notes.notes || "") : (notes.reason || "");
  document.querySelector("#review-strategy").textContent = strategy.ok ? (strategy.strategy || "") : (strategy.reason || "");
  const box = document.querySelector("#review-turns");
  box.replaceChildren();
  if (turns.ok && Array.isArray(turns.rows) && turns.rows.length) {
    box.append(table(["回合", "年份", "金钱"], turns.rows, item => [item.turn, yearText(item.year), item.gold]));
  }
}

async function loadRecords() {
  const response = await fetch("/games");
  if (!response.ok) { records.textContent = "记录读不了"; return; }
  const body = await response.json();
  records.replaceChildren();
  const games = body.games ?? [];
  if (!games.length) { records.textContent = "还没有记录"; return; }
  const chosen = viewedId || state.session?.id || "";
  const el = table(["这一局", "状态", "回合", ""], [], () => []);
  for (const item of games) {
    const tr = document.createElement("tr");
    if (item.id === chosen) tr.className = "picked";
    tr.addEventListener("click", event => {
      if (event.target.closest("a, button")) return;
      viewedId = item.id === (state.session?.id || "") ? "" : item.id;
      loadRecords();
      showReview();
    });
    const name = document.createElement("td");
    name.textContent = item.title || item.id;
    name.title = item.id;
    const status = document.createElement("td");
    const tag = document.createElement("span");
    tag.className = item.active ? "state active" : "state";
    tag.textContent = item.active ? "正在玩" : (GAME_STATUS[item.status] || item.status || "—");
    status.append(tag);
    const turn = document.createElement("td");
    turn.className = "num";
    turn.textContent = item.turn ?? "?";
    const get = document.createElement("td");
    get.className = "row-actions";
    if (item.status !== "ended") {
      const go = document.createElement("button");
      go.type = "button";
      go.textContent = "继续";
      go.addEventListener("click", () => continueGame(item.id));
      get.append(go);
    }
    const link = document.createElement("a");
    link.href = `/pack/${encodeURIComponent(item.id)}`;
    link.textContent = "下载";
    get.append(link);
    tr.append(name, status, turn, get);
    el.append(tr);
  }
  records.append(el);
}

async function continueGame(id) {
  const turns = Number(document.querySelector("#pack-turns").value);
  if (!Number.isInteger(turns) || turns < 1 || turns > 500) {
    packNote.textContent = "回合数是 1 到 500";
    return;
  }
  packNote.textContent = `继续 ${id}，${turns} 回合`;
  const result = await play({ op: "run", resume: id, turns });
  packNote.textContent = result.playing || (result.ok ? `已开始，玩 ${turns} 回合` : (result.reason || "没有开始"));
}

document.querySelector("#pack-upload").addEventListener("submit", async event => {
  event.preventDefault();
  const file = event.target.file.files[0];
  if (!file) { packNote.textContent = "先选择一个包"; return; }
  packNote.textContent = "正在上传";
  const response = await fetch("/pack", { method: "POST", headers: { "content-type": "application/zip" }, body: file });
  const body = await response.json();
  packNote.textContent = body.ok ? `已放入 ${body.id}` : (body.reason || "没有放进去");
  if (body.ok) loadRecords();
});

loadRecords();

export { loadRecords, syncRecords, showReview };
