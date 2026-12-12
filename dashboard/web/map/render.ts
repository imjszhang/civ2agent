import type { CityBrief, GameView, TileBrief } from "../../src/types";
import { built, foreignInk, key, position, same, type Point } from "../model";
import { W, H, bounds, project, random, type Camera } from "./grid";
import { flag, line, oval, pen, town, type Brush } from "./art";
import { gridFor, makeRelief, mapPixels, type Bitmap, type Relief } from "./terrain";

const ink = "#112d32",
  gold = "#efc67f",
  red = "#a53f29",
  paper = "#fff1c7";
const font = '"PingFang SC","Microsoft YaHei",system-ui,sans-serif';
export type Hit = Point & { left: number; top: number; right: number; bottom: number };
export type Layers = { grid: boolean; units: boolean; cities: boolean; plans: boolean; bonuses: boolean };
export type Drawing = {
  view: GameView;
  selected?: Point;
  hover?: Point;
  markers: Point[];
  layers: Layers;
  fresh: string[];
  growing?: Map<string, number>;
  reveal?: boolean;
  camera: Camera;
  width: number;
  height: number;
  progress?: number;
  decorative?: boolean;
};
export const valid = (p: Point) =>
  Number.isInteger(p?.x) &&
  Number.isInteger(p?.y) &&
  p.x >= 0 &&
  p.y >= 0 &&
  p.x < 2048 &&
  p.y < 2048 &&
  !((p.x + p.y) % 2);
export function home(view: GameView, width: number, height: number, demo: boolean, world = false): Camera {
  if (!world && demo) {
    if (width < 650)
      return { x: 28.6, y: 35.5, scale: Math.max(0.24, Math.min((width - 96) / 567, (height - 142) / 392)) };
    return { x: 30, y: 34, scale: Math.min(width / 1024, height / 705) };
  }
  const locations = view.cities.map(position).filter((p): p is Point => !!p && valid(p));
  const tiles = view.tiles.filter(valid);
  const sites = !world && locations.length ? locations : tiles;
  if (!sites.length) return { x: 0, y: 0, scale: 1 };
  const box = bounds(sites);
  const x = (box.minX + box.maxX) / 2,
    y = (box.minY + box.maxY) / 2;
  const scale = Math.min(
    world ? 0.45 : 1.85,
    (width - (world ? 26 : 116)) / (W * (box.maxX - box.minX + (world ? 2 : 9))),
    Math.max(110, height - 156) / (H * (box.maxY - box.minY + (world ? 2 : 10)))
  );
  return { x, y: y - Math.min(1, 16 / H / scale), scale: Math.max(0.025, scale) };
}

// Compose a 1280×720 documentary shot. Reserve room for the date, subtitles
// and slow zoom so that the southernmost city's name stays above the caption.
export function filmCamera(view: GameView, markers: Point[]): Camera {
  const sites = [...view.cities, ...markers].map(position).filter((p): p is Point => !!p && valid(p));
  const points = sites.length ? sites : view.tiles.filter(valid);
  if (!points.length) return { x: 0, y: 0, scale: 1 };
  const box = bounds(points);
  const scale = Math.max(
    0.025,
    Math.min(1.45, 1100 / ((box.maxX - box.minX + 4) * W), 360 / ((box.maxY - box.minY + 6) * H))
  );
  return { x: (box.minX + box.maxX) / 2, y: (box.minY + box.maxY) / 2 + 46 / (scale * H), scale };
}

function label(c: Brush, text: string, x: number, y: number, size: number, color: string, serif = false) {
  c.font = `600 ${size}px ${serif ? "Georgia, serif" : font}`;
  c.fillStyle = color;
  c.textAlign = "center";
  c.textBaseline = "middle";
  c.fillText(text, x, y);
}
function pill(c: Brush, x: number, y: number, w: number, h: number, color: string, r = 4) {
  c.beginPath();
  c.roundRect(x - w / 2, y - h / 2, w, h, r);
  c.fillStyle = color;
  c.fill();
  c.strokeStyle = paper;
  c.lineWidth = 1.15;
  c.stroke();
}
function ring(c: Brush, x: number, y: number, r: number) {
  c.beginPath();
  c.arc(x, y, r, 0, Math.PI * 2);
  c.fillStyle = "#fff6a72b";
  c.fill();
  c.strokeStyle = "#fff3bf";
  c.lineWidth = 3;
  c.stroke();
  c.strokeStyle = red;
  c.lineWidth = 1.4;
  c.stroke();
  c.setLineDash([1.5, 4]);
  c.beginPath();
  c.arc(x, y, r + 5, 0, Math.PI * 2);
  c.stroke();
  c.setLineDash([]);
}
function cell(c: Brush, p: Point, s: number, active: boolean) {
  c.beginPath();
  c.moveTo(p.x - W * s, p.y);
  c.lineTo(p.x, p.y - H * s);
  c.lineTo(p.x + W * s, p.y);
  c.lineTo(p.x, p.y + H * s);
  c.closePath();
  c.fillStyle = active ? "#ffd26a62" : "#fff8e938";
  c.fill();
  c.lineWidth = 3.2;
  c.strokeStyle = active ? "#923e29" : "#224c49";
  c.stroke();
  c.lineWidth = 1.5;
  c.strokeStyle = paper;
  c.stroke();
}
function texture(w: number, h: number) {
  const stamp = document.createElement("canvas");
  stamp.width = w;
  stamp.height = h;
  const c = stamp.getContext("2d")!,
    rnd = random(157313);
  for (let i = 0; i < w * h * 0.14; i++) {
    c.fillStyle = i % 2 ? "#fdf8be26" : "#5d3c1b22";
    c.fillRect(rnd() * w, rnd() * h, 0.5 + rnd() * 1.3, 0.5 + rnd() * 1.25);
  }
  return stamp;
}
function tileIndex(data: TileBrief[]) {
  return new Map(data.filter(valid).map((t) => [key(t), t]));
}
function release(r?: Relief) {
  if (r && "close" in r.canvas) r.canvas.close();
}

export class Painter {
  private relief?: Relief;
  private signature = "";
  private last?: { relief: Relief; signature: string };
  box = bounds([]);
  constructor(private keepPrevious = false) {}
  private grain = texture(217, 191);
  tiles = new Map<string, TileBrief>();
  hits: Hit[] = [];

  setTerrain(data: TileBrief[]) {
    const signature = JSON.stringify(data);
    if (signature === this.signature) return;
    // Cache the other side of a held Space comparison. The documentary
    // renderer uses a single buffer. Cap both cached surfaces together.
    const previous =
      this.relief && this.keepPrevious ? { relief: this.relief, signature: this.signature } : undefined;
    this.signature = signature;
    this.tiles = tileIndex(data);
    const tiles = [...this.tiles.values()];
    this.box = bounds(tiles);
    if (this.last?.signature === signature) this.relief = this.last.relief;
    else {
      release(this.last?.relief);
      const budget = this.keepPrevious ? mapPixels : 12_000_000;
      this.relief = tiles.length ? { ...makeRelief(tiles, budget), grid: gridFor(tiles) } : undefined;
    }
    if (!this.relief) release(previous?.relief);
    this.last = this.relief ? previous : undefined;
  }

  // Warm only the comparison surface. If offscreen drawing is unavailable,
  // or the viewer changes turn sooner, setTerrain still works synchronously.
  prepare(data: TileBrief[]) {
    if (
      !this.keepPrevious ||
      !this.relief ||
      typeof OffscreenCanvas === "undefined" ||
      typeof Worker === "undefined"
    )
      return;
    const signature = JSON.stringify(data);
    if (signature === this.signature || signature === this.last?.signature) return;
    const tiles = [...tileIndex(data).values()];
    if (!tiles.length) return;
    const current = this.relief;
    let worker: Worker | undefined;
    const stop = () => {
      worker?.terminate();
      worker = undefined;
    };
    try {
      worker = new Worker(new URL("./preview.worker.ts", import.meta.url), { type: "module" });
      worker.onmessage = ({ data }: MessageEvent<Bitmap>) => {
        if (worker && current === this.relief) {
          release(this.last?.relief);
          this.last = { signature, relief: { ...data, grid: gridFor(tiles) } };
        } else data.canvas.close();
        stop();
      };
      worker.onerror = (e) => {
        e.preventDefault();
        stop();
      };
      worker.postMessage(tiles);
      return stop;
    } catch {
      stop();
    }
  }

  dispose() {
    release(this.relief);
    release(this.last?.relief);
  }

  paint(c: Brush, options: Drawing) {
    const {
      view,
      width: w,
      height: h,
      camera: cam,
      layers,
      selected,
      hover,
      markers,
      fresh,
      progress = 1,
    } = options;
    const scale = cam.scale;
    const screen = (p: Point) => project(p, cam, w, h);
    const onScreen = (p: Point) => p.x > -80 && p.x < w + 80 && p.y > -54 && p.y < h + 100;
    const overview = scale < 0.46,
      close = scale > 1.9;
    const hit = (p: Point, x: number, y: number, width: number, height: number) =>
      this.hits.push({
        ...p,
        left: x - width / 2,
        right: x + width / 2,
        top: y - height / 2,
        bottom: y + height / 2,
      });
    this.hits = [];
    c.save();
    c.lineJoin = c.lineCap = "round";
    c.clearRect(0, 0, w, h);
    const paperFog = c.createLinearGradient(0, 0, w, h);
    paperFog.addColorStop(0, "#928c70");
    paperFog.addColorStop(0.44, "#d5c8a0");
    paperFog.addColorStop(1, "#978c68");
    c.fillStyle = paperFog;
    c.fillRect(0, 0, w, h);
    for (let i = -h; i < w; i += 9) line(c, i, 0, i + h, h, "#71563821", 0.8);
    if (this.relief) {
      const { canvas, origin, width, height, grid } = this.relief;
      c.save();
      c.translate(w / 2 - cam.x * W * scale, h / 2 - cam.y * H * scale);
      c.scale(scale, scale);
      c.imageSmoothingQuality = "high";
      if (progress < 1 && options.reveal && this.last) {
        const prior = this.last.relief;
        c.drawImage(prior.canvas, prior.origin.x, prior.origin.y, prior.width, prior.height);
        c.globalAlpha = progress;
      }
      c.drawImage(canvas, origin.x, origin.y, width, height);
      c.globalAlpha = 1;
      if (layers.grid) {
        pen(c, grid, "", "#fff6dc72", 1.45 / scale);
        pen(c, grid, "", "#1c303a91", 0.65 / scale);
      }
      c.restore();
    }
    for (let i = 0; i < 16; i++) {
      const a = (i * Math.PI) / 8;
      line(
        c,
        w - 85,
        h - 120,
        w - 85 + Math.cos(a) * Math.max(w, h) * 2,
        h - 120 + Math.sin(a) * Math.max(w, h) * 2,
        "#f2e2b321",
        0.7
      );
    }
    c.fillStyle = c.createPattern(this.grain, "repeat")!;
    c.fillRect(0, 0, w, h);
    if (layers.bonuses && !overview)
      for (const t of this.tiles.values()) {
        if (t.t & 64 || !onScreen(screen(t))) continue;
        const p = screen(t);
        oval(c, p.x, p.y, 5, 5, ink);
        label(c, "✦", p.x, p.y, 9, gold);
      }
    if (hover && this.tiles.has(key(hover))) cell(c, screen(hover), scale, false);
    const cities: (CityBrief & Point & { foreign?: string })[] = [];
    for (const [list, foreign] of [
      [view.foreignCities, true],
      [view.cities, false],
    ] as const) {
      if (!layers.cities) break;
      for (const city of list) {
        const p = position(city);
        if (p && this.tiles.has(key(p)) && onScreen(screen(p)))
          cities.push({
            ...city,
            ...p,
            foreign: foreign ? foreignInk("owner" in city ? city.owner : undefined) : undefined,
          });
      }
    }
    const sites = new Set(cities.map(key));
    if (selected && !sites.has(key(selected)) && this.tiles.has(key(selected)))
      cell(c, screen(selected), scale, true);
    if (layers.plans)
      for (const point of markers) {
        if (sites.has(key(point)) || !this.tiles.has(key(point))) continue;
        const p = screen(point);
        const k = Math.min(1, Math.max(0.61, scale * 1.65));
        c.save();
        c.translate(p.x, p.y);
        c.scale(k, k);
        ring(c, 0, -7, 34);
        c.save();
        c.translate(-9, 12);
        flag(c, red);
        c.restore();
        pill(c, 0, 20, 88, 26, red);
        label(c, "计划位置", 0, 20, 13, paper);
        c.restore();
        hit(point, p.x, p.y - 3, 86 * k, 72 * k);
      }

    const boxes: Hit[] = [];
    cities.sort((a, b) => a.y - b.y);
    const sizes = cities.map((city) => {
      const size = city.size || 1;
      const before = options.growing?.get(key(city)) ?? size;
      const growth = before + (size - before) * progress;
      const n = Math.min(1.85, Math.max(0.23, Math.pow(scale, 0.66))) * Math.min(1.38, 0.84 + growth * 0.083);
      const point = screen(city),
        active = same(city, selected),
        isNew = !city.foreign && fresh.includes(city.name || "");
      const rise = isNew ? progress : 1;
      if (active) ring(c, point.x, point.y - 9 * n, Math.max(12, 48 * n));
      c.save();
      c.translate(point.x, point.y);
      if (scale < 0.21) {
        oval(c, 0, 0, 5.5, 5.5, paper);
        oval(c, 0, 0, 4.2, 4.2, city.foreign || red);
      } else {
        c.scale(n, n * (0.33 + 0.67 * rise));
        town(c, Math.round(growth), built(city.improvements), city.foreign, rise, view.year);
      }
      c.restore();
      hit(city, point.x, point.y - 19 * n, Math.max(14, n * 70), Math.max(16, n * 55));
      return { city, n, point, active, isNew };
    });
    const firstUnit = this.hits.length;
    if (layers.units && (!overview || scale > 0.25)) {
      const stacks = new Map<
        string,
        { point: Point; count: number; active: boolean; color: string; name?: string; stacked: boolean }
      >();
      for (const [list, foreign] of [
        [view.foreignUnits, true],
        [view.units, false],
      ] as const) {
        for (const u of list) {
          const p = position(u);
          if (!p || !this.tiles.has(key(p)) || !onScreen(screen(p))) continue;
          const old = stacks.get(key(p)),
            active = "index" in u && u.index === view.activeUnit;
          stacks.set(key(p), {
            point: p,
            count: (old?.count || 0) + 1,
            active: !!(old?.active || active),
            color: foreign ? foreignInk("civ" in u ? u.civ : undefined) : red,
            stacked: "stacked" in u && !!u.stacked,
            name: active || !old?.active ? u.name : old.name,
          });
        }
      }
      for (const { point, count, active, color, name, stacked } of stacks.values()) {
        const p = screen(point),
          near = sites.has(key(point));
        if (near && !close && !active) continue;
        c.save();
        c.translate(p.x + (near ? 29 : 0), p.y - (near ? 36 : 3));
        c.scale(overview ? 0.62 : 1, overview ? 0.62 : 1);
        if (active) ring(c, 0, -7, 16);
        if (stacked) pen(c, "M-7 -22Q5 -26 15 -22V-10Q14 -3 5 2Z", color, paper, 1.4);
        pen(c, "M-11 -19Q0 -23 11 -19V-7Q10 0 0 5Q-10 0 -11 -7Z", color, paper, 1.4);
        label(c, count > 1 ? String(count) : name?.slice(0, 1) || "·", 0, -8, 12, paper);
        if (!near && name && (close || (scale > 1.4 && active))) {
          const text = name.slice(0, 10);
          c.font = `600 12px ${font}`;
          const width = c.measureText(text).width + 14;
          pill(c, 0, 22, width, 21, color);
          label(c, text, 0, 22, 12, paper);
          hit(point, p.x, p.y + 19, width, 21);
        }
        c.restore();
        hit(point, p.x + (near ? 29 : 0), p.y - (near ? 44 : 10), 24, 26);
      }
    }
    if (options.decorative) {
      c.restore();
      return;
    }
    boxes.push(...this.hits.slice(firstUnit));
    sizes.sort((a, b) => Number(!!b.active) - Number(!!a.active) || (b.city.size || 0) - (a.city.size || 0));
    for (const { city, n, point, active, isNew } of sizes) {
      if (overview && !active && scale < 0.31 && (cities.length > 5 || scale < 0.24)) continue;
      const size = close ? 16 : overview ? 11 : scale < 0.8 ? 12 : 14;
      const name = (city.name || "城市").slice(0, 16);
      c.font = `600 ${size}px ${font}`;
      const width = Math.ceil(c.measureText(name).width + size * 3.25),
        height = size * 2.04;
      const y = point.y + height / 2 + n * 12;
      const production = close && city.building_name;
      // Nudge a label sideways before dropping it, keeping nearby unit badges clickable.
      const x =
        [0, 0.22, -0.22, 0.4, -0.4]
          .map((offset) => point.x + width * offset)
          .find(
            (cx) =>
              !boxes.some(
                (r) =>
                  cx + width / 2 + 2 >= r.left &&
                  cx - width / 2 - 2 <= r.right &&
                  y - height / 2 <= r.bottom &&
                  y + height / 2 + (production ? 29 : 0) >= r.top
              )
          ) ?? (active ? point.x : undefined);
      if (x == null) continue;
      hit(city, x, y, width, height);
      boxes.push(this.hits.at(-1)!);
      const color = city.foreign || (active ? red : ink);
      c.save();
      c.shadowColor = "#30210c73";
      c.shadowBlur = 4;
      c.shadowOffsetY = 2;
      pill(c, x, y, width, height, color);
      c.restore();
      const sep = x + width / 2 - size * 1.95;
      line(c, sep, y - height * 0.31, sep, y + height * 0.31, "#f3dba488");
      label(c, name, x - size * 0.975, y + 0.5, size, paper);
      label(c, String(city.size ?? "–"), sep + size * 0.97, y + 0.4, size + 1, gold, true);
      if (isNew && !overview) {
        pill(c, x + 32 * n, y - 90 * n, 46, 21, red, 11);
        label(c, "新增", x + 32 * n, y - 90 * n + 0.2, 11, "#fff6df");
      }
      if (production) {
        const text = "生产 · " + production.slice(0, 12);
        const boxWidth = Math.max(width, text.length * 13 + 12);
        pill(c, x, y + height / 2 + 16, boxWidth, 24, "#f8edcb");
        label(c, text, x, y + height / 2 + 16, 12, ink);
        hit(city, x, y + height / 2 + 16, boxWidth, 24);
        boxes.push(this.hits.at(-1)!);
      }
    }
    c.restore();
  }
}
