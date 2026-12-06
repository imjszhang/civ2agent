import { state } from "./state.js";
import { GOVERNMENT, builtCount, cell, movesText, rate, table, unitBits, yearText } from "./format.js";

const gateway = document.querySelector("#gateway");
const game = document.querySelector("#game");
const gameLine = document.querySelector("#game-line");
const gameDetail = document.querySelector("#game-detail");

function renderGateway() {
  gateway.replaceChildren();
  const view = state.gateway;
  if (!view) return;
  const lines = [
    view.lan ? "局域网已开放" : "仅本机",
    view.holder ? `持有者 ${view.holder}` : "无人持有租约",
  ];
    if (view.playing) lines.push(view.playing);
    if (view.command) lines.push(`远程操作进行中：${view.command}${view.since ? "　自 " + view.since.slice(11, 19) : ""}`);
    else if (!view.playing) lines.push("空闲");
  if (view.last) lines.push(`最近 ${view.last.command}${view.last.ok ? " 完成" : "　" + (view.last.reason || "失败")}`);
  for (const text of lines) {
    const line = document.createElement("p");
    if (view.playing && text === view.playing) line.className = "busy";
    if (view.command && text.startsWith("远程操作进行中")) line.className = "busy";
    line.textContent = text;
    gateway.append(line);
  }
}

function renderGame() {
  game.replaceChildren();
  gameDetail.replaceChildren();
  const view = state.game;
  if (!view) { gameLine.textContent = ""; return; }
  if (!view.connected) {
    gameLine.textContent = "";
    const status = document.createElement("p");
    status.textContent = view.reason || "游戏没有开";
    game.append(status);
    return;
  }
  if (view.busy) {
    const status = document.createElement("p");
    status.className = "busy";
    status.textContent = view.reason || "游戏正忙";
    game.append(status);
  }
  if (!view.inGame) {
    gameLine.textContent = "已连接，不在对局中";
    return;
  }
  const civ = view.civ || {};
  gameLine.textContent = `第 ${view.turn ?? "—"} 回合，${yearText(view.year)}　金钱 ${cell(civ.gold)}　研究 ${civ.research_name || "无"}　${cell(civ.beakers)} / ${cell(civ.research_cost)}`;
  const brief = document.createElement("p");
  const government = GOVERNMENT[civ.government] || "";
  const techs = Array.isArray(civ.techs) ? civ.techs.length : null;
  brief.textContent = `${civ.name || ""} ${civ.leader || ""} ${civ.title || ""}　${government}　税收 ${rate(civ.tax_rate)}　科学 ${rate(civ.science_rate)}　奢侈 ${rate(civ.lux_rate)}${techs === null ? "" : `　科技 ${techs}`}`;
  game.append(brief);
  if (view.notice && (view.notice.title || view.notice.text)) {
    const note = document.createElement("p");
    note.textContent = `${view.notice.title || "提示"}　${view.notice.text || ""}`;
    game.append(note);
  }
  if (view.cityWindow) {
    const windowLine = document.createElement("p");
    windowLine.textContent = `城市窗口 ${view.cityWindow.name || ""}${view.cityWindow.modal ? "　等着关上" : ""}`;
    game.append(windowLine);
  }
  if (view.taxWindow) {
    const tax = view.taxWindow;
    const windowLine = document.createElement("p");
    windowLine.textContent = `税率窗口　税收 ${rate(tax.tax_rate)}　科学 ${rate(tax.science_rate)}　奢侈 ${rate(tax.lux_rate)}`;
    game.append(windowLine);
  }
  if (view.dialog) {
    const box = document.createElement("div");
    const title = document.createElement("strong");
    title.textContent = view.dialog.title || "对话框";
    const text = document.createElement("pre");
    text.textContent = view.dialog.text || "";
    box.append(title, text);
    for (const option of view.dialog.options || []) {
      const line = document.createElement("div");
      line.textContent = option.text || "";
      box.append(line);
    }
    game.append(box);
  }
  if (view.cities.length) gameDetail.append(table(["城市", "人口", "粮", "盾", "建筑", "生产"], view.cities, city => [city.name, city.size, city.food, city.shields, builtCount(city.improvements), city.building_name]));
  if (view.units.length) gameDetail.append(table(["单位", "位置", "移动", "状态"], view.units, unit => [
    unit.index === view.activeUnit ? `▶ ${unit.name || ""}` : unit.name,
    `${unit.x},${unit.y}`,
    movesText(unit.moves_left, view.moveUnit),
    unitBits(unit, view, unit.index === view.activeUnit).join(" "),
  ]));
  if (view.diplomacy.length) gameDetail.append(table(["文明", "状态", "使馆"], view.diplomacy, row => [row.name || row.civ, row.status, row.embassy ? "有" : "无"]));
}

export { renderGateway, renderGame };
