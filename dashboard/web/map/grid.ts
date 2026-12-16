import type { TileBrief } from "../../src/types.js";
import { key, type Point } from "../model.js";

export const terrain = ["沙漠", "平原", "草原", "森林", "丘陵", "山脉", "冻土", "冰川", "沼泽", "丛林", "海洋"];
export function terrainIndex(t: TileBrief["t"]) {
  if (t == null || !Number.isInteger(t) || t < 0 || t > 255 || (t & 15) >= terrain.length) return -1;
  return t & 15;
}
export function tileText({ t, f }: TileBrief) {
  const works: string[] = [];
  const type = terrainIndex(t);
  if (type >= 0 && t != null && t & 128) works.push("河流");
  // A city marker alone does not prove a city is still there. A name
  // comes only from the corresponding visible city object.
  if (f & 16) works.push(f & 32 ? "铁路" : "道路");
  if ((f & 12) === 12) works.push("农田");
  else if (f & 4) works.push("灌溉");
  else if (f & 8) works.push("矿山");
  if ((f & 66) === 64) works.push("要塞");
  if (f & 128) works.push("污染");
  return [terrain[type] ?? "地形未知", ...works].join(" · ");
}
export const W = 32,
  H = 16;
export type Camera = Point & { scale: number };
export type Bounds = { minX: number; minY: number; maxX: number; maxY: number };
export function bounds(points: Point[]): Bounds {
  const box = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  for (const { x, y } of points) {
    box.minX = Math.min(box.minX, x);
    box.minY = Math.min(box.minY, y);
    box.maxX = Math.max(box.maxX, x);
    box.maxY = Math.max(box.maxY, y);
  }
  return box;
}
export const project = (p: Point, camera: Camera, w: number, h: number): Point => ({
  x: w / 2 + (p.x - camera.x) * W * camera.scale,
  y: h / 2 + (p.y - camera.y) * H * camera.scale,
});
export const unproject = (p: Point, camera: Camera, w: number, h: number): Point => ({
  x: camera.x + (p.x - w / 2) / (W * camera.scale),
  y: camera.y + (p.y - h / 2) / (H * camera.scale),
});

// Rotate before rounding so both axes are square and every hit has the right parity.
export function diamond({ x, y }: Point): Point {
  const a = Math.round((x + y) / 2),
    b = Math.round((x - y) / 2);
  return { x: a + b, y: a - b };
}

export function random(seed: number) {
  return () => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}

// Trace the outside edges of the diamonds. Keep land on the right at a
// vertex shared by two islands. Holes trace the other way around.
export function outlines(tiles: TileBrief[]): Point[][] {
  const keys = new Set(tiles.map(key));
  type Edge = { a: Point; b: Point; dir: number; used?: boolean };
  const edges: Edge[] = [],
    starts = new Map<string, Edge[]>();
  for (const { x, y } of tiles) {
    const points = [
      { x, y: y - 1 },
      { x: x + 1, y },
      { x, y: y + 1 },
      { x: x - 1, y },
    ];
    for (let dir = 0; dir < 4; dir++) {
      const a = points[dir],
        b = points[(dir + 1) % 4];
      if (keys.has(key({ x: a.x + b.x - x, y: a.y + b.y - y }))) continue;
      const edge = { a, b, dir };
      edges.push(edge);
      const list = starts.get(key(a)) || [];
      list.push(edge);
      starts.set(key(a), list);
    }
  }
  const rings: Point[][] = [];
  for (const start of edges) {
    if (start.used) continue;
    const ring: Point[] = [];
    let edge: Edge | undefined = start;
    while (edge && !edge.used) {
      edge.used = true;
      ring.push(edge.a);
      const choices: Edge[] = starts.get(key(edge.b)) || [];
      const right: number = (edge.dir + 1) % 4;
      edge = choices.find((e) => e.dir === right && !e.used) || choices.find((e) => !e.used);
    }
    rings.push(ring);
  }
  return rings;
}
