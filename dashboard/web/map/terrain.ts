import type { TileBrief } from "../../src/types";
import { key, type Point } from "../model";
import { bounds, outlines, random, terrainIndex, W, H } from "./grid";
import { farm, line, oval, peak, pen, tree, works, type Brush } from "./art";

function surface(width: number, height: number) {
  if (typeof document === "undefined") return new OffscreenCanvas(width, height);
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

function shape(tiles: TileBrief[], rough: boolean) {
  const path = new Path2D();
  for (const ring of outlines(tiles)) {
    const p = ring.map((a) => ({ x: a.x * W, y: a.y * H }));
    for (let i = 0; i < p.length; i++) {
      const a = p[(i + p.length - 1) % p.length],
        b = p[i],
        d = p[(i + 1) % p.length];
      const startX = (a.x + b.x) / 2,
        startY = (a.y + b.y) / 2;
      const endX = (b.x + d.x) / 2,
        endY = (b.y + d.y) / 2;
      if (!i) path.moveTo(startX, startY);
      if (!rough) path.quadraticCurveTo(b.x, b.y, endX, endY);
      else {
        // Seed by vertex, so a coast doesn't move when the explorer uncovers new tiles.
        const rnd = random((b.x * 73856093) ^ (b.y * 19349663));
        const bend = 0.18 + rnd() * 0.7;
        const cx = b.x * bend + ((startX + endX) / 2) * (1 - bend),
          cy = b.y * bend + ((startY + endY) / 2) * (1 - bend);
        for (let k = 1; k <= 10; k++) {
          const t = k / 10,
            u = 1 - t;
          path.lineTo(
            startX * u * u + 2 * cx * t * u + endX * t * t + (rnd() - 0.5) * 2,
            startY * u * u + 2 * cy * t * u + endY * t * t + (rnd() - 0.5) * 2
          );
        }
      }
    }
    path.closePath();
  }
  return path;
}

type Test = (t: TileBrief) => boolean;
const river: Test = (t) => t.t != null && terrainIndex(t.t) >= 0 && (t.t & 128) !== 0;
const road: Test = (t) => (t.f & 16) !== 0;
const rail: Test = (t) => (t.f & 48) === 48;
const dirs = [
  [1, -1],
  [2, 0],
  [1, 1],
  [0, 2],
  [-1, 1],
  [-2, 0],
  [-1, -1],
  [0, -2],
];

// Each verified connection is drawn once, with no shortcuts across unexplored tiles.
function network(all: Map<string, TileBrief>, test: Test) {
  const path = new Path2D();
  const water = test === river;
  const nodes = new Map<Point, Point[]>();
  for (const tile of all.values()) {
    if (!test(tile)) continue;
    const { x, y } = tile;
    const neighbors = dirs.map(([dx, dy]) => all.get(key({ x: x + dx, y: y + dy })));
    const connected = neighbors.map((t) => t && test(t));
    const links = connected.map(
      (yes, i) => yes && (!(i % 2) || (!connected[(i + 7) % 8] && !connected[(i + 1) % 8]))
    );
    const ends: Point[] = neighbors.filter((t, i): t is TileBrief => !!links[i] && !!t);
    nodes.set(tile, ends);
    if (!ends.length) {
      path.moveTo(x * W - 10, y * H);
      path.quadraticCurveTo(x * W, y * H - 5, x * W + 10, y * H);
    }
    if (water && ends.length < 2) {
      const i = neighbors.findIndex((t) => t && terrainIndex(t.t) === 10);
      if (i >= 0) {
        ends.push({ x: x + dirs[i][0] * 0.68, y: y + dirs[i][1] * 0.68 });
      }
    }
  }
  // Neighbouring curves share a tangent at every bend. The small
  // coordinate-seeded variation keeps long stretches from looking mechanical.
  function control(a: Point, b: Point) {
    const ends = nodes.get(a);
    const prev = ends?.length === 2 ? (ends[0] === b ? ends[1] : ends[0]) : a;
    const length = Math.hypot((b.x - a.x) * W, (b.y - a.y) * H);
    const angle =
      Math.atan2((b.y - prev.y) * H, (b.x - prev.x) * W) + (water ? 0.28 : 0.07) * Math.sin(a.x * 21.7 + a.y * 8.2);
    return { x: a.x * W + Math.cos(angle) * length * 0.34, y: a.y * H + Math.sin(angle) * length * 0.34 };
  }
  for (const [a, ends] of nodes)
    for (const b of ends) {
      if (nodes.has(b) && (a.y > b.y || (a.y === b.y && a.x > b.x))) continue;
      const c = control(a, b),
        d = control(b, a);
      path.moveTo(a.x * W, a.y * H);
      path.bezierCurveTo(c.x, c.y, d.x, d.y, b.x * W, b.y * H);
    }
  return path;
}

const hues = [
  "#d79c45",
  "#e2be77",
  "#98a458",
  "#63814a",
  "#a07d43",
  "#bc995f",
  "#97a893",
  "#f7f7e2",
  "#577b5d",
  "#447550",
  "#1e7473",
];

function shade(c: Brush, tile: TileBrief) {
  const x = tile.x * W,
    y = tile.y * H,
    type = terrainIndex(tile.t);
  c.save();
  c.translate(x, y);
  c.scale(1, 0.58);
  const tone = hues[type] || "#a19e7a";
  const g = c.createRadialGradient(0, 0, 6, 0, 0, 45);
  g.addColorStop(0, tone + (type === 7 || type === 0 ? "d8" : "78"));
  g.addColorStop(1, tone + "00");
  c.fillStyle = g;
  c.fillRect(-45, -45, 90, 90);
  c.restore();
}

function detail(c: Brush, t: TileBrief, seed = 13671 + Math.imul(t.x, 45343) + Math.imul(t.y, 39701)) {
  const type = terrainIndex(t.t),
    rnd = random(seed);
  c.save();
  c.translate(t.x * W, t.y * H);
  if (t.f & 4) farm(c, !(t.f & 8));
  else if (type === 3 || type === 9) {
    const n = Math.floor(10 + rnd() * 12);
    for (let i = 0; i < n; i++) {
      const y = (i / n) * 28 - 11;
      c.save();
      c.translate((rnd() - 0.5) * (69 - 2.8 * Math.abs(y)), y);
      const scale = 0.62 + rnd() * 0.74;
      c.scale(scale, scale);
      tree(c, rnd, type === 9);
      c.restore();
    }
  } else if (type === 5 || type === 4) {
    for (let i = 0; i < 3; i++) {
      c.save();
      const scale = i === 2 ? 0.8 + rnd() * 0.36 : 0.41 + rnd() * 0.36;
      c.translate(i === 2 ? rnd() * 9 - 4.5 : i * 31 - 16, i === 2 ? 9 : 2);
      c.scale(scale, scale);
      peak(c, rnd, type === 4);
      c.restore();
    }
  } else if (type === 8) {
    for (let i = 0; i < 9; i++) oval(c, (rnd() - 0.5) * 33, (rnd() - 0.5) * 14, 6, 1.5, "#4092888a");
  } else if (type === 0 || type === 7) {
    pen(c, "M-22 6Q-12 -6 3 3M-5 -3Q8 -13 19 1M0 7Q9 -1 24 5", "", type === 0 ? "#a4673599" : "#61968e", 1.2);
  } else {
    for (let i = 0; i < 4; i++) {
      const x = (rnd() - 0.5) * 43,
        y = (rnd() - 0.5) * 25;
      line(c, x, y, x + rnd() * 6, y - 0.6, "#77542750", 0.85);
      if (!i && rnd() > 0.45) {
        line(c, x + 1, y, x, y - 3, "#67632490", 0.8);
        line(c, x + 2, y, x + 3, y - 4, "#67632490", 0.8);
      }
    }
  }
  c.restore();
}

// On large maps a forest can contain tens of thousands of individual trees.
// Reuse a bounded set of the same drawings, independent of the explored area.
const stamps = new Map<number, ReturnType<typeof surface>>();
function stamp(c: Brush, t: TileBrief) {
  const type = terrainIndex(t.t);
  if (t.f & 4 || (type !== 3 && type !== 4 && type !== 5 && type !== 9)) return detail(c, t);
  const variant = Math.floor(random(Math.imul(t.x, 45343) ^ Math.imul(t.y, 39701))() * 24);
  const id = type * 24 + variant;
  let canvas = stamps.get(id);
  if (!canvas) {
    canvas = surface(200, 128);
    const ctx = canvas.getContext("2d")!;
    ctx.lineJoin = ctx.lineCap = "round";
    ctx.scale(2, 2);
    ctx.translate(50, 44);
    detail(ctx, { ...t, x: 0, y: 0 }, 13671 + id * 39701);
    stamps.set(id, canvas);
  }
  c.drawImage(canvas, t.x * W - 50, t.y * H - 44, 100, 64);
}

export const mapPixels = 9_000_000;
export type Bitmap = { canvas: ImageBitmap; origin: Point; width: number; height: number };
export type Relief = (ReturnType<typeof makeRelief> | Bitmap) & { grid: Path2D };
export function makeRelief(tiles: TileBrief[], pixelLimit: number) {
  const all = new Map(tiles.map((t) => [key(t), t]));
  const { minX, minY, maxX, maxY } = bounds(tiles);
  const origin = { x: minX * W - 52, y: minY * H - 72 };
  const width = (maxX - minX) * W + 104,
    height = (maxY - minY) * H + 112;
  // Limit raster memory independently of zoom and the size of the actual game.
  const ratio = Math.min(2, 6144 / width, 6144 / height, Math.sqrt(pixelLimit / (width * height)));
  const canvas = surface(Math.max(1, Math.floor(width * ratio)), Math.max(1, Math.floor(height * ratio)));
  const c = canvas.getContext("2d")!;
  c.scale(canvas.width / width, canvas.height / height);
  c.translate(-origin.x, -origin.y);
  c.lineCap = c.lineJoin = "round";
  const surveyed = tiles.filter((t) => terrainIndex(t.t) >= 0);
  const ground = surveyed.filter((t) => terrainIndex(t.t) !== 10).sort((a, b) => a.y - b.y || a.x - b.x);
  const explored = shape(tiles, false),
    known = surveyed.length === tiles.length ? explored : shape(surveyed, false),
    land = shape(ground, true);
  // Keep explored but unverified terrain neutral. Neither the ocean
  // background nor a null coerced to desert should label these squares.
  pen(c, explored, "#a59e88", "#e5ca8d", 5);
  c.save();
  c.clip(known);

  const sea = c.createLinearGradient(0, origin.y, 0, origin.y + height);
  sea.addColorStop(0, "#0a3546");
  sea.addColorStop(0.48, "#237675");
  sea.addColorStop(0.98, "#0a3849");
  c.fillStyle = sea;
  c.fillRect(origin.x, origin.y, width, height);
  const ripples = new Path2D(),
    shadows = new Path2D();
  for (const t of surveyed) {
    if (terrainIndex(t.t) !== 10) continue;
    const rnd = random(137620 + Math.imul(t.x, 6733) + Math.imul(t.y, 6151));
    for (let i = 0; i < 3; i++) {
      const x = t.x * W + (rnd() - 0.5) * 57 - 8,
        y = t.y * H + (rnd() - 0.5) * 30;
      const wave = rnd() < 0.25 ? shadows : ripples;
      wave.moveTo(x, y);
      wave.bezierCurveTo(x + 7, y - 1.5, x + 10, y + 2, x + 17, y);
    }
  }
  pen(c, ripples, "", "#d1dca623", 0.72);
  pen(c, shadows, "", "#06384542", 0.72);
  for (let i = 0; i < 7; i++) pen(c, land, "", "#93d6b71a", 89 - i * 13);
  c.setLineDash([3, 3]);
  pen(c, land, "", "#fcf6c777", 10);
  c.setLineDash([]);
  pen(c, land, "#e2cc93", "#124947", 5);

  c.save();
  c.clip(land);
  for (const t of ground) shade(c, t);
  for (const t of ground) {
    const grain = random(((t.x + 237) * 1777) ^ ((t.y + 177) * 9123));
    c.beginPath();
    for (let j = 0; j < 14; j++) {
      const a = (j * Math.PI) / 6.5,
        r = 15 + grain() * 40;
      c.lineTo(t.x * W + r * Math.cos(a), t.y * H + r * 0.61 * Math.sin(a));
    }
    c.fillStyle = ["#fff8ca29", "#7d521013", "#657b3720", "#ffeb9b32"][Math.floor(grain() * 4)];
    c.fill();
  }
  c.restore();
  pen(c, land, "", "#ffedb6", 2.4);
  for (const t of ground) stamp(c, t);
  const rivers = network(all, river),
    roads = network(all, road),
    rails = network(all, rail);
  pen(c, rivers, "", "#f9e8b9", 8);
  pen(c, rivers, "", "#315c54", 5.7);
  pen(c, rivers, "", "#67aeaa", 3.9);
  pen(c, rivers, "", "#ceeddb", 0.88);
  pen(c, roads, "", "#fff0be", 5.3);
  pen(c, roads, "", "#c9874a", 2.8);
  c.setLineDash([4, 3]);
  pen(c, roads, "", "#6c4423", 2.8);
  c.setLineDash([]);
  pen(c, rails, "", "#453e30", 4);
  pen(c, rails, "", "#f0dfbc", 1.8);
  c.setLineDash([1.5, 5]);
  pen(c, rails, "", "#423b2c", 6);
  c.setLineDash([]);
  for (const t of ground)
    if (t.f & 200) {
      c.save();
      c.translate(t.x * W, t.y * H);
      works(c, t.f);
      c.restore();
    }
  c.restore();
  return { canvas, origin, width, height };
}

export function gridFor(tiles: TileBrief[]) {
  const grid = new Path2D();
  for (const t of tiles) {
    const x = t.x * W,
      y = t.y * H;
    grid.moveTo(x - W, y);
    grid.lineTo(x, y - H);
    grid.lineTo(x + W, y);
    grid.lineTo(x, y + H);
    grid.closePath();
  }
  return grid;
}
