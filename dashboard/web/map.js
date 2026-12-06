import { state } from "./state.js";
import { builtCount, cell, movesText, unitBits } from "./format.js";

const mapCanvas = document.querySelector("#map-canvas");
const mapDetail = document.querySelector("#map-detail");

const TERRAIN = ["沙漠", "平原", "草原", "森林", "丘陵", "山脉", "冻土", "冰川", "沼泽", "丛林", "海洋"];
const SPECIAL = ["绿洲", "小麦", "资源", "野味", "煤", "金", "野味", "石油", "香料", "宝石", "鱼"];
const TERRAIN_COLOR = ["#c2a15a", "#d2c48a", "#7cb342", "#2e7d32", "#9e9a78", "#757069", "#d5ddd8", "#eef3f6", "#6d7a55", "#1b5e40", "#3d7ea6"];
// East is x + 2, south is y + 2. A tile is the same 2:1 diamond the game draws.
const MAP_W = 32;
const MAP_H = 16;
const MAP_PAD = 12;
const mapGeom = { pad: MAP_PAD, hw: MAP_W / 2, hh: MAP_H / 2, tiles: new Map() };
let pickedKey = "";

function tileParts(tile) {
  const t = tile.t ?? 0;
  const f = tile.f ?? 0;
  const kind = t & 0x0f;
  const works = [];
  if (f & 0x02) works.push("城市");
  if ((f & 0x30) === 0x30) works.push("铁路");
  else if (f & 0x10) works.push("道路");
  if ((f & 0x0c) === 0x0c) works.push("农田");
  else {
    if (f & 0x04) works.push("灌溉");
    if (f & 0x08) works.push("矿山");
  }
  if (f & 0x40) works.push("要塞");
  if (f & 0x80) works.push("污染");
  return {
    name: TERRAIN[kind] || `地形 ${kind}`,
    river: (t & 0x80) !== 0,
    special: (t & 0x40) === 0 ? (SPECIAL[kind] || "特产") : "",
    works,
    color: TERRAIN_COLOR[kind] || "#8a8478",
  };
}

function occupants(x, y, view) {
  const here = item => item.x === x && item.y === y;
  const names = [];
  for (const city of view.cities || []) if (here(city)) names.push(`${city.name || "城市"}（人口 ${cell(city.size)}，粮 ${cell(city.food)}，盾 ${cell(city.shields)}，建筑 ${builtCount(city.improvements)}）`);
  for (const city of view.foreignCities || []) if (here(city)) names.push(`${city.name || "外国城市"}（文明 ${cell(city.owner)}，人口 ${cell(city.size)}）`);
  for (const unit of view.units || []) if (here(unit)) names.push(`${unit.name || "单位"}（${unitBits(unit, view, unit.index === view.activeUnit).join("，")}）`);
  for (const unit of view.foreignUnits || []) if (here(unit)) names.push(`${unit.name || "外国单位"}（文明 ${cell(unit.civ)}，${unitBits(unit, view, false).join("，")}）`);
  return names;
}

function tileLine(tile, view) {
  const parts = tileParts(tile);
  const bits = [`${tile.x},${tile.y}`, parts.name];
  if (parts.river) bits.push("河流");
  if (parts.special) bits.push(parts.special);
  if (parts.works.length) bits.push(parts.works.join("、"));
  const who = occupants(tile.x, tile.y, view);
  if (who.length) bits.push(who.join("、"));
  return bits.join("　");
}

function tileCenter(x, y) {
  return [mapGeom.pad + x * mapGeom.hw, mapGeom.pad + y * mapGeom.hh];
}

function fillDiamond(ctx, x, y) {
  const [cx, cy] = tileCenter(x, y);
  const hw = mapGeom.hw;
  const hh = mapGeom.hh;
  ctx.beginPath();
  ctx.moveTo(cx, cy - hh);
  ctx.lineTo(cx + hw, cy);
  ctx.lineTo(cx, cy + hh);
  ctx.lineTo(cx - hw, cy);
  ctx.closePath();
  ctx.fill();
}

function tileFromEvent(ev) {
  const rect = mapCanvas.getBoundingClientRect();
  const localX = ev.clientX - rect.left;
  const localY = ev.clientY - rect.top;
  let x = Math.round((localX - mapGeom.pad) / mapGeom.hw);
  let y = Math.round((localY - mapGeom.pad) / mapGeom.hh);
  if (((x + y) & 1) !== 0) {
    const [cx, cy] = tileCenter(x, y);
    if (Math.abs(localX - cx) <= Math.abs(localY - cy) * (mapGeom.hw / mapGeom.hh)) x += localX > cx ? 1 : -1;
    else y += localY > cy ? 1 : -1;
  }
  return mapGeom.tiles.get(`${x},${y}`) || null;
}

function renderMap() {
  const view = state.game;
  const tiles = view?.tiles || [];
  mapGeom.tiles = new Map(tiles.map(tile => [`${tile.x},${tile.y}`, tile]));
  if (!view?.connected || !view.inGame || !tiles.length) {
    mapCanvas.width = 0;
    mapCanvas.height = 0;
    mapCanvas.style.width = "0";
    mapCanvas.style.height = "0";
    mapDetail.textContent = view?.connected && view.inGame ? "还没有探索到的格子" : "还没有探索到的格子";
    return;
  }
  let maxX = 0;
  let maxY = 0;
  for (const tile of tiles) {
    if (tile.x > maxX) maxX = tile.x;
    if (tile.y > maxY) maxY = tile.y;
  }
  const width = MAP_PAD + maxX * mapGeom.hw + mapGeom.hw + MAP_PAD;
  const height = MAP_PAD + maxY * mapGeom.hh + mapGeom.hh + MAP_PAD;
  const ratio = window.devicePixelRatio || 1;
  mapCanvas.style.width = `${width}px`;
  mapCanvas.style.height = `${height}px`;
  mapCanvas.width = Math.floor(width * ratio);
  mapCanvas.height = Math.floor(height * ratio);
  const ctx = mapCanvas.getContext("2d");
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, width, height);
  const ordered = [...tiles].sort((a, b) => a.y - b.y || a.x - b.x);
  for (const tile of ordered) {
    const parts = tileParts(tile);
    ctx.fillStyle = parts.color;
    fillDiamond(ctx, tile.x, tile.y);
    const [cx, cy] = tileCenter(tile.x, tile.y);
    if (parts.river) {
      ctx.strokeStyle = "#8ec8e8";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(cx - mapGeom.hw / 2, cy);
      ctx.lineTo(cx + mapGeom.hw / 2, cy);
      ctx.stroke();
    }
    if (parts.works.includes("农田")) {
      ctx.fillStyle = "#d6e35a";
      ctx.fillRect(cx - 4, cy - 2, 8, 4);
    } else if (parts.works.includes("灌溉")) {
      ctx.fillStyle = "#3aa0c8";
      ctx.fillRect(cx - 5, cy - 1, 4, 3);
    }
    if (parts.works.includes("矿山")) {
      ctx.fillStyle = "#3a342c";
      ctx.fillRect(cx + 1, cy - 2, 4, 4);
    }
    if (parts.works.includes("要塞")) {
      ctx.strokeStyle = "#f7f4ee";
      ctx.lineWidth = 1;
      ctx.strokeRect(cx - 3, cy - 3, 6, 6);
    }
    if (parts.works.includes("污染")) {
      ctx.fillStyle = "#c43b3b";
      ctx.beginPath();
      ctx.arc(cx, cy - 3, 2, 0, Math.PI * 2);
      ctx.fill();
    }
    if (parts.works.includes("铁路") || parts.works.includes("道路")) {
      ctx.strokeStyle = parts.works.includes("铁路") ? "#3a3530" : "#6b5344";
      ctx.lineWidth = parts.works.includes("铁路") ? 2 : 1;
      ctx.beginPath();
      ctx.moveTo(cx - mapGeom.hw + 3, cy);
      ctx.lineTo(cx + mapGeom.hw - 3, cy);
      ctx.stroke();
    }
  }
  const stamp = (x, y, text, fill) => {
    const [cx, cy] = tileCenter(x, y);
    ctx.font = "12px Microsoft YaHei, Segoe UI, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.lineWidth = 3;
    ctx.strokeStyle = "#f7f4ee";
    ctx.strokeText(text, cx, cy + mapGeom.hh + 7);
    ctx.fillStyle = fill;
    ctx.fillText(text, cx, cy + mapGeom.hh + 7);
    ctx.fillRect(cx - 3, cy - 3, 6, 6);
  };
  const stacks = new Map();
  const addStack = (x, y, name) => {
    const key = `${x},${y}`;
    if (!stacks.has(key)) stacks.set(key, []);
    stacks.get(key).push(name || "单位");
  };
  for (const unit of view.foreignUnits || []) if (unit.x !== undefined) addStack(unit.x, unit.y, unit.name);
  for (const unit of view.units || []) if (unit.x !== undefined) addStack(unit.x, unit.y, unit.name);
  for (const [key, names] of stacks) {
    const [x, y] = key.split(",").map(Number);
    const counts = new Map();
    for (const name of names) counts.set(name, (counts.get(name) || 0) + 1);
    const text = [...counts].map(([name, count]) => count > 1 ? `${name}×${count}` : name).join(" ");
    stamp(x, y, text, "#8d2a2a");
  }
  for (const city of view.foreignCities || []) {
    if (city.x === undefined) continue;
    stamp(city.x, city.y, `${city.name || "城市"} ${cell(city.size)}`, "#1a4f86");
  }
  for (const city of view.cities || []) {
    if (city.x === undefined) continue;
    stamp(city.x, city.y, `${city.name || "城市"} ${cell(city.size)}`, "#1c1915");
  }
  const picked = mapGeom.tiles.get(pickedKey);
  mapDetail.textContent = picked ? tileLine(picked, view) : `已探索 ${tiles.length} 格。点一格看地形。`;
}

mapCanvas.addEventListener("mousemove", ev => {
  const view = state.game;
  const tile = view ? tileFromEvent(ev) : null;
  if (tile && view) mapDetail.textContent = tileLine(tile, view);
});
mapCanvas.addEventListener("click", ev => {
  const tile = tileFromEvent(ev);
  pickedKey = tile ? `${tile.x},${tile.y}` : "";
  if (tile && state.game) mapDetail.textContent = tileLine(tile, state.game);
});
mapCanvas.addEventListener("mouseleave", () => {
  const picked = mapGeom.tiles.get(pickedKey);
  if (picked && state.game) mapDetail.textContent = tileLine(picked, state.game);
  else if (state.game?.tiles?.length) mapDetail.textContent = `已探索 ${state.game.tiles.length} 格。点一格看地形。`;
});

export { renderMap };
